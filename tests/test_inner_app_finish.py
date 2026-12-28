"""A displayed answer closing the turn without another model request, and every case that must not."""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from app.agent.direct_finish import DirectFinish
from app.agent.loop import Agent
from app.agent.native_continuation import serialize_messages, validate_model_context
from app.inner_apps.present import register_present
from app.inner_apps.service import InnerApps
from app.inner_apps.store import Store
from app.llm.base import OpenBearLLMError
from app.llm.events import StreamEvent, ToolCall, Usage
from app.llm.openai_responses import _to_responses_input
from app.runtime.tool_result import ToolOutcome
from app.tools.base import ToolRegistry, ToolRuntimeContext, current_tool_context
from app.web_console.live_stream import _WebLiveStream, _WebStreamRenderer

SUMMARY = '占用最大的是 /data，126 GiB。'
RECEIPT = {'ok': True, 'finish': True, 'delivery': 'queued', 'appId': 'app_1', 'version': 1,
           'displayId': 'd_1', 'summary': SUMMARY}


def text(value, phase=''):
    return StreamEvent(kind='content', text=value, details={'answerStart': True, 'answerPhase': phase} if phase else {})


def calls(*items, before=(), native=()):
    """One model response that calls (name, args) tools."""
    batch = [ToolCall(f'c{i}_{name}', name, json.dumps(args)) for i, (name, args) in enumerate(items)]
    return [*before, StreamEvent(kind='tool_call', tool_calls=batch),
            *([StreamEvent(kind='native_output_item', native_output_items=list(native))] if native else []),
            StreamEvent(kind='usage', usage=Usage(output_tokens=5, total_tokens=5)),
            StreamEvent(kind='finish', finish_reason='tool_calls')]


SHOW = ('Present', {'action': 'show'})
DONE = [text('模型自己写的回答'), StreamEvent(kind='finish', finish_reason='stop')]


class Backend:
    def __init__(self, scripts, protocol='chat'):
        self.scripts, self.protocol, self.requests = list(scripts), protocol, []

    async def stream(self, messages, **options):
        self.requests.append([dict(m) for m in messages])
        for event in self.scripts.pop(0):
            if isinstance(event, Exception):
                raise event
            yield event


class Persister:
    def __init__(self, live):
        self.live, self.rows, self.contexts = live, [], []

    async def save_assistant(self, *, content, reasoning, signature, tool_calls, native_output_items=None):
        self.rows.append(SimpleNamespace(role='assistant', content=content, calls=bool(tool_calls),
                                         hidden=reasoning or signature, segment=self.live._assistant_segment))

    async def save_tool_result(self, *, tool_call_id, name, content, duration_ms=0):
        self.rows.append(SimpleNamespace(role='tool', content=content, calls=False))

    async def save_user(self, *, content, metadata=None):
        self.rows.append(SimpleNamespace(role='user', content=content, calls=False))

    async def save_native_context(self, *, messages):
        self.contexts.append(serialize_messages(messages))


async def publish(display, tool_call_id):
    return True


async def run(*scripts, receipt=None, results=None, register=True, protocol='chat', steer=(), **context):
    events, queue, steers = [], [], list(steer)
    outputs = {'Read': 'file', 'Edit': 'status: success', 'UserInteraction': '{"ok":true}',
               'Bash': 'status: ok\nexit_code: 0\noutput:\n1', 'Apps': '{"ok":true}', **(results or {})}
    receipts = iter([receipt] if isinstance(receipt, dict) else receipt or [RECEIPT])

    async def sink(event):
        events.append(event)
        return event

    def interject():
        queue.extend(steers)
        steers.clear()

    async def present(args):
        interject()
        value = next(receipts)
        if 'displayId' in value and register:
            shown = {k: value[k] for k in ('appId', 'version', 'displayId', 'summary')}
            current_tool_context().presentations[value['appId']] = shown | (register if isinstance(register, dict) else {})
        ok = value.get('ok') is True
        return ToolOutcome(json.dumps(value, ensure_ascii=False), 'completed' if ok else 'failed',
                           'reported' if ok else 'not_started', business_success=ok)

    registry = ToolRegistry()
    registry.add('Present', '', {'type': 'object', 'properties': {}}, present)
    for name, output in outputs.items():
        async def handler(args, output=output):
            interject()
            return output
        registry.add(name, '', {'type': 'object', 'properties': {}}, handler)

    def drain():
        items = queue[:]
        queue.clear()
        return items

    live = _WebLiveStream('chat', 1, event_sink=sink)
    await live.publish({'type': 'accepted', 'turnUuid': 'root'})
    renderer = _WebStreamRenderer(live)
    persister, backend = Persister(live), Backend(scripts, protocol)
    ctx = ToolRuntimeContext(**{'source': 'web', 'conversation_uuid': 'chat', 'presentations': renderer.presentations,
                                'publish_presentation': publish} | context)
    result = await Agent(backend, registry, retry_backoff_s=0).run(
        [{'role': 'user', 'content': '空间都被什么占了？'}], renderer, model='m', show_thinking=True,
        persister=persister, steer_drain=drain, tool_context=ctx)
    return SimpleNamespace(backend=backend, requests=len(backend.requests), result=result, rows=persister.rows,
                           contexts=persister.contexts, events=events,
                           final=next((e for e in reversed(events) if e['type'] == 'final'), {}))


