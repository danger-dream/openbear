'use strict';
const path = require('node:path');
const {check, physical, writable, probe, platform} = require('./install-posix.cjs');

// Read signatures only. The trusted installer digest, not ad-hoc signing,
// authenticates the distribution; Launch Services still enforces OS policy.
const identity = String.raw`
read_key() { plutil -extract "$1" raw -o - "$2"; }
bundle() {
  contents="$1/Contents"
  plist="$contents/Info.plist"
  binary="$contents/MacOS/OpenBear Desktop"
  resources="$contents/Resources"
  core="$resources/factory/core.asar"
  for d in "$1" "$contents" "$contents/MacOS" "$resources" "$resources/factory"; do
    [ -d "$d" ] && [ ! -L "$d" ] || exit 1
  done
  for f in "$plist" "$binary" "$resources/app.asar" "$core"; do
    [ -f "$f" ] && [ ! -L "$f" ] || exit 1
  done
  [ -x "$binary" ]
  [ "$(od -An -tx1 -N8 "$binary" | tr -d '[:space:]')" = cffaedfe0c000001 ]
  [ "$(read_key CFBundleIdentifier "$plist")" = de.openbear.desktop ]
  [ "$(read_key CFBundleExecutable "$plist")" = 'OpenBear Desktop' ]
  [ "$(read_key CFBundlePackageType "$plist")" = APPL ]
  signature=$(codesign --display --verbose=4 "$1" 2>&1)
  printf '%s\n' "$signature" | grep -Fxq 'Identifier=de.openbear.desktop'
  printf '%s\n' "$signature" | grep -Fxq 'Signature=adhoc'
  printf '%s\n' "$signature" | grep -Fxq 'TeamIdentifier=not set'
}
`;
const replace = identity + String.raw`
verified_bundle() {
  bundle "$1"
  [ "$(read_key CFBundleShortVersionString "$plist")" = "$version" ]
  [ "$(digest "$core")" = "$factory  -" ]
  codesign --verify --deep --strict "$1"
}
# The mount point is fresh and private. Bind the attach receipt to the OS's
# current device and mount point before use, and again before detaching it.
same_mount() {
  [ -n "$device" ] && diskutil info -plist "$mount" > "$stage/info.plist" &&
    [ "$(read_key MountPoint "$stage/info.plist")" = "$mount" ] &&
    [ "$(read_key DeviceNode "$stage/info.plist")" = "$device" ]
}
verify "$file"
stage=$(mktemp -d "$1/.obd.XXXXXXXX")
mount="$stage/volume" image="$stage/verified.dmg" device='' replacement=''
cleanup() {
  if same_mount; then hdiutil detach "$device"; fi
  # Never recursively clean up a mount, nor discard the backup on a failed restore.
  if [ -d "$stage/previous.app" ] && [ "$(identity "$stage/previous.app")" = "$original" ]; then
    if [ "$ok" = true ]; then
      rm -rf "$stage/previous.app"
    else
      if [ -n "$replacement" ] && [ "$(identity "$target")" = "$replacement" ]; then
        mv "$target" "$stage/rejected.app"
      fi
      if [ ! -e "$target" ] && [ ! -L "$target" ]; then
        mv "$stage/previous.app" "$target" || return 1
      fi
    fi
  fi
  rm -rf "$stage/next.app" "$stage/rejected.app"
  rm -f "$image" "$stage/attach.plist" "$stage/info.plist"
  rmdir "$mount" "$stage"
}
# ditto preserves resource forks, extended attributes and quarantine.
ditto --rsrc --extattr --qtn "$file" "$image"
verify "$image"
mkdir "$mount"
hdiutil attach -readonly -nobrowse -mountpoint "$mount" -plist "$image" > "$stage/attach.plist"
i=0
while [ "$i" -lt 32 ]; do
  key="system-entities.$i"
  if [ "$(read_key "$key.mount-point" "$stage/attach.plist" 2>/dev/null)" = "$mount" ]; then
    device=$(read_key "$key.dev-entry" "$stage/attach.plist")
    break
  fi
  i=$((i + 1))
done
printf '%s\n' "$device" | grep -Eq '^/dev/disk[0-9]+(s[0-9]+)*$'
same_mount || exit 1
[ "$(read_key WritableVolume "$stage/info.plist")" = false ]
source="$mount/OpenBear Desktop.app"
verified_bundle "$source"
ditto --rsrc --extattr --qtn "$source" "$stage/next.app"
verified_bundle "$stage/next.app"
same_mount || exit 1
hdiutil detach "$device"
device=''
replacement=$(identity "$stage/next.app")
bundle "$target"
codesign --verify --deep --strict "$target"
[ "$(digest "$core")" = "$previous  -" ]
unchanged
mv "$target" "$stage/previous.app"
[ ! -e "$target" ] && [ ! -L "$target" ] || exit 1
mv "$stage/next.app" "$target"
[ "$(identity "$target")" = "$replacement" ]
verified_bundle "$target"
if [ "$restart" = yes ]; then
  open "$target"
  restart=no
fi
`;

async function identify() {
  check(process.arch === 'arm64');
  const exe = process.execPath;
  const target = path.dirname(path.dirname(path.dirname(exe)));
  check(target.endsWith('.app') && exe === path.join(target, 'Contents/MacOS/OpenBear Desktop') &&
    !target.startsWith('/Volumes/') && !target.includes('/AppTranslocation/') && physical(exe).isFile());
  const st = writable(target, true);
  await probe(identity + `
    for tool in hdiutil diskutil ditto shasum open mktemp; do command -v "$tool" >/dev/null; done
    bundle "$1"
    codesign --verify --deep --strict "$1"
  `, target);
  return {suffix: 'mac-arm64.dmg', target, st, program: replace, args: [path.dirname(target)]};
}
module.exports = platform('darwin', identify);
