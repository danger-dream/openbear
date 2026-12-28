'use strict';

const el = id => document.getElementById(id);
const states = { idle: '未读取', reading: '正在读取', review: '本地预览', copied: '已停止' };
const errors = {
  empty: '未找到选区。请先在当前页选中文字。',
  unsafe: '仅支持屏幕内的普通正文，请避开遮挡、表单和编辑区。',
  sensitive: '选区可能包含敏感信息，已拒绝摘录。',
  long: '请缩短选区，每次最多摘录 1,200 字符。',
  unavailable: '此页不支持摘录，请在普通网页上重试。',
};

function state(name) {
  document.body.dataset.state = name;
  el('state').textContent = states[name];
  el('error').hidden = true;
  el('shareEntry').hidden = name !== 'idle';
  el('quote').hidden = el('copy').hidden = name !== 'review';
  el('read').hidden = name === 'review' || name === 'copied';
  el('read').disabled = name === 'reading';
  el('stop').textContent = name === 'idle' ? '取消' : name === 'copied' ? '完成' : '停止并清除';
}

function message(text) {
  el('error').textContent = text;
  el('error').hidden = false;
}

let stopped = false;
function clear() {
  stopped = true;
  el('quote').textContent = '';
}
window.addEventListener('pagehide', clear);
el('stop').addEventListener('click', () => {
  clear();
  window.close();
});

el('share').addEventListener('click', async event => {
  if (!event.isTrusted || stopped || document.body.dataset.state !== 'idle') return;
  el('share').disabled = true;
  try {
    const url = chrome.runtime.getURL('share.html');
    const [existing] = await chrome.runtime.getContexts({ documentUrls: [url] });
    if (existing) await chrome.windows.update(existing.windowId, { focused: true });
    else await chrome.windows.create({ type: 'popup', url, width: 720, height: 600, focused: true });
    window.close();
  } catch {
    el('share').disabled = false;
    message('无法打开分享窗口，请使用新版 Chrome 或 Edge。');
  }
});

el('read').addEventListener('click', async event => {
  if (!event.isTrusted || stopped || document.body.dataset.state !== 'idle') return;
  state('reading');
  try {
    // No idle content script. Inject a single packaged reader in the top frame
    // only after consent; never pass it an expression or a page-supplied URL.
    const [{ id: tabId }] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (stopped) return;
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] }, world: 'ISOLATED', files: ['selection.js'],
    });
    if (stopped) return;
    if (!result?.text) {
      state('idle');
      message(errors[result?.error] || errors.unavailable);
      return;
    }
    el('heading').textContent = '核对摘录';
    el('hint').textContent = '请确认不含隐私。以下文字只会在你点击复制后写入剪贴板。';
    el('quote').textContent = result.text;
    state('review');
  } catch {
    state('idle');
    message(errors.unavailable);
  }
});

el('copy').addEventListener('click', async event => {
  if (!event.isTrusted || stopped || document.body.dataset.state !== 'review') return;
  el('copy').disabled = true;
  try {
    await navigator.clipboard.writeText(el('quote').textContent);
    clear();
    el('heading').textContent = '已复制，尚未发送';
    el('hint').textContent = '请到 OpenBear 目标会话粘贴，核对后手动发送。';
    el('note').textContent = '关闭弹窗不会清空系统剪贴板';
    state('copied');
  } catch {
    el('copy').disabled = false;
    message('无法写入剪贴板。可手动选择上面的文字复制。');
  }
});
