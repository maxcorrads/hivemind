import type { DatabaseSync } from "node:sqlite";

/**
 * Each open job's status (docs/needs-you.md#jobs). `job_seen` is Human's seen marker per job: the newest task event seq
 * Human was shown, so the view can mark what changed since. The partial indexes keep the status from reading finished
 * work: open jobs (by brain, for a brain's DM), open tasks (by job; the open-task reads of Needs you and the roster
 * scan this index instead of every task) and the task events that can change a task's state (every event but a
 * checkpoint), so a task's time in its state is found without walking its checkpoints. No row changes.
 */
export function jobStatus(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS job_seen (
      job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL CHECK (seq >= 0),
      seen_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_open ON jobs(brain_id) WHERE closed_at IS NULL AND state IN ('active','paused');
    CREATE INDEX IF NOT EXISTS idx_task_open ON task_records(job_id)
      WHERE json_extract(snapshot,'$.state') NOT IN ('accepted_complete','rejected','cancelled');
    CREATE INDEX IF NOT EXISTS idx_task_events_state ON task_events(task_id)
      WHERE json_extract(envelope,'$.action.type') <> 'checkpoint';`);
}
