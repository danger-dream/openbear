'use strict';

const el = id => document.getElementById(id);
const video = document.querySelector('video');
const frame = document.querySelector('canvas');
const initialHint = el('hint').textContent;
let source = null;
let closed = false;

function show(name, status, hint) {
  document.body.dataset.state = name;
  el('state').textContent = status;
  el('hint').textContent = hint;
  el('empty').hidden = name === 'live' || name === 'review';
  video.hidden = el('stop').hidden = el('freeze').hidden = name !== 'live';
  frame.hidden = el('review').hidden = el('confirm').hidden = name !== 'review';
  el('choose').hidden = el('empty').hidden || name === 'pending';
  el('close').hidden = name === 'live';
  el('close').textContent = name === 'review' ? '放弃并清除' : '关闭窗口';
}

function release() {
  const stream = source;
  source = null;
  stream?.getTracks().forEach(track => track.stop());
  video.srcObject = null;
}
function clear() {
  release();
  frame.width = frame.height = 0;
  el('safe').checked = false;
  el('confirm').disabled = true;
}
function finish(title, detail = '没有保留画面，未发送任何内容。', hint = initialHint) {
  clear();
  el('heading').textContent = title;
  el('detail').textContent = detail;
  show('stopped', '已停止', hint);
}
function dispose() {
  closed = true;
  clear();
}
window.addEventListener('pagehide', dispose);
el('close').addEventListener('click', () => { dispose(); window.close(); });
el('stop').addEventListener('click', () => finish('标签页分享已停止'));

// Hints in the chooser are not a security boundary. Refuse an unknown surface,
// a screen, a window or any additional track before attaching it to the video.
function isTab(stream) {
  const [track] = stream.getVideoTracks();
  return stream.getTracks().length === 1 && track?.readyState === 'live' &&
    track.getSettings().displaySurface === 'browser';
}

el('choose').addEventListener('click', async event => {
  if (!event.isTrusted || closed || el('choose').hidden) return;
  show('pending', '等待选择', '仅接受浏览器标签页。取消选择不会保留画面。');
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'browser' }, audio: false,
      selfBrowserSurface: 'exclude', surfaceSwitching: 'exclude',
      monitorTypeSurfaces: 'exclude', systemAudio: 'exclude',
    });
    source = stream;
    if (closed || !isTab(stream)) {
      finish('未接受这个来源', '请选择单个浏览器标签页，不能分享窗口或屏幕。');
      return;
    }
    const ended = () => { if (source === stream) finish('浏览器已结束分享'); };
    stream.getVideoTracks()[0].addEventListener('ended', ended, { once: true });
    stream.addEventListener('inactive', ended, { once: true });
    el('freeze').disabled = true;
    show('live', '分享中 · 仅本机预览', '只预览所选标签页，不录制或发送。关闭本窗口或点击「停止分享」即可结束。');
    video.srcObject = stream;
    try {
      await video.play();
      if (source === stream) el('freeze').disabled = false;
    } catch {
      if (source === stream) finish('无法显示预览');
    }
  } catch {
    finish('未开始分享', '已取消选择或浏览器不支持此操作。');
  }
});

el('freeze').addEventListener('click', event => {
  if (!event.isTrusted || !source || el('freeze').disabled) return;
  try {
    if (!isTab(source) || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
        !video.videoWidth || !video.videoHeight) return finish('当前画面不可用');
    frame.width = video.videoWidth;
    frame.height = video.videoHeight;
    frame.getContext('2d').drawImage(video, 0, 0);
    release(); // no live capture while the user checks the one in-memory frame
    el('safe').checked = false;
    el('confirm').disabled = true;
    show('review', '已停止 · 单帧核对', '请核对上方静态画面。仅在确认后写入系统剪贴板，不自动发送。');
  } catch {
    finish('无法截取这一帧');
  }
});

el('safe').addEventListener('change', () => { el('confirm').disabled = !el('safe').checked; });
el('confirm').addEventListener('click', async event => {
  if (!event.isTrusted || closed || frame.hidden || !el('safe').checked || el('confirm').disabled) return;
  el('confirm').disabled = el('safe').disabled = true;
  try {
    const png = await new Promise(resolve => frame.toBlob(resolve, 'image/png'));
    if (closed) return;
    if (!png) throw new Error('image_unavailable');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    finish('图片已复制，尚未发送', '到 OpenBear 目标会话粘贴，核对后手动发送。',
      '本窗口已清除画面，关闭窗口不会清空系统剪贴板。');
  } catch {
    el('hint').textContent = '无法写入剪贴板，请核对浏览器权限后重试，或放弃并清除。';
    el('confirm').disabled = false;
  } finally {
    el('safe').disabled = false;
  }
});
