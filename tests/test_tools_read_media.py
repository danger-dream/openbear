from __future__ import annotations

import asyncio
import base64
import json
import os
import shutil
import subprocess
import wave
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

from app.llm.multimodal import for_model_media, to_openai_responses_content
from app.tools import file_audio, file_media
from app.tools.base import ToolRegistry, ToolRuntimeContext
from app.tools.file_state import FileStateStore
from app.tools.files import register_file_tools
from tests.test_conversation_files import site as site
from tests.test_web_admin import web_env as web_env


@pytest.fixture
def read(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    tools = ToolRegistry()
    register_file_tools(tools, store=FileStateStore(), output_limit_bytes=2048)

    async def dispatch(**args):
        return await tools.dispatch_outcome('Read', json.dumps(args), context=ToolRuntimeContext(session_uuid='mine'))

    return dispatch


def wav(path, seconds=1):
    with wave.open(str(path), 'wb') as stream:
        stream.setparams((1, 2, 8000, 0, 'NONE', ''))
        stream.writeframes(b'\x10\x01' * int(8000 * seconds))
    return Path(path).read_bytes()


async def test_read_wave_without_extension_and_without_ffmpeg(read, monkeypatch):
    monkeypatch.setenv('PATH', '')
    original = wav('blob')
    first = await read(path='blob')
    assert first.business_success is True, first.content
    assert json.loads(first.content)['duration_seconds'] == 1
    assert 'base64' not in first.content
    [block] = first.images
    cached = Path(block['path'])
    assert cached.parent.parts[-2:] == ('audio', 'mine')
    assert cached.read_bytes() == original
    assert (await read(path='blob')).images == first.images
    wav('blob', 0.5)
    assert (await read(path='blob')).images != first.images
    Path('blob').unlink()
    assert cached.read_bytes() == original
    sent = to_openai_responses_content(first.images)[0]['input_audio']
    assert sent['format'] == 'wav' and base64.b64decode(sent['data']) == original


async def test_read_mixed_preserves_indexes_when_an_entry_fails(read):
    Path('text').write_text('first line\nsecond line\n')
    Image.new('RGB', (20, 20), 'red').save('left.png')
    Image.new('RGB', (20, 20), 'blue').save('right.png')
    wav('voice.wav')
    Path('broken.wav').write_bytes(b'not a wave')
    entries = [{'path': p} for p in ('left.png', 'text', 'broken.wav', 'voice.wav', 'right.png')]
    entries[1].update(offset=1, limit=1)
    result = await read(reads=entries)
    assert 'second line' in result.content and 'first line' not in result.content
    assert 'reads[3] broken.wav' in result.content and '音频格式无效' in result.content
    assert 'base64' not in result.content
    assert [b['type'] for b in result.images] == ['text', 'image', 'text', 'audio', 'text', 'image']
    for label, block, idx in zip(result.images[::2], result.images[1::2], [1, 4, 5], strict=True):
        name = entries[idx-1]['path']
        assert f'reads[{idx}]' in label['text'] and name in label['text']
        assert block['name'] == name and Path(block['path']).read_bytes() == Path(name).read_bytes()
    repeated = await read(reads=entries)
    assert '文件未变化' in repeated.content and repeated.images == result.images
    messages = [{'role': 'user', 'content': result.images, 'openbear_context_source': {'kind': 'execution'}}]
    for inputs, protocol in [(['text'], 'chat'), (['image', 'text'], 'anthropic'), (['audio'], 'responses')]:
        backend = SimpleNamespace(protocol=protocol, input_modalities=inputs)
        rendered = for_model_media(messages, backend, 'test')[0]['content']
        assert ('未提供这张图片' in str(rendered[1])) == ('image' not in inputs)
        assert ('未提供这段声音' in str(rendered[3])) == ('audio' not in inputs)
    assert result.images[3]['type'] == 'audio'


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='needs FFmpeg')
@pytest.mark.parametrize('ext,encoder', [('mp3', 'libmp3lame'), ('aac', 'aac'), ('m4a', 'aac'),
                                         ('flac', 'flac'), ('ogg', 'libvorbis'), ('opus', 'libopus')])
async def test_read_encoded_audio_sniffs_header_and_keeps_original(read, ext, encoder):
    target = Path(f'voice.{ext}')
    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=550:duration=0.75',
                    '-c:a', encoder, str(target)], check=True)
    target.rename('saved-attachment')
    original = Path('saved-attachment').read_bytes()
    result = await read(path='saved-attachment')
    assert result.business_success, result.content
    [block] = result.images
    assert block['mime_type'] == 'audio/wav'
    assert json.loads(result.content)['duration_seconds'] == pytest.approx(0.75, abs=0.08)
    with wave.open(block['path']) as sample:
        assert sample.getframerate() == 24000 and sample.getsampwidth() == 2
        assert any(sample.readframes(sample.getnframes()))
    assert original == Path('saved-attachment').read_bytes()


