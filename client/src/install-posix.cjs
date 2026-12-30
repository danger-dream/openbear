'use strict';
// The core lives in an ASAR (and possibly on a transient AppImage mount).
// Carry a fixed program in argv, not an executable/script in writable storage.
const fs = require('node:fs');
const path = require('node:path');
const {execFile, spawn} = require('node:child_process');

function check(ok) {
  if (!ok) throw Error('无法安全替换当前安装，请手动更新客户端。');
}
function physical(file) {
  check(path.isAbsolute(file) && !/[\x00-\x1f\x7f]/.test(file) && fs.realpathSync(file) === file);
  return fs.lstatSync(file, {bigint: true});
}
function stamp(st) { return `${st.dev}:${st.ino}`; }
function writable(target, bundle = false) {
  const st = physical(target), parent = path.dirname(target), folder = physical(parent);
  const uid = BigInt(process.getuid());
  check(st.uid === uid && !(st.mode & 0o6022n) && (bundle ? st.isDirectory() : st.isFile() && st.nlink === 1n));
  // Finder also installs user-owned bundles in the admin-writable /Applications.
  const applications = bundle && parent === '/Applications' && folder.uid === 0n && folder.gid === 80n;
  check(folder.dev === st.dev && (applications ? !(folder.mode & 2n) : folder.uid === uid && !(folder.mode & 0o022n)));
  fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK);
  fs.accessSync(target, fs.constants.R_OK | fs.constants.X_OK);
  return st;
}
function options() {
  // Don't inherit AppRun's PATH, loader settings, shell startup files or Electron switches.
  const env = {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C'};
  for (const key of ['HOME', 'USER', 'LOGNAME', 'LANG', 'LANGUAGE', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY',
    'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return {cwd: '/', env};
}
function probe(program, ...args) {
  const preflight = 'set -efu\nfor tool in id uname ps stat sleep; do command -v "$tool" >/dev/null; done\n';
  return new Promise((resolve, reject) => execFile('/bin/sh', ['-c', preflight + program, 'obd-detect', ...args],
    {...options(), timeout: 30000, maxBuffer: 8192}, (error, stdout) => {
      if (error) reject(Error('无法确认当前客户端的安装来源。'));
      else resolve(stdout.trim());
    }));
}

const handoff = String.raw`
set -efu
previous_umask=$(umask)
umask 077
pid=$1 file=$2 sourceID=$3 dir=$4 dirID=$5 result=$6 bytes=$7 sha=$8 factory=$9
shift 9
target=$1 original=$2 restart=$3 version=$4 uid=$5 previous=$6
shift 6
[ "$(id -u)" = "$uid" ]
# Include ourselves so a missing/broken process table can never mean 'exited'.
# No signal, even when the original PID has already been recycled.
wait_for_exit() {
  remaining=90
  while [ "$remaining" -gt 0 ]; do
    rows=$(ps -p "$pid,$$" -o pid=)
    set -- $rows
    if [ "$#" = 1 ] && [ "$1" = "$$" ]; then return; fi
    sleep 1
    remaining=$((remaining - 1))
  done
  exit 1
}
case $(uname -s) in
  Darwin)
    identity() { stat -f '%d:%i' "$1"; }
    size() { stat -f '%z' "$1"; }
    digest() { shasum -a 256 < "$1"; } ;;
  Linux)
    identity() { stat -c '%d:%i' "$1"; }
    size() { stat -c '%s' "$1"; }
    digest() { sha256sum < "$1"; } ;;
  *) exit 1 ;;
esac
verify() {
  [ -f "$1" ] && [ ! -L "$1" ] || exit 1
  [ "$(size "$1")" = "$bytes" ]
  [ "$(digest "$1")" = "$sha  -" ]
}
unchanged() {
  [ ! -L "$target" ]
  [ "$(identity "$target")" = "$original" ]
}
ok=false
cleanup() { :; }
finish() {
  trap - 0 HUP INT TERM
  set +e
  cleanup
  if [ ! -L "$dir" ] && [ "$(identity "$dir")" = "$dirID" ] && [ ! -L "$result" ] && [ ! -e "$result" ]; then
    (set -C; printf '{"ok":%s}\n' "$ok" > "$result")
  fi
}
trap finish 0
trap 'exit 1' HUP INT TERM
[ ! -L "$dir" ] && [ "$(identity "$dir")" = "$dirID" ] || exit 1
wait_for_exit
[ "$(identity "$file")" = "$sourceID" ]
unchanged
`;
const complete = String.raw`
ok=true
finish
if [ "$restart" = yes ]; then
  umask "$previous_umask"
  unset LC_ALL
  exec "$target"
fi
`;

function platform(os, identify) {
  let original;
  async function inspect() {
    check(process.platform === os && process.getuid() > 0 && process.getuid() === process.geteuid());
    const info = await identify();
    // Refuse a stale offer after an out-of-band replacement, including an
    // AppImage at the same path while the old image remains mounted.
    const identity = `${info.target}:${stamp(info.st)}:${info.st.ctimeNs}`;
    if (!original) original = identity;
    check(original === identity);
    return info;
  }
  async function detect() {
    try { return (await inspect()).suffix; } catch { return ''; }
  }
  async function prepare(plan) {
    const {file, dir, resultPath, bytes, version, sha256, coreSha256, previousFactory, pid, exe, relaunch, suffix} = plan;
    const {target, st, suffix: detected, program, args} = await inspect();
    check(pid === process.pid && exe === process.execPath && detected === suffix && typeof relaunch === 'boolean');
    check(Number.isSafeInteger(bytes) && bytes >= 1 << 20 && bytes <= 512 << 20 &&
      [sha256, coreSha256, previousFactory].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) &&
      typeof version === 'string' && version.length <= 64 && /^\d+\.\d+\.\d+(?:-(?:dev|beta|rc)\.[1-9]\d*)?$/.test(version));
    const folder = physical(dir), source = physical(file), uid = BigInt(process.getuid());
    check(folder.isDirectory() && folder.uid === uid && !(folder.mode & 0o077n) &&
      source.isFile() && source.uid === uid && source.nlink === 1n && !(source.mode & 0o022n) && source.size === BigInt(bytes));
    check(path.dirname(resultPath) === dir && path.resolve(resultPath) === resultPath && !fs.lstatSync(resultPath, {throwIfNoEntry: false}));
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    fs.accessSync(file, fs.constants.R_OK);
    const command = ['-c', handoff + program + complete, 'obd-update', String(pid), file, stamp(source), dir,
      stamp(folder), resultPath, String(bytes), sha256, coreSha256, target, stamp(st), relaunch ? 'yes' : 'no', version, String(uid), previousFactory, ...args];
    const opts = {...options(), detached: true, stdio: 'ignore'};
    let launched = false;
    return function launch() {
      if (launched) return;
      launched = true;
      const child = spawn('/bin/sh', command, opts);
      // Reject a synchronous spawn failure before reporting the handoff.
      child.once('error', () => {});
      check(child.pid > 0);
      child.unref();
      return child.pid;
    };
  }
  return {detect, prepare};
}
module.exports = {check, physical, writable, probe, platform};
