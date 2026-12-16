import type { DatabaseSync } from "node:sqlite";

/**
 * Supervision statistics (docs/supervision.md).
 *
 * `needs_you_episodes`: one row per Needs you item whose evidence lives in memory only (an agent not listening, a
 * disconnected session, a host problem): when it began (`since`), when Needs you first listed it and when it left.
 * `interrupted` marks one the server could not see end (it ended, or its evidence was lost, while no server ran): its
 * `resolved_at` is when the server noticed, and it has no duration. A row goes with its project; a host's has none.
 * `needs_you_wake_ups`: each click of Wake up on such an episode and what it came to.
 *
 * Indexes keep the statistics' reads within their window: question sets by when they were asked
 * (`idx_question_sets_created`), and three partial ones, Human's chat messages by time (`idx_messages_human_chat`) and the
 * review and block task events (`idx_task_events_review`, which also holds each review's decision, and
 * `idx_task_events_block`). The migration writes no row.
 */
export function supervisionStatistics(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS needs_you_episodes (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('stalled', 'disconnected', 'host')),
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    since INTEGER NOT NULL,
    listed_at INTEGER NOT NULL,
    resolved_at INTEGER,
    interrupted INTEGER NOT NULL DEFAULT 0 CHECK (interrupted IN (0, 1))
  );
  CREATE INDEX IF NOT EXISTS idx_needs_you_episodes_listed ON needs_you_episodes(listed_at);
  CREATE INDEX IF NOT EXISTS idx_needs_you_episodes_open ON needs_you_episodes(kind) WHERE resolved_at IS NULL;
  CREATE TABLE IF NOT EXISTS needs_you_wake_ups (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id TEXT NOT NULL REFERENCES needs_you_episodes(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('sent', 'not-sent', 'unknown', 'refused'))
  );
  CREATE INDEX IF NOT EXISTS idx_needs_you_wake_ups_episode ON needs_you_wake_ups(episode_id);
  CREATE INDEX IF NOT EXISTS idx_question_sets_created ON question_sets(created_at);
  CREATE INDEX IF NOT EXISTS idx_messages_human_chat ON messages(created_at) WHERE author_id = 'human' AND kind = 'chat';
  CREATE INDEX IF NOT EXISTS idx_task_events_review ON task_events(task_id, json_extract(envelope,'$.action.decision'))
    WHERE json_extract(envelope,'$.action.type') = 'review';
  CREATE INDEX IF NOT EXISTS idx_task_events_block ON task_events(task_id) WHERE json_extract(envelope,'$.action.type') = 'block';`);
}
