"""Bounded local audio inputs for Read. Only decoded audio goes to the model."""
from __future__ import annotations

import asyncio
import io
import os
import tempfile
import wave
from dataclasses import dataclass
from pathlib import Path

from app.tools import processes
from app.tools.base import current_tool_context
from app.tools.file_state import FileToolError

MAX_AUDIO_SECONDS = 180
_RATE = 24_000
_SUFFIXES = {'.wav', '.wave', '.mp3', '.aac', '.m4a', '.flac', '.ogg', '.oga', '.opus'}


@dataclass(frozen=True)
class AudioInput:
    path: Path
    data: bytes
    duration: float
    mime: str = 'audio/wav'


def audio_format(path: Path, header: bytes) -> str | None:
    if header.startswith((b'RIFF', b'RF64')) and header[8:12] == b'WAVE':
        return 'wav'
    if header.startswith(b'fLaC'):
        return 'flac'
    if header.startswith(b'OggS'):
        return 'ogg'
    suffix = path.suffix.lower()
    if header[4:8] == b'ftyp' and (header[8:12] in (b'M4A ', b'M4B ') or suffix == '.m4a'):
        return 'mov'
    if header.startswith(b'ID3') and header[3:4] in (b'\x02', b'\x03', b'\x04'):
        return 'aac' if suffix == '.aac' else 'mp3'
    if len(header) >= 2 and header[0] == 0xff:
        if header[1] & 0xf6 == 0xf0:
            return 'aac'
        if header[1] & 0xe6 == 0xe2:
            return 'mp3'
    if suffix in _SUFFIXES:
        raise FileToolError(f'音频格式无效或文件已损坏: {path}')
    return None


def pcm_wave_duration(data: bytes) -> float | None:
    with wave.open(io.BytesIO(data), 'rb') as reader:
        count, rate = reader.getnframes(), reader.getframerate()
        if reader.getsampwidth() != 2 or reader.getnchannels() not in (1, 2) or rate > 48000:
            return None
        if count > rate * MAX_AUDIO_SECONDS:
            raise FileToolError(f'音频超过 {MAX_AUDIO_SECONDS} 秒，请先在本地截取所需片段。')
        if not count or len(reader.readframes(count)) != count * 2 * reader.getnchannels():
            raise FileToolError('音频为空或不完整。')
        return count / rate


async def _decode(data: bytes, fmt: str) -> bytes:
    # M4A may have its index at the end, so it needs a seekable input. Force the
    # demuxer and never pass user-supplied paths, playlists or URLs to FFmpeg.
    with tempfile.TemporaryDirectory(prefix='openbear-read-') as directory:
        source = Path(directory) / 'input'
        await asyncio.to_thread(source.write_bytes, data)
        try:
            proc = await asyncio.create_subprocess_exec(
                'ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-threads', '1',
                '-protocol_whitelist', 'file', '-f', fmt, '-i', str(source),
                '-map', '0:a:0', '-vn', '-sn', '-dn', '-t', str(MAX_AUDIO_SECONDS + 1),
                '-ac', '2', '-ar', str(_RATE), '-f', 's16le', 'pipe:1',
                stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL, start_new_session=True,
                env={'PATH': os.environ.get('PATH', os.defpath)},
            )
        except FileNotFoundError:
            raise FileToolError('读取此音频需要 FFmpeg，请安装 ffmpeg 或提供 16 位 PCM WAV。') from None
        ctx = current_tool_context()
        processes.register(proc.pid, command='ffmpeg: Read audio', chat_id=ctx.chat_id,
                           session_uuid=ctx.session_uuid, task_uuid=ctx.task_uuid, source=ctx.source,
                           turn_uuid=ctx.turn_uuid, run_root_turn_uuid=ctx.run_root_turn_uuid)
        try:
            async with asyncio.timeout(30):
                pcm, _ = await proc.communicate()
        except TimeoutError:
            raise FileToolError('音频解码超时，请先在本地截取较短的片段。') from None
        finally:
            if proc.returncode is None:
                processes.kill_process_group(proc.pid)
                await proc.communicate()
            processes.unregister(proc.pid)
    if proc.returncode or not pcm:
        raise FileToolError('音频无效、已损坏或无法解码。')
    if len(pcm) > _RATE * 4 * MAX_AUDIO_SECONDS:
        raise FileToolError(f'音频超过 {MAX_AUDIO_SECONDS} 秒，请先在本地截取所需片段。')
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as writer:
        writer.setparams((2, 2, _RATE, 0, 'NONE', ''))
        writer.writeframes(pcm)
    return buf.getvalue()


async def load_audio(path: Path, data: bytes, fmt: str) -> AudioInput:
    if fmt == 'wav':
        try:
            duration = await asyncio.to_thread(pcm_wave_duration, data)
        except (EOFError, wave.Error):
            duration = None
        if duration is not None:
            return AudioInput(path, data, duration)
    wav = await _decode(data, fmt)
    return AudioInput(path, wav, (len(wav) - 44) / (_RATE * 4))


def mp3_duration(data: bytes) -> float | None:
    """Require complete Layer III frames, not just an ID3 tag or sync prefix."""
    pos = 0
    if data.startswith(b'ID3'):
        if len(data) < 10 or any(n >= 128 for n in data[6:10]):
            return None
        pos = 10 + sum(n << shift for n, shift in zip(data[6:10], (21, 14, 7, 0)))
        if data[3] == 4 and data[5] & 16:
            pos += 10
    seconds = 0.0
    while pos < len(data):
        if len(data) - pos == 128 and data.startswith(b'TAG', pos):
            break
        if len(data) - pos < 4 or data[pos] != 255 or data[pos+1] & 0xe6 != 0xe2:
            return None
        version = (data[pos+1] >> 3) & 3
        index, sample = data[pos+2] >> 4, (data[pos+2] >> 2) & 3
        if version == 1 or not 1 <= index <= 14 or sample == 3:
            return None
        rates = ((32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320) if version == 3
                 else (8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160))
        hz = (44100, 48000, 32000)[sample] // {3: 1, 2: 2, 0: 4}[version]
        samples = 1152 if version == 3 else 576
        pos += samples * 125 * rates[index-1] // hz + ((data[pos+2] >> 1) & 1)
        if pos > len(data):
            return None
        seconds += samples / hz
    return seconds if 0 < seconds <= MAX_AUDIO_SECONDS else None
