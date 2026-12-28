import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parse, compileTemplate, compileStyle } from '@vue/compiler-sfc';
import postcss from 'postcss';

const dir = dirname(fileURLToPath(import.meta.url));
const views = 'MemoryView SecretsView DocsView SkillsView McpView SettingsHubView SettingsView ChannelsView TemplateView RathAgentsView SessionsView StatisticsView LogsView LoginView InstallAppView'.split(' ');
const roles = new Set();
postcss.parse(readFileSync(join(dir, '../theme-tokens.css'), 'utf8')).walkDecls(/^--ob-/, decl => roles.add(decl.prop.slice(5)));
const literal = /#[\da-f]{3,8}\b|rgba?\(\s*\d+\s*,\s*\d+/i;
const neutralUtility = /(?<![\w-])(?:bg|text|border|ring|outline|placeholder|divide)-(?:white|black|zinc|slate|gray|neutral)(?:-\d+)?(?:\/[^\s"']+)?/;

test('all 15 owned view templates and styles compile with contract-backed colors', () => {
  for (const name of views) {
    const filename = join(dir, `${name}.vue`);
    const source = readFileSync(filename, 'utf8');
    const { descriptor, errors } = parse(source, { filename });
    assert.deepEqual(errors, [], `${name}: invalid Vue SFC`);
    assert.ok(descriptor.template, `${name}: template retained`);
    const template = compileTemplate({ source: descriptor.template.content, filename, id: name });
    assert.deepEqual(template.errors, [], `${name}: template compile`);
    assert.doesNotMatch(descriptor.template.content, neutralUtility, `${name}: literal neutral utility`);
    assert.doesNotMatch(source, /--ob---ob-/, `${name}: broken palette reference`);
    assert.doesNotMatch(source, /\b(?:bg|text|border)-\[#[\da-f]+\]/i, `${name}: literal utility color`);
    for (const [index, style] of descriptor.styles.entries()) {
      const result = compileStyle({ source: style.content, filename, id: `data-v-${name}`, scoped: style.scoped });
      assert.deepEqual(result.errors, [], `${name}: style ${index} compile`);
      const css = postcss.parse(result.code, { from: filename });
      css.walkDecls(decl => {
        if (name !== 'StatisticsView' || decl.prop !== '--stat-cyan') {
          assert.doesNotMatch(decl.value, literal, `${name}: fixed CSS color in ${decl.prop}`);
        }
      });
    }
    for (const token of source.matchAll(/--ob-([\w-]+)/g)) {
      const role = token[1];
      assert.ok(roles.has(role), `${name}: undefined palette role ${token[0]}`);
    }
  }
});

test('statistics keeps differentiated chart series and semantic outcome colors', () => {
  const stats = readFileSync(join(dir, 'StatisticsView.vue'), 'utf8');
  assert.match(stats, /const COLORS = \["#087af5", "#7656d6", "#16a36a", "#df8b0b", "#0e98a7", "#e5484d"/);
  assert.match(stats, /--stat-green:var\(--ob-success\)/);
  assert.match(stats, /--stat-red:var\(--ob-danger\)/);
  assert.match(stats, /--stat-bg:var\(--ob-bg\)/);
  assert.doesNotMatch(stats, /html\.dark \.statistics-view/);
  const channels = readFileSync(join(dir, 'ChannelsView.vue'), 'utf8');
  assert.match(channels, /\.mac-primary-button \{\s*background: var\(--ob-chat-selected\);\s*color: var\(--ob-chat-text\)/);
  assert.match(channels, /\.mobile-channel-pill\.is-active \{\s*background: var\(--ob-chat-selected\);\s*border-color: var\(--ob-border-strong\);\s*color: var\(--ob-chat-text\)/);
});
