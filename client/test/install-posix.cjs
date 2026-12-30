// Run the actual handoff programs in a temporary tree with a closed tool PATH.
// No real mount, package command, privilege change, app launch or PID signalling.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const cp = require('node:child_process');
const {createHash} = require('node:crypto');
const digest = data => createHash('sha256').update(data).digest('hex');
const version = '2.0.0-beta.2', pkgVersion = '2.0.0~pre.beta.2';
const old = 'previous factory', next = 'new factory';
const regular = (file, data, mode = 0o600) => fs.writeFileSync(file, data, {mode});
const mkdir = file => fs.mkdirSync(file, {mode: 0o700, recursive: true});
const read = file => fs.readFileSync(file, 'utf8');

// All commands outside this allow-list are unavailable (including the system's
// real pkexec, codesign, package managers, open, ps and hdiutil).
function tools(root) {
  const bin = root + '/bin'; mkdir(bin);
  for (const name of ['cat','chmod','cp','grep','head','mkdir','mktemp','ln','od','rm','rmdir','sed','sha256sum','tr']) {
    fs.symlinkSync('/usr/bin/' + name, bin + '/' + name);
  }
  const tool = (name, body) => regular(bin + '/' + name, '#!/bin/sh\nset -efu\n' + body, 0o700);
  tool('mv', `
    /usr/bin/mv "$@"
    if [ "$KIND" = image ] && [ "$1" = -fT ] && [ "$3" = "$TARGET" ]; then
      case "$2" in
        */next)
          if [ "$BAD" = corrupt-after-move ]; then echo broken > "$TARGET"; fi
          if [ "$BAD" = newer ]; then
            echo newer > "$ROOT/other"
            chmod 700 "$ROOT/other"
            /usr/bin/mv -fT "$ROOT/other" "$TARGET"
          fi ;;
      esac
    fi`);
  tool('id', 'echo "$AS_ROOT"');
  tool('uname', 'echo "$OS"');
  tool('ps', `
    [ "$1" = -p ] && [ "$2" = "$PARENT,$PPID" ] || exit 1
    if [ "$BAD" = wait-error ]; then exit 1; fi
    echo "$PPID"
    if [ -f "$ROOT/running" ]; then echo "$PARENT"; : > "$ROOT/waiting"; fi`);
  tool('sleep', '/bin/sleep 0.01');
  tool('stat', `
    if [ "$2" = %z ]; then exec /usr/bin/stat -c %s "$3"; fi
    exec /usr/bin/stat -c "$2" "$3"`);
  tool('shasum', '[ "$1 $2" = "-a 256" ]; sha256sum');
  tool('pkexec', `
    [ "$1 $2 $3" = '--disable-internal-agent /bin/sh -c' ]
    [ "$5 $6 $7 $8" = "obd-package $KIND $ARCH $PV" ]
    [ "$#" = 11 ]
    : > "$ROOT/consent"
    if [ "$BAD" = newer ]; then printf 'newer factory' > "$CORE"; fi
    if [ "$BAD" = denied ]; then exit 126; fi
    if [ "$BAD" = race ]; then exec < "$ROOT/corrupt"; fi
    shift
    AS_ROOT=0 exec "$@"`);
  const owner = `
    if [ "$KIND" != "$name" ] && [ "$BAD" != ambiguous ]; then exit 1; fi
    if [ "$BAD" = unowned ]; then exit 1; fi`;
  tool('dpkg-query', `
    name=deb; ${owner}
    case "$1:$2" in
      "-S:$EXE") echo "openbear-desktop: $EXE" ;;
      -W:*Status*) echo "install ok installed $DEB" ;;
      -W:*Version*) if [ -f "$ROOT/installed" ]; then echo "$PV"; else echo 1.0.0; fi ;;
      *) exit 1 ;;
    esac`);
  const checkCopy = `
    case "$package" in "$ROOT"/obd-install.*/openbear-desktop."$KIND") ;; *) exit 1 ;; esac
    [ "$AS_ROOT" = 0 ]
    [ "$(sha256sum < "$package")" = "$HASH  -" ]`;
  tool('dpkg-deb', `
    : > "$ROOT/queried"
    package=$2; ${checkCopy}
    case "$3" in
      Package) if [ "$BAD" = metadata ]; then echo other; else echo openbear-desktop; fi ;;
      Architecture) echo "$DEB" ;;
      Version) echo "$PV" ;;
      *) exit 1 ;;
    esac`);
  tool('dpkg', '[ "$*" = "--compare-versions 1.0.0 lt $PV" ]');
  const commit = `
    ${checkCopy}
    printf 'new factory' > "$CORE"
    : > "$ROOT/installed"`;
  tool('apt-get', `
    package=\${10}; d=\${package%/*}
    [ "$1 $2 $3 $4" = "-o Dir::Etc::SourceList=$d/empty.list -o Dir::Etc::SourceParts=$d" ]
    [ -f "$d/empty.list" ] && [ ! -s "$d/empty.list" ]
    [ "$5 $6 $7 $8 $9" = '--no-remove --only-upgrade --no-install-recommends -y install' ]
    ${commit}`);
  tool('rpm', `
    name=rpm; ${owner}
    case "$1" in
      -qf) [ "$4" = "$EXE" ]
           if [ "$3" = '%{VERSION}' ]; then [ -f "$ROOT/installed" ]; echo "$PV"; else echo "openbear-desktop $RPM"; fi ;;
      -qp) package=$4; ${checkCopy}
           if [ "$BAD" = metadata ]; then echo other; else echo "openbear-desktop $RPM $PV"; fi ;;
      --freshen) package=$2; ${commit} ;;
      *) exit 1 ;;
    esac`);
  tool('plutil', `
    [ "$1 $3 $4 $5" = '-extract raw -o -' ]
    case "$2" in
      CFBundleExecutable) echo 'OpenBear Desktop' ;;
      CFBundleIdentifier) if [ "$BAD" = bundle ]; then echo other; else echo de.openbear.desktop; fi ;;
      CFBundlePackageType) echo APPL ;;
      CFBundleShortVersionString) echo "$VERSION" ;;
      system-entities.1.mount-point|MountPoint) cat "$ROOT/mounted" ;;
      system-entities.1.dev-entry) echo /dev/disk67s1 ;;
      DeviceNode) if [ "$BAD" = volume ]; then echo /dev/disk9; else echo /dev/disk67s1; fi ;;
      WritableVolume) if [ "$BAD" = writable ]; then echo true; else echo false; fi ;;
      *) exit 1 ;;
    esac`);
  tool('codesign', `
    case "$1" in
      --display) [ "$2" = --verbose=4 ]
        echo 'Identifier=de.openbear.desktop' >&2
        if [ "$BAD" = signed ] && [ "$3" != "$TARGET" ]; then echo 'Authority=Other' >&2
        else echo 'Signature=adhoc' >&2; echo 'TeamIdentifier=not set' >&2; fi ;;
      --verify) [ "$2 $3" = '--deep --strict' ]
        if [ "$BAD" = invalid ] && [ "$4" != "$TARGET" ]; then exit 1; fi ;;
      *) exit 1 ;;
    esac`);
  tool('hdiutil', `
    case "$1" in
      attach) [ "$2 $3 $4 $6" = '-readonly -nobrowse -mountpoint -plist' ]
        [ "$(sha256sum < "$7")" = "$HASH  -" ]
        echo "$5" > "$ROOT/mounted"
        cp -a "$ROOT/image.app" "$5/OpenBear Desktop.app" ;;
      detach) [ "$2" = /dev/disk67s1 ]
        mv "$(cat "$ROOT/mounted")/OpenBear Desktop.app" "$ROOT/unmounted.app" ;;
      *) exit 1 ;;
    esac`);
  tool('diskutil', '[ "$1 $2 $3" = "info -plist $(cat "$ROOT/mounted")" ]');
  tool('ditto', `
    [ "$1 $2 $3" = '--rsrc --extattr --qtn' ]
    cp -a "$4" "$5"
    if [ "$BAD" = staged ] && [ -d "$5" ]; then echo corrupt > "$5/Contents/Resources/factory/core.asar"; fi`);
  tool('open', `
    [ "$#" = 1 ] && [ "$1" = "$TARGET" ] && [ "$AS_ROOT" != 0 ] || exit 1
    : > "$ROOT/reopened"
    [ "$BAD" != rollback ]`);
}

