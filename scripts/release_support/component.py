"""One lifecycle for independent components sharing main, but never GitHub Latest."""
from __future__ import annotations

import json
import os
import time

from . import candidate, versions
from .common import ReleaseError, atomic_json, process_ticks, run_completed
from .runner import Runner


class ComponentRunner(Runner):
    @property
    def tag(self) -> str:
        return self.prefix + self.value["version"]

    def preflight_release(self, *, check_dependencies=None):
        if not self.value.get("publicBase"):
            permission = self.github.api("")
            if not permission.get("permissions", {}).get("push"):
                raise ReleaseError("GitHub credential lacks push access for the requested repository")
            version = versions.target(self.value["version"], self.kind.title() + " version")
            if self.github.api("/releases/tags/" + self.tag, missing=True) or self.github.api("/git/ref/tags/" + self.tag, missing=True):
                raise ReleaseError(self.kind.title() + " version/tag already exists; do not start a duplicate release")
            published = versions.published(self.github, self.prefix)
            versions.require_newer(version, published, self.prefix)
            previous = versions.changelog_base(version, published)
            notes = self.value["notes"]
            if previous:
                compare = f"https://github.com/{self.value['repository']}/compare/{self.prefix}{previous}...{self.tag}"
                if "Full Changelog" in notes and compare not in notes:
                    raise ReleaseError("Release notes have an incorrect Full Changelog range")
                if "Full Changelog" not in notes:
                    notes = notes.rstrip() + f"\n\n**Full Changelog**: {compare}\n"
            # A missing dependency may itself require a release on the shared main.
            # Do not pin the public base or change the notes until it is available.
            if check_dependencies:
                check_dependencies(previous)
            self.value["notes"] = notes
            self.value[f"previous{self.kind.title()}Version"] = previous
            self.value.update(publicBase=self.github.api("/git/ref/heads/main")["object"]["sha"])
            (self.directory / "notes.md").write_text(self.value["notes"], encoding="utf-8")
            self.state.save()

    def report(self):
        value = self.value
        stages = value.get("stages", {})
        now = time.time()
        result = {"kind": self.kind, "runId": value["runId"], "version": value["version"], "tag": self.tag,
                  "completed": run_completed(value),
                  "candidate": {k: v for k, v in value.get("candidate", {}).items() if k != "files"},
                  "stages": [{"stage": name, "status": item["status"], "seconds": round(item.get("finishedAt", now) - item["startedAt"], 3)}
                             for name, item in stages.items()],
                  "wallSeconds": round(value.get("completedAt", now) - value["createdAt"], 3),
                  "lastError": value.get("lastError"), "publication": stages.get("publication", {}).get("result"),
                  "cleanup": value.get("cleanup"), "development": value.get("development"), "flakyTests": value.get("flakyTests") or {}}
        atomic_json(self.directory / "report.json", result)
        print(json.dumps({"runId": value["runId"], "completed": result["completed"], "report": str(self.directory / "report.json"),
                          "url": (result.get("publication") or {}).get("url"), "lastError": result["lastError"]}, ensure_ascii=False), flush=True)

    def run_component(self, publish):
        if run_completed(self.value):
            self.report()
            return
        if self.value.get("published"):
            self.finish_published()
            return
        invocation = {"startedAt": time.time(), "pid": os.getpid(), "startTicks": process_ticks(os.getpid())}
        self.value.setdefault("invocations", []).append(invocation)
        self.state.save()
        try:
            self.preflight()
            candidate.freeze(self.repo, self.directory, self.state, self.command, self.versioning)
            identity = self.value["candidate"]
            self.state.execute("source", identity["sourceFingerprint"],
                lambda: candidate.export(self.repo, self.directory, self.state, self.command, label=self.kind + " " + self.value["version"]),
                valid=lambda _: candidate.source_matches(self.directory / "source", identity))
            self.check_source()
            self.sync_remote_inputs(include_previous=False)
            built = self.build_assets()
            if list(built["assets"]) != list(self.assets):
                raise ReleaseError(self.kind.title() + " release must publish exactly: " + ", ".join(self.assets))
            candidate.assert_local(self.repo, self.value, self.command)
            self.push_candidate()
            self.state.execute("publication", {"candidate": identity, "notes": self.value["notes"], "assets": built["assets"], "tag": self.tag},
                               lambda: publish(self.directory, self.state, self.command, self.github, tag=self.tag,
                                               name="OpenBear " + self.kind.title() + " " + self.value["version"], assets=built["assets"], latest=False,
                                               prerelease=versions.prerelease(self.value["version"])))
            self.value.pop("lastError", None)
            self.value["published"] = True
        except BaseException as exc:
            self.value["lastError"] = {"type": type(exc).__name__, "message": self.command.redact(str(exc)),
                "exitCode": getattr(exc, "code", 130 if isinstance(exc, KeyboardInterrupt) else 1),
                "resume": f"{self.value['python']} {self.resume_command} {self.value['runId']}"}
            raise
        finally:
            self.command.cancel_all()
            try:
                self.finish_cleanup()
            except Exception as exc:
                self.value["cleanup"] = {"ok": False, "error": str(exc)}
                self.value["lastError"] = {"message": "Cleanup failed: " + str(exc)}
                raise
            finally:
                invocation["finishedAt"] = time.time()
                self.state.save()
                self.report()
        try:
            self.develop()
        finally:
            self.report()
