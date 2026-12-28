"""Bind sandboxed desktop pages to Web assets without giving npm the signing key."""
from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path
import re

if __package__:
    from .build_client import signing_key
else:
    from build_client import signing_key

CONTEXT = b'OpenBear Desktop Web UI\0v1\0'


def encoded(data):
    return base64.b64encode(data).decode('ascii')


def canonical(obj):
    return json.dumps(obj, ensure_ascii=True, separators=(',', ':'), sort_keys=True).encode('ascii')


def signed_asset(source, key, expected=None):
    """Sign reviewed source bytes only, never generated JS or files returned by a builder."""
    web = source / 'web'

    def read(path):
        data = path.read_bytes()
        if (path.resolve() != path.absolute() or not path.is_file() or not data
                or expected is not None and hashlib.sha256(data).hexdigest() != expected.get(path.relative_to(source).as_posix())):
            raise ValueError(f'Invalid desktop resource: {path.name}')
        return data

    files = {}
    for section, suffix in [('ui', 'html|css|js'), ('rules', 'json')]:
        for path in (web / 'desktop' / section).iterdir():
            if not re.fullmatch(rf'[a-z][a-z0-9-]*\.({suffix})', path.name):
                raise ValueError(f'Unexpected desktop resource: {path.name}')
            data = read(path)
            if section == 'rules':
                json.loads(data)
            files[f'{section}/{path.name}'] = encoded(data)
    logo = re.search(rb'src="/(assets/brand/[\w.-]+\.png)"', read(web / 'src/components/BearLogo.vue'))
    if not logo or not {'ui/downloads.html', 'ui/settings.html', 'ui/notice.html'} <= set(files):
        raise ValueError('Missing desktop resources')
    files['.generated/icon.png'] = encoded(read(web / 'public' / logo.group(1).decode('ascii')))
    files['.generated/theme.css'] = encoded(read(web / 'src/theme-tokens.css'))
    build = hashlib.sha256(canonical(files)).hexdigest()[:16]
    raw = canonical({'schema': 1, 'build': build, 'files': files})
    asset = canonical({'body': encoded(raw), 'signature': encoded(key.sign(CONTEXT + raw))})
    if len(asset) > 2 << 20 or len(files) > 96:
        raise ValueError('Desktop surface exceeds the supported limit')
    return build, asset


if __name__ == '__main__':
    root = Path(__file__).resolve().parents[1]
    if (Path.home() / '.config/openbear/client-signing/development.pem').exists():
        print(signed_asset(root, signing_key(False, create=False))[1].decode('ascii'))
