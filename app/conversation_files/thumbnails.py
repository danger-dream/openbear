"""Decode one bounded raster frame from an already checked file descriptor."""
from __future__ import annotations

import hashlib
import struct
from io import BytesIO

from PIL import IcoImagePlugin, Image, ImageOps

MAX_BYTES = 20 * 1024 * 1024
MAX_PIXELS = 20_000_000
_EDGE = 432
_FORMATS = ('PNG', 'JPEG', 'GIF', 'WEBP', 'AVIF', 'BMP', 'ICO')


def render(stream, digest='') -> bytes | None:
    try:
        # Bound the read even if a live file grows after stat. Snapshots must
        # still contain the bytes addressed by their blob key.
        data = stream.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES or (digest and hashlib.sha256(data).hexdigest() != digest):
            return None
        if data.startswith(b'\x00\x00\x01\x00'):
            # Pillow loads the selected ICO frame during open(), before the
            # normal size check. Check its embedded PNG/DIB header first.
            frame = IcoImagePlugin.IcoFile(BytesIO(data)).entry[0]
            with Image.open(BytesIO(data[frame.offset:]), formats=('PNG', 'DIB')) as embedded:
                if embedded.width > 256 or embedded.height > 512:  # DIB includes the mask
                    return None
        with Image.open(BytesIO(data), formats=_FORMATS) as image:
            if (image.format not in _FORMATS or image.width * image.height > MAX_PIXELS
                    or max(image.size) > 32768):
                return None
            image.thumbnail((_EDGE, _EDGE), Image.Resampling.LANCZOS)
            ImageOps.exif_transpose(image, in_place=True)
            # Re-encode even small originals. No animation, EXIF or arbitrary
            # metadata from the source should be served with a thumbnail.
            with image.convert('RGBA') as tile:
                tile.info.clear()
                output = BytesIO()
                tile.save(output, format='WEBP', quality=82, method=3)
                return output.getvalue()
    except (OSError, ValueError, SyntaxError, IndexError, KeyError, OverflowError, struct.error,
            Image.DecompressionBombError, Image.DecompressionBombWarning):
        return None
