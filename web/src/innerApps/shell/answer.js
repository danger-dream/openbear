// Only persisted displays are mount points. Replayed receipts and multiple
// edits of one app in a single answer do not start additional views.
export function answerDisplays(displays) {
  const apps = new Map(), seen = new Set();
  for (const display of Array.isArray(displays) ? displays : []) {
    if (display?.intent !== 'inline' || !Number.isSafeInteger(display.version) || display.version < 1 ||
        ![display.appId, display.snapshot, display.displayId].every(value => typeof value === 'string' && value) ||
        seen.has(display.displayId)) continue;
    seen.add(display.displayId);
    apps.set(display.appId, display);
  }
  return [...apps.values()];
}

export function hasPresentation(event) {
  const message = event?.message;
  return event?.kind === 'answer' && !message?.live && !event.failure && !message?.failure &&
    Array.isArray(message?.presentations) && message.presentations.length > 0;
}

export function isPresentationOnly(event) {
  return hasPresentation(event) && (event.operation?.payload?.presentationOnly === true || event.message.presentationOnly === true);
}

// Pair only a receipt and its exact, adjacent final reply. Never swallow a
// partial stream, failure, second receipt or a separately authored paragraph.
export function repeatsPresentation(receipt, reply) {
  if (!isPresentationOnly(receipt) || reply?.kind !== 'answer' || reply.message?.live || reply.error ||
    reply.failure || reply.message?.error || reply.message?.failure || hasPresentation(reply)) return false;
  const payload = reply.operation?.payload || {};
  if (payload.segmentBoundary || payload.complete === false || (payload.answerType && payload.answerType !== 'final')) return false;
  const text = receipt.message.content;
  return Boolean(text && text === reply.message?.content);
}

export function panelWidth(width, preference) {
  return width < 920 ? 0 : Math.round(Math.max(380, Math.min(width - 540, 520, preference ?? Math.min(width * .38, 480))));
}
