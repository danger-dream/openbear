"""Studio API against a real isolated store. No task runner or OB credentials."""
from __future__ import annotations

import io
import json
import stat
import zipfile
from pathlib import Path

import pytest

from app.inner_apps.resources import binding_key
from app.inner_apps.store import Store
from app.inner_apps.studio import Studio


@pytest.fixture
def studio(tmp_path, monkeypatch):
    monkeypatch.setattr('app.inner_apps.studio.render', lambda *_: {'status': 'unavailable'})
    return Studio(tmp_path / 'apps', tmp_path / 'workspace', Store(tmp_path / 'apps'))


def write(work, name, value):
    path = work / name
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(value if isinstance(value, str) else json.dumps(value), encoding='utf-8')


def create(studio, **args):
    result = studio.draft(dict(title='预算', **args))
    assert 'manifest.json' in result['files'] and result['sdk']['version'] == 1
    return {'draftId': result['draftId']}, Path(result['workdir'])


def checked(studio, draft):
    result = studio.check(draft)
    assert result['passed'] and not result['businessExecuted'], result
    return dict(**draft, checkId=result['checkId'], summary='本机实际费用 1234 元')


def exported(studio, doc, fmt='obapp'):
    output = studio.export(dict(appId=doc['appId'], version=doc['version'], format=fmt))
    path = Path(output['path'])
    assert path.is_absolute() and path.parent == studio.workspace / 'artifacts'
    assert output['reference'] == 'workspace/artifacts/' + path.name
    return path.read_bytes()


def make_manifest(**kwargs):
    return {'format': 1, 'title': '示例工具', 'entry': 'ui/index.html', 'resources': {}, 'actions': [], **kwargs}


