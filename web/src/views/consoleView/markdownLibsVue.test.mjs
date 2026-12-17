import test from 'node:test';
import assert from 'node:assert/strict';
import {register} from 'node:module';

register(`data:text/javascript,${encodeURIComponent(`
 export function load(url, context, nextLoad) {
  if (url.endsWith('.css')) return {format:'module', source:'export default {};', shortCircuit:true};
  return nextLoad(url, context);
 }
`)}`, {parentURL: import.meta.url});
const {computed} = await import('vue');
await import('./markdownLibsVue.js');
const {loadMarkdownLibs, markdownLibsVersion} = await import('./markdownLibs.js');

test('what rendered before the lazy libraries arrived renders again', async () => {
  let runs = 0;
  const rendered = computed(() => { runs += 1; return markdownLibsVersion(); });
  const before = rendered.value;
  await loadMarkdownLibs();
  assert.ok(rendered.value > before);
  assert.equal(runs, 2);
});
