"""Offline controller Web assets and development build decisions, no active channel."""
import base64
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace
import zipfile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
import pytest

from scripts import build_desktop, desktop_surface
from scripts.release_support import build, candidate, client_installers

ROOT = Path(__file__).resolve().parents[1]


def test_build_plan_is_independent_of_client_business_pages():
    base = {'web': {'web/desktop/ui/downloads.js': 'a'}, 'core': {'client/src/main.cjs': 'b'}, 'runtime': '1'}
    assert not build_desktop.changes(base, base)
    assert set(build_desktop.changes(base, {**base, 'web': {'web/desktop/ui/downloads.js': 'next'}})) == {'web'}
    assert set(build_desktop.changes(base, {**base, 'core': {}})) == {'core'}
    assert set(build_desktop.changes(base, {**base, 'core': {}, 'web': {}})) == {'core', 'web'}
    assert set(build_desktop.changes(base, {**base, 'runtime': '2'})) == {'core', 'runtime'}
    assert set(build_desktop.changes(base, base, runtime_ok=False)) == {'core', 'runtime'}
    assert set(build_desktop.changes(base, base, web_ok=False)) == {'web'}


def test_client_fixture_includes_exact_offline_web_sources(tmp_path):
    sources = {p for p in (ROOT / 'web/desktop').rglob('*') if p.is_file()}
    sources.update((ROOT / 'web/public/assets/brand').glob('*.png'))
    sources.update(ROOT / p for p in {'web/desktopFiles.cjs', 'web/src/desktopActivity.js', 'web/package.json',
                                      'app/update/client_key.py', 'web/src/components/BearLogo.vue', 'web/src/theme-tokens.css',
                                      *client_installers.SIGNER_INPUTS, *candidate.CLIENT_FILES})
    frozen = {p.relative_to(ROOT).as_posix(): build.sha256(p) for p in sources}
    names = client_installers.copy_inputs(ROOT, {'files': frozen}, tmp_path)
    assert 'web/desktop/ui/settings.html' in names and 'web/desktop/rules/windows.json' in names
    assert not any('/.generated/' in name or 'node_modules' in name for name in names)
    assert not any((ROOT / p).is_file() for p in ('client/ui/downloads.js', 'client/ui/settings.js', 'client/ui/notice.js'))
    key = Ed25519PrivateKey.generate()
    identity, asset = desktop_surface.signed_asset(tmp_path, key, frozen)
    assert desktop_surface.signed_asset(ROOT, key) == (identity, asset)
    envelope = json.loads(asset)
    data = base64.b64decode(envelope['body'])
    key.public_key().verify(base64.b64decode(envelope['signature']), desktop_surface.CONTEXT + data)
    assert hashlib.sha256(desktop_surface.canonical(json.loads(data)['files'])).hexdigest()[:16] == identity
    (tmp_path / 'web/desktop/ui/chrome.js').write_text('different')
    with pytest.raises(ValueError, match='Invalid desktop resource'):
        desktop_surface.signed_asset(tmp_path, key, frozen)


def test_controller_attaches_reviewed_web_resources_or_reuses_exact_identity(tmp_path):
    key = Ed25519PrivateKey.generate()
    identity, asset = desktop_surface.signed_asset(ROOT, key)
    config = {'previousAssets': tmp_path, 'previousVersion': '1.0.0',
              'desktopSurface': {'id': identity, 'asset': asset.decode('ascii')}}
    stage = SimpleNamespace(config=config, source=ROOT, previous_assets=lambda: None)
    dist = tmp_path / 'dist'
    (dist / 'assets').mkdir(parents=True)
    index = dist / 'index.html'
    index.write_text(f'<meta name="openbear-desktop" content="{identity}">')
    target = dist / 'assets' / f'desktop-{identity}.json'
    build.Stage.attach_desktop_surface(stage, dist)
    assert target.read_bytes() == asset
    target.unlink()
    del config['desktopSurface']
    with zipfile.ZipFile(tmp_path / 'openbear-1.0.0.zip', 'w') as previous:
        previous.writestr('web/dist/assets/' + target.name, asset)
    build.Stage.attach_desktop_surface(stage, dist)
    assert target.read_bytes() == asset
    index.write_text('<meta name="openbear-desktop" content="0000000000000000">')
    with pytest.raises(build.ReleaseError, match='Desktop pages changed'):
        build.Stage.attach_desktop_surface(stage, dist)
