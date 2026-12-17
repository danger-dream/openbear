#!/usr/bin/env python3
"""Check runtime dependencies at install time, including the bundled browser worker.

Older updaters always invoke this filename, even when the browser is disabled.
"""

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path


def validate(root):
    folder = root / "app/browser/pyworker/resources"
    for name in (
        "injected.js",
        "bridge.js",
        "keys.json",
        "provenance.json",
        "LICENSE",
        "NOTICE",
        "ThirdPartyNotices.txt",
    ):
        if not (folder / name).is_file():
            raise SystemExit("Browser resource missing: " + name)
    provenance = json.loads((folder / "provenance.json").read_text())
    if hashlib.sha256((folder / "injected.js").read_bytes()).hexdigest() != provenance["sha256"]:
        raise SystemExit("Browser injected resource checksum mismatch")
    json.loads((folder / "keys.json").read_text())
    print("Browser Python CDP worker resources ready (no Node/npm required)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path)
    parser.add_argument("--config", type=Path)
    parser.add_argument("--if-enabled", action="store_true")
    args = parser.parse_args()
    root = args.root or Path(__file__).resolve().parent.parent
    config = args.config or root / "openbear.json"
    if not args.if_enabled:
        validate(root)
        return
    data = json.loads(config.read_text()) if config.exists() else {}
    if data.get("browser", {}).get("enabled", False):
        validate(root)
    # install.sh passes --config after refreshing apt. The 0.17.0 web updater
    # calls this hook without it; newer updaters prepare media before stopping.
    if args.root and os.environ.get("OPENBEAR_BROWSER_CHECK_ONLY") != "1":
        installer = Path(__file__).with_name("install_ffmpeg.py")
        try:
            subprocess.run([sys.executable, str(installer), *(["--index-ready"] if args.config else [])], check=True)
        except (OSError, subprocess.SubprocessError) as exc:
            print(f"FFmpeg 安装失败，继续安装 OpenBear：{exc}", file=sys.stderr)


if __name__ == "__main__":
    main()
