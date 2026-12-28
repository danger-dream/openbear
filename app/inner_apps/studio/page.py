"""Single-file, fixed-data snapshots and isolated draft renders share an offline SDK."""
from __future__ import annotations

import importlib.util
import os
import shutil
import signal
import subprocess
import sys
import tempfile
from datetime import UTC, datetime
from html import escape
from pathlib import Path

from ..present import _source, _view_script
from ..store import encode
from .files import decode
from .manifest import PYTHON, Problem, check_private, validate_args

_HEAD = '''<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline';img-src data: blob:;font-src data:;media-src data: blob:;base-uri 'none';form-action 'none';frame-src {frames}">
'''
_STYLE = '''<style>
:root{color-scheme:light dark;--ob-chat-panel:white;--ob-chat-text:#303034;--ob-chat-subtle:#66666c;--ob-chat-border:#2222;--ob-chat-selected:#2221;--ob-chat-hover:#2221;--ob-accent:#08796e}
@media(prefers-color-scheme:dark){:root{--ob-chat-panel:#252527;--ob-chat-text:#dddde1;--ob-chat-subtle:#aaaab0;--ob-chat-border:#fff2;--ob-chat-selected:#fff2;--ob-chat-hover:#fff1;--ob-accent:#53cfba}}
:root{--ob-bg:var(--ob-chat-panel);--ob-fg:var(--ob-chat-text);--ob-text:var(--ob-fg);--ob-muted:var(--ob-chat-subtle);--ob-border:var(--ob-chat-border)}
body{margin:8px;background:var(--ob-bg);color:var(--ob-fg);font:14px/1.5 -apple-system,'PingFang SC',sans-serif;overflow-wrap:anywhere}
input,textarea,select,button{font:inherit;max-width:100%;accent-color:var(--ob-accent)}button{cursor:pointer}
img,svg,video,canvas{max-width:100%}@media(max-width:600px){input,select,textarea{font-size:16px!important}}
</style>'''
_SDK = r'''<script>
(()=>{
 /* local SDK */
 const {data,cases}=JSON.parse(document.getElementById('snapshot').textContent);
 const media=matchMedia('(prefers-color-scheme:dark)'),calls=[];
 const context=()=>({theme:media.matches?'dark':'light',width:innerWidth,height:innerHeight,colors:{},readonly:!cases,
   capabilities:{ask:!!cases,call:!!cases,watch:!!cases,state:!!cases,operations:Object.keys(cases||{})}});
 const apply=localSdk(data,{},context());
 media.addEventListener('change',()=>apply(context()));addEventListener('resize',()=>apply(context()));
 if(cases){
   window.__calls=calls;
   const tasks=new Map();
   ob.call=async(name,args={})=>{
     const record=JSON.stringify([name,args]);
     if(record.length>131072||calls.length>=12)throw Error();
     calls.push(record);
     if(!Object.hasOwn(cases,name))throw Error();
     const {mode,result}=cases[name];
     if(!mode)return {result:structuredClone(result)};
     const runId='preview_'+calls.length;
     const done={runId,seq:2,state:'completed',steps:[],progress:null,outputs:[],result,error:null};
     tasks.set(runId,done);
     return {operation:name,mode,...structuredClone(done),...(mode==='task'?{state:'queued',seq:1,result:null}:{})};
   };
   ob.ask=async()=>false;
   ob.watch=(runId,after,fn)=>{
     if(typeof after==='function'){fn=after;after=0}
     if(typeof fn!=='function')throw TypeError('需要提供回调');
     const value=tasks.get(runId) || {state:'error',error:'无此示例任务'};
     let cancelled=false;
     queueMicrotask(()=>{if(!cancelled)fn(structuredClone(value))});
     return ()=>{cancelled=true};
   };
 }else{
   addEventListener('DOMContentLoaded',()=>{
     for(const el of document.querySelectorAll('[onclick]'))if(/\bob\s*\.\s*(ask|watch|call)\s*\(/.test(el.getAttribute('onclick')))el.remove();
   });
 }
})();
</script>'''