async def test_mixed_text_and_media_budgets_are_independent(read, monkeypatch):
    raw = wav('short.wav')
    Image.new('RGB', (10, 10), 'blue').save('last.png')
    Path('long.txt').write_text('x' * 60 + '\n' + 'y\n' * 2000)
    monkeypatch.setattr('app.tools.files.MediaBudget', lambda: file_media.MediaBudget(remaining=len(raw)+200))
    out = await read(reads=[{'path': p} for p in ['long.txt', 'short.wav', 'short.wav', 'last.png']])
    assert '达到输出上限' in out.content and '剩余媒体额度不足' in out.content
    assert [b.get('name') for b in out.images[1::2]] == ['short.wav', 'last.png']


async def test_duration_limit_never_silently_cuts_the_recording(read):
    wav('long.wav', 181)
    wav('minute.wav', 61)
    wav('short.wav', 1)
    alone = await read(path='long.wav')
    assert not alone.images and '180 秒' in alone.content
    out = await read(reads=[{'path': 'minute.wav'}] * 3 + [{'path': 'short.wav'}])
    assert '合计超过 180 秒' in out.content
    assert [b['name'] for b in out.images[1::2]] == ['minute.wav', 'minute.wav', 'short.wav']


async def test_audio_safety_and_missing_decoder(read, monkeypatch):
    monkeypatch.setenv('PATH', '')
    os.mkfifo('pipe.wav')
    Path('bad.ogg').write_bytes(b'#EXTM3U\nfile:///etc/passwd')
    Path('sample.flac').write_bytes(b'fLaC' + bytes(128))
    data = wav('short.wav')
    Path('short.wav').write_bytes(data[:-512])
    with Path('big.mp3').open('wb') as stream:
        stream.write(b'ID3\x04')
        stream.truncate(20 * 1024 * 1024 + 1)
    for name, error in [('pipe.wav', 'FIFO'), ('bad.ogg', '音频格式无效'), ('sample.flac', 'FFmpeg'),
                        ('short.wav', '不完整'), ('big.mp3', '20 MiB')]:
        out = await read(path=name)
        assert not out.images and error in out.content, out.content
    assert not Path('data/tool_artifacts/audio').exists()


async def test_cancel_cleans_decoder_and_input(read, monkeypatch):

    Path('sample.ogg').write_bytes(b'OggS' + bytes(32))
    running = asyncio.Event()
    proc = SimpleNamespace(pid=7654321, returncode=None)
    work = []

    async def communicate():
        if proc.returncode is None:
            running.set()
            await asyncio.Event().wait()
        return b'', b''

    def stop(pid):
        assert pid == proc.pid
        proc.returncode = -9

    async def spawn(*args, **kwargs):
        work.append(Path(args[args.index('-i')+1]))
        return proc

    proc.communicate = communicate
    monkeypatch.setattr(file_audio.asyncio, 'create_subprocess_exec', spawn)
    monkeypatch.setattr(file_audio.processes, 'kill_process_group', stop)
    task = asyncio.create_task(read(path='sample.ogg'))
    await asyncio.wait_for(running.wait(), 3)
    assert work[0].is_file()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert proc.returncode == -9 and not work[0].parent.exists()
    assert proc.pid not in file_audio.processes._PROCS


async def test_cache_only_removable_if_source_is_intact(site, tmp_path):
    from tests.test_conversation_files import delete, get, preview, run

    source = tmp_path / 'voice.wav'
    original = wav(source)
    await run(site, 'Read', {'path': str(source)})
    cached = next((tmp_path / 'data/tool_artifacts/audio').rglob('*.wav'))
    [entry] = (await get(site))['items']
    assert entry['canOpen'] and entry['kind'] == 'cache'
    plan = await preview(site)
    assert plan['count'] == 1
    wav(source, 0.5)
    assert (await delete(site, plan))['cleanup']['skipped'] == 1
    assert cached.read_bytes() == original


def test_audio_snapshot_is_verified_before_replay_and_replaced_if_corrupt(tmp_path):
    from app.tools.file_media import _snapshot, AudioInput
    from app.mcp.output import _media_format
    source = tmp_path / 'original.wav'
    data = wav(source)
    assert _media_format('audio', data, 'audio/wav') == ('audio/wav', '.wav')
    assert _media_format('audio', data[:44], 'audio/wav') is None
    assert _media_format('audio', b'ID3' + bytes(200), 'audio/mpeg') is None
    media = AudioInput(source, data, 1)
    path = _snapshot(tmp_path, media)
    path.write_bytes(data[:-2] + b'xx')
    block = {'type': 'audio', 'mime_type': media.mime, 'path': str(path)}
    assert to_openai_responses_content([block])[0]['type'] == 'input_text'
    assert _snapshot(tmp_path, media).read_bytes() == data
    assert to_openai_responses_content([block])[0]['type'] == 'input_audio'
