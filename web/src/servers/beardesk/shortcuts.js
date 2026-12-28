// Bidirectional Windows/Linux <-> macOS shortcut mapping for ordinary authorized desktops.
// Never intercepts ordinary webpage editors (inputs, textareas, contenteditable) outside the remote IME element.

const COMMON_EDIT_KEYS = new Set([
  'KeyA', // Select all
  'KeyC', // Copy
  'KeyX', // Cut
  'KeyV', // Paste
  'KeyZ', // Undo (and Shift+Z Redo)
  'KeyS', // Save
  'KeyF', // Find
]);

const BROWSER_KEYS = new Set(['KeyW', 'KeyT', 'KeyR', 'KeyL', 'KeyN', 'KeyP', 'Tab']);
export function browserShortcut(e) {
  return e.code === 'F5' || ((e.ctrlKey || e.metaKey) && !e.altKey && BROWSER_KEYS.has(e.code));
}

export function detectClientOS(nav = typeof navigator !== 'undefined' ? navigator : null) {
  const raw = String(nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || '').toLowerCase();
  if (/mac|darwin|iphone|ipad|ipod/.test(raw)) return 'darwin';
  if (/win/.test(raw)) return 'windows';
  return 'linux';
}

export function isCrossPlatform(clientOS, targetPlatform) {
  const clientMac = clientOS === 'darwin';
  const targetMac = targetPlatform === 'darwin';
  return clientMac !== targetMac;
}

// Guard: never hijack standard browser shortcuts inside webpage inputs/editors (files, clipboard, search, dialogs).
export function isEditableTarget(target, imeElement = null) {
  if (!target || target === imeElement) return false;
  if (typeof target.closest === 'function') {
    const editable = target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], .monaco-editor, .ProseMirror');
    if (editable && editable !== imeElement) return true;
  }
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

/**
 * Maps a local keydown event to a remote key sequence when local OS and target platform differ.
 * Returns null if the event should be sent as a normal physical key without remapping.
 */
export function mapShortcutEvent(event, { clientOS = 'linux', targetPlatform = 'linux', enabled = true, imeElement = null } = {}) {
  if (!enabled || !event?.code) return null;
  if (isEditableTarget(event.target, imeElement)) return null;
  if (!isCrossPlatform(clientOS, targetPlatform)) return null;

  const clientMac = clientOS === 'darwin';
  const targetMac = targetPlatform === 'darwin';
  const { code, ctrlKey = false, metaKey = false, altKey = false, shiftKey = false } = event;

  // Never remap Alt-chorded shortcuts (e.g. Alt+Ctrl, Option+Cmd) to avoid mangling OS/app chords.
  if (altKey) return null;

  // Case 1: Windows / Linux client -> macOS target
  if (!clientMac && targetMac) {
    if (!ctrlKey || metaKey) return null;
    // Windows Redo (Ctrl + Y) -> macOS Redo (Cmd + Shift + Z)
    if (code === 'KeyY' && !shiftKey) {
      return { codes: ['MetaLeft', 'ShiftLeft', 'KeyZ'], label: '⌘ + ⇧ + Z' };
    }
    // Undo / Redo / Copy / Cut / Paste / Select All / Save / Find / etc.
    if (COMMON_EDIT_KEYS.has(code)) {
      const codes = shiftKey ? ['MetaLeft', 'ShiftLeft', code] : ['MetaLeft', code];
      return { codes, label: `⌘ + ${shiftKey ? '⇧ + ' : ''}${code.replace('Key', '')}` };
    }
    return null;
  }

  // Case 2: macOS client -> Windows / Linux target
  if (clientMac && !targetMac) {
    if (!metaKey || ctrlKey) return null;
    // macOS Redo (Cmd + Shift + Z) -> Windows Ctrl + Y, Linux Ctrl + Shift + Z
    if (code === 'KeyZ' && shiftKey) {
      if (targetPlatform === 'windows') {
        return { codes: ['ControlLeft', 'KeyY'], label: 'Ctrl + Y' };
      }
      return { codes: ['ControlLeft', 'ShiftLeft', 'KeyZ'], label: 'Ctrl + Shift + Z' };
    }
    if (COMMON_EDIT_KEYS.has(code)) {
      const codes = shiftKey ? ['ControlLeft', 'ShiftLeft', code] : ['ControlLeft', code];
      return { codes, label: `Ctrl + ${shiftKey ? 'Shift + ' : ''}${code.replace('Key', '')}` };
    }
    return null;
  }

  return null;
}

/**
 * Ordinary desktop shortcut palette adapted to target platform.
 * Explicitly excludes secure-desktop / SAS / lock / session-takeover actions.
 */
export function buildShortcutItems(targetPlatform = 'linux') {
  const mac = targetPlatform === 'darwin';
  const win = targetPlatform === 'windows';
  const cmd = mac ? 'MetaLeft' : 'ControlLeft';
  const label = mac ? '⌘' : 'Ctrl';
  const metaName = mac ? '⌘' : win ? 'Win' : 'Super';

  const editItems = [
    { name: '复制', hint: `${label} + C`, codes: [cmd, 'KeyC'] },
    { name: '剪切', hint: `${label} + X`, codes: [cmd, 'KeyX'] },
    { name: '粘贴', hint: `${label} + V`, codes: [cmd, 'KeyV'] },
    { name: '全选', hint: `${label} + A`, codes: [cmd, 'KeyA'] },
    { name: '撤销', hint: `${label} + Z`, codes: [cmd, 'KeyZ'] },
    mac
      ? { name: '重做', hint: '⌘ + ⇧ + Z', codes: ['MetaLeft', 'ShiftLeft', 'KeyZ'] }
      : win
        ? { name: '重做', hint: 'Ctrl + Y', codes: ['ControlLeft', 'KeyY'] }
        : { name: '重做', hint: 'Ctrl + Shift + Z', codes: ['ControlLeft', 'ShiftLeft', 'KeyZ'] },
  ];

  const navItems = mac
    ? [
        { name: '切换应用', hint: '⌘ + Tab', codes: ['MetaLeft', 'Tab'] },
        { name: '聚焦搜索', hint: '⌘ + Space', codes: ['MetaLeft', 'Space'] },
        { name: '显示桌面', hint: 'F11', codes: ['F11'] },
        { name: '终端中断', hint: 'Ctrl + C', codes: ['ControlLeft', 'KeyC'] },
      ]
    : win
      ? [
          { name: '切换窗口', hint: 'Alt + Tab', codes: ['AltLeft', 'Tab'] },
          { name: '显示桌面', hint: 'Win + D', codes: ['MetaLeft', 'KeyD'] },
          { name: '系统键', hint: metaName, codes: ['MetaLeft'] },
        ]
      : [
          { name: '切换窗口', hint: 'Alt + Tab', codes: ['AltLeft', 'Tab'] },
          { name: '切换工作区', hint: 'Ctrl + Alt + →', codes: ['ControlLeft', 'AltLeft', 'ArrowRight'] },
          { name: '系统键', hint: metaName, codes: ['MetaLeft'] },
        ];

  return { metaName, editItems, navItems };
}
