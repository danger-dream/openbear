import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import postcss from 'postcss';
import {resolveThemeValue, themeValues} from './testing/theme.mjs';
import { parse } from '@vue/compiler-sfc';
const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const css = path => path.endsWith('.vue') ? parse(read(path)).descriptor.styles.map(style => style.content).join('\n') : read(path);
const styles = Object.fromEntries(['./App.vue', './style.css', './mobile-inputs.css', './components/ConversationTree.vue', './views/consoleView/ConsoleComposer.vue', './views/consoleView/ConsoleView.vue', './references/ReferenceEditor.vue'].map(path => [path, postcss.parse(css(path))]));
const desktop = { width: 1440, height: 900, hover: 'hover', pointer: 'fine' };
const phone = { width: 390, height: 800, hover: 'none', pointer: 'coarse', 'any-pointer': 'coarse', ios: true };
// This verifies parsed CSS media boundaries/declarations, not simulated browser
// layout. Geometry/keyboard state and actual event handlers are tested separately.
function matches(query, env) {
  return query.split(',').some(part => [...part.matchAll(/\(([^)]+)\)/g)].every(([, atom]) => {
    const [key, value] = atom.split(':').map(text => text.trim());
    if (key === 'max-width') return env.width <= parseFloat(value);
    if (key === 'min-width') return env.width >= parseFloat(value);
    if (key === 'max-height') return env.height <= parseFloat(value);
    if (key === 'min-height') return env.height >= parseFloat(value);
    return env[key] === value;
  }));
}
function declarations(path, selector, env) {
  const result = {};
  styles[path].walkRules(rule => {
    if (!rule.selectors.includes(selector)) return;
    for (let parent = rule.parent; parent; parent = parent.parent) {
      if (parent.type !== 'atrule') continue;
      if (parent.name === 'media' && !matches(parent.params, env)) return;
      if (parent.name === 'supports' && parent.params === '(-webkit-touch-callout: none)' && !env.ios) return;
    }
    rule.walkDecls(decl => { result[decl.prop] = decl.value; });
  });
  return result;
}

test('desktop shell keeps full viewport height, square rail, rounded main pane and hover-only delete', () => {
  assert.equal(declarations('./style.css', 'html', desktop).height, '100%');
  assert.deepEqual(declarations('./style.css', 'html[data-openbear-mobile-viewport] .app-shell', desktop), {});
  const shell = declarations('./App.vue', '.app-shell', desktop);
  assert.equal(shell.height, undefined);
  assert.equal(shell.position, undefined);
  assert.equal(shell['--rail-width'], '60px');
  assert.equal(shell['--pane-width'], '256px');
  const rail = declarations('./App.vue', '.sidebar-rail', desktop);
  assert.equal(rail['border-radius'], undefined);
  assert.equal(rail['border-right'], '1px solid var(--ob-rail-divider)');
  const main = declarations('./App.vue', '.app-main', desktop);
  assert.equal(main['border-radius'], '16px');
  assert.equal(main.margin, '8px 8px 8px 0');
  assert.equal(declarations('./App.vue', '.mobile-app-bar', desktop).display, 'none');
  const composer = './views/consoleView/ConsoleComposer.vue';
  assert.equal(declarations(composer, '.tool-btn', desktop).width, '2rem');
  assert.equal(declarations(composer, '.send-button', desktop).height, '36px');
  assert.equal(declarations(composer, '.send-button svg', desktop).width, '1rem');
  assert.equal(declarations(composer, '.attachment-remove', desktop).opacity, '0');
  assert.equal(declarations(composer, ':deep(.reference-editor-content)', desktop)['font-size'], undefined);
  assert.equal(declarations('./components/ConversationTree.vue', '.tree-touch-more', desktop).display, 'none');
});

test('phone safe top is reserved once by main/bar, bottom by shell, and fixed floats share the translated shell', () => {
  const shell = declarations('./style.css', 'html[data-openbear-mobile-viewport] .app-shell', phone);
  assert.equal(shell.position, 'fixed'); assert.equal(shell.height, 'var(--mobile-viewport-height, 100dvh)');
  assert.equal(shell.transform, 'translateY(var(--mobile-viewport-top, 0px))'); assert.equal(shell['padding-top'], undefined);
  assert.equal(shell['padding-bottom'], 'env(safe-area-inset-bottom, 0px)');
  const chatShell = declarations('./style.css', 'html[data-openbear-mobile-viewport] .app-shell.is-console', phone);
  assert.equal(chatShell.background, 'var(--ob-chat-bg)');
  assert.equal(chatShell['padding-bottom'], undefined, 'chat retains the shell safe-area padding');
  assert.deepEqual(declarations('./style.css', 'html[data-openbear-mobile-viewport] .app-shell.is-console', desktop), {});
  const main = declarations('./App.vue', '.app-main', phone), bar = declarations('./App.vue', '.mobile-app-bar', phone);
  assert.equal(main['padding-top'], 'calc(48px + env(safe-area-inset-top, 0px))'); assert.equal(bar.height, main['padding-top']);
  assert.equal(declarations('./style.css', 'html[data-openbear-mobile-viewport] body', phone).overflow, 'hidden');
  const landscapeTouch = { ...phone, width: 844, height: 390 };
  assert.equal(declarations('./App.vue', '.mobile-app-bar', landscapeTouch).display, 'none');
  assert.equal(declarations('./style.css', 'html[data-openbear-mobile-viewport] .app-shell', landscapeTouch)['padding-top'], 'env(safe-area-inset-top, 0px)');
  assert.equal(declarations('./style.css', 'html[data-openbear-mobile-viewport] .app-shell.is-console', landscapeTouch).background, 'var(--ob-chat-bg)');
});

