// Explicit read-only projections. Never capture editors, credentials, raw API
// replies, tool arguments, approval state, addresses or attachment payloads.
export function assetHeaders(items) {
  return items.map(({id, name, title, grp, archived, enabled, expanded, sort, category, project}) =>
    ({id, name, title, grp, archived, enabled, expanded, sort, category, project, previewOnly:true}));
}

export function statisticsSnapshot(data) {
  const fields = ['generatedAt','period','folders','summary','daily','timeline','modelTimeline',
    'modelDaily','models','tools','latency','errors','heatmap','thinking'];
  return Object.fromEntries(fields.map(field => [field, data[field]]));
}

// At most two recent, completed exchanges. Text only; no Markdown evaluation,
// embeds, links, click handlers, selected tools or live timeline cursor.
export function conversationPreview(turns, visibility) {
  const lines = [];
  function append(user, value) {
    const text = typeof value === 'string' && value.trim();
    if (text) lines.push({user, text:text.length > 360 ? text.slice(0, 359) + '…' : text});
  }
  for (const turn of turns.slice(-2)) {
    if (!turn.user || turn.stats?.live || visibility.isHidden(turn.user)) continue;
    append(true, turn.user.content);
    const answers = (turn.events || []).filter(event => event.kind === 'answer' && !event.message?.live && !visibility.isHidden(event));
    append(false, answers.at(-1)?.message?.content);
  }
  return lines.length ? lines : null;
}
