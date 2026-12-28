"""Best-effort media dependency for the Debian/Ubuntu installer and web updater."""

import argparse
import os
import shutil
import subprocess
import sys


def available():
    if not shutil.which('ffmpeg'):
        return False
    try:
        return subprocess.run(['ffmpeg', '-version'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=5).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def ensure_ffmpeg(*, index_ready):
    if available():
        return
    if shutil.which('apt-get'):
        options = ['-o', 'Acquire::Retries=0', '-o', 'Acquire::http::Timeout=10', '-o', 'Acquire::https::Timeout=10',
                   '-o', 'DPkg::Lock::Timeout=5']
        env = dict(os.environ, DEBIAN_FRONTEND='noninteractive', NEEDRESTART_MODE='l')
        try:
            # install.sh already refreshed the index. Web updates may start with no lists at all.
            if not index_ready:
                subprocess.run(['apt-get', 'update', *options], stdin=subprocess.DEVNULL, env=env, timeout=45)
            install = ['apt-get', 'install', *options, '-y', '--no-install-recommends', '--no-remove', '--no-upgrade']
            # Bound network waits without interrupting dpkg halfway through a transaction.
            subprocess.run([*install, '--download-only', 'ffmpeg'], stdin=subprocess.DEVNULL, env=env,
                           timeout=150, check=True)
            subprocess.run([*install, '--no-download', 'ffmpeg'], stdin=subprocess.DEVNULL, env=env, check=True)
            if available():
                return
        except (OSError, subprocess.SubprocessError) as exc:
            print(f'FFmpeg: {exc}', file=sys.stderr)
    print('未能自动安装 FFmpeg，主控仍可使用。读取压缩音频或提取视频片段前请安装 ffmpeg。', file=sys.stderr)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--index-ready', action='store_true')
    ensure_ffmpeg(index_ready=parser.parse_args().index_ready)
