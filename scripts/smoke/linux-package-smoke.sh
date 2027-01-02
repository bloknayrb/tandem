#!/bin/bash
# Linux package install/uninstall smoke, run inside a distro container.
#
# Closes the ".deb / .rpm installs without dependency errors on its target
# distro" line of the release smoke checklist, and the Linux half of the v1.0
# install matrix, without a VM -- see
# docs/spikes/linux-container-install-smoke.md.
#
#   docker run --rm -v "<dir-with-artifacts>:/art" -v "$PWD/scripts/smoke:/smoke" \
#     ubuntu:22.04 bash /smoke/linux-package-smoke.sh deb
#   docker run --rm -v "<dir-with-artifacts>:/art" -v "$PWD/scripts/smoke:/smoke" \
#     fedora:44 bash /smoke/linux-package-smoke.sh rpm
#
# The release workflow runs the .deb on ubuntu:22.04, ubuntu:24.04, debian:12
# and debian:13, and the .rpm on fedora:44. linux-distros.txt is the longer list
# that pull requests and the weekly check use; it also has openSUSE (zypper).
#
# A third mode, `appimage`, checks that the AppImage can play sound, on
# ubuntu:22.04; it is all in appimage-sound-smoke.sh.
#
# Exit codes are distinct on purpose, because this is meant to gate CI and a
# gate that cannot tell "the package is broken" from "the network is down"
# will be muted the first week it flakes:
#
#   0    all checks passed
#   1    real package defects; the RESULT line says how many
#   2    usage / no artifact
#   3    ENVIRONMENT fault -- repository metadata could not be fetched.
#        Nothing was learned about the package. Retry; do not read as a defect.
set -u

MODE="${1:?usage: linux-package-smoke.sh <deb|rpm|appimage> [artifact-path]}"
ART="${2:-}"
. "$(dirname "$0")/ubuntu-harness.sh"

# An AppImage is not installed, so nothing below applies to it.
if [ "$MODE" = appimage ]; then
  exec bash "$(dirname "$0")/appimage-sound-smoke.sh" ${ART:+"$ART"}
fi

