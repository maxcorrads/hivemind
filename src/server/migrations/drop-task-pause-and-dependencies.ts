import type { DatabaseSync } from "node:sqlite";

type Row = { id: string; snapshot: string; job_id: string | null };
const FINISHED = ["accepted_complete", "rejected", "cancelled"];
/** The states a pause could keep: every state but `paused` itself. */
const KEPT = ["sent", "delivered", "accepted", "blocked", "result_submitted", "changes_requested", ...FINISHED];

/**
 * Task pause, resume and the hard stop, the reject action and task dependencies are removed (#474).
 *
 * A task Human held paused goes back to the state its pause kept (`accepted` if that is unreadable), like a resume:
 * its revision goes up and the pause leaves the snapshot. No event is written, and the pause events stay in the thread.
 * A worker whose session a hard pause closed keeps its identity, offline: Human can resume it from Launch agent, or
 * cancel the task. A resume Human asked for after a hard pause that is still queued fails, its launch command called
 * off; one that Hivemind Server.app is already starting ends like a relaunch.
 *
 * Every task snapshot drops its contract's `dependencies`, and the dependency view (`coordination`) if one was ever
 * saved with it. Task events keep their contracts as history, and a task its worker rejected stays rejected.
 *
 * A job follows its tasks as JobStore.syncForTask does, so no job is paused any more. The CHECK on `jobs.state` still
 * lists `paused`; no row holds it and nothing writes it.
 */
export function dropTaskPauseAndDependencies(db: DatabaseSync): void {
  const at = Date.now(), jobs = new Set<string>();
  const save = db.prepare("UPDATE task_records SET snapshot = ? WHERE id = ?");
  const held = db.prepare(`SELECT id, snapshot, job_id FROM task_records
    WHERE json_extract(snapshot,'$.state') = 'paused' OR json_type(snapshot,'$.pause') IS NOT NULL`).all() as Row[];
  for (const row of held) {
    const task = JSON.parse(row.snapshot) as Record<string, unknown> & { pause?: { previousState?: unknown } };
    if (task.state === "paused") {
      const kept = task.pause?.previousState;
      task.state = typeof kept === "string" && KEPT.includes(kept) ? kept : "accepted";
      task.revision = (Number(task.revision) || 0) + 1;
      task.updatedAt = at;
      if (row.job_id) jobs.add(row.job_id);
    }
    delete task.pause;
    save.run(JSON.stringify(task), row.id);
  }
  db.exec(`UPDATE task_records SET snapshot = json_remove(snapshot, '$.contract.dependencies', '$.coordination')
    WHERE json_type(snapshot,'$.contract.dependencies') IS NOT NULL OR json_type(snapshot,'$.coordination') IS NOT NULL`);

  // A resume after a hard pause is the one launch of kind `resume` without a relaunch's permission profile.
  const queued = db.prepare(`SELECT id FROM launch_requests
    WHERE launch_kind = 'resume' AND permission_profile IS NULL AND state = 'approved'`).all() as { id: string }[];
  const fail = db.prepare("UPDATE launch_requests SET state = 'failed', error = ? WHERE id = ?");
  const callOff = db.prepare(`UPDATE launcher_commands SET state = 'cancelled', payload = '', updated_at = ?
    WHERE request_id = ? AND kind = 'launch' AND state = 'queued'`);
  for (const { id } of queued) {
    fail.run("Task pause was removed: this resume did not start", id);
    callOff.run(at, id);
  }

  for (const { id } of db.prepare("SELECT id FROM jobs WHERE state = 'paused'").all() as { id: string }[]) jobs.add(id);
  const states = db.prepare("SELECT json_extract(snapshot,'$.state') AS state FROM task_records WHERE job_id = ?");
  const sync = db.prepare("UPDATE jobs SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND closed_at IS NULL");
  for (const id of jobs) {
    const all = (states.all(id) as { state: string }[]).map(row => row.state);
    sync.run(all.some(state => !FINISHED.includes(state)) || !all.length ? "active"
      : all.every(state => state === "cancelled" || state === "rejected") ? "cancelled" : "done", at, id);
  }
}
