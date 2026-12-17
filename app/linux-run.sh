#!/bin/bash
# What app/linux.Dockerfile's container runs: build, install, check.
set -euo pipefail
rsync -a --delete --exclude node_modules --exclude /app/target --exclude /dist --exclude /app/binaries --exclude /app/staged /src/ /work/
cd /work
bun install --frozen-lockfile
# linuxdeploy is an AppImage itself, and a container has no FUSE
export APPIMAGE_EXTRACT_AND_RUN=1
bun scripts/build-app.ts
bundle=app/target/release/bundle
cp "$bundle"/appimage/*.AppImage "$bundle"/deb/*.deb /out/
ls -la /out

# a display, a session bus and a microphone (a source that plays a tone), as a desktop has them
export DISPLAY=:99
Xvfb :99 -screen 0 1600x1000x24 >/dev/null 2>&1 &
eval "$(dbus-launch --sh-syntax)"
pulseaudio --start --exit-idle-time=-1
# WebKitGTK lists no sink's monitor among the microphones: a source remapped from one it lists. A
# tone played into that sink is what it hears. (module-sine-source heard only silence there, with
# the tone in bursts: its fixed latency of 2 s hands the page 200 ms or more at once, where a
# microphone hands 10 ms.)
pactl load-module module-null-sink sink_name=tone >/dev/null
pactl load-module module-remap-source source_name=mic master=tone.monitor >/dev/null
pactl set-default-source mic
ffmpeg -v error -re -f lavfi -i sine=frequency=440:sample_rate=44100 -f pulse -device tone tone >/dev/null 2>&1 &
sleep 1

apt-get install -y "$(ls /out/*.deb)" >/dev/null 2>&1 || dpkg -i /out/*.deb
status=0
echo "== the .deb (/usr/bin/obeya)"
bun scripts/check-app.ts /usr/bin/obeya --screenshot /out/linux-deb.png || status=1
echo "== the AppImage"
chmod +x /out/*.AppImage
bun scripts/check-app.ts "$(ls /out/*.AppImage)" --screenshot /out/linux-appimage.png || status=1
exit $status
