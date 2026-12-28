import json
import time
from types import SimpleNamespace

import pytest

from scripts import check, check_client


ARGS = SimpleNamespace(full=False, base='HEAD')
SURFACE = 'client/test/surface.cjs'
CORE = 'client/test/core.cjs'
WEB = 'web/src/desktop.test.mjs'
RULE = 'web/desktop/rules/windows.json'


@pytest.fixture
def desktop(tmp_path, monkeypatch):
    root = tmp_path / 'repo'
    files = {
        'client/package.json': '{"version":"1.0.0-dev.1","scripts":{"test":"node test/core.cjs"}}',
        'client/package-lock.json': '{"version":"1","packages":{"":{"version":"1"},"node_modules/x":{"version":"2"}}}',
        CORE: "require('../runtime/store.cjs')",
        'client/runtime/store.cjs': "require('./verify.cjs')",
        'client/runtime/verify.cjs': '',
        'client/test/installer.cjs': "require('../runtime/verify.cjs'); require.resolve('../src/updates.cjs')",
        'client/test/updates.cjs': "require.resolve('../src/updates.cjs')",
        'client/src/updates.cjs': "require('./installer.cjs'); require('./install-win.cjs')",
        'client/src/installer.cjs': '',
        'client/test/install-win.cjs': "require.resolve('../src/install-win.cjs')",
        'client/src/install-win.cjs': '',
        'client/test/install-posix.cjs': "read('../src/install-' + platform + '.cjs')",
        'client/src/install-linux.cjs': '',
        'client/test/obd-pair.cjs': "require('../pair/index.cjs'); read('../pair/install.sh')",
        'client/pair/index.cjs': '',
        'client/pair/install.sh': '',
        'client/test/contracts.cjs': "import('../../web/src/desktopActivity.js')",
        'web/src/desktopActivity.js': '',
        SURFACE: "require('../../web/desktopFiles.cjs'); require('../src/surface.cjs')",
        'client/test/desktop-size.cjs': "require('../src/frame.cjs')",
        'client/src/frame.cjs': "const surface=require('./surface.cjs'); surface.rules('windows')",
        'client/src/surface.cjs': "require('../../web/desktopFiles.cjs')",
        'web/desktopFiles.cjs': '',
        RULE: '{}',
        'web/desktop/ui/notice.html': '',
        WEB: "read('../desktop/rules/windows.json'); read('../../client/src/surface.cjs')",
        'web/src/other.test.mjs': "import './other.js'",
        'web/src/other.js': '',
        'client/test/smoke.cjs': "require('electron'); require('../src/frame.cjs')",
        'client/test/extra.cjs': 'throw Error("unreviewed")',
    }
    for rel, text in files.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(text)
    monkeypatch.setattr(check, 'ROOT', root)
    monkeypatch.setattr(check, 'WEB', root / 'web')
    monkeypatch.setattr(check, 'STATE', root / '.check')
    check.STATE.mkdir()
    (check.STATE / 'testmondata').touch()
    return {f: check.digest(f) for f in files}


def plan_for(files, change, passed=None):
    state = {'snapshot': {**files, change: 'before'}, 'web_passed': passed or {}}
    graph = check.WebGraph(list(files), files)
    return check.make_plan(ARGS, state, files, graph, check.PyIndex()), graph


@pytest.mark.parametrize('change, expected, web', [
    ('client/runtime/store.cjs', {'core'}, False),
    ('client/runtime/verify.cjs', {'core', 'installer'}, False),
    ('client/src/updates.cjs', {'updates', 'installer'}, False),
    ('client/src/installer.cjs', {'installer'}, False),
    ('client/src/install-win.cjs', {'install-win'}, False),
    ('client/src/install-linux.cjs', {'install-posix'}, False),
    ('client/pair/index.cjs', {'obd-pair'}, False),
    ('client/pair/install.sh', {'obd-pair'}, False),
    ('web/src/desktopActivity.js', {'contracts'}, False),
    ('web/desktop/ui/notice.html', {'surface'}, False),
    ('web/desktop/ui/deleted.js', {'surface'}, False),
    ('web/desktopFiles.cjs', {'surface', 'desktop-size'}, False),
    ('client/src/surface.cjs', {'surface', 'desktop-size'}, True),
    (RULE, {'surface', 'desktop-size'}, True),
    (SURFACE, {'surface'}, False),
])
def test_select_only_reached_contracts(desktop, change, expected, web):
    plan, _ = plan_for(desktop, change)
    assert set(plan.client) == {f'client/test/{name}.cjs' for name in expected}
    assert set(plan.web) == ({WEB} if web else set())
    assert not (plan.python or plan.extra or plan.go or plan.uncovered or plan.manual or plan.empty())


