import type { DatabaseSync } from "node:sqlite";
import { hasColumn, hasTable } from "./schema.ts";

type RoomStop = { id: string; snapshot: string; job_id: string | null; status: "stopped" | "stop_requested" };
const FINISHED = ["accepted_complete", "rejected", "cancelled"];

/**
 * Rooms and channel contracts, notification subscriptions, source links, worker capability matching and advisory
 * task claims are removed. Drops their tables with their rows and indexes, and what they left in a task's snapshot:
 * the claim lease, and the room projection an early prototype cached there. Messages and task events are untouched
 * (a claim event stays in its thread's history) and channel archives keep their own table.
 *
 * Two things outlive the room that recorded them. A stop: only `room_tasks` said that a task was stopped, so the
 * task itself takes it over before the table goes. And `task_request_aliases`: it holds request IDs that assignments
 * consumed, and a consumed ID stays reserved (TaskStore.retry), so the table is kept with its rows.
 */
export function dropUnusedCoordination(db: DatabaseSync): void {
  if (hasTable(db, "room_tasks")) keepRoomStops(db);
  db.exec(`DROP TABLE IF EXISTS room_acks;
    DROP TABLE IF EXISTS room_tasks;
    DROP TABLE IF EXISTS room_events;
    DROP TABLE IF EXISTS rooms;
    DROP TABLE IF EXISTS source_links;
    DROP TABLE IF EXISTS notification_subscriptions;
    DROP TABLE IF EXISTS routing_outcomes;
    DROP TABLE IF EXISTS worker_capabilities;
    DROP INDEX IF EXISTS task_held_claims;
    UPDATE task_records SET snapshot = json_remove(snapshot, '$.claim', '$.room')
      WHERE json_type(snapshot, '$.claim') IS NOT NULL OR json_type(snapshot, '$.room') IS NOT NULL;
    DELETE FROM agent_lifecycle_events WHERE kind = 'capability_edited';`);
}

/**
 * An unfinished task its room had stopped must not become open work again by losing the room. A stop the worker
 * confirmed is final: the task is cancelled, and its brain can revise it into new work. A stop that was only
 * requested holds the task: it is soft-paused, so the worker can still checkpoint and Human resumes or cancels it.
 * Like every task change, both raise the revision, and a job is brought in line with its tasks. No event is written:
 * the room messages that asked for the stop stay in the channel. A task that only waited to be reconciled with a
 * newer contract was never stopped, and has no contract left to be reconciled with: it stays as it is.
 */
function keepRoomStops(db: DatabaseSync): void {
  const rows = db.prepare(`SELECT t.id, t.snapshot, t.job_id, r.status FROM room_tasks r JOIN task_records t ON t.id = r.task_id
    WHERE r.status IN ('stopped','stop_requested')
      AND json_extract(t.snapshot,'$.state') NOT IN (${FINISHED.map(state => `'${state}'`).join(",")})`).all() as RoomStop[];
  const at = Date.now(), jobs = new Set<string>();
  const save = db.prepare("UPDATE task_records SET snapshot = ? WHERE id = ?");
  for (const row of rows) {
    const task = JSON.parse(row.snapshot) as Record<string, unknown>;
    if (row.status === "stopped") {
      task.state = "cancelled";
      task.cancellation = { reason: "Stopped in its room before rooms were removed", at };
      delete task.pause;
    } else if (task.state !== "paused") {
      task.pause = { mode: "soft", requestId: `drop_unused_coordination.${row.id}`, previousState: task.state,
        requestedAt: at, graceUntil: null };
      task.state = "paused";
    } else continue; // Human already holds it.
    task.revision = (Number(task.revision) || 0) + 1;
    task.updatedAt = at;
    save.run(JSON.stringify(task), row.id);
    if (row.job_id) jobs.add(row.job_id);
  }
  // JobStore.syncForTask, for the jobs of the tasks that changed. A legacy rerun on jobs that drop_unused_configuration
  // already reshaped has no closed job to skip.
  const states = db.prepare("SELECT json_extract(snapshot,'$.state') AS state FROM task_records WHERE job_id = ?");
  const sync = db.prepare(`UPDATE jobs SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ?${
    hasColumn(db, "jobs", "closed_at") ? " AND closed_at IS NULL" : ""}`);
  for (const id of jobs) {
    const all = (states.all(id) as { state: string }[]).map(row => row.state);
    sync.run(all.some(state => state !== "paused" && !FINISHED.includes(state)) ? "active" : all.includes("paused") ? "paused"
      : all.every(state => state === "cancelled" || state === "rejected") ? "cancelled" : "done", at, id);
  }
}