async def test_conclusion_closes_the_turn_as_the_hosts_own_answer():
    r = await run(calls(SHOW, before=[StreamEvent(kind='reasoning', text='先想想', signature='sig')]))
    assert r.requests == r.result.model_calls == r.result.rounds == 1
    assert r.result.text == r.final['text'] == SUMMARY
    assert (r.final['answerType'], r.final['answerSource']) == ('final', 'runtime')
    assert not r.final['reasoning']
    assert [(row.role, row.calls) for row in r.rows] == [('assistant', True), ('tool', False), ('assistant', False)]
    assert r.rows[-1].content == SUMMARY and not r.rows[-1].hidden
    # The row binds to the conclusion's own segment, not to the text before the tool.
    assert f"assistant:draft:{r.rows[-1].segment}" == r.final['eventKey']
    assert r.result.usage.output_tokens == 5


@pytest.mark.parametrize('lead', ['我先画出来', SUMMARY])
@pytest.mark.parametrize('phase', ['', 'commentary', 'final_answer'])
async def test_text_before_the_call_neither_demotes_nor_shortens_the_conclusion(lead, phase):
    r = await run(calls(SHOW, before=[text(lead, phase)]))
    assert r.requests == 1
    assert (r.final['text'], r.final['answerType'], r.final['answerSource']) == (SUMMARY, 'final', 'runtime')
    assert f"assistant:draft:{r.rows[-1].segment}" == r.final['eventKey']


async def test_native_tool_turn_stays_whole_and_the_conclusion_follows_it():
    native = [{'type': 'reasoning', 'id': 'rs', 'encrypted_content': 'opaque'},
              {'type': 'function_call', 'call_id': 'c0_Present', 'name': 'Present', 'arguments': '{"action":"show"}'}]
    r = await run(calls(SHOW, native=native), protocol='responses')
    assert r.requests == 1
    context = r.contexts[-1]
    assert validate_model_context(context)
    assert context[1]['native_output_items'] == native
    assert context[-1]['content'] == SUMMARY and 'native_output_items' not in context[-1]
    sent = _to_responses_input([*context, {'role': 'user', 'content': '下一个问题'}])
    assert [item.get('type') or item['role'] for item in sent] == [
        'user', 'reasoning', 'function_call', 'function_call_output', 'assistant', 'user']


@pytest.mark.parametrize('earlier, receipts', [
    ([calls(('Read', {'path': 'a'}))], [RECEIPT]),
    ([calls(('Read', {'path': 'a'}), ('Read', {'path': 'b'})), calls(('Read', {'path': 'c'}))], [RECEIPT]),
    ([calls(('Present', {'action': 'find'}))], [{'ok': True, 'apps': []}, RECEIPT]),
])
async def test_reading_first_keeps_the_shortcut(earlier, receipts):
    r = await run(*earlier, calls(SHOW), receipt=receipts)
    assert r.requests == len(earlier) + 1 and r.final['text'] == SUMMARY


