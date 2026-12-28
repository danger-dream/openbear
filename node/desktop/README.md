# Native desktop

`desktop.builtin` uses the authenticated node tunnel and the command-execution capability. There is no standalone desktop download or localhost TCP daemon. Capture starts when an authorized viewer configures the stream and ends with the viewer. The shared screen shows session duration, route, sent frames/s, bitrate, round-trip latency and encoded size. Ctrl+Alt+Shift+Esc stops a session locally (Option on macOS).

The Linux worker uses the host X11 session or the X11 container designated by `desktop.json` beside the node configuration. Its private encoder is a separate executable built from FFmpeg and x264 (GPLv2). The license, exact corresponding source and recipe are in `linux/assets/COPYING.GPLv2` and `linux/assets/encoder-source.tar`. Rebuild with `scripts/build_desktop_encoder.sh amd64 OUTPUT` and `scripts/build_desktop_encoder.sh arm64 OUTPUT`, then `gzip -n -9 -c OUTPUT/ffmpeg-ARCH > node/desktop/linux/assets/ffmpeg-ARCH.gz` for each target. Include the corresponding source and license when redistributing the encoder.

See `desktop/mac/README.md` for rebuilding the macOS resource. Windows capture and encoding use the system APIs.

### Headless Windows consoles

On Windows x64, a control session can bring up a temporary display when the console has no active output (including the `WinDisc` placeholder). A black image, a static desktop, a non-console RDP session or a view-only connection does not trigger driver installation. The node checks the package digest and Windows catalog trust before staging the driver. Windows keeps the driver package for reuse. Only the session's software device is removed on disconnect; other displays are never removed. If installation is blocked, connect a screen or explicitly choose RDP instead. RDP may disconnect the current local user.

The Windows node includes **USB Mobile Monitor Virtual Display 2.0.0.1**, copyright 2014–2021 Amyuni Technologies Inc. [License and advertising notice](windows/vdd/LICENSE) (also printed by `openbear-node license`). The [upstream distribution](https://www.amyuni.com/downloads/usbmmidd_v2.zip) has SHA-256 `629b51e9944762bae73948171c65d09a79595cf4c771a82ebc003fbba5b24f51`. The repackaged x64 subset contains only the unmodified `usbmmIdd.inf`, `usbmmidd.cat` and `x64/usbmmIdd.dll`, relative to `usbmmidd_v2/`. No installer or batch file is included or executed.
