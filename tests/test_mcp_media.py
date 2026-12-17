from __future__ import annotations

import base64
import io
import json
import wave
from pathlib import Path
from unittest.mock import AsyncMock

from PIL import Image

from app.config import Config
from app.llm.factory import BackendFactory
from app.mcp.manager import MCPManager
from app.mcp.permissions import build_tool_meta
from app.mcp.registry import register_mcp_tools
from app.mcp.types import MCPRawResult, MCPRawTool
from app.tools.base import ToolRegistry, ToolRuntimeContext


def media_config():
    provider = dict(baseUrl='https://example.invalid/v1', apiKey='test', models=[
        {'id': 'gpt-6.3-astra', 'input': ['text', 'image']},
        {'id': 'audio', 'input': ['text', 'image', 'audio']},
        {'id': 'vision', 'input': ['text', 'image']},
        {'id': 'text', 'input': ['text']},
    ])
    return Config.model_validate({
        'telegram': {'botToken': 'unused'}, 'memory': {'provider': 'builtin'},
        'models': {'primary': 'responses/audio', 'providers': {
            p: dict(provider, protocol=p) for p in ('responses', 'chat', 'anthropic')}},
        'mcp': {'enabled': True, 'servers': {'sample': {
            'enabled': True, 'approval': 'allow', 'transport': 'streamable_http', 'url': 'https://example.invalid/mcp',
        }}},
    })


def media_result():
    image, audio = io.BytesIO(), io.BytesIO()
    Image.new('RGB', (4, 4), 'purple').save(image, 'PNG')
    with wave.open(audio, 'wb') as f:
        f.setparams((1, 2, 16000, 0, 'NONE', ''))
        f.writeframes(b'\0' * 32000)
    return MCPRawResult(content=[
        {'type': 'text', 'text': 'Frame at 35.5 seconds.'},
        {'type': 'image', 'data': base64.b64encode(image.getvalue()).decode(), 'mimeType': 'image/png'},
        {'type': 'text', 'text': 'Audio samples [0, 16000) at 16000 Hz.'},
        {'type': 'audio', 'data': base64.b64encode(audio.getvalue()).decode(), 'mimeType': 'audio/x-wav'},
    ])


async def test_mcp_media_through_registry_and_model_adapters(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    cfg = media_config()
    manager = MCPManager(cfg)
    result = media_result()
    meta = build_tool_meta(cfg.mcp, cfg.mcp.servers['sample'], server_key='sample', used_names=set(),
                           raw_tool=MCPRawTool(name='inspect'))
    manager._tools[meta.public_name] = meta
    manager._all_tools = [meta]
    manager._clients['sample'] = AsyncMock(call_tool=AsyncMock(return_value=result))
    tools = ToolRegistry()
    register_mcp_tools(tools, manager)
    outcome = await tools.dispatch_outcome(meta.public_name, '{}', context=ToolRuntimeContext(source='web'))
    blocks = outcome.images
    assert [b['type'] for b in blocks] == ['text', 'image', 'text', 'audio'], outcome.content
    assert '35.5 seconds' in blocks[0]['text'] and '16000 Hz' in blocks[2]['text']
    for i in [1, 3]:
        assert result.content[i]['data'] not in outcome.content + json.dumps(blocks)
        assert Path(blocks[i]['path']).read_bytes() == base64.b64decode(result.content[i]['data'])
    factory = BackendFactory(cfg.models, None)
    messages = [{'role': 'user', 'content': blocks}]

    def render(name):
        backend, model, _ = factory.backend_for(name)
        payload = backend.build_payload(messages, model=model)
        return payload.get('input', payload.get('messages'))[-1]['content']

    for name in ('responses/gpt-6.3-astra', 'responses/audio', 'chat/audio'):
        sent = render(name)
        assert sent[1]['type'] in ('input_image', 'image_url')
        assert sent[3] == {'type': 'input_audio', 'input_audio': {'format': 'wav', 'data': result.content[3]['data']}}
    for name in ('responses/vision', 'chat/vision', 'anthropic/audio', 'responses/text'):
        sent = render(name)
        assert '未提供这段声音' in sent[3]['text']
        assert (sent[1]['type'] == 'input_text') == (name == 'responses/text')
    assert blocks[3]['type'] == 'audio'
    agent = ToolRuntimeContext(source='agent:worker', agent_session_uuid='worker')
    denied = await tools.dispatch_outcome(meta.public_name, '{}', context=agent)
    assert not denied.images and manager._clients['sample'].call_tool.await_count == 1
    cfg.mcp.servers['sample'].agent_access.mode = 'all'
    granted = await tools.dispatch_outcome(meta.public_name, '{}', context=agent)
    assert [b['type'] for b in granted.images] == ['text', 'image', 'text', 'audio']
    result.is_error = True
    assert not (await tools.dispatch_outcome(meta.public_name, '{}')).images


def test_mcp_audio_total_preserves_overflow_as_reference(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from app.mcp.output import _raw_result_to_text

    monkeypatch.chdir(tmp_path)
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as writer:
        writer.setparams((1, 2, 8000, 0, 'NONE', ''))
        writer.writeframes(bytes(95 * 16000))
    block = {'type': 'audio', 'data': base64.b64encode(buf.getvalue()).decode()}
    media = []
    text = _raw_result_to_text(MCPRawResult(content=[block, block]),
        SimpleNamespace(public_name='sample', server_key='s', original_tool_name='local'), 'call', media)
    assert len([item for item in media if item['type'] == 'audio']) == 1
    assert '未向模型提供' in text and len(list(tmp_path.rglob('*.wav'))) == 2
    from app.runtime.tool_media import limit_mcp_media
    merged = list(limit_mcp_media(media + media))
    assert [b['type'] for b in merged] == ['text', 'audio', 'text', 'text']
    assert '_media_bytes' not in merged[1] and '文件已保留' in merged[-1]['text']
