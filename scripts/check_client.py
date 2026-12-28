"""Inputs of the desktop contracts that are safe to run with plain Node."""
from __future__ import annotations

import posixpath
import re
from pathlib import Path

# Reviewed standalone entry points from scripts.test, plus the core and surface
# contracts. Never execute the npm script, discover tests by glob, or pass flags
# such as --windows-fixture. Other .cjs files include real Electron applications.
TESTS = frozenset(f"client/test/{name}.cjs" for name in (
    "settings", "contracts", "notices", "updates", "installer", "install-win",
    "install-posix", "desktop-size", "obd-pair", "core", "surface",
))
TEST_COMMANDS = frozenset("node " + path.removeprefix("client/") for path in TESTS)
MANIFESTS = ("client/package.json", "client/package-lock.json")
DESKTOP_DIRS = ("web/desktop/rules/", "web/desktop/ui/")
DESKTOP_FILES = "web/desktopFiles.cjs"

# The VM in installer forwards ./installer.cjs but mocks ./install-*.cjs;
# install-posix builds the three module names at runtime.
DYNAMIC = {
    "client/test/installer.cjs": {"client/src/installer.cjs"},
    "client/test/install-posix.cjs": {f"client/src/install-{name}.cjs" for name in ("linux", "mac", "posix")},
}
REQUIRE = re.compile(r'''\brequire\s*\(\s*(['"`])(\.{1,2}/[\w./-]+)\1\s*\)''')
RELATIVE = re.compile(r'''(['"`])(\.{1,2}/[\w./-]+\.(?:[cm]?js|json|css|html|sh|ps1))\1''')
SURFACE = re.compile(r'''\bsurface\.(rules|text|file)\(\s*(['"])([\w.-]+)\2\s*\)''')


def ignored(rel: str) -> bool:
    if not rel.startswith("client/"):
        return False
    parts = rel.split("/")
    return (bool({"node_modules", ".generated", "bin", "dist"}.intersection(parts))
            or parts[-1] in (".gitignore", "VERSION") or parts[-1].split(".")[0].lower() == "readme")


def desktop_inputs(root: Path, files: list[str]) -> set[str]:
    """desktopFiles() enumerates both directories and derives the icon from BearLogo."""
    logo = "web/src/components/BearLogo.vue"
    inputs = {logo, "web/src/theme-tokens.css"}
    inputs.update(f for f in files if f.startswith(DESKTOP_DIRS))
    try:
        match = re.search(r'src="(/assets/brand/[\w.-]+\.png)"', (root / logo).read_text(errors="replace"))
    except OSError:
        match = None
    if match:
        inputs.add("web/public" + match[1])
    return inputs


def add_edges(rel: str, text: str, imports: set[str], reads: set[str], desktop: set[str]) -> None:
    """Extend the JS graph only for client modules and explicit desktop references."""
    client = rel.startswith("client/")
    if not client and "client/" not in text and "desktopFiles.cjs" not in text and "desktop/" not in text:
        return

    def target(spec: str) -> str | None:
        path = posixpath.normpath(posixpath.join(posixpath.dirname(rel), spec))
        if path.startswith("client/") and not ignored(path):
            return path
        if path == DESKTOP_FILES or path.startswith(DESKTOP_DIRS) or (client and path.startswith("web/src/")):
            return path
        return None

    # require.resolve() and paths read by fs are reads, not imports: the VM
    # fixtures do not run the referenced module's ordinary require chain.
    imports.update(p for m in REQUIRE.finditer(text) if (p := target(m[2])))
    reads.update(p for m in RELATIVE.finditer(text) if (p := target(m[2])))
    reads.update(DYNAMIC.get(rel, ()))
    if client:
        for kind, _, name in SURFACE.findall(text):
            reads.add(f"web/desktop/rules/{name}.json" if kind == "rules" else f"web/desktop/ui/{name}")
    # The signature contract consumes every byte. Tests using surface.rules()
    # indirectly need the named rules above, not every unrelated HTML page.
    if rel == "client/test/surface.cjs" or (not client and DESKTOP_FILES in imports):
        reads.update(desktop)
