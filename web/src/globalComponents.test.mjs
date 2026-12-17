import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {globalComponentsModule, referencedNames, usedGlobalComponents} from '../globalComponents.mjs';

test('tags, kebab-case tags and quoted icon names all count as uses', () => {
  const names = referencedNames(`<template><el-button icon="Plus"><ArrowDown /><circle-close/></el-button>
    <component :is="item.icon" /></template><script>const icons = {a: 'Monitor'};</script>`);
  for (const name of ['ElButton', 'Plus', 'ArrowDown', 'CircleClose', 'Monitor']) assert.ok(names.has(name), name);
});

test('the build registers what the sources use plus the Element Plus plugins', async () => {
  const used = await usedGlobalComponents(fileURLToPath(new URL('.', import.meta.url)));
  for (const name of ['ElButton', 'ElDialog', 'ElTooltip', 'ElSelect', 'ElOption']) assert.ok(used.elementPlus.includes(name), name);
  for (const name of ['Plus', 'Delete', 'Loading']) assert.ok(used.icons.includes(name), name);
  assert.ok(!used.elementPlus.includes('ElCarousel') && !used.icons.includes('IceCreamRound'), 'unused names stay out');
  const code = globalComponentsModule(used);
  for (const plugin of ['ElLoading', 'ElMessage', 'ElMessageBox', 'ElNotification', 'ElInfiniteScroll', 'ElPopoverDirective']) assert.match(code, new RegExp(`\\b${plugin}\\b`));
});
