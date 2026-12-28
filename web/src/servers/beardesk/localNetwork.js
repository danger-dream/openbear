// Chrome split local-network-access into local-network and loopback-network.
export async function localNetworkPermission() {
  // Loopback pages can reach the LAN without a prompt even when query() says prompt.
  const host = globalThis.location?.hostname;
  if (host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host)) return null;
  for (const name of ['local-network', 'local-network-access']) {
    try {
      const status = await globalThis.navigator?.permissions?.query({ name });
      if (status) return status;
    } catch {}
  }
  return null;
}

// Starting WebTransport is what opens the browser's permission prompt. Its
// promise may also resolve without a prompt (e.g. for a private origin).
export function connectWithin(connect, { permission, signal, timeout, promptTimeout, onPrompt }) {
  return new Promise((resolve, reject) => {
    let timer;
    let settled = false;
    const finish = (done, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      permission?.removeEventListener('change', update);
      signal.removeEventListener('abort', cancel);
      done(value);
    };
    const cancel = () => finish(reject, new Error('cancel'));
    const reset = ms => {
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(() => finish(reject, new Error('timeout')), ms);
    };
    function update() {
      if (permission?.state === 'denied') {
        finish(reject, new Error('local network denied'));
        return;
      }
      const waiting = permission?.state === 'prompt' && promptTimeout > 0;
      reset(waiting ? promptTimeout : timeout);
      if (waiting) onPrompt?.();
    }
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    permission?.addEventListener('change', update);
    update();
    if (settled) return;
    Promise.resolve().then(() => settled ? undefined : connect(reset)).then(v => finish(resolve, v), e => finish(reject, e));
  });
}
