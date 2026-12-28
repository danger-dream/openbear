"""Tests for remote Docker release execution and host-adaptive container concurrency."""
from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import release as release_cli
from release_support import build, candidate, node_release, remote, runner
from release_support.common import ReleaseError, atomic_json, load, sha


def test_stage_resources_scales_only_above_small_hosts():
    assert build.stage_resources({}, "py311", host_cpus=8) == {"cpus": 2, "workers": 2, "memory": "6g", "pids": 1024}
    assert build.stage_resources({}, "build", host_cpus=8) == {"cpus": 2, "workers": 2, "memory": "6g", "pids": 1024}
    assert build.stage_resources({}, "py311", host_cpus=32) == {"cpus": 8, "workers": 6, "memory": "12g", "pids": 2048}
    assert build.stage_resources({}, "frontend", host_cpus=32) == {"cpus": 8, "workers": 6, "memory": "12g", "pids": 2048}
    assert build.stage_resources({}, "build", host_cpus=32) == {"cpus": 16, "workers": 6, "memory": "12g", "pids": 4096}
    assert build.stage_resources({"stageCpus": 4, "stageWorkers": 3}, "py311", host_cpus=32) == {
        "cpus": 4, "workers": 3, "memory": "8g", "pids": 1024,
    }
    assert node_release.node_cpus(host_cpus=8) == 6
    assert node_release.node_cpus(host_cpus=32) == 16
    assert node_release.node_cpus(override=12, host_cpus=32) == 12


def test_failed_frontend_files_extracts_safe_relative_paths():
    tap = """
ok 1 - passing test
not ok 1362 - slow dialog test
  ---
  location: '/work/source/web/src/servers/servers.detail.dom.test.mjs:463:1'
  error: 'Timeout 5000ms'
  ...
not ok 1363 - duplicate file
  ---
  location: '/work/source/web/src/servers/servers.detail.dom.test.mjs:512:1'
  ...
not ok 1364 - traversal attempt ignored
  ---
  location: '/work/source/web/../evil.test.mjs:1:1'
  ...
ok 1365 - next ok
  ---
  location: '/work/source/web/src/ignored.test.mjs:1:1'
  ...
"""
    assert build.failed_frontend_files(tap) == ["src/servers/servers.detail.dom.test.mjs"]


def test_remote_config_validation_and_private_path_exclusion(tmp_path):
    assert not candidate.valid_path(".release-remote.json")
    key = tmp_path / "id_test"
    key.write_text("dummy")
    cfg_path = tmp_path / ".release-remote.json"
    cfg_path.write_text(json.dumps({
        "host": "192.0.2.88",
        "port": 22222,
        "user": "root",
        "identityFile": str(key),
        "workDir": "/srv/openbear-release",
        "environment": {
            "pythonImages": {"311": "py:3.11", "312": "py:3.12", "313": "py:3.13"},
            "systemdImage": "sys:local",
        },
    }))
    loaded = remote.load_remote(None, tmp_path)
    assert loaded["host"] == "192.0.2.88"
    assert loaded["port"] == 22222
    assert remote.load_remote(None, tmp_path, local_only=True) is None

    env = release_cli.environment(None, tmp_path, remote_cfg=loaded)
    assert env["pythonImages"]["311"] == "py:3.11"

    with pytest.raises(ReleaseError):
        remote.validate_remote({"host": "-oProxyCommand=bad", "workDir": "/srv/x"})
    with pytest.raises(ReleaseError):
        remote.validate_remote({"host": "1.2.3.4", "workDir": "/"})
    with pytest.raises(ReleaseError):
        remote.validate_remote({"host": "1.2.3.4", "workDir": "/srv/../etc"})


