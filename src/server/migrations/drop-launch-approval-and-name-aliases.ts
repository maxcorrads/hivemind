import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * Approval launch mode and agent rename are removed.
 *
 * Every brain launches workers automatically, so `agents.launch_mode` goes. A launch request that was waiting for
 * Human's approval joins the queue like any other: Hivemind Server.app starts it, or it expires with its reservation.
 * A rejected one reads as cancelled, and who decided a request, and when, is no longer kept. The CHECK on
 * `launch_requests.state` still lists the two retired states; no row holds them and nothing writes them.
 *
 * A name stays as assigned, so the former names kept for resume (`agent_name_aliases`, with its index) go too.
 */
export function dropLaunchApprovalAndNameAliases(db: DatabaseSync): void {
  db.exec(`UPDATE launch_requests SET state = 'approved' WHERE state = 'awaiting_approval';
    UPDATE launch_requests SET state = 'cancelled' WHERE state = 'rejected';`);
  for (const column of ["decided_by", "decided_at"]) {
    if (hasColumn(db, "launch_requests", column)) db.exec(`ALTER TABLE launch_requests DROP COLUMN ${column}`);
  }
  if (hasColumn(db, "agents", "launch_mode")) db.exec("ALTER TABLE agents DROP COLUMN launch_mode");
  db.exec("DROP TABLE IF EXISTS agent_name_aliases");
}