function fixture(kind, arch = 'x64', bad = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'obd-posix-'));
  tools(root);
  const dir = root + "/download ' $d; [1]", file = dir + '/payload', resultPath = dir + '/result.json';
  mkdir(dir);
  const osName = kind === 'mac' ? 'darwin' : 'linux';
  const deb = arch === 'arm64' ? 'arm64' : 'amd64', rpm = arch === 'arm64' ? 'aarch64' : 'x86_64';
  const suffix = {rpm:`linux-${rpm}.rpm`, deb:`linux-${deb}.deb`, image:`linux-${arch === 'arm64' ? arch : rpm}.AppImage`, mac:'mac-arm64.dmg'}[kind];
  const bytes = Buffer.alloc(1 << 20, 65);
  const fake = {platform: osName, arch, getuid: () => 501, geteuid: () => 501, pid: process.pid,
    env: {PATH: '/untrusted', NODE_OPTIONS: 'invalid', ELECTRON_RUN_AS_NODE: '1', LD_LIBRARY_PATH: '/bad'}};
  let target, core;
  if (kind === 'mac') {
    function bundle(folder, data) {
      const contents = folder + '/Contents';
      mkdir(contents + '/Resources/factory'); mkdir(contents + '/MacOS');
      regular(contents + '/Info.plist', 'plist');
      regular(contents + '/MacOS/OpenBear Desktop', Buffer.from('cffaedfe0c000001','hex'), 0o700);
      regular(contents + '/Resources/app.asar', 'base');
      regular(contents + '/Resources/factory/core.asar', data);
    }
    target = root + '/Renamed App.app';
    bundle(target, old); bundle(root + '/image.app', next);
    fake.execPath = target + '/Contents/MacOS/OpenBear Desktop';
    core = target + '/Contents/Resources/factory/core.asar';
  } else if (kind === 'image') {
    target = root + "/OBd ' $user.AppImage";
    const mount = root + '/.mount_OBd123'; mkdir(mount);
    fake.env.APPIMAGE = target; fake.env.APPDIR = mount;
    fake.execPath = mount + '/openbear-desktop';
    regular(fake.execPath, 'test');
    Buffer.from('7f454c460201010041490200000000000200','hex').copy(bytes);
    bytes.writeUInt16LE(arch === 'arm64' ? 183 : 62, 18);
    regular(target, bytes.subarray(0, 64), 0o700);
  } else {
    const folder = root + '/opt/OpenBear Desktop';
    target = fake.execPath = folder + '/openbear-desktop';
    core = folder + '/resources/factory/core.asar'; mkdir(path.dirname(core));
    regular(core, old);
    regular(target, '#!/bin/sh\n[ "$#" = 0 ] && [ "$AS_ROOT" != 0 ] && : > "$ROOT/reopened"\n', 0o700);
  }
  const corrupt = Buffer.from(bytes); corrupt[corrupt.length - 1] ^= 1;
  regular(file, bytes); regular(root + '/corrupt', corrupt);
  const plan = {suffix, bytes: bytes.length, sha256: digest(bytes), coreSha256: digest(next), previousFactory: digest(old), dir, file, resultPath,
    version, exe: fake.execPath, pid: fake.pid, relaunch: kind !== 'image'};
  const env = {ROOT: root, HOME: root, OS: kind === 'mac' ? 'Darwin' : 'Linux', AS_ROOT: '501', KIND: kind, TARGET: target,
    VERSION: version, PV: pkgVersion, BAD: bad, ARCH: kind === 'rpm' ? rpm : deb, DEB: deb, RPM: rpm, EXE: fake.execPath,
    CORE: core, PARENT: String(fake.pid), HASH: plan.sha256, PATH: root + '/bin'};
  const fakeFS = {...fs, statfsSync: () => ({type: bad === 'extract' ? 0 : 0x65735546}),
    lstatSync(f, opts) {
      const st = fs.lstatSync(f, opts);
      if (st && opts?.bigint) st.uid = f.startsWith(root + '/opt/') ? 0n : 501n;
      return st;
    }};
  const children = [];
  function intercept(cmd, args, options) {
    assert.equal(cmd, '/bin/sh'); assert.equal(options.cwd, '/');
    assert.equal(options.env.PATH, '/usr/bin:/bin:/usr/sbin:/sbin');
    for (const k of ['APPDIR','APPIMAGE','ELECTRON_RUN_AS_NODE','NODE_OPTIONS','LD_LIBRARY_PATH']) assert.equal(options.env[k], undefined);
    return args.map(arg => arg.replace('PATH=/usr/bin:/bin:/usr/sbin:/sbin', 'PATH="$ROOT/bin"').replace('/var/tmp/obd-install.', root + '/obd-install.'));
  }
  function execFile(cmd, args, opts, callback) {
    return cp.execFile(cmd, intercept(cmd,args,opts), {env, cwd: root}, callback);
  }
  function spawn(cmd, args, opts) {
    assert.equal(opts.detached, true); assert.equal(opts.stdio, 'ignore'); assert.ok(!opts.shell);
    if (bad === 'spawn-error') return {once() {}};
    const child = cp.spawn(cmd, intercept(cmd,args,opts), {env, cwd: root, stdio:['ignore','ignore','pipe']});
    let log = '';
    child.stderr.on('data', chunk => { log += chunk; });
    children.push(new Promise(resolve => child.once('close', code => resolve({code, log}))));
    // Keep the test runner (unlike the real caller) alive until close.
    return {pid: child.pid, once: child.once.bind(child), unref() {}};
  }
  function load(name) {
    const source = read(path.join(__dirname, '../src/install-' + name + '.cjs')).replace('/opt/OpenBear Desktop/',root + '/opt/OpenBear Desktop/');
    const module = {};
    vm.runInNewContext(source, {module, process: fake, require(id) {
      if (id === './install-posix.cjs') return load('posix');
      if (id === 'node:child_process') return {execFile, spawn};
      if (id === 'node:fs') return fakeFS;
      assert.equal(id, 'node:path'); return require(id);
    }}, {filename: name});
    return module.exports;
  }
  const api = load(kind === 'mac' ? 'mac' : 'linux');
  const exists = name => fs.existsSync(root + '/' + name);
  async function run(expected, wait = false) {
    assert.equal(await api.detect(), suffix, `wrong source for ${suffix}`);
    const launch = await api.prepare(plan);
    assert.equal(children.length, 0);
    if (wait) regular(root + '/running', '');
    assert.ok(launch() > 0); launch(); assert.equal(children.length, 1);
    if (wait) {
      for (let n = 0; n < 100 && !exists('waiting'); n++) await new Promise(r => setTimeout(r, 5));
      assert.ok(exists('waiting')); assert.ok(!fs.existsSync(resultPath));
      assert.equal(fs.statSync(target).size, 64);
      fs.copyFileSync(root + '/corrupt', file);
      fs.unlinkSync(root + '/running');
    }
    const {code, log} = await children[0];
    assert.equal(code === 0, expected, `${suffix} ${bad}: exit ${code} ${log}`);
    assert.deepEqual(JSON.parse(read(resultPath)), {ok:expected}, `${suffix}: ${log}`);
    if (kind === 'image') {
      assert.equal(fs.statSync(target).mode & 0o777, 0o700);
      assert.deepEqual(fs.readFileSync(target), expected ? bytes : bad === 'newer' ? Buffer.from('newer\n') : bytes.subarray(0,64));
    } else {
      assert.equal(read(core), expected ? next : bad === 'newer' ? 'newer factory' : old);
      assert.equal(exists('reopened'), plan.relaunch && (expected || bad === 'rollback'));
      if (kind !== 'mac') {
        assert.ok(exists('consent')); assert.equal(exists('installed'), expected);
        if (kind === 'deb') assert.equal(exists('queried'), !['race','denied','newer'].includes(bad), 'unverified bytes reached dpkg');
      } else if (bad !== 'volume') assert.ok(exists('unmounted.app'));
    }
    if (bad !== 'volume') assert.ok(!fs.readdirSync(root).some(s => /^\.?obd[-.]/.test(s)));
  }
  return {api, run, plan, fake, target, root, async close() {
    await Promise.all(children); fs.rmSync(root, {recursive:true,force:true});
  }};
}

