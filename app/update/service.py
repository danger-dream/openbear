"""运行时版本探测、更新启动与结果通知。"""
from __future__ import annotations

import asyncio
import html
import json
import os
import shutil
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx

from app import installed_version, versioning
from app.config import config_path
from app.logging import get_logger
from app.notifications import service_notice, telegram_allowed
from app.telegram_ui import send_rich
from app.update.loader import load_updater, updater_script_path

if TYPE_CHECKING:
    from app.services import Services

log = get_logger("update")

GITHUB_REPO = os.environ.get("OPENBEAR_GITHUB_REPO", "danger-dream/openbear")
GITHUB_API = f"https://api.github.com/repos/{GITHUB_REPO}"
POLL_INTERVAL_S = 300
# The release list (taking pre-releases) is read page by page, newest first.
RELEASE_PAGE = 100
MAX_RELEASE_PAGES = 50
USER_AGENT = "OpenBear-UpdateCheck/1.0"
RESULT_FILE = "update-result.json"
STATE_FILE = "update-state.json"
NOTIFICATIONS_FILE = "update-notifications.json"
REQUEST_FILE = "update-request.json"


def data_dir_from_config(config: Any) -> Path:
    db_path = Path(getattr(getattr(config, "storage", None), "db_path", "") or "./data/openbear.db")
    db_path = db_path.expanduser()
    if not db_path.is_absolute():
        db_path = Path.cwd() / db_path
    return db_path.parent


# Instance deployment and the access gateway read these from the install root.
# The 0.12 web updater did not replace them, so upgrading with it leaves them
# out; it keeps the verified, extracted package until the next update starts.
PACKAGE_EXTRAS = ("gateway/bin", "gateway/README.md", "Dockerfile", ".dockerignore", "docs/instances.md", "benchmark-package")


def restore_package_extras(install_root: Path, data_dir: Path) -> list[str]:
    """Copy missing package-only files from the retained package this install came from."""
    missing = [rel for rel in PACKAGE_EXTRAS if not (install_root / rel).exists()]
    extract = data_dir / "updater" / "staging" / "extract"
    meta = install_root / "release-meta.json"
    if not missing or not extract.is_dir() or not meta.is_file():
        return []
    kids = [p for p in extract.iterdir() if p.name not in {"__MACOSX", ".DS_Store"}]
    package = extract if (extract / "app").is_dir() else kids[0] if len(kids) == 1 and kids[0].is_dir() else None
    try:
        same_package = package is not None and (package / "release-meta.json").read_bytes() == meta.read_bytes()
    except OSError:
        same_package = False
    if not same_package:
        return []
    restored = []
    for rel in missing:
        src, dest = package / rel, install_root / rel
        if not (src.is_dir() or src.is_file()):
            continue
        tmp = dest.with_name(f".{dest.name}.restore-{uuid.uuid4().hex}")
        try:
            dest.parent.mkdir(parents=True, exist_ok=True)
            if src.is_dir():
                shutil.copytree(src, tmp)
            else:
                shutil.copy2(src, tmp)
            tmp.rename(dest)
        except OSError:
            log.exception("补齐发行包文件失败", 路径=rel)
            if tmp.is_dir():
                shutil.rmtree(tmp, ignore_errors=True)
            else:
                tmp.unlink(missing_ok=True)
            continue
        restored.append(rel)
    if restored:
        log.info("已从升级留存的发行包补齐文件", 文件=restored)
    return restored


def atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def read_json(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except Exception:
        log.exception("读取 JSON 失败", 路径=str(path))
        return {}
    return data if isinstance(data, dict) else {}


class UpdateService:
    def __init__(self, svc: Services) -> None:
        self.svc = svc
        self.config = svc.config
        self.bot = svc.bot
        self.install_root = Path.cwd().resolve()
        self.data_dir = data_dir_from_config(svc.config)
        self.state_path = self.data_dir / STATE_FILE
        self.notifications_path = self.data_dir / NOTIFICATIONS_FILE
        self.result_path = self.data_dir / RESULT_FILE
        self.request_path = self.data_dir / REQUEST_FILE
        self._task: asyncio.Task[Any] | None = None
        self._lock = asyncio.Lock()
        self._etag = ""
        self._http: httpx.AsyncClient | None = None

    def restore_extras(self) -> list[str]:
        return restore_package_extras(self.install_root, self.data_dir)

    async def start(self) -> None:
        self._http = httpx.AsyncClient(
            timeout=httpx.Timeout(20.0),
            follow_redirects=True,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "application/vnd.github+json",
            },
        )
        token = (os.environ.get("OPENBEAR_GITHUB_TOKEN") or "").strip()
        if token:
            self._http.headers["Authorization"] = f"Bearer {token}"
        state = read_json(self.state_path)
        self._etag = str(state.get("etag") or "")
        if os.environ.get("PYTEST_CURRENT_TEST") or os.environ.get("OPENBEAR_DISABLE_UPDATE_CHECK") == "1":
            log.info("版本检查未启动", 原因="测试或已禁用")
            return
        self._task = asyncio.create_task(self._loop(), name="openbear-update-check")
        log.info("版本检查已启动", 仓库=GITHUB_REPO, 当前版本=installed_version())

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
        if self._http is not None:
            await self._http.aclose()
            self._http = None

    async def _loop(self) -> None:
        from app.lifecycle import wait_for_startup
        await wait_for_startup(self.svc)
        try:
            await self._consume_result_and_notify()
            while True:
                try:
                    await self._check_github()
                except asyncio.CancelledError:
                    raise
                except Exception:
                    log.exception("检查 GitHub 发行版失败")
                await asyncio.sleep(POLL_INTERVAL_S)
        except asyncio.CancelledError:
            raise

    def snapshot(self, *, running: dict[str, Any] | None = None) -> dict[str, Any]:
        updater = load_updater()
        state = read_json(self.state_path)
        result = read_json(self.result_path)
        available = state.get("available") if isinstance(state.get("available"), dict) else None
        current = installed_version()
        latest_version = str((available or {}).get("version") or "")
        if not versioning.offered(latest_version, self._prerelease()):
            available, latest_version = None, ""
        update_available = bool(latest_version and versioning.newer(latest_version, current))
        phase = str(state.get("phase") or "idle")
        if phase in {"done", ""}:
            phase = "idle"
        return {
            "ok": True,
            "version": current,
            "latest": available,
            "updateAvailable": update_available,
            "phase": phase,
            "dirtyWorktree": bool(updater.inspect_dirty(self.install_root)),
            "installRoot": str(self.install_root),
            "hasGit": (self.install_root / ".git").exists(),
            "lastResult": result or None,
            "lastCheckAt": int(state.get("checkedAt") or 0),
            "lastError": str(state.get("lastError") or ""),
            "running": running or {},
        }

    async def start_update(
        self,
        *,
        confirm: bool,
        force: bool,
        allow_dirty: bool,
        running: dict[str, Any],
    ) -> dict[str, Any]:
        updater = load_updater()
        if not confirm:
            return {"ok": False, "error": "confirm_required", "running": running}
        async with self._lock:
            state = read_json(self.state_path)
            phase = str(state.get("phase") or "idle")
            if phase not in {"", "idle", "done", "checking"}:
                return {"ok": False, "error": "update_in_progress", "phase": phase}
            available = state.get("available") if isinstance(state.get("available"), dict) else None
            if not available:
                return {"ok": False, "error": "no_release"}
            latest = str(available.get("version") or "")
            if not versioning.offered(latest, self._prerelease()):
                return {"ok": False, "error": "no_release"}
            current = installed_version()
            if not versioning.newer(latest, current):
                return {"ok": False, "error": "already_latest", "version": current}
            if running.get("busy") and not force:
                return {"ok": False, "error": "system_busy", "running": running}
            dirty = bool(updater.inspect_dirty(self.install_root))
            if dirty and not allow_dirty:
                return {"ok": False, "error": "dirty_worktree"}
            zip_url = str(available.get("zipUrl") or "")
            if not zip_url:
                return {"ok": False, "error": "missing_zip_asset"}
            request_id = uuid.uuid4().hex
            request = {
                "schema": 1,
                "requestId": request_id,
                "fromVersion": current,
                "toVersion": latest,
                "tag": str(available.get("tag") or f"v{latest}"),
                "zipUrl": zip_url,
                "sha256": str(available.get("sha256") or ""),
                "sha256Url": str(available.get("sha256Url") or ""),
                "installRoot": str(self.install_root),
                "dataDir": str(self.data_dir),
                "configPath": str(config_path().absolute()),
                "configHome": str(Path.home()),
                "databasePath": str(Path(self.config.storage.db_path).expanduser().resolve()),
                "serviceName": "openbear.service",
                "healthUrl": self._health_url(),
                "force": bool(force),
                "allowDirty": bool(allow_dirty),
                "requestedAt": int(time.time()),
            }
            dest_dir = self.data_dir / "updater"
            dest_dir.mkdir(parents=True, exist_ok=True)
            dest = dest_dir / "openbear-update.py"
            shutil.copy2(updater_script_path(), dest)
            atomic_write_json(self.request_path, request)
            self._merge_state(phase="starting", requestId=request_id)
            try:
                await self._launch_updater(dest)
            except Exception as exc:
                # GitHub checks may have refreshed the release and notification
                # history while launch yielded. Never write that old snapshot back.
                self._merge_state(phase="idle", lastError=f"{type(exc).__name__}: {exc}")
                log.exception("启动更新器失败")
                return {"ok": False, "error": f"launch_failed: {type(exc).__name__}: {exc}"}
            return {
                "ok": True,
                "started": True,
                "requestId": request_id,
                "toVersion": latest,
                "previewRequiresRestart": bool(available.get("requiresRestart")),
            }

    def ack_result(self) -> dict[str, Any]:
        result = read_json(self.result_path)
        if not result:
            return {"ok": True, "acked": False}
        result["acked"] = True
        atomic_write_json(self.result_path, result)
        return {"ok": True, "acked": True}

    def _health_url(self) -> str:
        port = int(getattr(self.config.web, "port", 18961) or 18961)
        host = str(getattr(self.config.web, "host", "127.0.0.1") or "127.0.0.1")
        if host in {"0.0.0.0", "::", "[::]"}:
            host = "127.0.0.1"
        return f"http://{host}:{port}/health"

    async def _launch_updater(self, script: Path) -> None:
        # The running application already satisfies the Python baseline. System
        # python3 may be 3.8 even when uv installed our 3.12 runtime.
        python = sys_executable()
        updater = load_updater()
        env = updater.with_tool_path()
        proc = await asyncio.create_subprocess_exec(
            "systemd-run",
            "--collect",
            f"--unit=openbear-update-{int(time.time())}",
            f"--setenv=PATH={env.get('PATH') or ''}",
            f"--setenv=HOME={env.get('HOME') or '/root'}",
            python,
            str(script),
            "apply",
            "--request",
            str(self.request_path),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout_raw, stderr_raw = await proc.communicate()
        stdout = (stdout_raw or b"").decode("utf-8", "replace").strip()
        stderr = (stderr_raw or b"").decode("utf-8", "replace").strip()
        if proc.returncode != 0:
            detail = (stderr or stdout or "no output")[:500]
            raise RuntimeError(f"systemd-run updater failed rc={proc.returncode}: {detail}")
        log.info("更新器已通过 systemd-run 启动", stdout=stdout[-500:], stderr=stderr[-500:])

    def _prerelease(self) -> bool:
        """Whether this controller takes beta and rc versions too (setting 接收测试版)."""
        return getattr(getattr(self.config, "updates", None), "prerelease", False) is True

    async def _check_github(self) -> None:
        if self._http is None:
            return
        prerelease = self._prerelease()
        # Releases only: /releases/latest never returns a pre-release (nor a node
        # release, which is never Latest). With pre-releases the newest offered
        # controller version comes from the whole release list, every page.
        url = f"{GITHUB_API}/releases?per_page={RELEASE_PAGE}" if prerelease else f"{GITHUB_API}/releases/latest"
        headers = {}
        # An ETag only answers for the URL it came from; switching the setting drops it.
        # For the list it is the first page's: GitHub lists the newest releases first, so
        # an unchanged first page leaves the answer as it was; any change reads every page.
        if self._etag and read_json(self.state_path).get("etagUrl", url) == url:
            headers["If-None-Match"] = self._etag
        try:
            resp = await self._http.get(url, headers=headers)
            rows = await self._release_pages(resp) if prerelease and resp.status_code == 200 else None
        except Exception as exc:
            self._merge_state(lastError=f"{type(exc).__name__}: {exc}", checkedAt=int(time.time()))
            return
        if resp.status_code == 304:
            self._merge_state(checkedAt=int(time.time()), lastError="")
            return
        if resp.status_code == 404:
            self._merge_state(checkedAt=int(time.time()), lastError="", available=None)
            return
        if resp.status_code >= 400:
            self._merge_state(
                checkedAt=int(time.time()),
                lastError=f"github http {resp.status_code}",
            )
            return
        etag = resp.headers.get("ETag") or (self._etag if "If-None-Match" in headers else "")
        payload = rows if prerelease else resp.json()
        if prerelease:
            payload = newest_offered(payload, prerelease=True) if isinstance(payload, list) else None
            if payload is None:
                self._merge_state(checkedAt=int(time.time()), etag=etag, etagUrl=url, lastError="", available=None)
                self._etag = etag
                return
        if not isinstance(payload, dict):
            return
        # Default users only take releases: never a draft or anything marked pre-release.
        if (payload.get("draft") or (payload.get("prerelease") and not prerelease)
                or not versioning.offered(controller_version(payload), prerelease)):
            self._merge_state(checkedAt=int(time.time()), etag=etag, etagUrl=url, lastError="", available=None)
            self._etag = etag
            return
        available = await self._release_to_available(payload)
        state = read_json(self.state_path)
        notified_versions = self._notification_history(state)
        latest = str(available.get("version") or "")
        current = installed_version()
        notify = bool(latest and versioning.newer(latest, current) and latest not in notified_versions)
        if notify:
            notified_versions.append(latest)
        if latest in notified_versions:
            # Keep the old field for compatibility, but never use the replaceable
            # release snapshot as the durable notification history again.
            available["notifiedVersion"] = latest
        # Claim durably BEFORE Telegram I/O. There is deliberately no await from
        # reading the history through saving it, so overlapping checks cannot
        # both claim a version. Unknown delivery/shutdown outcomes do not retry:
        # a missed reminder is preferable to repeatedly notifying the user.
        self._merge_state(
            checkedAt=int(time.time()),
            etag=etag,
            etagUrl=url,
            lastError="",
            available=available,
            notifiedVersions=notified_versions,
        )
        self._etag = etag
        if notify:
            await self._notify_admins(self._new_version_text(available))

    async def _release_pages(self, first: httpx.Response) -> list[Any] | None:
        """The whole release list: page 1 (first) and every page after it, up to
        MAX_RELEASE_PAGES (newest first, so a cut keeps the newest). A page that fails
        raises: a partial list could offer an older version than the newest."""
        rows = first.json()
        if not isinstance(rows, list):
            return None
        found, page = list(rows), 1
        while len(rows) >= RELEASE_PAGE and page < MAX_RELEASE_PAGES:
            page += 1
            resp = await self._http.get(f"{GITHUB_API}/releases?per_page={RELEASE_PAGE}&page={page}")
            if resp.status_code != 200:
                raise RuntimeError(f"github http {resp.status_code} (release page {page})")
            rows = resp.json()
            if not isinstance(rows, list):
                raise RuntimeError(f"github release page {page} is not a list")
            found.extend(rows)
        return found

    async def _release_to_available(self, payload: dict[str, Any]) -> dict[str, Any]:
        tag = str(payload.get("tag_name") or "")
        version = tag[1:] if tag.startswith("v") else tag
        assets = payload.get("assets") if isinstance(payload.get("assets"), list) else []
        zip_url = ""
        sha_url = ""
        meta_url = ""
        for asset in assets:
            if not isinstance(asset, dict):
                continue
            name = str(asset.get("name") or "")
            url = str(asset.get("browser_download_url") or "")
            if name == f"openbear-{version}.zip" or (name.startswith("openbear-") and name.endswith(".zip") and not zip_url):
                zip_url = url
            elif name == "SHA256SUMS":
                sha_url = url
            elif name == "release-meta.json":
                meta_url = url
        sha256 = ""
        if sha_url and self._http is not None:
            try:
                sums = await self._http.get(sha_url, headers={"Accept": "text/plain, */*"})
                if sums.status_code == 200:
                    sha256 = load_updater().parse_sha256sums(sums.text, f"openbear-{version}.zip")
                else:
                    log.warning("读取 SHA256SUMS 失败", 状态=sums.status_code)
            except Exception:
                log.exception("读取 SHA256SUMS 失败")
        requires_restart = True
        compared_with = ""
        if meta_url and self._http is not None:
            try:
                meta_resp = await self._http.get(meta_url, headers={"Accept": "application/json, */*"})
                if meta_resp.status_code == 200:
                    meta = meta_resp.json()
                    if isinstance(meta, dict):
                        requires_restart = bool(meta.get("requiresRestart", True))
                        compared_with = str(meta.get("comparedWith") or "")
                else:
                    log.warning("读取 release-meta.json 失败", 状态=meta_resp.status_code)
            except Exception:
                log.exception("读取 release-meta.json 失败")
        return {
            "version": version,
            "tag": tag,
            "name": str(payload.get("name") or tag),
            "body": str(payload.get("body") or ""),
            "publishedAt": str(payload.get("published_at") or ""),
            "htmlUrl": str(payload.get("html_url") or ""),
            "zipUrl": zip_url,
            "sha256Url": sha_url,
            "sha256": sha256,
            "requiresRestart": requires_restart,
            "comparedWith": compared_with,
        }

    async def _consume_result_and_notify(self) -> None:
        result = read_json(self.result_path)
        if not result or result.get("acked") or result.get("notified"):
            return
        text = self._result_text(result)
        if text:
            await self._notify_admins(text)
        result["notified"] = True
        atomic_write_json(self.result_path, result)

    async def _notify_admins(self, text: str) -> None:
        ids = list(dict.fromkeys(int(x) for x in (getattr(self.config.telegram, "whitelist_ids", None) or []) if int(x) > 0))
        if not ids or self.bot is None:
            return
        for chat_id in ids:
            try:
                host = getattr(self.svc, 'web_admin', None)
                if host is not None and host.config.web.enabled:
                    await service_notice(host, chat_id, 'update:' + str(uuid.uuid4()), 'update', title='OpenBear 更新', text=text)
                elif host is None or await telegram_allowed(host.db.conn, chat_id, 'update'):
                    # A TG-only installation does not start the Web outbox workers.
                    await send_rich(self.bot, chat_id, text)
            except Exception:
                log.exception("发送更新通知失败", 会话=chat_id)

    def _new_version_text(self, available: dict[str, Any]) -> str:
        latest = html.escape(str(available.get("version") or ""))
        current = html.escape(installed_version())
        effect = "需要重启" if available.get("requiresRestart") else "刷新页面即可（预告，以本机对比为准）"
        return (
            "🆕 <b>OpenBear 发现新版本</b>\n"
            f"当前：<code>v{current}</code>\n"
            f"最新：<code>v{latest}</code>\n"
            f"生效方式预告：{html.escape(effect)}\n"
            "打开 Web 控制台，点击左上角版本号即可更新。"
        )

    def _result_text(self, result: dict[str, Any]) -> str:
        status = str(result.get("status") or "")
        message = html.escape(str(result.get("message") or ""))
        frm = html.escape(str(result.get("fromVersion") or "?"))
        to = html.escape(str(result.get("toVersion") or "?"))
        if status == "success":
            return f"✅ <b>OpenBear 更新成功</b>\n<code>v{frm}</code> → <code>v{to}</code>\n{message}"
        if status == "rolled_back":
            return f"⚠️ <b>OpenBear 更新失败，已回滚</b>\n目标 <code>v{to}</code>，已回到 <code>v{frm}</code>\n{message}"
        if status == "failed":
            return f"❌ <b>OpenBear 更新失败</b>\n目标 <code>v{to}</code>\n{message}"
        return ""

    @staticmethod
    def _notified_versions(state: dict[str, Any]) -> list[str]:
        history = state.get("notifiedVersions")
        versions = [version for version in history if isinstance(version, str) and version] if isinstance(history, list) else []
        available = state.get("available")
        legacy = str(available.get("notifiedVersion") or "") if isinstance(available, dict) else ""
        if legacy:
            versions.append(legacy)
        return list(dict.fromkeys(versions))

    def _notification_history(self, state: dict[str, Any]) -> list[str]:
        # The standalone updater also writes update-state.json and can overwrite
        # it from an older snapshot. Only this service owns the notification file.
        return list(dict.fromkeys([
            *self._notified_versions(read_json(self.notifications_path)),
            *self._notified_versions(state),
        ]))

    def _merge_state(self, **fields: Any) -> None:
        state = read_json(self.state_path)
        # Migrate both old notification formats before ANY available replacement,
        # including a 404/draft response that clears the release snapshot.
        history = self._notification_history(state)
        state.update(fields)
        state["notifiedVersions"] = list(dict.fromkeys([*history, *self._notified_versions(state)]))
        # Persist the independent claim before writing replaceable updater state
        # or awaiting Telegram; keep the state copy for backwards compatibility.
        atomic_write_json(self.notifications_path, {"schema": 1, "notifiedVersions": state["notifiedVersions"]})
        state.setdefault("schema", 1)
        atomic_write_json(self.state_path, state)


def controller_version(release: dict[str, Any]) -> str:
    """The controller version a GitHub release carries (tag vX.Y.Z...), or '' (node-v..., other tags)."""
    tag = str(release.get("tag_name") or "")
    version = versioning.parse(tag) if tag.startswith("v") else None
    return str(version) if version is not None and "v" + str(version) == tag else ""


def newest_offered(releases: list[Any], *, prerelease: bool) -> dict[str, Any] | None:
    """The published controller release with the newest version this user takes."""
    found = [row for row in releases if isinstance(row, dict) and not row.get("draft")
             and versioning.offered(controller_version(row), prerelease)]
    return max(found, key=lambda row: versioning.parse(controller_version(row)).key, default=None)


def sys_executable() -> str:
    return os.environ.get("OPENBEAR_PYTHON") or shutil.which("python3") or "/usr/bin/python3"
