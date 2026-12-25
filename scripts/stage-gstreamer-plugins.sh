#!/bin/bash
# Copy the GStreamer plugins Tandem's sounds need into <dest>, for the Linux
# AppImage (#2575).
#
#   scripts/stage-gstreamer-plugins.sh <dest>
#
# WebKitGTK decodes and plays sound through GStreamer plugins, which it loads by
# name at run time, so nothing that follows library links ever finds them. The
# AppImage pointed GStreamer at a plugin folder inside itself that did not
# exist: no sound, and no error either. `bundleMediaFramework`
# (src-tauri/tauri.appimage-media.conf.json) makes Tauri bundle a plugin folder,
# and GSTREAMER_PLUGINS_DIR says which. Without that variable it takes every
# plugin on the build machine, codecs and network sources included. This is the
# list instead: decode a WAV, convert it, play it.
#
# Sound goes out through PulseAudio, which PipeWire desktops also serve. There is
# no ALSA plugin, so a machine with neither stays silent, as before.
set -euo pipefail

DEST="${1:?usage: stage-gstreamer-plugins.sh <dest>}"
SRC="${GSTREAMER_SYSTEM_PLUGINS:-/usr/lib/x86_64-linux-gnu/gstreamer-1.0}"

PLUGINS="app audioconvert audioresample autodetect coreelements gio interleave playback pulseaudio typefindfunctions volume wavparse"

mkdir -p "$DEST"
missing=""
for plugin in $PLUGINS; do
  cp "$SRC/libgst$plugin.so" "$DEST/" || missing="$missing $plugin"
done
if [ -n "$missing" ]; then
  echo "::error::GStreamer plugins not found in $SRC:$missing (gstreamer1.0-plugins-base and -good provide them)" >&2
  exit 1
fi