async function test(kind, arch, bad, action = f => f.run(!bad)) {
  const f = fixture(kind, arch, bad);
  try { await action(f); } finally { await f.close(); }
}
// Optional real Mac fixture: run the caller's normal verified installer plan
// from a temporary copy's own executable (ELECTRON_RUN_AS_NODE=1). This
// adapter only adds restrictions; it never overrides process or signature checks.
function macCopyPlatform() {
  assert.equal(process.platform, 'darwin');
  const root = path.resolve(process.execPath, '../../../..');
  assert.match(root, /^\/private\/tmp\/obd-mac\.[A-Za-z0-9]{8}$/);
  assert.equal(process.execPath, path.join(root, 'OpenBear Desktop.app/Contents/MacOS/OpenBear Desktop'));
  assert.equal(fs.realpathSync(process.execPath), process.execPath);
  const st = fs.lstatSync(root);
  assert.ok(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077));
  const platform = require('../src/install-mac.cjs');
  return {detect: platform.detect, async prepare(plan) {
    assert.equal(plan.relaunch, false, 'Do not open a real profile');
    for (const name of [plan.dir, plan.file, path.dirname(plan.resultPath)]) {
      assert.ok(fs.realpathSync(name).startsWith(root + '/userData/'));
    }
    return platform.prepare(plan);
  }};
}
module.exports = {macCopyPlatform};