@pytest.mark.parametrize('finish, committed', [(True, True), (False, True), (True, False)])
async def test_the_real_present_tool_shows_first_and_then_closes(tmp_path, finish, committed):
    events, order = [], []

    async def sink(event):
        events.append(event)
        order.append(event['type'])
        if event['type'] == 'presentation' and committed:
            return {**event, 'opId': 'presentation:' + event['display']['displayId']}
        return event

    live = _WebLiveStream('chat', 1, event_sink=sink)
    await live.publish({'type': 'accepted', 'turnUuid': 'root'})
    renderer, registry = _WebStreamRenderer(live), ToolRegistry()
    service = SimpleNamespace(store=Store(tmp_path / 'apps'), workspace=tmp_path)
    service.queue = InnerApps.queue.__get__(service)
    register_present(registry, service)
    show = {'action': 'show', 'title': '空间分布', 'summary': SUMMARY, 'view': 'breakdown', 'finish': finish,
            'fields': {'label': 'name', 'value': 'used', 'unit': 'GiB', 'total': 300},
            'data': {'json': [{'name': '/data', 'used': 126}, {'name': '/var', 'used': 58}]}}
    persister, backend = Persister(live), Backend([calls(('Present', show)), DONE])
    ctx = ToolRuntimeContext(source='web', conversation_uuid='chat', turn_uuid='root', run_root_turn_uuid='root',
                             presentations=renderer.presentations, publish_presentation=renderer.publish_presentation)
    await Agent(backend, registry, retry_backoff_s=0).run(
        [{'role': 'user', 'content': '空间都被什么占了？'}], renderer, model='m', persister=persister, tool_context=ctx)
    final = next(e for e in events if e['type'] == 'final')
    closed = finish and committed
    assert len(backend.requests) == (1 if closed else 2)
    assert (final['text'], final['answerType']) == (SUMMARY if closed else '模型自己写的回答', 'final')
    assert order.count('presentation') == 1 and order.index('presentation') < order.index('final')
    assert 'presentations' not in final  # already shown by the tool, not attached a second time
    assert persister.rows[-1].content == final['text']


BREAK = OpenBearLLMError('stream reset', summary='断流', reason='network', retryable=True, status=0)


@pytest.mark.parametrize('scripts, options', [
    pytest.param([calls(SHOW)], {'receipt': {**RECEIPT, 'finish': False}}, id='not-asked'),
    pytest.param([calls(SHOW)], {'receipt': {**RECEIPT, 'finish': 'true'}}, id='not-a-boolean'),
    pytest.param([calls(SHOW)], {'receipt': {**RECEIPT, 'summary': ' '}}, id='no-conclusion'),
    pytest.param([calls(('Present', {'action': 'open'}))], {}, id='not-show'),
    pytest.param([calls(SHOW)], {'receipt': {**RECEIPT, 'delivery': ''}}, id='not-delivered'),
    pytest.param([calls(SHOW)], {'register': False}, id='not-registered'),
    pytest.param([calls(SHOW)], {'register': {'displayId': 'd_other'}}, id='another-display'),
    pytest.param([calls(SHOW)], {'register': {'version': 2}}, id='another-version'),
    pytest.param([calls(SHOW)], {'publish_presentation': None}, id='not-a-turn-the-user-started'),
    pytest.param([calls(SHOW, ('Read', {}))], {}, id='read-after-it'),
    pytest.param([calls(('Read', {}), SHOW)], {}, id='read-beside-it'),
    pytest.param([calls(('Edit', {'path': 'a'})), calls(SHOW)], {}, id='changed-a-file'),
    pytest.param([calls(('Bash', {'command': 'df -h'})), calls(SHOW)], {}, id='ran-any-command'),
    pytest.param([calls(('Apps', {'action': 'configure'})), calls(SHOW)], {}, id='configured-an-app'),
    pytest.param([calls(('Present', {'action': 'update'})), calls(SHOW)],
                 {'receipt': [{**RECEIPT, 'finish': False}, {**RECEIPT, 'displayId': 'd_2'}]}, id='updated-an-app'),
    pytest.param([calls(SHOW), calls(SHOW)],
                 {'receipt': [{**RECEIPT, 'finish': False}, {**RECEIPT, 'appId': 'app_2'}]}, id='second-display'),
    pytest.param([calls(SHOW), calls(SHOW)],
                 {'receipt': [{'ok': False, 'code': 'invalid_fields'}, RECEIPT]}, id='display-failed-before'),
    pytest.param([calls(('Edit', {'path': 'a'})), calls(('Read', {})), calls(SHOW)], {}, id='changed-then-read'),
    pytest.param([calls(('Read', {})), calls(SHOW)], {'results': {'Read': 'error: 文件不存在'}}, id='read-failed'),
    pytest.param([calls(('UserInteraction', {'action': 'confirm'})), calls(SHOW)], {}, id='user-answered'),
    pytest.param([calls(SHOW, before=[text('还有两个风险需要说明：' + '说明' * 20)])], {}, id='longer-text-written'),
    pytest.param([[*calls(SHOW)[:1], BREAK]], {}, id='stream-broke-after-the-call'),
])
async def test_everything_else_goes_back_to_the_model(scripts, options):
    r = await run(*scripts, DONE, **options)
    assert r.requests == len(scripts) + 1
    assert r.final['text'] == r.result.text == '模型自己写的回答'
    assert SUMMARY not in [row.content for row in r.rows if row.role == 'assistant']


