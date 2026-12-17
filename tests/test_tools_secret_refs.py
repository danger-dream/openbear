"""Credentials a command names: resolved at run time, injected as environment, masked in output."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.servers import remote
from app.tools import secret_refs
from app.tools.base import ToolRegistry
from app.tools.bash import register_bash_tool


class FakeMemory:
    def __init__(self):
        self.secrets = {
            'example-git': [{'key': 'username', 'value': 'demo-user'}, {'key': 'password', 'value': 'pw-secret-123'}, {'key': 'port', 'value': '22'}],
            'download.example.org tools.sh 下载认证': [{'key': 'password', 'value': 'dl-pass-9876'}],
            'single': [{'key': 'token', 'value': 'tok-abcdef'}],
        }
        self.touched = []

    async def tool_call(self, endpoint, payload):
        assert endpoint == 'secret' and payload['action'] == 'get'
        name = payload['name']
        if name not in self.secrets:
            return {'ok': False, 'error': 'not_found', 'item': None}
        return {'ok': True, 'item': {'id': list(self.secrets).index(name) + 1, 'name': name, 'kv': self.secrets[name]}}

    async def touch_secret(self, sec_id):
        self.touched.append(sec_id)


async def test_resolve_takes_fields_whole_names_with_dots_and_single_field_secrets():
    mem = FakeMemory()
    env = await secret_refs.resolve(mem, {'PW': 'example-git.password', 'DL': 'download.example.org tools.sh 下载认证', 'TOK': '@secret/single'})
    assert env == {'PW': 'pw-secret-123', 'DL': 'dl-pass-9876', 'TOK': 'tok-abcdef'}
    assert sorted(mem.touched) == [1, 2, 3]
    assert await secret_refs.resolve(mem, None) == {} and await secret_refs.resolve(mem, {}) == {}


@pytest.mark.parametrize('refs,code,hint', [
    ({'PW': 'nope'}, 'secret_not_found', 'nope'),
    ({'PW': 'example-git'}, 'secret_field_required', 'username、password'),
    ({'PW': 'example-git.pass'}, 'secret_field_not_found', 'username、password'),
    ({'1PW': 'single'}, 'invalid_secret_env_name', '1PW'),
    ({'PW': ''}, 'invalid_secret_ref', 'PW'),
    (['single'], 'invalid_secrets', 'secrets'),
])
async def test_resolve_says_what_is_wrong_without_values(refs, code, hint):
    with pytest.raises(secret_refs.SecretRefError) as caught:
        await secret_refs.resolve(FakeMemory(), refs)
    assert caught.value.code == code and hint in caught.value.message
    assert 'pw-secret-123' not in str(caught.value)


def test_output_mask_holds_a_possible_start_until_the_next_chunk():
    mask = secret_refs.OutputMask({'PW': 'pw-secret-123', 'PORT': '22'})
    out = mask.feed(b'login pw-se') + mask.feed(b'cret-123 port 22 pw') + mask.flush()
    assert out.decode() == 'login [凭据:PW] port [凭据:PORT] pw'
    assert mask.text('x pw-secret-123 y') == 'x [凭据:PW] y'
    assert secret_refs.OutputMask({'PORT': '22'})


async def test_bash_injects_secrets_and_keeps_their_values_out_of_output_and_log():
    reg = ToolRegistry()
    register_bash_tool(reg, secret_source=FakeMemory)
    out = await reg.dispatch('Bash', json.dumps({'command': 'printf "%s\\n" "$PW"; printf "%s" "$PW" | rev; echo; echo "user=$USERNAME_X port=$PORT_X"',
                                                 'secrets': {'PW': 'example-git.password', 'USERNAME_X': 'example-git.username', 'PORT_X': 'example-git.port'}}))
    assert 'status: ok' in out and '[凭据:PW]' in out and '321-terces-wp' in out
    assert 'pw-secret-123' not in out
    log_path = next(line.split(': ', 1)[1] for line in out.splitlines() if line.startswith('output_path: '))
    assert 'pw-secret-123' not in Path(log_path).read_text() and '[凭据:PW]' in Path(log_path).read_text()
    assert 'user=[凭据:USERNAME_X] port=[凭据:PORT_X]' in out


async def test_bash_secrets_are_for_the_main_controller_only():
    from app.tools.base import ToolRuntimeContext
    reg = ToolRegistry()
    register_bash_tool(reg, secret_source=FakeMemory)
    out = await reg.dispatch('Bash', json.dumps({'command': 'echo "$PW"', 'secrets': {'PW': 'example-git.password'}}),
                             context=ToolRuntimeContext(task_uuid='task-1', agent_session_uuid='agent-1'))
    assert out.startswith('error: secrets_main_controller_only') and 'pw-secret-123' not in out


def test_output_mask_counts_bytes_as_the_node_does():
    assert secret_refs.OutputMask({'PW': '密码'}).text('口令是密码') == '口令是[凭据:PW]'
    assert secret_refs.OutputMask({'PW': 'ab'})


async def test_bash_refuses_an_unknown_secret_before_running():
    reg = ToolRegistry()
    register_bash_tool(reg, secret_source=FakeMemory)
    out = await reg.dispatch('Bash', json.dumps({'command': 'echo ran', 'secrets': {'PW': 'example-git'}}))
    assert out.startswith('error: secret_field_required') and 'ran' not in out
    reg = ToolRegistry()
    register_bash_tool(reg)
    assert (await reg.dispatch('Bash', json.dumps({'command': 'echo ran', 'secrets': {'PW': 'single'}}))).startswith('error: secrets_unavailable')


async def test_servers_tool_hands_secrets_to_the_node_and_masks_what_comes_back():
    from types import SimpleNamespace

    from app.tools.servers import ServersTool
    seen = []

    async def brief(owner):
        return [{'id': 's1', 'name': 's1', 'profile': {}, 'live': {'m': {}}}]

    async def run(owner, sid, command, **kwargs):
        seen.append(('exec', command, kwargs.get('env')))
        value = kwargs['env']['PW']
        return {'ok': True, 'exitCode': 0, 'timedOut': False, 'stdout': f'got {value}\n', 'stderr': value, 'effectState': 'observed'}

    async def job_start(owner, sid, command, **kwargs):
        seen.append(('job', command, kwargs.get('env')))
        return {'ok': True, 'job': {'id': 'j1'}}
    service = SimpleNamespace(brief=brief, exec=run, job_start=job_start)
    tool = ServersTool(service, FakeMemory)

    async def origin(ctx):
        return None
    tool.origin = origin
    result = (await tool.exec(1, {'serverId': 's1', 'command': 'echo "got $PW"', 'secrets': {'PW': 'example-git.password'}}, None))['results'][0]
    assert result['stdout'] == 'got [凭据:PW]\n' and result['stderr'] == '[凭据:PW]'
    await tool.do_job_start(1, 's1', {'serverId': 's1', 'command': 'run "$PW"', 'secrets': {'PW': 'example-git.password'}}, None)
    assert seen == [('exec', 'echo "got $PW"', {'PW': 'pw-secret-123'}), ('job', 'run "$PW"', {'PW': 'pw-secret-123'})]
    with pytest.raises(Exception) as caught:
        await tool.exec(1, {'serverId': 's1', 'command': 'true', 'secrets': {'PW': 'missing'}}, None)
    assert caught.value.error == 'secret_not_found' and '凭据库里没有' in caught.value.message


def test_ssh_scripts_set_secrets_inside_the_script():
    import subprocess
    line, body = remote.script('printf "%s|" "$PW"', 'linux', env={'PW': "it's $(secret)"})
    assert "it's" not in line and 'export PW=' in body.decode()
    real = subprocess.run(['sh', '-c', remote.UNIX_COMMAND], input=body, capture_output=True)
    assert real.stdout.decode().split('\n', 1)[1] == "it's $(secret)|"
    _, ps_body = remote.script('Write-Output $env:PW', 'windows', env={'PW': "a'b"})
    assert ps_body.decode().startswith("$env:PW = 'a''b'\n")


async def test_server_list_shows_the_owners_remark():
    import datetime as dt
    from types import SimpleNamespace

    from app.tools.servers import ServersTool
    items = [{'id': 's1', 'name': 'HyperPods-广东', 'region': 'CN', 'profile': {'group': '国内', 'remark': '国内公网不通，只能经组网访问'}},
             {'id': 's2', 'name': 'plain', 'region': 'US', 'profile': {'group': 'Tier 1', 'remark': ''}}]

    async def listing(owner):
        return {'items': items}

    async def zone():
        return dt.UTC
    tool = ServersTool(SimpleNamespace(list=listing, zone=zone))
    for params in ({}, {'compact': True}):
        rows = {r['id']: r for r in (await tool.do_list(1, params))['items']}
        assert rows['s1']['remark'] == '国内公网不通，只能经组网访问' and 'remark' not in rows['s2']


def test_mask_never_exposes_overlap_or_split_values_in_spool(tmp_path, monkeypatch):
    from app.tools import bash
    monkeypatch.setattr(bash, '_artifact_dir', lambda: tmp_path)
    env = {'A': 'abcd', 'B': 'abcdefgh', 'C': 'ghijk', 'D': '22'}
    raw = b'x abcdefghijk 22 abcd'
    want = 'x [凭据:B][凭据:C] [凭据:D] [凭据:A]'
    for cut in range(len(raw) + 1):
        mask = secret_refs.OutputMask(env)
        assert (mask.feed(raw[:cut]) + mask.feed(raw[cut:]) + mask.flush()).decode() == want
    assert mask.text(raw.decode()) == want
    buf = bash.SpoolingTextBuffer(inline_limit=256, mask=secret_refs.OutputMask(env))
    for byte in raw:
        buf.append(bytes([byte]))
    buf.close()
    assert buf.render_preview() == Path(buf.output_path).read_text() == want


@pytest.mark.parametrize('padding, truncated', [(131060, False), (131061, False), (131062, True)])
async def test_ssh_masks_before_collecting_the_bounded_preview(padding, truncated):
    from app.instances.servers import _process

    secret = '演示-long-example-credential'
    args = ['/bin/bash', '-c', f'printf "%{padding}s%s" "" "$PW"; printf "%{padding}s%s" "" "$PW" >&2']
    result = await _process(args, env={'PW': secret}, mask_env={'PW': secret})
    assert result['truncated'] is truncated
    for stream in ('stdout', 'stderr'):
        assert '演示' not in result[stream] and '[凭据:' in result[stream]


async def test_ssh_script_masks_value_split_by_the_raw_output_limit(monkeypatch):
    from app.instances import servers

    secret = 'example-not-a-real-password-12345'
    command, body = remote.script('printf "%131040s%s" "" "$PW"', 'linux', env={'PW': secret})
    process = servers._process

    async def local_shell(args, **kwargs):
        assert args[0] == 'ssh'
        return await process(['/bin/bash', '-s'], **kwargs)

    monkeypatch.setattr(servers, '_process', local_shell)
    target = {'host': '192.0.2.1', 'port': 2222, 'username': 'test', 'auth': 'password', 'password': 'test-login'}
    raw = await servers._ssh(None, target, command, stdin=body, mask_env={'PW': secret})
    output = remote.result(raw, 'linux')['stdout']
    assert output.endswith('[凭据:PW]') and secret[:9] not in output
