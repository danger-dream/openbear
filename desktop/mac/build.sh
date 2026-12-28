#!/bin/sh
# Only changes to native/ require macOS. Node builds embed the checked-in resource.
set -eu
cd "$(dirname "$0")"
[ "$(uname -s)" = Darwin ] || { echo '需要 macOS 和 Xcode Command Line Tools。' >&2; exit 1; }
out=${1:-../../node/desktop/mac/assets}
mkdir -p "$out"
stage=$(mktemp -d "${TMPDIR:-/tmp}/openbear-bundle.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/OpenBear Desktop.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
/usr/bin/plutil -lint native/Info.plist
cp native/Info.plist "$app/Contents/Info.plist"
cp native/OpenBear.icns "$app/Contents/Resources/"
/usr/bin/xcrun --sdk macosx clang -std=gnu11 -fobjc-arc -fblocks -O2 -Wall -Wextra \
    -arch arm64 -mmacosx-version-min=14.0 \
    native/main.m native/Wire.m native/Capture.m native/Control.m native/PermissionGuide.m native/Pointer.m native/Resolution.m \
    -framework Cocoa -framework QuartzCore -framework ApplicationServices -framework Carbon \
    -framework CoreMedia -framework CoreVideo -framework AudioToolbox \
    -framework ScreenCaptureKit -framework VideoToolbox -framework IOKit \
    -o "$app/Contents/MacOS/OpenBearDesktop"
identity=${OPENBEAR_MAC_SIGN_IDENTITY:--}
set -- --force --timestamp=none --sign "$identity"
if [ -n "${OPENBEAR_MAC_SIGN_KEYCHAIN:-}" ]; then
    [ "$identity" != - ] || { echo '请指定签名身份 OPENBEAR_MAC_SIGN_IDENTITY。' >&2; exit 1; }
    set -- "$@" --keychain "$OPENBEAR_MAC_SIGN_KEYCHAIN"
fi
/usr/bin/codesign "$@" "$app"
/usr/bin/codesign --verify --strict --deep "$app"
export LC_ALL=C COPYFILE_DISABLE=1
(cd "$app" && /usr/bin/zip -X -q -9 -r "$stage/display.zip" Contents)
/usr/bin/shasum -a 256 native/*.[hm] native/Info.plist native/OpenBear.icns > "$stage/source.sha256"
cp "$stage/display.zip" "$stage/source.sha256" "$out/"
