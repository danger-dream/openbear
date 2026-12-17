from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from app.update.loader import load_updater

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def install(tmp_path, monkeypatch):
    root = tmp_path / 'install'
    tools = tmp_path / 'bin'
    tools.mkdir()
    (root / 'scripts').mkdir(parents=True)
    (root / '.venv/bin').mkdir(parents=True)
    (root / '.venv/bin/python').symlink_to(sys.executable)
    (root / 'uv.lock').write_text('same dependencies')
    (root / 'openbear.json').write_text(json.dumps({'browser': {'enabled': False}}))
    for script in (ROOT / 'scripts').glob('install_*.py'):
        shutil.copy2(script, root / 'scripts')
    apt = tools / 'apt-get'
    apt.write_text('''#!/bin/sh
set -eu
echo "$DEBIAN_FRONTEND $*" >> "$PATH/events"
if [ "$1" = update ]; then exit 0; fi
[ "$1" = install ] && [ "$FAIL_INSTALL" = 0 ] || exit 1
case "$*" in *--download-only*) exit 0 ;; esac
/bin/echo '#!/bin/sh' > "$PATH/ffmpeg"
/bin/echo 'exit 0' >> "$PATH/ffmpeg"
/bin/chmod +x "$PATH/ffmpeg"
''')
    apt.chmod(0o755)
    monkeypatch.setenv('PATH', str(tools))
    monkeypatch.setenv('FAIL_INSTALL', '0')
    return root, tools


def test_install_adds_ffmpeg_once_with_browser_off(install):
    root, tools = install
    cmd = [sys.executable, str(root / 'scripts/install_browser_worker.py'), '--if-enabled', '--root', str(root),
           '--config', str(root / 'openbear.json')]
    for _ in range(2):
        subprocess.run(cmd, check=True)
    assert (tools / 'ffmpeg').is_file()
    calls = (tools / 'events').read_text().splitlines()
    assert len(calls) == 2 and '--download-only' in calls[0] and '--no-download' in calls[1]
    assert all(c.startswith('noninteractive install ') and '--no-remove' in c and '--no-install-recommends' in c
               and c.endswith(' ffmpeg') for c in calls)


def test_web_upgrade_without_dependency_changes(install, monkeypatch):
    root, tools = install
    updater = load_updater()
    monkeypatch.setattr(updater, 'with_tool_path', os.environ.copy)
    worker = updater.Updater({'installRoot': str(root)})
    worker._prepare_media(root)
    assert (tools / 'ffmpeg').is_file()
    (tools / 'ffmpeg').unlink()
    worker._sync_deps()
    assert (tools / 'events').read_text().count('--no-download') == 1


def test_legacy_web_updater_hook_with_no_config_argument(install):
    root, tools = install
    subprocess.run([sys.executable, str(root / 'scripts/install_browser_worker.py'), '--if-enabled', '--root', str(root)],
                   check=True)
    assert (tools / 'ffmpeg').is_file()
    assert (tools / 'events').read_text().startswith('noninteractive update ')


def test_optional_install_failure_does_not_skip_browser_validation(install, monkeypatch):
    root, tools = install
    monkeypatch.setenv('FAIL_INSTALL', '1')
    cmd = [sys.executable, str(root / 'scripts/install_browser_worker.py'), '--if-enabled', '--root', str(root)]
    result = subprocess.run(cmd, capture_output=True, text=True)
    assert result.returncode == 0 and 'ffmpeg' in result.stderr.lower()
    (root / 'openbear.json').write_text(json.dumps({'browser': {'enabled': True}}))
    result = subprocess.run(cmd, capture_output=True, text=True)
    assert result.returncode != 0 and 'Browser resource missing' in result.stderr
