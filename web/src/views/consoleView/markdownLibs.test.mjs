import test from 'node:test';
import assert from 'node:assert/strict';
import {renderMarkdown} from '../../references/rendererHarness.mjs';
import {loadMarkdownLibs, markdownLibsVersion} from './markdownLibs.js';

test('common grammars highlight at once; others and formulas render plainly until loaded', async () => {
  assert.match(renderMarkdown('```python\ndef main():\n    pass\n```'), /hljs-keyword/);
  assert.match(renderMarkdown('```powershell\nGet-ChildItem -Path C:\\\n```'), /hljs-built_in/);
  const haskell = '```haskell\nmain :: IO ()\nmain = putStrLn "hi"\n```';
  const formula = '公式 $a^2+b^2=c^2$ 结束';
  assert.doesNotMatch(renderMarkdown(haskell), /hljs-/);
  assert.match(renderMarkdown(formula), /md-math-pending">a\^2\+b\^2=c\^2</);
  const before = markdownLibsVersion();
  await loadMarkdownLibs();
  assert.ok(markdownLibsVersion() > before, 'rendering is told to run again');
  assert.match(renderMarkdown(haskell), /hljs-/, 'cached plain output is not reused');
  assert.match(renderMarkdown(formula), /class="katex"/);
});