def package(manifest=None, extras=()):
    data = io.BytesIO()
    with zipfile.ZipFile(data, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('manifest.json', json.dumps(manifest or make_manifest()))
        archive.writestr('ui/index.html', '<p>ok</p>')
        for path, text in extras:
            archive.writestr(path, text)
    return data.getvalue()


def test_checked_tree_and_baseline_are_host_owned(studio):
    draft, work = create(studio)
    args = checked(studio, draft)
    other, _ = create(studio)
    with pytest.raises(ValueError, match='invalid_check'):
        studio.commit(args | other)
    write(work, 'data.json', {'fee': 75})
    with pytest.raises(ValueError, match='draft_changed'):
        studio.commit(args)
    params = checked(studio, draft)
    doc = studio.commit(params)['doc']
    assert doc['trusted'] and doc['version'] == 1 and doc['data'] == {'fee': 75}
    assert studio.commit(params)['doc']['appId'] == doc['appId']
    assert 'data.json' not in doc['files']
    app = doc['appId']
    with pytest.raises(ValueError, match='base_required'):
        create(studio, appId=app)
    left, folder = create(studio, appId=app, base=1)
    right, _ = create(studio, appId=app, base=1)
    assert not (folder / 'data.json').exists()
    write(folder, 'ui/index.html', '<b>updated</b>')
    l_args, r_args = checked(studio, left), checked(studio, right)
    current = Studio(studio.store.root, studio.workspace, studio.store).commit(l_args)['doc']
    assert current['version'] == 2 and current['snapshot'] == doc['snapshot'] and current['appId'] == app
    with pytest.raises(ValueError, match='version_conflict'):
        studio.commit(r_args)
    assert not studio.check(right)['passed']
    assert studio.store.get(app, 1)['html'] != current['html']


def test_python_only_compiled_and_mock_input_output_validated(studio, tmp_path):
    draft, work = create(studio)
    marker = tmp_path / 'not-called'
    action = {'name': 'cost', 'handler': 'python:backend/main.py:run', 'mode': 'task', 'effect': 'compute',
              'input': {'type': 'object', 'required': ['fee'], 'properties': {'fee': {'type': 'integer'}}},
              'output': {'type': 'integer'}}
    write(work, 'manifest.json', make_manifest(actions=[action]))
    write(work, 'backend/main.py', f"open({str(marker)!r}, 'w')\ndef run(args, ctx): return args['fee']\n")
    assert studio.check(draft)['diagnostics'][0]['code'] == 'invalid_input'
    write(work, 'samples/actions.json', {'cost': {'args': {'fee': 90}, 'result': 'wrong'}})
    assert studio.check(draft)['diagnostics'][0]['code'] == 'invalid_output'
    write(work, 'samples/actions.json', {'cost': {'args': {'fee': 90}, 'result': 90}})
    result = studio.check(draft)
    assert result['passed'] and result['capabilityDiff']['added'] == ['action:cost']
    assert result['diagnostics'][0]['code'] == 'browser_unavailable'
    doc = studio.commit({**draft, 'checkId': result['checkId'], 'summary': '可试算'})['doc']
    blob = exported(studio, doc)
    assert studio.inspect_package(blob)['actions'][0]['name'] == 'cost'
    assert studio.install(blob, {})['doc']['files']['backend/main.py'] == doc['files']['backend/main.py']
    assert not marker.exists()
    write(work, 'backend/main.py', 'def run(:')
    assert studio.check(draft)['diagnostics'][0]['code'] == 'invalid_python'
    write(work, 'backend/main.py', 'import missing_dep_xyz\ndef run(): return 4')
    assert studio.check(draft)['diagnostics'][0]['code'] == 'dependency_missing'
    write(work, 'backend/main.py', 'def wrong(): pass')
    assert studio.check(draft)['diagnostics'][0]['code'] == 'invalid_handler'


def test_export_inspect_install_separates_samples_and_revokes_update(studio, tmp_path, monkeypatch):
    draft, work = create(studio)
    actions = [{'name': 'details', 'title': '查看', 'handler': 'ob:memory.read',
                'requires': [{'slot': 'notes', 'ability': 'memory.read'}]}]
    write(work, 'manifest.json', make_manifest(actions=actions, resources={'notes': {'kind': 'memory'}}))
    write(work, 'samples/data.json', {'fee': 20, 'label': 'demo'})
    write(work, 'data.json', {'fee': 1234, 'label': 'actual-private-data'})
    original = studio.commit(checked(studio, draft))['doc']
    studio.store.set_state(original['appId'], binding_key(original), {'notes': 'local-only-id'})
    blob = exported(studio, original)
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        assert set(z.namelist()) == {'manifest.json', 'ui/index.html', 'samples/data.json'}
        texts = ''.join(z.read(k).decode() for k in z.namelist())
    for secret in ('local-only-id', 'actual-private-data', '1234', original['appId'], original['summary']):
        assert secret not in texts
    html = exported(studio, original, 'html').decode()
    assert 'actual-private-data' in html and 'local-only-id' not in html and 'ob:memory.read' not in html
    fresh = Studio(tmp_path / 'fresh', tmp_path / 'empty', Store(tmp_path / 'fresh'))
    monkeypatch.setattr('app.inner_apps.studio.render', lambda *_: pytest.fail('must not launch page'))
    preview = fresh.inspect_package(blob)
    assert preview['title'] == original['title'] and preview['summary'] and preview['hasSample']
    assert preview['warnings'] and preview['missing'][0]['slots'] == ['notes'] and not fresh.store.list()
    installed = fresh.install(blob, {'packageId': preview['packageId']})['doc']
    assert not installed['trusted'] and installed['data'] == {'fee': 20, 'label': 'demo'}
    app = installed['appId']
    assert fresh.install(blob, {})['doc']['appId'] not in (app, original['appId'])
    with pytest.raises(ValueError, match='permission_required'):
        exported(fresh, installed, 'html')
    edit, _ = create(fresh, appId=app, base=1)
    assert not fresh.commit(checked(fresh, edit))['doc']['trusted']
    fresh.store.mark(app, trusted=True)
    fresh.store.set_state(app, binding_key(installed), {'notes': 'old-target'})
    fresh.store.set_state(app, 'model', {'version': 2})
    update = {'appId': app, 'base': 2}
    with pytest.raises(ValueError, match='update_required'):
        fresh.install(blob, update)
    with pytest.raises(ValueError, match='package_changed'):
        fresh.install(blob, {'packageId': 'stale'})
    updated = fresh.install(blob, update | {'update': True})['doc']
    assert updated['appId'] == app and updated['version'] == 3 and not updated['trusted']
    assert fresh.store.get_state(app, binding_key(updated)) is None and fresh.store.get_state(app, 'model') is None
    with pytest.raises(ValueError, match='version_conflict'):
        fresh.install(blob, update | {'update': True})


@pytest.mark.parametrize('name', ['../ui/index.html', 'ui\\index.html', 'C:/file', '/ui/index.html',
                                  'data.json', 'app.db', 'ui/../index.html', 'bindings.json', 'setup.py'])
def test_rejects_non_program_members(studio, name):
    with pytest.raises(ValueError):
        studio.install(package(extras=[(name, 'x')]), {})
    assert studio.store.list() == []


def test_archive_limits_ambiguous_paths_and_draft_symlinks(studio, tmp_path):
    link = zipfile.ZipInfo('backend/main.py')
    link.external_attr = (stat.S_IFLNK | 0o777) << 16
    with pytest.warns(UserWarning):
        repeated = package(extras=[('manifest.json', '{}')])
    for payload in (package()[:-2], package(extras=[(link, 'x')]), repeated, b'not a package',
                    package(extras=[('samples/data.json', ' ' * (2 << 20) + '{}')]),
                    package(extras=[(f'backend/m{i}.py', '') for i in range(130)])):
        with pytest.raises(ValueError):
            studio.inspect_package(payload)
    draft, work = create(studio)
    target = tmp_path / 'external'
    target.write_text('{"fee":8}')
    (work / 'data.json').symlink_to(target)
    assert not studio.check(draft)['passed']
    assert not studio.check({'draftId': '../external'})['passed']


@pytest.mark.parametrize('patch', [
    {'trusted': True}, {'bindings': {'server': 'local'}}, {'sdkVersion': 2}, {'format': True}, {'format': 99},
    {'libs': ['remote']}, {'resources': {'target': {'kind': 'server', 'id': 'local'}}},
    {'actions': [{'name': 'query', 'handler': 'shell:start'}]},
    {'actions': [{'name': 'read', 'handler': 'ob:document.read', 'requires': []}]},
    {'actions': [{'name': 'run', 'handler': 'python:backend/main.py:run', 'input': {'$ref': 'https://invalid'}}]},
])
def test_incompatible_or_authority_claims_are_not_installed(studio, patch):
    with pytest.raises(ValueError):
        studio.install(package(make_manifest(**patch)), {})
    assert not studio.store.list()


def test_chart_drafts_keep_snapshot_and_package_omits_private_scope(studio):
    doc = studio.store.save(dict(title='盘', summary='本期采样', view='breakdown',
                                 fields={'label': 'name', 'value': 'used', 'scope': 'private-scope', 'total': 123456},
                                 data=[{'name': 'private-folder', 'used': 45}]))
    draft, work = create(studio, appId=doc['appId'], base=1)
    assert 'mountChart' in (work / 'ui/index.html').read_text()
    saved = studio.commit(checked(studio, draft))['doc']
    assert saved['snapshot'] == doc['snapshot'] and saved['view'] == 'breakdown'
    html = exported(studio, saved, 'html').decode()
    assert 'mountChart' in html and 'private-folder' in html and 'sandbox="allow-scripts"' in html
    copy = studio.install(exported(studio, saved), {})['doc']
    assert 'private-folder' not in str(copy) and 'private-scope' not in str(copy)
    assert copy['data'] == {} and 'mountChart' in copy['html']


def test_export_rejects_embedded_secrets_and_no_source_in_diagnostics(studio):
    draft, work = create(studio)
    page = '<p>Terms</p><script>const apiKey="private-dummy-value";</script>'
    write(work, 'ui/index.html', page)
    report = studio.check(draft)
    assert not report['passed'] and 'private-dummy-value' not in str(report)
    doc = studio.store.save(dict(title='Title', summary='Summary', view='html', html=page))
    with pytest.raises(ValueError, match='private_material'):
        exported(studio, doc)


def test_render_errors_fail_the_check_without_check_receipt(studio, monkeypatch):
    draft, _ = create(studio)
    monkeypatch.setattr('app.inner_apps.studio.render', lambda *_: {'status': 'failed', 'code': 'layout_overflow'})
    result = studio.check(draft)
    assert not result['passed'] and result['checkId'] is None
    with pytest.raises(ValueError, match='invalid_check'):
        studio.commit({**draft, 'checkId': result['checkId'], 'summary': 'Broken'})


@pytest.mark.parametrize('view,fields,data,retained', [
    ('trend', {'time': 'time', 'value': 'value', 'timeZone': 'Asia/Tokyo'},
     [{'time': '2026-12-12', 'value': 12}], 'Asia/Tokyo'),
    ('compare', {'label': '项目', 'metrics': [], 'columns': ['项目', '状态', '延迟']},
     [{'项目': 'private-a', '状态': '完成', '延迟': '20 ms'}], '状态'),
])
def test_new_views_keep_the_mapping_without_packaging_source_records(studio, view, fields, data, retained):
    doc = studio.store.save(dict(title='核对', summary='明细', view=view, fields=fields, data=data))
    draft, _ = create(studio, appId=doc['appId'], base=1)
    saved = studio.commit(checked(studio, draft))['doc']
    assert saved['view'] == view and saved['snapshot'] == doc['snapshot']
    copy = studio.install(exported(studio, saved), {})['doc']
    assert retained in copy['html'] and 'private-a' not in copy['html'] and copy['data'] == {}
    assert 'function localSdk(' in exported(studio, saved, 'html').decode()
