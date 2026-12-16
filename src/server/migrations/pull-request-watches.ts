import type { DatabaseSync } from "node:sqlite";

/**
 * Pull request watches (docs/pull-requests.md). `pull_request_watches` holds one row per pull request a task's worker
 * or brain asked Hivemind to watch: the repository (`OWNER/REPO`, compared without case as GitHub does) and number,
 * since when, and what Hivemind Server.app last saw of it (`observed`, the JSON of src/shared/pull-requests.ts), so a
 * change is reported once, after a restart too. `failures` counts failed reads in a row and `error` keeps the last
 * one. A watch ends (`ended_at`, `end_reason`) on a merge, a close, a refused read, or once its task ended: the
 * trigger ends a task's watches in the very update that moves it to accepted-complete, rejected or cancelled, on
 * every path that does, so a revision that follows finds them ended. A watch goes with its task. The partial index
 * holds only the watches Server.app still reads. `pull_request_events` gives the message that reported a change its
 * typed event, and goes with that message.
 */
export function pullRequestWatches(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS pull_request_watches (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES task_records(id) ON DELETE CASCADE,
    repo TEXT NOT NULL COLLATE NOCASE,
    number INTEGER NOT NULL,
    watcher_id TEXT NOT NULL,
    since INTEGER NOT NULL,
    observed TEXT,
    checked_at INTEGER,
    error TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    ended_at INTEGER,
    end_reason TEXT,
    UNIQUE (task_id, repo, number)
  );
  CREATE INDEX IF NOT EXISTS idx_pull_request_watches_active ON pull_request_watches(checked_at) WHERE ended_at IS NULL;
  CREATE TABLE IF NOT EXISTS pull_request_events (
    message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    event TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS pull_request_watches_task_ended AFTER UPDATE OF snapshot ON task_records
    WHEN json_extract(NEW.snapshot, '$.state') IN ('accepted_complete', 'rejected', 'cancelled')
  BEGIN
    UPDATE pull_request_watches SET ended_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), end_reason = 'task_ended'
      WHERE task_id = NEW.id AND ended_at IS NULL;
  END;`);
}
