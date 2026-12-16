import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * Each open job's status (docs/needs-you.md#jobs).
 *
 * `job_task_status` follows what the status shows of each task of a job: its phase (or how it finished), since when,
 * and the job's status seq at its last change. A change the task's events do not carry (a reserved worker joining, a
 * removed worker's task cancelled) moves it too, so the seq is the one order of every change of a job. The finished
 * tasks of existing jobs are filled in here (an open task gets its row at its next change, and is read from its history
 * until then), with seq 0: nothing in them is newer than any seen marker.
 *
 * `job_seen` is Human's seen marker per job: the newest status seq Human was shown, so the view can mark what changed
 * since.
 *
 * The partial indexes keep the status from reading finished work: open jobs (by brain, for a brain's DM), open tasks (by
 * job; the open-task reads of Needs you and the roster scan this index instead of every task) and the task events that
 * can change a task's state (every event but a checkpoint), so a task's history is read without its checkpoints.
 */
export function jobStatus(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS job_task_status (
      task_id TEXT PRIMARY KEY REFERENCES task_records(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      shown TEXT NOT NULL,
      phase TEXT NOT NULL,
      since INTEGER NOT NULL,
      seq INTEGER NOT NULL CHECK (seq >= 0)
    );
    CREATE INDEX IF NOT EXISTS idx_job_task_status ON job_task_status(job_id, seq, phase);
    CREATE TABLE IF NOT EXISTS job_seen (
      job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL CHECK (seq >= 0),
      seen_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_open ON jobs(brain_id) WHERE ${hasColumn(db, "jobs", "closed_at") ? "closed_at IS NULL AND " : ""}state IN ('active','paused');
    CREATE INDEX IF NOT EXISTS idx_task_open ON task_records(job_id)
      WHERE json_extract(snapshot,'$.state') NOT IN ('accepted_complete','rejected','cancelled');
    CREATE INDEX IF NOT EXISTS idx_task_events_state ON task_events(task_id)
      WHERE json_extract(envelope,'$.action.type') <> 'checkpoint';
    INSERT OR IGNORE INTO job_task_status(task_id, job_id, shown, phase, since, seq)
      SELECT t.id, t.job_id, json_array(f.phase), f.phase, COALESCE(CAST(json_extract(t.snapshot,'$.updatedAt') AS INTEGER), 0), 0
      FROM task_records t JOIN jobs j ON j.id = t.job_id
      JOIN (SELECT 'accepted_complete' AS state, 'accepted' AS phase UNION ALL SELECT 'cancelled', 'cancelled'
        UNION ALL SELECT 'rejected', 'cancelled') f ON f.state = json_extract(t.snapshot,'$.state');`);
}
