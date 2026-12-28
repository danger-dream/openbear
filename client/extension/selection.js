// One synchronous read, no listeners or mutations. Reject the entire selection
// if any part is not ordinary, visible text. Never fall back to the page body.
(() => {
  const unsafe = { error: 'unsafe' };
  const denied = 'form, input, textarea, select, option, button, label, output, [contenteditable], ' +
    '[role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"], [role="form"], ' +
    '[hidden], [inert], [aria-hidden="true"], [data-sensitive], [data-private], [autocomplete], ' +
    'script, style, template, noscript, iframe, object, embed, canvas, svg, dialog';
  if (!['http:', 'https:'].includes(location.protocol) || window !== window.top || document.hidden) {
    return { error: 'unavailable' };
  }
  // getSelection().toString() by itself could include a focused input's value.
  if (document.designMode === 'on' || document.activeElement?.closest(denied)) return unsafe;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return { error: 'empty' };
  const range = selection.getRangeAt(0);
  if (range.startContainer.nodeType !== Node.TEXT_NODE || range.endContainer.nodeType !== Node.TEXT_NODE ||
      range.commonAncestorContainer.getRootNode() !== document) return unsafe;

  const checked = new Set();
  function visible(element) {
    if (!(element instanceof HTMLElement) || element.isContentEditable || element.closest(denied)) return false;
    for (let p = element; p && !checked.has(p); p = p.parentElement) {
      const css = getComputedStyle(p);
      if (css.display === 'none' || css.visibility !== 'visible' || Number(css.opacity) < .5 ||
          css.contentVisibility === 'hidden' || css.filter !== 'none' || css.clipPath !== 'none' ||
          css.maskImage !== 'none' || css.webkitTextSecurity !== 'none') return false;
      checked.add(p);
    }
    const css = getComputedStyle(element);
    return parseFloat(css.fontSize) >= 8 && !/^rgba\(|\//.test(css.webkitTextFillColor);
  }

  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  walker.currentNode = range.startContainer;
  const probe = document.createRange();
  const view = window.visualViewport;
  let chars = 0, nodes = 0;
  for (let node = walker.currentNode; node; node = walker.nextNode()) {
    if (++nodes > 256) return { error: 'long' };
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.matches(denied)) return unsafe;
      continue;
    }
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    if ((chars += end - start) > 1200) return { error: 'long' };
    if (!visible(node.parentElement)) return unsafe;
    const collapses = ['collapse', 'preserve-breaks'].includes(getComputedStyle(node.parentElement).whiteSpaceCollapse);
    // Check glyphs rather than the bounding box of a potentially long page.
    // Hit testing also rejects text under another element or clipped by a scroller.
    for (let i = start; i < end; i++) {
      probe.setStart(node, i);
      probe.setEnd(node, i + 1);
      const r = probe.getBoundingClientRect();
      // Soft wrapping can collapse a separator at the end of a line. Never
      // exempt non-whitespace glyphs, or skip the visibility check above.
      if (collapses && r.width === 0 && /[ \t]/.test(node.data[i])) continue;
      if (r.height < 6 || r.width < 1 || r.left < view.offsetLeft || r.top < view.offsetTop ||
          r.right > view.offsetLeft + view.width || r.bottom > view.offsetTop + view.height ||
          document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) !== node.parentElement) return unsafe;
    }
    if (node === range.endContainer) break;
  }

  const text = selection.toString().trim();
  if (!text) return { error: 'empty' };
  if (text.length > 1200) return { error: 'long' };
  // Defence in depth, not a substitute for a human privacy review. Neither a
  // rejected snippet nor any page metadata crosses into the popup.
  const compact = text.normalize('NFKC').replace(/\s/g, '');
  if (/[\p{Cf}@]|:\/\/|\d{6}|(?:\d[.()-]?){7}/iu.test(compact) || /[a-z0-9_+/=-]{24}/i.test(text) ||
      /pass(word|code|wd)|secret|token|credential|authorization|apikey|privatekey|bearer|sessionid|cookie|otp[:=]|密码|口令|凭证|验证码|密钥|私钥|令牌|身份证|银行卡|信用卡|手机号码?|邮箱|住址/i.test(compact)) {
    return { error: 'sensitive' };
  }
  return { text };
})();
