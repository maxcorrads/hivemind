import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * Finished jobs in Needs you (docs/needs-you.md#finished-jobs). `jobs.finished_revision` and `finished_at` are the
 * revision and time at which a job last became done or cancelled (NULL while it is active or paused); `seen_revision`
 * is the finish Human saw, by opening the job's thread in the app. A job is listed while it is finished, not closed,
 * and its finish not seen.
 *
 * A job already done or cancelled finished at its current revision and last update. Nothing says Human saw it, so it is
 * not marked seen: Needs you lists it until Human closes it or opens its thread. Hivemind Server.app learns what is
 * listed when it starts without notifying it. The partial index holds only the jobs Needs you lists.
 */
export function jobFinishes(db: DatabaseSync): void {
  if (!hasColumn(db, "jobs", "finished_revision")) {
    db.exec(`ALTER TABLE jobs ADD COLUMN finished_revision INTEGER;
      ALTER TABLE jobs ADD COLUMN finished_at INTEGER;
      ALTER TABLE jobs ADD COLUMN seen_revision INTEGER;
      UPDATE jobs SET finished_revision = revision, finished_at = updated_at WHERE state IN ('done', 'cancelled')`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_finished ON jobs(finished_at)
    WHERE closed_at IS NULL AND finished_revision IS NOT NULL AND seen_revision IS NOT finished_revision`);
}