case "$MODE" in
  deb)
    apt_configure
    [ -n "$ART" ] || ART=$(ls /art/*.deb 2>/dev/null | head -1)
    ;;
  rpm)
    ZYPPER=$(command -v zypper || true)
    [ -n "$ZYPPER" ] || echo 'ip_resolve=4' >> /etc/dnf/dnf.conf
    [ -n "$ART" ] || ART=$(ls /art/*.rpm 2>/dev/null | head -1)
    ;;
  *) echo "unknown mode '$MODE' (expected deb|rpm|appimage)"; exit 2 ;;
esac

[ -f "$ART" ] || { echo "no $MODE artifact found (looked in /art)"; exit 2; }
echo "artifact: $ART"
echo "distro:   $(. /etc/os-release && echo "$PRETTY_NAME")"

echo
echo "=== [1] declared dependencies ==="
if [ "$MODE" = deb ]; then
  dpkg-deb -f "$ART" Depends
else
  rpm -qp --requires "$ART" 2>/dev/null | grep -vE '^(rpmlib|/bin/sh)' | sort -u
fi

echo
echo "=== [2] install ==="
# Refresh metadata as its own step with its own verdict. Folded into the
# install it is invisible: apt reports an unreachable mirror as
# "Depends: X but it is not going to be installed", which is indistinguishable
# from a genuinely missing dependency and is how this harness first lied.
if [ "$MODE" = deb ]; then
  apt_refresh
  apt-get install -y --no-install-recommends "$ART" 2>&1 | tail -8
  rc=${PIPESTATUS[0]}
elif [ -n "$ZYPPER" ]; then
  zypper --non-interactive refresh 2>&1 | tail -2
  [ "${PIPESTATUS[0]}" -eq 0 ] || envfail "zypper refresh failed (mirror unreachable?)."
  # The image leaves these out, and the checks below need them.
  zypper --non-interactive install --no-recommends findutils gawk 2>&1 | tail -2
  [ "${PIPESTATUS[0]}" -eq 0 ] || envfail "zypper could not install the harness's own tools."
  # Our .rpm isn't signed yet.
  zypper --non-interactive install --no-recommends --allow-unsigned-rpm "$ART" 2>&1 | tail -12
  rc=${PIPESTATUS[0]}
else
  dnf makecache -q 2>&1 | tail -2
  [ "${PIPESTATUS[0]}" -eq 0 ] || envfail "dnf makecache failed (mirror unreachable?)."
  dnf install -y --setopt=install_weak_deps=False "$ART" 2>&1 | tail -4
  rc=${PIPESTATUS[0]}
fi
[ "$rc" -eq 0 ] && pass "install exit 0" || fail "install exit $rc"

PKG=tandem
if [ "$MODE" = deb ]; then
  LIST=$(dpkg -L "$PKG" 2>/dev/null)
else
  PKG=$(rpm -qa 2>/dev/null | grep -iE '^tandem' | head -1)
  LIST=$(rpm -ql "$PKG" 2>/dev/null)
fi
[ -n "$LIST" ] || { echo; echo "no payload -- aborting remaining checks"; exit 1; }

echo
echo "=== [3] payload: shipped executables ==="
# The Tauri bundle ships three binaries; the reaper in particular shipped
# MISSING from every desktop build before the v0.14.x fix, so its absence is
# a regression worth catching here rather than at "Relaunch Claude" time.
for b in tandem-desktop node-sidecar tandem-reaper; do
  if echo "$LIST" | grep -qE "/usr/bin/${b}$"; then pass "$b present"; else fail "$b MISSING from payload"; fi
done

echo
echo "=== [4] dynamic linkage ==="
# A dependency that resolves at install time can still leave an unresolved
# soname at run time; ldd is the check that actually proves the binary loads.
# This is the check that found #1227: tandem-desktop linked libxdo.so.3, which
# no package declared, so nine releases installed cleanly and then refused to
# start. Install-time success says nothing about whether the loader is happy.
for b in tandem-desktop node-sidecar tandem-reaper; do
  p="/usr/bin/$b"
  [ -x "$p" ] || continue
  missing=$(ldd "$p" 2>/dev/null | grep -i 'not found')
  if [ -n "$missing" ]; then fail "$b has unresolved libs:"; echo "$missing"; else pass "$b: all libs resolved"; fi
done

echo
echo "=== [4b] tray library (dlopen'd, invisible to ldd) ==="
# The tray does not link its appindicator library: libappindicator-sys
# dlopen()s it when the tray is built, so [4] passes a package whose tray
# library is absent. What the package must guarantee is that the loader can
# find one of the names libappindicator-sys tries -- this list is its 0.10.0
# list, in its order (backcompat on; src-tauri/Cargo.lock pins 0.10.0, and
# tests/scripts/linux-package-smoke-wiring.test.ts fails if that moves). Exact field
# match, never a substring: the ayatana soname contains "appindicator3.so.1".
#
# The .deb's `Depends: libappindicator3-1` is met by the real package on
# Ubuntu, and on Debian -- which has none -- by libayatana-appindicator3-1,
# which declares `Provides: libappindicator3-1`. So which package and soname
# satisfied it differs per distro, and is printed rather than asserted.
TRAY_SONAMES="libayatana-appindicator3.so.1 libappindicator3.so.1 libayatana-appindicator3.so libappindicator3.so"
CACHE=$(ldconfig -p 2>/dev/null | awk '{print $1}')
if [ -z "$CACHE" ]; then
  fail "ldconfig -p listed nothing (is ldconfig on PATH?) -- tray library not evaluated"
else
  found=""
  for so in $TRAY_SONAMES; do
    echo "$CACHE" | grep -qxF "$so" && found="$found $so"
  done
  if [ -n "$found" ]; then
    pass "tray library resolvable:$found"
    first=${found# }; first=${first%% *}
    path=$(ldconfig -p | awk -v n="$first" '$1 == n {print $NF; exit}')
    if [ "$MODE" = deb ]; then owner=$(dpkg -S "$(readlink -f "$path")" 2>/dev/null | cut -d: -f1)
    else owner=$(rpm -qf "$path" 2>/dev/null); fi
    echo "  first match $first -> $path (package: ${owner:-unknown})"
  else
    fail "no appindicator library resolvable -- the tray cannot load (tried: $TRAY_SONAMES)"
  fi
fi

echo
echo "=== [5] desktop integration ==="
DESKTOP=$(ls /usr/share/applications/*andem*.desktop 2>/dev/null | head -1)
if [ -n "$DESKTOP" ]; then
  pass "$(basename "$DESKTOP")"
  grep -hE '^(Exec|Name|Icon|MimeType)=' "$DESKTOP"
  grep -q 'text/markdown' "$DESKTOP" && pass "markdown MIME registered" || fail "markdown MIME missing"
  # Tandem does not open Word files (ADR-061), so it must not claim their type.
  grep -q 'wordprocessingml' "$DESKTOP" && fail ".docx MIME registered" || pass ".docx MIME absent"
else
  fail "no .desktop file installed"
fi

echo
echo "=== [6] skills payload ==="
echo "$LIST" | grep -q 'skills/tandem/SKILL.md' && pass "skill ships" || fail "skill missing"
echo "$LIST" | grep -q 'opencode-plugin/tandem-wake.js' && pass "OpenCode plugin ships" || fail "OpenCode plugin missing"

echo
echo "=== [7] uninstall ==="
if [ "$MODE" = deb ]; then
  apt-get purge -y "$PKG" 2>&1 | tail -3; rc=${PIPESTATUS[0]}
elif [ -n "$ZYPPER" ]; then
  zypper --non-interactive remove "$PKG" 2>&1 | tail -3; rc=${PIPESTATUS[0]}
else
  dnf remove -y "$PKG" 2>&1 | tail -3; rc=${PIPESTATUS[0]}
fi
[ "$rc" -eq 0 ] && pass "uninstall exit 0" || fail "uninstall exit $rc"

echo
echo "=== [8] orphan check ==="
# FILES are the gate. Empty directories left under /usr/lib/Tandem are normal
# for rpm (it only reaps directories a package explicitly owns via %dir) and
# are NOT a defect -- don't fail on them, or the check cries wolf every run.
ORPHAN_FILES=$(find /usr/lib/Tandem /usr/bin /usr/share/applications -iname '*tandem*' -type f 2>/dev/null)
if [ -n "$ORPHAN_FILES" ]; then fail "files survive uninstall:"; echo "$ORPHAN_FILES"; else pass "no files survive uninstall"; fi
ORPHAN_DIRS=$(find /usr/lib/Tandem -type d 2>/dev/null | wc -l)
[ "$ORPHAN_DIRS" -gt 0 ] && echo "  note: $ORPHAN_DIRS empty directories remain (expected; not a failure)"

echo
finish