def test_web_and_desktop_must_both_pass_before_settling(desktop):
    plan, graph = plan_for(desktop, RULE)
    passed = {t: [graph.fingerprint(t)] for t in (WEB, 'client/test/desktop-size.cjs')}
    assert not check.settle(plan, graph, {}, passed)
    retry, _ = plan_for(desktop, RULE, passed)
    assert list(retry.client) == [SURFACE] and not retry.web
    passed[SURFACE] = [graph.fingerprint(SURFACE)]
    assert check.settle(plan, graph, {}, passed) == {RULE}
    assert plan_for(desktop, RULE, passed)[0].empty()
    assert list(plan_for({**desktop, SURFACE: 'new'}, RULE, passed)[0].client) == [SURFACE]
    assert list(plan_for(desktop, 'web/src/other.js')[0].web) == ['web/src/other.test.mjs']


def test_list_and_old_snapshot_ignore_artifacts_version_and_npm_order(desktop, monkeypatch, capsys):
    root = check.ROOT
    git = check.git
    monkeypatch.setattr(check, 'git', lambda *args: git(*args, cwd=root))
    check.git('init', '-q')
    check.git('add', 'client', 'web')
    check.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'baseline')
    for rel in ('node_modules/x/x.js', '.generated/ui.js', 'bin/a.cjs', 'dist/out.js', 'README.md', 'extension/README.md'):
        file = root / 'client' / rel
        file.parent.mkdir(parents=True, exist_ok=True)
        file.touch()
    for rel in check_client.MANIFESTS:
        doc = json.loads((root / rel).read_text())
        doc['version'] = '1.0.0-dev.2'
        if 'packages' in doc:
            doc['packages']['']['version'] = doc['version']
        else:
            doc['scripts']['test'] = 'node test/surface.cjs && node test/core.cjs'
        (root / rel).write_text(json.dumps(doc))
        assert check.digest(rel) == desktop[rel]
    assert set(check.tracked()) == set(desktop) and check.changed_since('HEAD') == set()
    lock = 'client/package-lock.json'
    assert check._digest(lock, (root / lock).read_bytes().replace(b'"2"', b'"3"')) != desktop[lock]
    (root / CORE).write_text('new contract')
    (root / 'client/test/smoke.cjs').write_text('GUI only')
    check.save_state({'snapshot': {f: h for f, h in desktop.items() if f.startswith('web/')}})
    monkeypatch.setattr(check.signal, 'signal', lambda *_: None)
    monkeypatch.setattr(check, 'run', lambda *a: pytest.fail('list executed tests'))
    assert check.main(['--list']) == 0
    text = capsys.readouterr().out
    assert f'客户端 Node {CORE}' in text and 'Electron 图形' in text
    assert '客户端 Node client/test/smoke.cjs' not in text and 'client/test/installer.cjs' not in text
    assert 'Python' not in text and '没有测试覆盖到' not in text


def test_plain_node_exit_status_timeout_and_individual_retry(desktop, monkeypatch):
    deadline = time.monotonic() + 60
    calls, codes = [], iter([0, 1, None, 0])

    def run(cmd, cwd, env, log, stop):
        assert cwd == check.ROOT / 'client' and stop == deadline
        calls.append(cmd)
        log.write_text('fixture assertion')
        return next(codes)

    monkeypatch.setattr(check, 'run', run)
    tests = [CORE, SURFACE, 'client/test/install-win.cjs']
    lane = check.run_client(tests, check.STATE, deadline)
    assert lane.passed == 1 and lane.units == {CORE, SURFACE}
    assert not lane.complete and lane.left == 1 and lane.failed_units == {SURFACE}
    assert lane.failures[0].detail == 'fixture assertion'
    assert check.rerun_alone([lane], check.STATE, deadline) == ''
    assert lane.alone == {SURFACE} and lane.failures[0].verdict == 'flaky'
    for test in ('client/test/smoke.cjs', 'client/test/extra.cjs'):
        assert plan_for(desktop, test)[0].empty()
        assert check.run_client([test], check.STATE, deadline).error
    assert calls == [['node', t.removeprefix('client/')] for t in [*tests, SURFACE]]
    plan = check.Plan(first=False, changed=set(), full=True, client=dict.fromkeys(tests, '--full'))
    state = {}
    round_, _ = check.resume_full(plan, state, desktop)
    check.keep_round(state, round_, {'client': lane})
    _, carried = check.resume_full(plan, state, desktop)
    assert list(plan.client) == [tests[-1]] and plan.client_full_done == 2
    assert carried['client'].failures[0].verdict == 'flaky'