def test_remote_executor_rewrites_run_paths_preserving_cache_dir(tmp_path):
    key = tmp_path / "id_test"
    key.write_text("dummy")
    local_run = tmp_path / "run1"
    local_run.mkdir()
    ex = remote.RemoteExecutor(
        {"host": "10.0.0.2", "port": 2222, "user": "root", "identityFile": str(key), "workDir": "/srv/ob"},
        "0.18.0-abcdef012345",
        local_run,
        lambda *a, **k: "",
    )
    data = {
        "nodeDir": "/srv/ob/cache/node/abc",
        "outputs": {
            "log": "/srv/ob/runs/0.18.0-abcdef012345/results/py311/stage.log",
            "dist": "/srv/ob/runs/0.18.0-abcdef012345/build/dist",
        },
    }
    rewritten = ex.rewrite_paths(data, skip_keys={"nodeDir"})
    assert rewritten["nodeDir"] == "/srv/ob/cache/node/abc"
    assert rewritten["outputs"]["log"] == str(local_run / "results/py311/stage.log")
    assert rewritten["outputs"]["dist"] == str(local_run / "build/dist")


def test_candidate_push_runs_after_acceptance_not_before_tests(tmp_path, monkeypatch):
    order = []
    directory = tmp_path / "run"
    directory.mkdir()
    (directory / "source").mkdir()
    (directory / "previous-assets").mkdir()
    (directory / "assets").mkdir()
    zip_data = b"zip-bytes"
    (directory / "assets/openbear-1.0.0.zip").write_bytes(zip_data)
    assets_meta = {"openbear-1.0.0.zip": {"bytes": len(zip_data), "sha256": sha(zip_data)}}
    atomic_json(directory / "environment.json", {
        "pythonImages": {"311": "sha256:" + "1" * 64, "312": "sha256:" + "2" * 64, "313": "sha256:" + "3" * 64},
        "nodeImage": "sha256:" + "4" * 64, "nodeKey": "k",
    })
    value = {
        "schema": 1, "runId": "1.0.0-abcdef012345", "repository": "owner/repo", "repo": str(tmp_path),
        "oldVersion": "0.9.9", "version": "1.0.0", "notes": "notes\n", "files": [],
        "python": sys.executable, "timeout": 60, "environment": runner.DEFAULT_IMAGES,
        "createdAt": 1.0, "startsDevelopment": False, "stages": {},
        "previous": {"id": 1}, "previousVersion": "0.9.9", "previousSourceCommit": "0" * 40,
        "images": {"311": "i1", "312": "i2", "313": "i3", "systemd": "is"},
    }
    atomic_json(directory / "state.json", value)

    class OrderRunner(runner.Runner):
        def preflight(self, approved):
            order.append("preflight")
        def previous_assets(self):
            order.append("previous")
            return {"ok": True, "assets": {}}
        def classify_scope(self):
            order.append("scope")
            return {"kind": "full", "frontendChanged": False}
        def build_stage(self, name):
            order.append(name)
            if name == "package":
                return {"ok": True, "assets": assets_meta}
            return {"ok": True}
        def run_tests(self, environment, *, with_build=False):
            order.append("tests")
            return ({"ok": True, "flaky": {}}, {"ok": True})
        def acceptance(self, case, approved):
            order.append("acceptance-" + case)
            return {"ok": True}
        def cleanup_owned(self):
            return {"ok": True, "ownedResourcesRemaining": []}

    monkeypatch.setattr(candidate, "freeze", lambda repo, d, state, cmd: state.value.__setitem__(
        "candidate", {"localCommit": "a" * 40, "publicCommit": "b" * 40, "sourceFingerprint": "fp", "files": {}}))
    monkeypatch.setattr(candidate, "export", lambda *a, **k: order.append("export") or {"ok": True})
    monkeypatch.setattr(candidate, "source_matches", lambda *a, **k: True)
    monkeypatch.setattr(candidate, "assert_local", lambda *a, **k: None)
    monkeypatch.setattr(build, "normalize_dependencies", lambda *a, **k: {"deps": 1})
    monkeypatch.setattr(runner, "asset_metadata", lambda *a, **k: True)
    monkeypatch.setattr(runner, "push_candidate", lambda *a, **k: order.append("candidate-push") or {"ok": True})
    monkeypatch.setattr(runner, "publish", lambda *a, **k: order.append("publish") or {"ok": True, "url": "https://example.invalid"})

    obj = OrderRunner(tmp_path, directory, value, github=SimpleNamespace(token="t"))
    obj.run(approved=True)
    assert order.index("tests") < order.index("candidate-push") < order.index("publish")
    assert order.index("acceptance-A") < order.index("candidate-push")
    assert order.index("acceptance-B") < order.index("candidate-push")
