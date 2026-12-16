import type { DatabaseSync } from "node:sqlite";

/**
 * Indexes for the statements the server runs most (#478), measured on a copy of a real hive.
 *
 * - `task_open`: the few unfinished tasks, newest first, for the agents' work status, Needs you, the hard-pause sweep
 *   and every open-task check. Its WHERE is `OPEN_TASK_SQL` (services/rows.ts): SQLite uses a partial index only in a
 *   query that contains its WHERE term, so the two must stay identical.
 * - `idx_task_updated_page` gains `channel_id`: the Tasks page walks it newest first and stops at its limit (task-views),
 *   so a project with few tasks is told from the index alone, without reading each task's row.
 * - `idx_launcher_commands_request`: a launch request's newest kill command (task views, agent management), which
 *   otherwise scans the command log.
 * - `idx_agents_token`, `idx_agents_live`: the live agents only, for each authenticated request and the roster, which
 *   no longer read every archived worker. `idx_agents_lname`: a name looked up without case.
 * - `idx_tasks_job_state` replaces `idx_tasks_job`: a job's task states are read from the index, not each task's JSON.
 * - `idx_messages_thread` and `idx_messages_channel_seq` are dropped: `idx_messages_thread_author_seq` and
 *   `idx_messages_unread_cover` start with the same columns and serve the same lookups, and every message write
 *   updates two indexes fewer.
 */
export function hotQueryIndexes(db: DatabaseSync): void {
  db.exec(`CREATE INDEX IF NOT EXISTS task_open ON task_records(CAST(json_extract(snapshot,'$.updatedAt') AS INTEGER) DESC)
    WHERE json_extract(snapshot,'$.state') NOT IN ('accepted_complete','rejected','cancelled')`);
  db.exec("DROP INDEX IF EXISTS idx_task_updated_page");
  db.exec(`CREATE INDEX idx_task_updated_page ON task_records
    (COALESCE(CAST(json_extract(snapshot,'$.updatedAt') AS INTEGER),0) DESC,id DESC,channel_id)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_launcher_commands_request ON launcher_commands(request_id, kind)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_agents_token ON agents(token_hash) WHERE removed_at IS NULL AND archived_at IS NULL");
  db.exec("CREATE INDEX IF NOT EXISTS idx_agents_live ON agents(role, seniority, name) WHERE removed_at IS NULL AND archived_at IS NULL");
  db.exec("CREATE INDEX IF NOT EXISTS idx_agents_lname ON agents(lower(name))");
  db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_job_state ON task_records(job_id, json_extract(snapshot,'$.state'))");
  db.exec("DROP INDEX IF EXISTS idx_tasks_job");
  db.exec("DROP INDEX IF EXISTS idx_messages_thread");
  db.exec("DROP INDEX IF EXISTS idx_messages_channel_seq");
}
