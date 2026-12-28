// These functions are embedded in the opaque-origin page, never run in the host.
// They must not capture module variables, including bundler helpers.
export function localSdk(data, state, initial, send) {
  const listeners = new Set();
  let context;
  function apply(next) {
    context = next;
    const root = document.documentElement;
    root.classList.toggle('dark', next.theme === 'dark');
    root.dataset.theme = next.theme;
    root.style.colorScheme = next.theme;
    for (const [key, value] of Object.entries(next.colors)) root.style.setProperty(key, value);
    for (const listener of listeners) listener(next);
  }
  apply(initial);
  const bound = new WeakSet();
  function numericName(field) {
    if (!(field instanceof HTMLInputElement) || !['number', 'range'].includes(field.type) ||
        !field.getClientRects().length || field.checkVisibility?.({opacityProperty:true, visibilityProperty:true}) === false ||
        field.readOnly || field.matches(':disabled') || field.closest('[hidden],[inert]') ||
        (field.autocomplete && field.autocomplete !== 'off')) return '';
    const name = field.getAttribute('aria-label') || field.labels?.[0]?.innerText || field.name || field.id || '数值';
    const description = [name, field.id, field.name, field.placeholder, field.getAttribute('aria-labelledby'), field.labels?.[0]?.innerText].join(' ');
    if (/密码|验证码|口令|账号|账户|卡号|手机号|令牌|证件|身份证|密钥|凭证|pass(?:word|code)|otp|one.?time.?code|token|secret|pin(?:\b|_)|phone|credit|card|credential|private.?key|api.?key|authorization|cookie/i.test(description)) return '';
    return name.trim().replace(/[^\p{L}\p{N}_.-]+/gu, '_').slice(0, 40) || '数值';
  }
  // Preserve the trusted-input fallback for ordinary hand-written pages.
  // A calculator binding sends one explicit selection instead, never both.
  if (send && !initial.readonly) window.addEventListener('input', event => {
    const field = event.target;
    if (!event.isTrusted || bound.has(field)) return;
    const key = numericName(field);
    if (key) send('numeric', Number.isFinite(field.valueAsNumber) ? {values:{[key]:field.valueAsNumber}} : null);
  }, true);
  const ob = {
    data,
    state: {
      get: () => state,
      set(value) {
        state = value;
        // get() is local and synchronous. Await set() to distinguish a confirmed
        // save from initialization, a superseded edit, or an unsaved draft.
        return send && !initial.readonly ? send('state', value) : Promise.resolve(false);
      },
    },
    select: value => send?.('select', value ?? null),
    // Opt-in only. No form discovery, output replacement or formula parsing:
    // the page supplies the visible numeric input IDs and paints its results.
    calc(ids, render) {
      if (!Array.isArray(ids) || !ids.length || ids.length > 12 || new Set(ids).size !== ids.length ||
          typeof render !== 'function') throw TypeError('请提供数值输入框 ID 和试算函数');
      // In a newly parsed offline srcdoc even visible controls may not have
      // boxes until first paint. Defer binding rather than bypass visibility.
      if (!send && !document.documentElement.getClientRects().length) {
        let dispose;
        const frame = requestAnimationFrame(() => {
          if (document.documentElement.getClientRects().length) dispose = ob.calc(ids, render);
        });
        return () => { cancelAnimationFrame(frame); dispose?.(); };
      }
      function resolve(id) {
        const direct = document.getElementById(id);
        if (direct) return direct;
        const named = document.getElementsByName(id);
        return named.length === 1 ? named[0] : null;
      }
      const seen = new Set();
      const inputs = ids.map(id => {
        const field = resolve(id);
        if (typeof id !== 'string' || !/^[\p{L}\p{N}_.-]{1,40}$/u.test(id) ||
            /^(?:__proto__|prototype|constructor|html|files|script|bindings?)$/i.test(id) || !numericName(field) || bound.has(field) || seen.has(field)) {
          throw TypeError('仅支持已显示且可编辑的普通数字或滑块');
        }
        seen.add(field);
        return {field, id, optional: !field.required && !field.defaultValue};
      });
      function refresh(event) {
        const values = {}, selected = {};
        let complete = true;
        for (const {field, id, optional} of inputs) {
          const usable = resolve(id) === field && numericName(field);
          const n = usable ? field.valueAsNumber : NaN;
          const valid = Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER;
          values[id] = valid ? n : null;
          if (valid) selected[id] = n;
          else if (!usable || !optional || field.required || field.value || field.validity.badInput) complete = false;
        }
        if (!initial.readonly) {
          const next = Object.assign({}, ob.state.get(), values);
          if (event) ob.state.set(next);
          else state = next;
          ob.select(complete && Object.keys(selected).length ? {values: selected} : null);
        }
        render(values);
      }
      for (const {field, id} of inputs) {
        const saved = state?.[id];
        if (saved === null && field.type === 'number') field.value = '';
        else if (Number.isFinite(saved) && Math.abs(saved) <= Number.MAX_SAFE_INTEGER) field.valueAsNumber = saved;
        bound.add(field);
        field.addEventListener('input', refresh);
      }
      refresh();
      return () => {
        for (const {field} of inputs) {
          field.removeEventListener('input', refresh);
          bound.delete(field);
        }
      };
    },
    onContext(fn) {
      listeners.add(fn);
      fn(context);
      return () => listeners.delete(fn);
    },
  };
  window.ob = ob;
  return apply;
}
