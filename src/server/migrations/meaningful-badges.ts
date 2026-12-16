import type { DatabaseSync } from "node:sqlite";

/**
 * Unread badges that mean something (docs/unread-navigation.md#badges):
 *
 * - `channel_mutes`: the channels a reader muted. A muted channel shows no bold and no dot, only its For you number.
 *   A mute changes what the read state shows, so, like a receipt, it moves the read revision.
 * - The unread cover index also carries `event_type`: a reply in a thread the reader took part in, or in a settled
 *   task thread, now counts by its type (a question does, progress does not). Without it every unread reply would be
 *   read from the table, body and all.
 * - `idx_task_records_settled` answers, for each unread message, whether its thread is a task, in which state and in
 *   which job, without reading the task's snapshot: a settled task thread no longer counts as unread.
 */
export function meaningfulBadges(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS channel_mutes (
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      muted_at INTEGER NOT NULL,
      PRIMARY KEY (agent_id, channel_id)
    );
    CREATE TRIGGER IF NOT EXISTS ui_read_channel_mutes_insert AFTER INSERT ON channel_mutes BEGIN
      UPDATE ui_read_revision SET revision = revision + 1 WHERE singleton = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS ui_read_channel_mutes_delete AFTER DELETE ON channel_mutes BEGIN
      UPDATE ui_read_revision SET revision = revision + 1 WHERE singleton = 1;
    END;
    DROP INDEX IF EXISTS idx_messages_unread_cover;
    CREATE INDEX idx_messages_unread_cover ON messages(channel_id, seq, author_id, thread_id, event_type, id, mentions, recipients);
    CREATE INDEX IF NOT EXISTS idx_task_records_settled ON task_records(id, json_extract(snapshot, '$.state'), job_id);`);
}
