import test from 'node:test';
import assert from 'node:assert/strict';
import {Window} from 'happy-dom';
import {renderMarkdown} from '../../references/rendererHarness.mjs';
import {appendLiveParagraph, LIVE_CARET, renderLiveParagraph} from './liveParagraph.js';

test('plain prose after a structured answer is rendered once and appended before the same caret', () => {
  const prefix = '## 检查\n\n- **一**\n- 二\n\n';
  let calls = 0;
  const render = (...args) => { calls++; return renderMarkdown(...args); };
  const root = new Window().document.createElement('div');
  let frame, previous;
  for (const text of ['中', '中文', '中文 English', '中文 English 2，', '中文 English 2，继续。']) {
    frame = renderLiveParagraph(frame, prefix + text, [], 0, render);
    const expected = renderMarkdown(prefix + text, {live:true});
    assert.equal(frame.html, expected);
    const html = expected.slice(0,-5) + LIVE_CARET + '</p>\n';
    if (!previous) root.innerHTML = html;
    else {
      const node = root.lastElementChild.firstChild, caret = root.lastElementChild.lastChild;
      assert.equal(appendLiveParagraph(root, previous, html), true);
      assert.equal(root.lastElementChild.firstChild, node);
      assert.equal(node.data, text);
      assert.equal(root.lastElementChild.lastChild, caret);
    }
    previous = html;
  }
  assert.equal(calls,1);
  root.lastElementChild.firstChild.data='changed';
  assert.equal(appendLiveParagraph(root,previous,previous.replace(LIVE_CARET, 'x'+LIVE_CARET)), false);
});

test('streaming matches a full parse at every character and after replacements and library changes', () => {
  const samples = [
    '你好  world  继续\n换行\n\n接着 **强调**、`code` 和 😀。',
    'Heading\n---\n\n列 | 标题\n--- | ---\n1 | 2\n\n普通结尾',
    '文本  \n下一行\n\n```js\nconst a = 3;\n\n文本\n```\n\n后续文字',
    '网址 example.com/test 和 https://example.org 以及 [标题][ref]\n\n[ref]: https://example.com',
    '图 ![预览](workspace/artifacts/preview.png)\n\n中文后缀',
    '文字\n\n&copy; <b>比较</b> ... $x^2$ \n\n文本\n\n引用[文件](openbear://ref/file/1)',
    '普通段落\n\n    abcd\n\n新段落\n\n安全文本<script>alert(1)</script>',
  ];
  let frame;
  for (const sample of samples) {
    let source = '';
    for (const char of sample) {
      source += char;
      frame = renderLiveParagraph(frame, source, [], 1, renderMarkdown);
      assert.equal(frame.html,renderMarkdown(source,{live:true}),source);
    }
  }
  frame = renderLiveParagraph(frame,'文字',[],1,renderMarkdown);
  assert.equal(renderLiveParagraph(frame,'文字追加',[],2,()=> 'reloaded').html,'reloaded');
  assert.equal(renderLiveParagraph(frame,'文字追加',[{}],1,()=> 'references').html,'references');
});
