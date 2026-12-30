'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {check, physical, writable, probe, platform} = require('./install-posix.cjs');
const installed = '/opt/OpenBear Desktop/openbear-desktop';

const appImage = String.raw`
image() {
  # Little-endian ELF64, type-2 AppImage and the current ELF machine.
  [ "$(od -An -tx1 -N11 "$1" | tr -d '[:space:]')" = 7f454c4602010100414902 ]
  [ "$(od -An -tx1 -j18 -N2 "$1" | tr -d '[:space:]')" = "$2" ]
}
`;
const replace = appImage + String.raw`
verify "$file"
stage=$(mktemp -d "$1/.obd.XXXXXXXX")
replacement=''
cleanup() {
  # Only undo this transaction, never a newer installation at the same path.
  if [ "$ok" = false ] && [ -n "$replacement" ] && [ ! -L "$target" ] &&
      [ "$(identity "$target")" = "$replacement" ] && [ -f "$stage/previous" ]; then
    mv -fT "$stage/previous" "$target" || return 1
  fi
  rm -f "$stage/next" "$stage/previous"
  rmdir "$stage"
}
cat "$file" > "$stage/next"
verify "$stage/next"
image "$stage/next" "$3"
chmod "$2" "$stage/next"
unchanged
[ "$(size "$target")" = "$4" ]
image "$target" "$3"
ln "$target" "$stage/previous" || cp -p "$target" "$stage/previous"
replacement=$(identity "$stage/next")
unchanged
mv -fT "$stage/next" "$target"
[ "$(identity "$target")" = "$replacement" ]
[ -x "$target" ]
verify "$target"
`;
async function image(arm) {
  const {APPDIR: mount, APPIMAGE: target} = process.env;
  // An inherited APPIMAGE alone does not identify the running executable.
  check(mount && target && path.basename(mount).startsWith('.mount_') && physical(mount).isDirectory() &&
    fs.statfsSync(mount).type === 0x65735546 && process.execPath === path.join(mount, 'openbear-desktop') &&
    physical(process.execPath).isFile());
  const st = writable(target), machine = arm ? 'b700' : '3e00';
  await probe(appImage + `
    for tool in sha256sum mktemp mv chmod cat ln cp rm rmdir; do command -v "$tool" >/dev/null; done
    image "$1" "$2"
  `, target, machine);
  return {suffix: arm ? 'linux-arm64.AppImage' : 'linux-x86_64.AppImage', target, st, program: replace,
    args: [path.dirname(target), (st.mode & 0o777n).toString(8), machine, String(st.size)]};
}

// Check the owner of the *running path*, not which package tools happen to exist.
const debFormat = '${Status} ${Architecture}', debVersion = '${Version}';
const ownership = String.raw`
exe='${installed}'
owns() {
  case "$1" in
    deb) [ "$(dpkg-query -S "$exe")" = "openbear-desktop: $exe" ] &&
         [ "$(dpkg-query -W '-f=${debFormat}' openbear-desktop)" = "install ok installed $2" ] ;;
    rpm) [ "$(rpm -qf --qf '%{NAME} %{ARCH}' "$exe")" = "openbear-desktop $2" ] ;;
    *) return 1 ;;
  esac
}
`;
const query = ownership + String.raw`
for tool in pkexec sha256sum mktemp head sed; do command -v "$tool" >/dev/null; done
kind=''
if owns deb "$1"; then
  for tool in apt-get dpkg dpkg-deb; do command -v "$tool" >/dev/null; done
  kind=deb
fi
if owns rpm "$2"; then
  [ -z "$kind" ]
  kind=rpm
fi
[ -n "$kind" ]
printf '%s' "$kind"
`;

// This fixed, short-lived pkexec program receives only signed metadata and a
// bounded byte stream. Root never opens a caller-selected package pathname,
// runs code from userData, or launches the desktop. Keep OS policy checks on.
const transaction = String.raw`
set -efu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
LC_ALL=C
export PATH LC_ALL
umask 077
[ "$(id -u)" = 0 ]
kind=$1 arch=$2 version=$3 bytes=$4 sha=$5 previous=$6
${ownership}
owns "$kind" "$arch" || exit 1
# System authorization can outlive the old installation.
[ "$(sha256sum < '${path.join(path.dirname(installed), 'resources/factory/core.asar')}')" = "$previous  -" ]
d=$(mktemp -d /var/tmp/obd-install.XXXXXXXX)
package="$d/openbear-desktop.$kind"
trap 'rm -f "$package" "$d/empty.list"; rmdir "$d"' 0
trap 'exit 1' HUP INT TERM
head -c "$((bytes + 1))" > "$package"
exec < /dev/null
[ "$(stat -c '%s' "$package")" = "$bytes" ]
[ "$(sha256sum < "$package")" = "$sha  -" ]
umask 022
if [ "$kind" = deb ]; then
  [ "$(dpkg-deb -f "$package" Package)" = openbear-desktop ]
  [ "$(dpkg-deb -f "$package" Architecture)" = "$arch" ]
  [ "$(dpkg-deb -f "$package" Version)" = "$version" ]
  current() { dpkg-query -W '-f=${debVersion}' openbear-desktop; }
  dpkg --compare-versions "$(current)" lt "$version"
  # --no-download also blocks APT's local file acquisition on Debian 13.
  : > "$d/empty.list"
  apt-get -o Dir::Etc::SourceList="$d/empty.list" -o Dir::Etc::SourceParts="$d" --no-remove --only-upgrade --no-install-recommends -y install "$package"
else
  [ "$(rpm -qp --qf '%{NAME} %{ARCH} %{VERSION}' "$package")" = "openbear-desktop $arch $version" ]
  current() { rpm -qf --qf '%{VERSION}' "$exe"; }
  rpm --freshen "$package"
fi
owns "$kind" "$arch" || exit 1
[ "$(current)" = "$version" ]
`;
const upgrade = String.raw`
verify "$file"
# electron-builder/FPM version mapping, including the project's beta ordering.
pkg_version=$(printf '%s' "$version" | sed 's/-beta\./~pre.beta./;s/-/~/')
[ "$(digest "$4")" = "$previous  -" ]
pkexec --disable-internal-agent /bin/sh -c "$3" obd-package "$1" "$2" "$pkg_version" "$bytes" "$sha" "$previous" < "$file"
[ "$(digest "$4")" = "$factory  -" ]
`;
async function identify() {
  const arm = process.arch === 'arm64';
  check(arm || process.arch === 'x64');
  if (process.env.APPIMAGE || process.env.APPDIR) return image(arm);
  check(process.execPath === installed);
  const parent = path.dirname(installed), folder = physical(parent), st = physical(installed);
  check(folder.uid === 0n && !(folder.mode & 0o022n) && st.uid === 0n && st.isFile() && !(st.mode & 0o6022n));
  const deb = arm ? 'arm64' : 'amd64', rpm = arm ? 'aarch64' : 'x86_64';
  const kind = await probe(query, deb, rpm);
  check(kind === 'deb' || kind === 'rpm');
  const arch = kind === 'deb' ? deb : rpm;
  return {suffix: `linux-${arch}.${kind}`, target: installed, st, program: upgrade,
    args: [kind, arch, transaction, path.join(parent, 'resources/factory/core.asar')]};
}
module.exports = platform('linux', identify);
