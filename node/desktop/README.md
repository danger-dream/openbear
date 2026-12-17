# Native desktop

`desktop.builtin` uses the authenticated node tunnel and the command-execution capability. There is no standalone desktop download or localhost TCP daemon. Capture starts when an authorized viewer configures the stream and ends with the viewer. The shared screen shows session duration, route, sent frames/s, bitrate, round-trip latency and encoded size. Ctrl+Alt+Shift+Esc stops a session locally (Option on macOS).

The Linux worker uses the host X11 session or the X11 container designated by `desktop.json` beside the node configuration. Its private encoder is a separate executable built from FFmpeg and x264 (GPLv2). The license, exact corresponding source and recipe are in `linux/assets/COPYING.GPLv2` and `linux/assets/encoder-source.tar`. Rebuild with `scripts/build_desktop_encoder.sh amd64 OUTPUT` and `scripts/build_desktop_encoder.sh arm64 OUTPUT`, then `gzip -n -9 -c OUTPUT/ffmpeg-ARCH > node/desktop/linux/assets/ffmpeg-ARCH.gz` for each target. Include the corresponding source and license when redistributing the encoder.

See `desktop/mac/README.md` for rebuilding the macOS resource. Windows capture and encoding use the system APIs.
