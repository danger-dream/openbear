// The first tree snapshot includes unread work from before this desktop session.
export function desktopActivity(report, active) {
  const observed = new Map();
  let ready = false;
  return status => {
    if (!status || (!status.items && !status.activityItems && !status.recentItems)) return;
    const rows = new Map();
    for (const item of [...(status.recentItems || []), ...(status.activityItems || []), ...(status.items || [])]) {
      if (item.conversationUuid && !item.assistant && !item.local && !item.archived) rows.set(item.conversationUuid, item);
    }
    for (const [conversationUuid, item] of rows) {
      const version = Number(item.activityVersion || 0);
      const previous = observed.get(conversationUuid);
      const pending = (item.activityPending || []).map(p => p.interactionId).filter(Boolean);
      const base = {conversationUuid, title:item.title, version, selected:active() === conversationUuid};
      if (ready) {
        for (const interactionId of pending) {
          if (!previous?.pending.includes(interactionId)) report({...base, kind:'waiting', interactionId});
        }
        if (!item.running && item.activityUnread && version > (previous?.version || 0)) {
          report({...base, kind:item.activityResult?.status || item.activityState || 'completed'});
        }
      }
      observed.set(conversationUuid, {version:item.running && ready ? previous?.version || 0 : version, pending});
    }
    ready = true;
  };
}
