-- Notification centre. Keep credentials / subscription objects and message
-- contents in their original transports. These tables contain no answer data.
CREATE TABLE IF NOT EXISTS notification_targets (
    owner INTEGER NOT NULL,
    target_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    device_hash TEXT,
    session_hash TEXT NOT NULL DEFAULT '',
    local_off INTEGER NOT NULL DEFAULT 0,
    seen_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(owner,target_id), UNIQUE(owner,device_hash)
);
CREATE TABLE IF NOT EXISTS notification_rules (
    owner INTEGER NOT NULL,
    rule_key TEXT NOT NULL,
    targets_json TEXT NOT NULL,
    inherit_tg INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(owner,rule_key)
);
CREATE TABLE IF NOT EXISTS notification_events (
    id TEXT NOT NULL PRIMARY KEY,
    owner INTEGER NOT NULL,
    source_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    conversation TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 0,
    interaction TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL DEFAULT '',
    created_ms INTEGER NOT NULL,
    read_ms INTEGER NOT NULL DEFAULT 0,
    resolved_ms INTEGER NOT NULL DEFAULT 0,
    UNIQUE(owner,source_key)
);
CREATE INDEX IF NOT EXISTS notification_recent ON notification_events(owner,created_ms DESC);
-- SQLite appends rowid; a stable insertion-order watermark needs no history sort.
CREATE INDEX IF NOT EXISTS notification_snapshot ON notification_events(owner);
CREATE INDEX IF NOT EXISTS notification_conversation ON notification_events(owner,conversation,version) WHERE read_ms=0;
CREATE INDEX IF NOT EXISTS notification_pending ON notification_events(owner,interaction) WHERE interaction<>'' AND resolved_ms=0;
CREATE INDEX IF NOT EXISTS notification_unread ON notification_events(owner,created_ms DESC) WHERE read_ms=0;
CREATE TABLE IF NOT EXISTS notification_deliveries (
    id TEXT NOT NULL PRIMARY KEY,
    event_id TEXT NOT NULL,
    owner INTEGER NOT NULL,
    target_id TEXT NOT NULL,
    target_name TEXT NOT NULL,
    transport TEXT NOT NULL,
    transport_id INTEGER,
    status TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_ms INTEGER NOT NULL,
    explicit_target INTEGER NOT NULL DEFAULT 0,
    UNIQUE(event_id,target_id)
);
CREATE INDEX IF NOT EXISTS notification_history ON notification_deliveries(owner,created_ms DESC);
CREATE INDEX IF NOT EXISTS notification_transport ON notification_deliveries(transport,transport_id);
CREATE INDEX IF NOT EXISTS notification_outstanding ON notification_deliveries(owner,target_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS notification_desktop ON notification_deliveries(owner,target_id)
    WHERE transport='desktop' AND status IN ('pending','sent');

-- Keep historical delivery outcomes after the shorter-lived private outboxes
-- are pruned. No provider error text or payload is copied to the public ledger.
CREATE TRIGGER IF NOT EXISTS notification_push_outcome AFTER UPDATE OF state ON web_push_deliveries BEGIN
    UPDATE notification_deliveries SET status=CASE NEW.state
        WHEN 'accepted' THEN 'sent' WHEN 'suppressed' THEN 'skipped' ELSE NEW.state END,
        reason=CASE NEW.last_error WHEN 'foreground' THEN '正在查看此会话' WHEN 'expired' THEN '提醒已过期'
        WHEN 'interaction_inactive' THEN '交互已结束' WHEN 'subscription_inactive' THEN '订阅已失效'
        WHEN 'gateway_session_inactive' THEN '登录已失效' WHEN 'notice_inactive' THEN '提醒已失效或目标已停用'
        ELSE CASE NEW.state WHEN 'failed' THEN '浏览器推送失败' WHEN 'accepted' THEN '推送服务已接受' ELSE '' END END
    WHERE transport='browser' AND transport_id=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS notification_push_removed AFTER DELETE ON web_push_deliveries BEGIN
    UPDATE notification_deliveries SET status='skipped',reason='订阅或提醒已失效'
    WHERE transport='browser' AND transport_id=OLD.id AND status='pending';
END;
-- A summary shares one transport across several journal events. A member
-- skipped after grouping must stay skipped across claims, retries and ACKs.
DROP TRIGGER IF EXISTS notification_tg_outcome;
CREATE TRIGGER IF NOT EXISTS notification_tg_outcome AFTER UPDATE OF state ON web_tg_notification_outbox BEGIN
    UPDATE notification_deliveries SET status=CASE NEW.state
        WHEN 'processing' THEN 'pending' WHEN 'cancelled' THEN 'skipped' WHEN 'unknown' THEN 'failed' ELSE NEW.state END,
        reason=CASE NEW.state WHEN 'failed' THEN 'Telegram 发送失败' WHEN 'unknown' THEN '回执未知，请先核实，不能直接重试'
        WHEN 'cancelled' THEN '提醒已取消或目标已停用' ELSE '' END
    WHERE transport='tg' AND transport_id=NEW.id AND status<>'skipped'
      AND NOT (status='failed' AND EXISTS(SELECT 1 FROM notification_events e
               WHERE e.id=event_id AND (e.read_ms>0 OR e.resolved_ms>0)));
END;
CREATE TRIGGER IF NOT EXISTS notification_interaction_outcome AFTER UPDATE OF state ON interaction_tg_outbox BEGIN
    UPDATE notification_deliveries SET status=CASE NEW.state
        WHEN 'processing' THEN 'pending' WHEN 'cancelled' THEN 'skipped' ELSE NEW.state END,
        reason=CASE NEW.state WHEN 'failed' THEN 'Telegram 发送失败' WHEN 'cancelled' THEN '交互已结束或目标已停用' ELSE '' END
    WHERE transport='interaction' AND transport_id=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS notification_stop_pending AFTER UPDATE OF read_ms,resolved_ms ON notification_events
WHEN NEW.read_ms>0 OR NEW.resolved_ms>0 BEGIN
    UPDATE notification_deliveries SET status='skipped',reason=CASE WHEN NEW.resolved_ms>0 THEN '交互已结束' ELSE '通知已读' END
    WHERE event_id=NEW.id AND status='pending';
END;
CREATE TRIGGER IF NOT EXISTS notification_interaction_end AFTER UPDATE OF status ON user_interactions
WHEN OLD.status='pending' AND NEW.status<>'pending' BEGIN
    UPDATE notification_events SET resolved_ms=MAX(1,NEW.resolved_at_ms),read_ms=MAX(read_ms,NEW.resolved_at_ms,1)
    WHERE owner=NEW.owner_chat_id AND interaction=NEW.interaction_id AND interaction<>'' AND resolved_ms=0;
END;
CREATE TRIGGER IF NOT EXISTS notification_activity_read AFTER UPDATE OF activity_read_version ON web_conversations
WHEN NEW.activity_read_version>OLD.activity_read_version BEGIN
    UPDATE notification_events SET read_ms=strftime('%s','now')*1000
    WHERE owner=NEW.owner_chat_id AND conversation=NEW.conversation_uuid AND read_ms=0
      AND version BETWEEN 1 AND NEW.activity_read_version AND interaction='';
END;
-- A pre-script can finish without a model assignment. A held script has no
-- final assignment result yet. Only new transitions are queued (no backfill).
CREATE TABLE IF NOT EXISTS notification_hook_stages (
    source_key TEXT NOT NULL PRIMARY KEY,
    endpoint_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    stage TEXT NOT NULL,
    failed INTEGER NOT NULL,
    due_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notification_stage_due ON notification_hook_stages(due_ms);
CREATE TRIGGER IF NOT EXISTS notification_event_clear AFTER DELETE ON notification_events BEGIN
    DELETE FROM notification_deliveries WHERE event_id=OLD.id;
END;