async def test_an_interjection_is_answered_by_the_model_not_by_the_old_conclusion():
    r = await run(calls(SHOW), DONE, steer=['等下，只看 /var'])
    assert r.requests == 2 and r.result.steered == 1
    assert r.backend.requests[-1][-1] == {'role': 'user', 'content': '等下，只看 /var'}
    assert [row.role for row in r.rows] == ['assistant', 'tool', 'user', 'assistant']
    assert r.final['text'] == '模型自己写的回答'


async def test_a_conclusion_does_not_stand_in_for_an_earlier_interjection():
    r = await run(calls(('Read', {})), calls(SHOW), DONE, steer=['顺便说明清理的风险'])
    assert r.requests == 3 and r.result.steered == 1
    assert r.final['text'] == '模型自己写的回答'


async def test_the_finish_policy_still_decides():
    asked = []

    async def policy(value):
        asked.append(value)
        return {'action': 'continue', 'reason': 'work_items', 'message': '还有没收尾的项'} if len(asked) == 1 else {'action': 'close'}

    r = await run(calls(SHOW), DONE, finish_policy=policy)
    assert asked == [SUMMARY, '模型自己写的回答'] and r.requests == 2
    assert r.backend.requests[-1][-1]['content'] == '还有没收尾的项'

    asked[:] = ['']
    r = await run(calls(SHOW), finish_policy=policy)
    assert asked == ['', SUMMARY] and r.requests == 1


async def test_a_stop_after_the_display_adds_no_conclusion():
    r = await run(calls(SHOW), soft_stop_check=lambda: '用户停止')
    assert r.requests == 1 and r.result.halted_reason == 'soft_stop' and not r.final
    assert [row.role for row in r.rows] == ['assistant', 'tool']


@pytest.mark.parametrize('name, args, content, allowed', [
    ('Servers', {'action': 'disk_history'}, '{"ok":true}', True),
    ('Servers', {'action': 'exec', 'params': {'command': 'df -B1'}}, '{"ok":true}', False),
    ('Bash', {'command': 'df -h'}, 'status: ok\nexit_code: 0', False),
    ('Present', {'action': 'read'}, '{"ok":true}', True),
    ('Present', {'action': 'open'}, '{"ok":true}', False),
    ('Apps', {'action': 'describe'}, '{"ok":true}', True),
    ('Apps', {'action': 'call'}, '{"ok":true}', False),
    ('Servers', {'action': 'write_file'}, '{"ok":true}', False),
    ('Memory', {'resource': 'entry', 'action': 'get'}, '{"ok":true}', True),
    ('Memory', {'resource': 'entry', 'action': 'set'}, '{"ok":true}', False),
    ('Memory', {'resource': 'entry', 'action': 'get'}, '{"ok": false, "error": "not_found"}', False),
    ('Agent', {'action': 'start'}, '{"ok":true}', False),
    ('mcp__other__search', {}, '[]', False),
])
def test_what_counts_as_reading(name, args, content, allowed):
    turn = DirectFinish()
    turn.observe(name, json.dumps(args), ToolOutcome(content, 'completed', 'reported'))
    turn.observe('Present', '{"action":"show"}', ToolOutcome(json.dumps(RECEIPT), 'completed', 'reported', True))
    context = ToolRuntimeContext(presentations={'app_1': RECEIPT}, publish_presentation=publish)
    assert turn.conclusion(context) == (SUMMARY if allowed else '')
