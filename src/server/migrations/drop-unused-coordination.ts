import type { DatabaseSync } from "node:sqlite";

/**
 * Rooms and channel contracts, notification subscriptions, source links, worker capability matching and advisory
 * task claims are removed. Drops their tables with their rows and indexes, and the claim lease kept in a task's
 * snapshot. Messages, tasks and their events are untouched: a claim event stays in its thread's history, a task
 * its room had stopped is an ordinary open task again, and channel archives keep their own table.
 */
export function dropUnusedCoordination(db: DatabaseSync): void {
  db.exec(`DROP TABLE IF EXISTS room_acks;
    DROP TABLE IF EXISTS room_tasks;
    DROP TABLE IF EXISTS room_events;
    DROP TABLE IF EXISTS rooms;
    DROP TABLE IF EXISTS source_links;
    DROP TABLE IF EXISTS task_request_aliases;
    DROP TABLE IF EXISTS notification_subscriptions;
    DROP TABLE IF EXISTS routing_outcomes;
    DROP TABLE IF EXISTS worker_capabilities;
    DROP INDEX IF EXISTS task_held_claims;
    UPDATE task_records SET snapshot = json_remove(snapshot, '$.claim') WHERE json_type(snapshot, '$.claim') IS NOT NULL;
    DELETE FROM agent_lifecycle_events WHERE kind = 'capability_edited';`);
}
