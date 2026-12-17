import test from 'node:test';
import assert from 'node:assert/strict';
import { browserShortcut, buildShortcutItems, detectClientOS, isCrossPlatform, isEditableTarget, mapShortcutEvent } from './shortcuts.js';

test('detectClientOS and isCrossPlatform recognize macOS vs Windows/Linux', () => {
  assert.equal(detectClientOS({ platform: 'MacIntel' }), 'darwin');
  assert.equal(detectClientOS({ userAgentData: { platform: 'Windows' } }), 'windows');
  assert.equal(detectClientOS({ platform: 'Linux x86_64' }), 'linux');
  assert.equal(isCrossPlatform('windows', 'darwin'), true);
  assert.equal(isCrossPlatform('darwin', 'windows'), true);
  assert.equal(isCrossPlatform('darwin', 'linux'), true);
  assert.equal(isCrossPlatform('windows', 'linux'), false);
  assert.equal(isCrossPlatform('darwin', 'darwin'), false);
});

test('Windows/Linux client -> macOS target maps copy/cut/paste/select-all/undo/redo', () => {
  const cases = [
    [{ code: 'KeyC', ctrlKey: true }, ['MetaLeft', 'KeyC']],
    [{ code: 'KeyX', ctrlKey: true }, ['MetaLeft', 'KeyX']],
    [{ code: 'KeyV', ctrlKey: true }, ['MetaLeft', 'KeyV']],
    [{ code: 'KeyA', ctrlKey: true }, ['MetaLeft', 'KeyA']],
    [{ code: 'KeyZ', ctrlKey: true }, ['MetaLeft', 'KeyZ']],
    [{ code: 'KeyY', ctrlKey: true }, ['MetaLeft', 'ShiftLeft', 'KeyZ']],
    [{ code: 'KeyZ', ctrlKey: true, shiftKey: true }, ['MetaLeft', 'ShiftLeft', 'KeyZ']],
    [{ code: 'KeyS', ctrlKey: true }, ['MetaLeft', 'KeyS']],
  ];
  for (const [ev, expected] of cases) {
    const mapped = mapShortcutEvent(ev, { clientOS: 'windows', targetPlatform: 'darwin', enabled: true });
    assert.deepEqual(mapped?.codes, expected);
  }
  // Alt chords are never mangled
  assert.equal(mapShortcutEvent({ code: 'KeyC', ctrlKey: true, altKey: true }, { clientOS: 'windows', targetPlatform: 'darwin' }), null);
});

test('macOS client -> Windows/Linux target maps Cmd edit shortcuts and Redo differences', () => {
  assert.deepEqual(
    mapShortcutEvent({ code: 'KeyC', metaKey: true }, { clientOS: 'darwin', targetPlatform: 'windows' })?.codes,
    ['ControlLeft', 'KeyC'],
  );
  assert.deepEqual(
    mapShortcutEvent({ code: 'KeyV', metaKey: true }, { clientOS: 'darwin', targetPlatform: 'windows' })?.codes,
    ['ControlLeft', 'KeyV'],
  );
  // Cmd+Shift+Z -> Ctrl+Y on Windows, Ctrl+Shift+Z on Linux
  assert.deepEqual(
    mapShortcutEvent({ code: 'KeyZ', metaKey: true, shiftKey: true }, { clientOS: 'darwin', targetPlatform: 'windows' })?.codes,
    ['ControlLeft', 'KeyY'],
  );
  assert.deepEqual(
    mapShortcutEvent({ code: 'KeyZ', metaKey: true, shiftKey: true }, { clientOS: 'darwin', targetPlatform: 'linux' })?.codes,
    ['ControlLeft', 'ShiftLeft', 'KeyZ'],
  );
  // Same-platform passes through without remapping
  assert.equal(mapShortcutEvent({ code: 'KeyC', metaKey: true }, { clientOS: 'darwin', targetPlatform: 'darwin' }), null);
  assert.equal(mapShortcutEvent({ code: 'KeyC', ctrlKey: true }, { clientOS: 'windows', targetPlatform: 'windows' }), null);
  // Disabled switch passes through
  assert.equal(mapShortcutEvent({ code: 'KeyC', ctrlKey: true }, { clientOS: 'windows', targetPlatform: 'darwin', enabled: false }), null);
});

test('never intercepts ordinary webpage editors (inputs, textareas, contenteditable)', () => {
  const ime = { tagName: 'TEXTAREA' };
  const filePathInput = { tagName: 'INPUT', closest: () => ({ tagName: 'INPUT' }) };
  const clipTextarea = { tagName: 'TEXTAREA', closest: () => ({ tagName: 'TEXTAREA' }) };
  const richEditor = { tagName: 'DIV', isContentEditable: true };

  assert.equal(isEditableTarget(ime, ime), false);
  assert.equal(isEditableTarget(filePathInput, ime), true);
  assert.equal(isEditableTarget(clipTextarea, ime), true);
  assert.equal(isEditableTarget(richEditor, ime), true);

  assert.equal(
    mapShortcutEvent({ code: 'KeyC', ctrlKey: true, target: filePathInput }, { clientOS: 'windows', targetPlatform: 'darwin', imeElement: ime }),
    null,
  );
  assert.deepEqual(
    mapShortcutEvent({ code: 'KeyC', ctrlKey: true, target: ime }, { clientOS: 'windows', targetPlatform: 'darwin', imeElement: ime })?.codes,
    ['MetaLeft', 'KeyC'],
  );
});

test('shortcut palette adapts to target OS and excludes SAS / lock / session takeover', () => {
  for (const platform of ['windows', 'darwin', 'linux']) {
    const palette = buildShortcutItems(platform);
    const allItems = [...palette.editItems, ...palette.navItems];
    assert.ok(allItems.some(i => i.name === '复制'));
    assert.ok(allItems.some(i => i.name === '剪切'));
    assert.ok(allItems.some(i => i.name === '粘贴'));
    assert.ok(allItems.some(i => i.name === '全选'));
    assert.ok(allItems.some(i => i.name === '撤销'));
    assert.ok(allItems.some(i => i.name === '重做'));
    for (const item of allItems) {
      assert.doesNotMatch(item.name + item.hint, /安全注意|Ctrl \+ Alt \+ Del|锁屏|切换用户|接回|同屏查看/i);
    }
  }
});

test('browser navigation stays local while clipboard shortcuts go to the active desktop', () => {
  for (const key of ['KeyR', 'KeyT', 'KeyL', 'KeyW', 'KeyN', 'Tab']) {
    assert.ok(browserShortcut({code: key, ctrlKey: true}));
    assert.ok(browserShortcut({code: key, metaKey: true}));
    assert.equal(mapShortcutEvent({code: key, ctrlKey: true}, {clientOS: 'windows', targetPlatform: 'darwin'}), null);
  }
  assert.equal(browserShortcut({code: 'KeyC', ctrlKey: true}), false);
});
