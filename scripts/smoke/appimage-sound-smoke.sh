#!/bin/bash
# Does sound come out of the Linux AppImage's own GStreamer (#2575)?
#
# Run by linux-package-smoke.sh's `appimage` mode, inside an ubuntu:22.04
# container, with the AppImage and one WAV file in /art. Same exit codes: 0
# passed, 1..N defects, 2 no artifact, 3 the harness's own tools failed.
#
# It unpacks the AppImage, puts gst-launch-1.0 where the app binary was, and
# starts it through the AppImage's real AppRun, so it runs with the environment,
# libraries and plugins the app gets. It plays the WAV into a PulseAudio null
# sink and measures what arrived there. The app itself is not started: it needs a
# desktop. So this proves the plugins, not WebKit's use of them; the release
# checklist's Preview row does that.
#
# 22.04 only. The bundled GStreamer is 22.04's, and a newer distro's gst-launch
# does not load against it.
set -u

. "$(dirname "$0")/ubuntu-harness.sh"

ART="${1:-$(ls /art/*.AppImage 2>/dev/null | head -1)}"
WAV=$(ls /art/*.wav 2>/dev/null | head -1)
[ -f "$ART" ] || { echo "no AppImage found (looked in /art)"; exit 2; }
[ -f "$WAV" ] || { echo "no .wav to play found (looked in /art)"; exit 2; }
echo "artifact: $ART"
echo "distro:   $(. /etc/os-release && echo "$PRETTY_NAME")"

echo
echo "=== [1] harness tools ==="
apt_configure
apt_refresh
# libx11-xcb1 is a library the AppImage format leaves to the system, and any
# desktop has it; this container does not.
apt-get install -y -qq --no-install-recommends \
  gstreamer1.0-tools pulseaudio pulseaudio-utils libx11-xcb1 >/tmp/apt.log 2>&1 \
  || { tail -5 /tmp/apt.log; envfail "could not install the harness tools"; }

# The daemon runs outside the AppImage's environment, as a user's does.
export HOME=/tmp/home XDG_RUNTIME_DIR=/tmp/runtime
mkdir -p "$HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
pulseaudio --daemonize=yes --exit-idle-time=-1 -n \
  --load="module-null-sink sink_name=smoke" --load=module-native-protocol-unix 2>/dev/null \
  || envfail "PulseAudio did not start"
pactl set-default-sink smoke || envfail "PulseAudio has no sink"

# play <command...>: run it with the sink recorded; the loudest sample in $PEAK.
play() {
  parec -d smoke.monitor --format=s16le --channels=1 --rate=16000 > /tmp/rec.raw 2>/dev/null &
  local rec=$!
  sleep 1
  timeout 30 "$@" > /tmp/play.log 2>&1
  PLAYED=$?
  sleep 1
  kill "$rec" 2>/dev/null
  wait "$rec" 2>/dev/null
  PEAK=$(od -An -v -td2 -w2 /tmp/rec.raw | awk '{ v = $1 < 0 ? -$1 : $1; if (v > m) m = v } END { print m + 0 }')
}

# The recording must be able to hear a sound, and hear none in silence, before it
# is asked about the AppImage.
play sleep 1
[ "$PEAK" -eq 0 ] || envfail "the null sink is not silent (peak $PEAK)"
play paplay "$WAV"
[ "$PEAK" -gt 1000 ] || envfail "the harness cannot hear its own playback (peak $PEAK)"
pass "the harness hears a WAV (peak $PEAK) and hears silence as silence"

echo
echo "=== [2] unpack ==="
# /art is read-only and may be mounted noexec; the AppImage unpacks itself into
# the current directory.
mkdir -p /tmp/unpack && cd /tmp/unpack || envfail "no scratch directory"
cp "$ART" app.AppImage && chmod +x app.AppImage || envfail "could not copy the AppImage"
./app.AppImage --appimage-extract >/dev/null 2>&1
export APPDIR=/tmp/unpack/squashfs-root
[ -x "$APPDIR/AppRun" ] && [ -x "$APPDIR/usr/bin/tandem-desktop" ] \
  || { fail "the AppImage did not unpack to an AppRun and a tandem-desktop"; echo "RESULT: FAIL"; exit 1; }
pass "unpacked"

as_app() {
  local tool="$1"; shift
  cp "/usr/bin/$tool" "$APPDIR/usr/bin/tandem-desktop"
  "$APPDIR/AppRun" "$@"
}
export -f as_app

echo
echo "=== [3] the elements WebKit asks for by name ==="
for element in appsrc giostreamsrc decodebin wavparse deinterleave audioconvert audioresample \
  volume autoaudiosink pulsesink; do
  if as_app gst-inspect-1.0 "$element" >/tmp/inspect.log 2>&1; then
    # From the AppImage, not from this container.
    if grep -E '^ *Filename' /tmp/inspect.log | grep -qF "$APPDIR/"; then pass "$element"
    else fail "$element did not come from the AppImage: $(grep -E '^ *Filename' /tmp/inspect.log)"; fi
  else
    fail "$element missing: $(tail -1 /tmp/inspect.log)"
  fi
done

echo
echo "=== [4] a sound comes out ==="
play bash -c 'as_app gst-launch-1.0 -q filesrc location="$1" ! decodebin ! audioconvert ! audioresample ! pulsesink' _ "$WAV"
if [ "$PLAYED" -eq 0 ] && [ "$PEAK" -gt 1000 ]; then
  pass "peak $PEAK"
else
  fail "no sound (exit $PLAYED, peak $PEAK)"
  tail -5 /tmp/play.log
fi

echo
if [ "$FAILURES" -eq 0 ]; then echo "RESULT: PASS"; else echo "RESULT: FAIL ($FAILURES)"; fi
exit "$FAILURES"