def _frame(source, data, cases=None):
    payload = encode({'data': data, 'cases': cases}).replace('<', r'\u003c')
    page = _HEAD.format(frames="'none'") + _STYLE
    if cases is None:
        page += '<style>[data-ob-online],[data-ob-action]{display:none!important}</style>'
    sdk = _SDK.replace('/* local SDK */', _view_script('localSdk'), 1)
    page += '<script type="application/json" id="snapshot">' + payload + '</script>' + sdk + source
    return ('<iframe title="应用快照" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="'
            + escape(page) + '"></iframe>')


def offline(doc):
    if doc['view'] == 'html' and not doc['trusted']:
        raise ValueError('permission_required')
    title, summary = escape(doc['title']), escape(doc['summary'])
    timestamp = datetime.fromtimestamp(doc['sampledAt'] / 1000, UTC).strftime('%Y-%m-%d %H:%M UTC')
    source = _source(doc)
    check_private({'html': source})
    html = (_HEAD.format(frames='about:') + '<title>' + title + '</title>' + _STYLE + '''<style>
body{margin:0}main{margin:auto;max-width:960px;padding:12px}h1{font-size:19px;margin:0}p{font-size:15px;margin:6px 0}
small{color:var(--ob-muted)}iframe{display:block;width:100%;height:80vh;border:0;margin-top:8px}
</style></head><body><main>''' + f'<h1>{title}</h1><p>{summary}</p><small>离线快照 · {timestamp} · 仅保留本地交互，聊天、刷新与后台操作不可用。</small>'
            + _frame(source, doc.get('data', {})) + '</main></body></html>')
    return html.encode()


def portable_page(doc):
    if doc['view'] == 'html':
        return doc['html']
    # Scope, capacity, source labels and sampling time belong to a measurement.
    keys = {'label', 'value', 'id', 'parent', 'previous', 'unit', 'time', 'timeZone', 'series', 'metrics', 'columns', 'target'}
    if doc['view'] == 'relation':
        keys.add('source')
    fields = {k: v for k, v in doc['fields'].items() if k in keys}
    source = _source(doc | {'fields': fields})
    head, marker, tail = source.rpartition('\nmountChart(')
    if not marker:
        raise ValueError('dependency_missing')
    return (head + '\nif ((ob.data?.nodes ?? ob.data)?.length) {' + marker + tail.removesuffix('</script>')
            + '} else document.getElementById("plot").textContent="尚无数据，请提供本机数据。";</script>')


def _launch(frame, browser):
    python = sys.executable if importlib.util.find_spec('playwright') else '/usr/bin/python3'
    if not Path(python).is_file():
        return {'status': 'unavailable'}
    with tempfile.TemporaryDirectory(prefix='ob-check-') as tmp:
        proc = subprocess.Popen([python, '-IB', str(Path(__file__).with_name('_render.py')), browser],
                                env={'HOME': tmp, 'TMPDIR': tmp, 'LANG': 'C.UTF-8', 'PATH': '/usr/bin:/bin'},
                                start_new_session=True, cwd=tmp, stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            output, _ = proc.communicate(frame.encode(), timeout=15)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
            raise Problem('render_timeout', 'html') from None
        if proc.returncode:
            raise Problem('render_failed', 'html')
        return decode(output)


def render(source, sample, cases, actions):
    browser = shutil.which('google-chrome') or shutil.which('chromium')
    if not browser or os.name != 'posix':
        return {'status': 'unavailable'}
    index = {item['name']: item for item in actions}
    # Never expose the manifest, bindings or real run ids to the preview. Match
    # the owner's result envelope, including a queued receipt for task mode.
    mocks = {name: {'result': cases[name].get('result'),
                    'mode': op.get('mode', 'call') if op['handler'] == PYTHON else None}
             for name, op in index.items()}
    report = _launch(_frame(source, sample, mocks), browser)
    for raw in report.pop('calls', []):
        record = decode(raw)
        if not isinstance(record, list) or len(record) != 2 or not isinstance(record[0], str) or record[0] not in index:
            raise Problem('invalid_operation', 'html')
        validate_args(index[record[0]], record[1])
    return report