test('keyboard footer keeps browser geometry unshifted and limits the 6px offset to standalone', () => {
  const prefix = 'html[data-openbear-mobile-viewport][data-openbear-keyboard] .app-shell.is-console ';
  for (const width of [320,360,390,402,430,760]) {
    const env = {...phone,width};
    assert.deepEqual(declarations('./style.css', prefix + '.composer-shell', {...env,'display-mode':'browser'}), {'padding-bottom':'0'}, 'browser keyboard must not push the footer below the viewport');
    assert.deepEqual(declarations('./style.css', prefix + '.composer-shell', {...env,'display-mode':'standalone'}), {'padding-bottom':'0',transform:'translateY(6px)'}, 'only standalone retains the requested visual trial');
    assert.deepEqual(declarations('./style.css', prefix + '.composer-usage-summary', env), {'min-height':'24px','padding-top':'0'});
    assert.deepEqual(declarations('./style.css', prefix + '.context-usage-trigger', env), {height:'24px'});
    assert.equal(declarations('./views/consoleView/ConsoleComposer.vue', '.composer-shell', env).padding, '8px 12px 2px', 'usage and safe area sit below the editor');
    assert.equal(declarations('./views/consoleView/ConsoleComposer.vue', '.composer-usage-summary', env)['flex-wrap'], 'wrap');
  }
  for (const selector of ['.composer-shell','.composer-usage-summary','.context-usage-trigger']) {
    assert.deepEqual(declarations('./style.css', prefix + selector, desktop), {});
    assert.deepEqual(declarations('./style.css', prefix + selector, {...phone,width:844}), {});
  }
});

test('standalone chat with keyboard hidden uses only 16px of the bottom safe area without changing browser or keyboard rules', () => {
  const selector = 'html[data-openbear-mobile-viewport]:not([data-openbear-keyboard]) .app-shell.is-console';
  for (const width of [320,360,390,402,430,760]) {
    assert.deepEqual(declarations('./style.css', selector, {...phone,width,'display-mode':'standalone'}), {'padding-bottom':'max(0px, calc(env(safe-area-inset-bottom, 0px) - 16px))'});
    assert.deepEqual(declarations('./style.css', selector, {...phone,width,'display-mode':'browser'}), {});
  }
  assert.deepEqual(declarations('./style.css', selector, {...desktop,'display-mode':'standalone'}), {});
  assert.equal(declarations('./style.css', 'html[data-openbear-mobile-viewport][data-openbear-keyboard] .app-shell', phone)['padding-bottom'], '0');
});

test('touch targets are 44px with persistent remove/More visibility, zoom-safe input sizes and unchanged small icons', () => {
  for (const env of [phone, { ...phone, width: 1024 }, { ...desktop, width: 600 }]) {
    const composer = './views/consoleView/ConsoleComposer.vue';
    for (const selector of ['.tool-btn', '.attachment-remove']) {
      const value = declarations(composer, selector, env); assert.equal(value.width, '44px'); assert.equal(value.height, '44px');
    }
    const send = declarations(composer, '.send-button', env); assert.equal(send.width, '44px'); assert.equal(send.height, '44px');
    assert.equal(declarations(composer, '.attachment-remove', env).opacity, '1');
    assert.equal(declarations(composer, '.attachment-remove svg', env).width, '0.82rem');
    for (const selector of ['.reference-editor-content', '.reference-editor-placeholder']) {
      assert.equal(declarations(composer, `:deep(${selector})`, env)['font-size'], undefined, 'the shared input policy owns mobile typography');
      assert.equal(resolveThemeValue(declarations('./references/ReferenceEditor.vue', selector, desktop)['font-size'], themeValues()), '14px', 'desktop retains its original editor and placeholder size');
      const mobileSelector = selector === '.reference-editor-content' ? '[contenteditable]:not([contenteditable="false"])' : selector;
      assert.equal(declarations('./mobile-inputs.css', mobileSelector, env)['font-size'], env.ios ? '16px' : undefined, 'iOS retains zoom-safe inputs; a narrow desktop window does not force mobile typography');
    }
    assert.equal(declarations('./components/ConversationTree.vue', '.tree-touch-more', env).display, 'grid');
    assert.equal(declarations('./components/ConversationTree.vue', '.tree-context-menu button', env)['min-height'], '44px');
  }
});
