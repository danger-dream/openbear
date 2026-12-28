#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ "$(uname -s)" != Darwin ]; then
    echo 'Requires macOS and the Xcode Command Line Tools.' >&2
    exit 1
fi
bin=$(mktemp "$PWD/.MediaTest.XXXXXX")
trap 'rm -f "$bin"' EXIT
/usr/bin/xcrun --sdk macosx clang -std=gnu11 -fobjc-arc -fblocks -O2 -Wall -Wextra \
    -mmacosx-version-min=14.0 PermissionGuideTest.m -framework Cocoa -framework ApplicationServices -o "$bin"
"$bin"
/usr/bin/xcrun --sdk macosx clang -std=gnu11 -fobjc-arc -fblocks -O2 -Wall -Wextra \
    -mmacosx-version-min=14.0 PointerTest.m -framework Cocoa -framework ApplicationServices -o "$bin"
"$bin"
/usr/bin/xcrun --sdk macosx clang -std=gnu11 -fobjc-arc -fblocks -O2 -Wall \
    -mmacosx-version-min=14.0 InputTest.m -framework Cocoa -framework Carbon \
    -framework ApplicationServices -framework IOKit -o "$bin"
"$bin"
/usr/bin/xcrun --sdk macosx clang -std=gnu11 -fobjc-arc -fblocks -O2 -Wall -Wextra \
    -mmacosx-version-min=14.0 MediaTest.m -framework Cocoa -framework ApplicationServices \
    -framework CoreMedia -framework CoreVideo -framework AudioToolbox \
    -framework ScreenCaptureKit -framework VideoToolbox -o "$bin"
"$bin"
printf 'Sample: %s/sample.h264 (raw Annex B, 30 fps)\n' "$PWD"
if command -v ffprobe >/dev/null 2>&1; then
    result=$(ffprobe -v error -f h264 -select_streams v:0 -count_frames \
        -show_entries stream=codec_name,profile,width,height,has_b_frames,nb_read_frames \
        -of default=noprint_wrappers=1 sample.h264)
    printf '%s\n' "$result"
    for field in codec_name=h264 width=1920 height=1080 has_b_frames=0 nb_read_frames=60; do
        printf '%s\n' "$result" | grep -Fxq "$field" || { echo "ffprobe: expected $field" >&2; exit 1; }
    done
fi
if command -v ffmpeg >/dev/null 2>&1; then
    ffmpeg -nostdin -v error -xerror -f h264 -i sample.h264 -f null -
    echo 'ffmpeg decode PASS'
fi
/usr/bin/xcrun --sdk macosx clang -std=gnu11 -fobjc-arc -fblocks -O2 -Wall -Wextra \
    -mmacosx-version-min=14.0 CadenceTest.m -framework Cocoa -framework ApplicationServices \
    -framework CoreMedia -framework CoreVideo -framework AudioToolbox \
    -framework ScreenCaptureKit -framework VideoToolbox -o "$bin"
"$bin" drop
"$bin"
if command -v ffmpeg >/dev/null 2>&1; then
    ffmpeg -nostdin -v error -xerror -f h264 -i cadence.h264 -f null -
fi
/usr/bin/xcrun --sdk macosx clang -std=gnu11 -fobjc-arc -fblocks -O2 -Wall -Wextra \
    -mmacosx-version-min=14.0 SessionTest.m ../native/Wire.m ../native/Capture.m ../native/Control.m \
    ../native/PermissionGuide.m ../native/Pointer.m ../native/Resolution.m \
    -framework Cocoa -framework QuartzCore -framework ApplicationServices -framework Carbon \
    -framework CoreMedia -framework CoreVideo -framework AudioToolbox \
    -framework ScreenCaptureKit -framework VideoToolbox -framework IOKit -o "$bin"
"$bin"
