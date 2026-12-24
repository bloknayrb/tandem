# Sourced by linux-package-smoke.sh and appimage-sound-smoke.sh: how they report,
# and how they reach apt from a container. See linux-package-smoke.sh for the
# exit codes.

FAILURES=0
fail() { echo "  !! FAIL: $*"; FAILURES=$((FAILURES + 1)); }
pass() { echo "  ok: $*"; }
# Bail immediately rather than accumulating: every check after this point would
# report a fault of the harness as a fault of the package.
envfail() {
  echo
  echo "  ENVIRONMENT FAULT: $*"
  echo "  The package was NOT evaluated. This is not a packaging defect."
  echo "RESULT: ENVIRONMENT (exit 3)"
  exit 3
}

# 1 however many failed: the count itself as the exit code made three defects
# read as code 3, a harness fault the release does not stop for.
finish() {
  if [ "$FAILURES" -eq 0 ]; then echo "RESULT: PASS"; exit 0; fi
  echo "RESULT: FAIL ($FAILURES)"
  exit 1
}

# Docker's default bridge has no IPv6 route, but the distro mirrors resolve
# AAAA-first. Without pinning IPv4, apt reports every dependency as
# "not going to be installed" -- which reads exactly like a packaging defect
# rather than the harness network fault it is. Pin it so a broken environment
# can never masquerade as a broken package.
apt_configure() {
  export DEBIAN_FRONTEND=noninteractive
  echo 'Acquire::ForceIPv4 "true";' > /etc/apt/apt.conf.d/99force-ipv4
  echo 'Acquire::Retries "5";'      > /etc/apt/apt.conf.d/99retries
  # Some networks cannot reach archive.ubuntu.com at all (it returned HTTP
  # 000 on every IP from the machine this was written on, while three other
  # mirrors returned 200). Probe candidates with
  #   curl -4 -o /dev/null -w '%{http_code}' \
  #     http://<mirror>/ubuntu/dists/jammy/Release
  # and override, rather than reading apt's dependency errors as real.
  # Ubuntu-only: Debian images name deb.debian.org, which this leaves alone.
  # Ubuntu 24.04 moved its sources to deb822 (sources.list.d/ubuntu.sources)
  # and left sources.list a comment, so both forms are rewritten.
  if [ -n "${TANDEM_APT_MIRROR:-}" ]; then
    for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.sources; do
      [ -f "$f" ] && sed -i "s|http://archive.ubuntu.com|${TANDEM_APT_MIRROR}|g" "$f"
    done
    echo "apt mirror override: $TANDEM_APT_MIRROR"
  fi
}

# Error-Mode=any: by default apt-get update exits 0 when every index fails
# to download (it only prints W: lines), so the envfail below never fired
# and an unreachable mirror was reported as a packaging defect after all.
# Cost: a flake in any one pocket (e.g. -security) now also reads as an
# environment fault, i.e. "not evaluated", which is the honest answer.
apt_refresh() {
  apt-get update -qq -o APT::Update::Error-Mode=any 2>&1 | tail -2
  [ "${PIPESTATUS[0]}" -eq 0 ] || envfail "apt-get update failed (mirror unreachable?). Try TANDEM_APT_MIRROR=<mirror>."
}
