import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * Needs you's Not joined (docs/needs-you.md#not-joined): `agents.joined_at` is when the agent last joined (a new agent,
 * a reserved worker's claim, a resume, a process joining again), written by the join itself, apart from `last_seen_at`,
 * whose heartbeat writes are throttled. A session is an agent's own launch only when that join came after tmux created
 * it. NULL for an agent that never joined (a reserved worker before its claim). An agent of before this migration gets
 * its last contact, the nearest the database knows of its last join.
 */
export function agentJoinedAt(db: DatabaseSync): void {
  if (hasColumn(db, "agents", "joined_at")) return;
  db.exec("ALTER TABLE agents ADD COLUMN joined_at INTEGER");
  db.exec("UPDATE agents SET joined_at = last_seen_at WHERE role IN ('brain','worker') AND pending_until IS NULL");
}