async function main() {
  assert.throws(macCopyPlatform);
  await test('image','x64','', f => f.run(false,true)); // same-size tampering after prepare
  for (const arch of ['x64','arm64']) {
    for (const kind of ['image','deb','rpm']) await test(kind,arch,'');
  }
  await test('mac','arm64','');
  await test('mac','arm64','', f => { f.plan.relaunch = false; return f.run(true); });
  for (const bad of ['volume','writable','signed','invalid','staged','rollback']) await test('mac','arm64',bad);
  await test('mac','arm64','stale', f => { f.plan.previousFactory = digest('different installation'); return f.run(false); });
  for (const bad of ['race','denied','metadata','newer']) await test('deb','x64',bad);
  for (const bad of ['corrupt-after-move','newer','wait-error']) await test('image','x64',bad);
  await test('image','x64','spawn-error', async f => assert.throws(await f.api.prepare(f.plan)));
  await test('image','x64','', async f => {
    assert.equal(await f.api.detect(), f.plan.suffix);
    fs.copyFileSync(f.target, f.target + '.other');
    fs.renameSync(f.target + '.other', f.target);
    await assert.rejects(f.api.prepare(f.plan), 'never install over a replacement made after detection');
  });
  await test('rpm','arm64','metadata');
  for (const [kind,arch,bad] of [['mac','x64',''],['mac','arm64','bundle'],['image','x64','extract'],
    ['deb','x64','unowned'],['rpm','arm64','ambiguous']]) {
    await test(kind,arch,bad, async f => assert.equal(await f.api.detect(), ''));
  }
  await test('image','x64','', async ({api, fake, target, plan, root}) => {
    for (const override of [{pid:1},{exe:'/other'},{suffix:'linux-amd64.deb'},{sha256:'x'},{previousFactory:''},
      {bytes:plan.bytes-1},{resultPath:root + '/outside'}]) await assert.rejects(api.prepare({...plan,...override}));
    const link = root + '/link'; fs.symlinkSync(target, link);
    fake.env.APPIMAGE = link; assert.equal(await api.detect(), '');
    fake.env.APPIMAGE = target; fake.execPath = '/other'; assert.equal(await api.detect(), '');
    fake.execPath = plan.exe; fake.getuid = () => 0; assert.equal(await api.detect(), '');
  });
  console.log('PASS: POSIX handoff, exit gate, original format, digest races, OS authorization and bundle rollback');
}
if (require.main === module) {
  if (process.platform === 'linux') main().catch(e => { console.error(e); process.exitCode = 1; });
  else console.log('Skip POSIX simulation: requires Linux coreutils.');
}
