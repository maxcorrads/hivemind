import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

type Row = { id: string; snapshot: string; job_id: string | null };
type Pause = { mode?: unknown; requestId?: unknown; previousState?: unknown; stopRequestedAt?: unknown; closedAt?: unknown; resumeRequestId?: unknown };
const FINISHED = ["accepted_complete", "rejected", "cancelled"];
/** The states a pause could keep: every unfinished state but `paused` itself. */
const KEPT = ["sent", "delivered", "accepted", "blocked", "result_submitted", "changes_requested"];
/** The pause drop_unused_coordination (migration 48) put on a task whose room had asked to stop it. */
const ROOM_STOP = "drop_unused_coordination.";

/**
 * Task pause, resume and the hard stop, the reject action and task dependencies are removed (#474).
 *
 * A task Human held paused goes back to the state its pause kept, like a resume: its revision goes up and the pause
 * leaves the snapshot. A pause that does not say which state it kept gives the state the task's last assign, revise,
 * accept, block, result or review event set, else `sent`, so no worker is taken to have accepted work it never did.
 * Two pauses held a stop instead, and the task is cancelled with the reason in `cancellation`, its brain free to revise
 * or replace it:
 * - one drop_unused_coordination put on a task whose room had asked to stop it, which only Human was to end;
 * - a hard pause whose grace period had ended, so the worker's session was closed or being closed, unless Human's
 *   resume is already starting in Hivemind Server.app (that one ends like a relaunch, in the task's thread). Its
 *   task-bound worker is archived, as a cancel does: it cannot join again, beside a close still on its way or a
 *   session the launcher does not count. A resume of it that is still queued fails, its launch command called off.
 * No event is written, and the pause events stay in the thread.
 *
 * Every task snapshot drops its contract's `dependencies`, and the dependency view (`coordination`) if one was ever
 * saved with it. Task events keep their contracts as history, and a task its worker rejected stays rejected.
 *
 * A job follows its tasks as JobStore.syncForTask does, so no job is paused any more. The CHECK on `jobs.state` still
 * lists `paused`; no row holds it and nothing writes it.
 */
export function dropTaskPauseAndDependencies(db: DatabaseSync): void {
  const at = Date.now(), jobs = new Set<string>(), stopped = new Set<string>();
  const save = db.prepare("UPDATE task_records SET snapshot = ? WHERE id = ?");
  const launching = db.prepare("SELECT 1 FROM launch_requests WHERE id = ? AND launch_kind = 'resume' AND state = 'launching'");
  const held = db.prepare(`SELECT id, snapshot, job_id FROM task_records
    WHERE json_extract(snapshot,'$.state') = 'paused' OR json_type(snapshot,'$.pause') IS NOT NULL`).all() as Row[];
  for (const row of held) {
    const task = JSON.parse(row.snapshot) as Record<string, unknown> & { pause?: Pause };
    if (task.state === "paused") {
      const pause = task.pause ?? {};
      const room = typeof pause.requestId === "string" && pause.requestId.startsWith(ROOM_STOP);
      const closed = pause.mode === "hard" && (pause.stopRequestedAt != null || pause.closedAt != null) &&
        !(typeof pause.resumeRequestId === "string" && launching.get(pause.resumeRequestId));
      if (room || closed) {
        task.state = "cancelled";
        task.cancellation = { reason: room ? "Stop requested in its room before rooms were removed"
          : "Hard-paused, its worker's session closed or closing, when task pause was removed", at };
        if (closed && typeof task.workerId === "string") stopped.add(task.workerId);
      } else task.state = typeof pause.previousState === "string" && KEPT.includes(pause.previousState)
        ? pause.previousState : lastState(db, row.id);
      task.revision = (Number(task.revision) || 0) + 1;
      task.updatedAt = at;
      if (row.job_id) jobs.add(row.job_id);
    }
    delete task.pause;
    save.run(JSON.stringify(task), row.id);
  }
  db.exec(`UPDATE task_records SET snapshot = json_remove(snapshot, '$.contract.dependencies', '$.coordination')
    WHERE json_type(snapshot,'$.contract.dependencies') IS NOT NULL OR json_type(snapshot,'$.coordination') IS NOT NULL`);

  // IdentityService.archiveTaskWorker: a new random token hash, out of every channel.
  const archive = db.prepare(`UPDATE agents SET archived_at = ?, online = 0, token_hash = lower(hex(randomblob(32))), claim_hash = NULL,
    pending_until = NULL WHERE id = ? AND role = 'worker' AND template_id IS NOT NULL AND archived_at IS NULL AND removed_at IS NULL`);
  for (const id of stopped) {
    if (!Number(archive.run(at, id).changes)) continue;
    db.prepare("DELETE FROM channel_members WHERE agent_id = ?").run(id);
    db.prepare(`INSERT INTO agent_lifecycle_events (agent_id, project_id, actor_id, kind, summary, at, source)
      SELECT id, project_id, NULL, 'archived', 'Task-bound worker archived: a hard pause had closed its session, and task pause was removed.', ?, 'server'
      FROM agents WHERE id = ?`).run(at, id);
  }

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
  // A legacy rerun on jobs that drop_unused_configuration already reshaped has no closed job to skip.
  const sync = db.prepare(`UPDATE jobs SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ?${
    hasColumn(db, "jobs", "closed_at") ? " AND closed_at IS NULL" : ""}`);
  for (const id of jobs) {
    const all = (states.all(id) as { state: string }[]).map(row => row.state);
    sync.run(all.some(state => !FINISHED.includes(state)) || !all.length ? "active"
      : all.every(state => state === "cancelled" || state === "rejected") ? "cancelled" : "done", at, id);
  }
}

/** The state the task's last event that sets one left it in; `sent` when none says, which asks the worker to accept. */
function lastState(db: DatabaseSync, taskId: string): string {
  const event = db.prepare(`SELECT json_extract(envelope,'$.action.type') AS type, json_extract(envelope,'$.action.decision') AS decision
    FROM task_events WHERE task_id = ? AND json_extract(envelope,'$.action.type') IN ('assign','revise','accept','block','result','review')
    ORDER BY rowid DESC LIMIT 1`).get(taskId) as { type: string; decision: unknown } | undefined;
  switch (event?.type) {
    case "accept": return "accepted";
    case "block": return "blocked";
    case "result": return "result_submitted";
    case "review": return event.decision === "accepted" ? "accepted_complete" : "changes_requested";
    default: return "sent";
  }
}
