import type { DatabaseSync } from "node:sqlite";
import { hasColumn, hasTable } from "./schema.ts";

/**
 * Approval launch mode, agent rename and the OpenCode CLI are removed.
 *
 * Every brain launches workers automatically, so `agents.launch_mode` goes. A launch request that was waiting for
 * Human's approval joins the queue like any other: Hivemind Server.app starts it, or it expires with its reservation.
 * Approval checked the template's limit only when Human approved, so more requests may have waited than the template
 * allows. They join behind the requests already queued, which hold their slots, and the queue starts one only while
 * its template has a free slot. A rejected request reads as cancelled, and who decided a request, and when, is no
 * longer kept. The CHECK on `launch_requests.state` still lists the two retired states; no row holds them and nothing
 * writes them.
 *
 * A name stays as assigned, so the former names kept for resume (`agent_name_aliases`, with its index) go. The names
 * themselves move to `retired_agent_names`, which only keeps a new agent from being given one: a terminal session
 * started under a former name, and a prompt that resumes by it, still belong to the agent that had it.
 *
 * A worker template whose Software is OpenCode is turned off, with its other settings kept: started with the flags
 * of an unknown CLI, OpenCode would never join. A launch queued from it expires when the queue reaches it.
 */
export function dropLaunchApprovalAndNameAliases(db: DatabaseSync): void {
  // The queue hands out commands by `created_at`: the waiting ones take the upgrade's time, in the order they had.
  const waiting = db.prepare(`SELECT c.id FROM launcher_commands c JOIN launch_requests r ON r.id = c.request_id
    WHERE r.state = 'awaiting_approval' AND c.kind = 'launch' AND c.state = 'queued' ORDER BY c.created_at, c.id`).all() as { id: string }[];
  const last = (db.prepare("SELECT COALESCE(MAX(created_at), 0) AS at FROM launcher_commands").get() as { at: number }).at;
  const joined = Math.max(Date.now(), last + 1);
  const requeue = db.prepare("UPDATE launcher_commands SET created_at = ? WHERE id = ?");
  waiting.forEach(({ id }, index) => requeue.run(joined + index, id));
  db.exec(`UPDATE launch_requests SET state = 'approved' WHERE state = 'awaiting_approval';
    UPDATE launch_requests SET state = 'cancelled' WHERE state = 'rejected';`);
  for (const column of ["decided_by", "decided_at"]) {
    if (hasColumn(db, "launch_requests", column)) db.exec(`ALTER TABLE launch_requests DROP COLUMN ${column}`);
  }
  if (hasColumn(db, "agents", "launch_mode")) db.exec("ALTER TABLE agents DROP COLUMN launch_mode");

  db.exec("CREATE TABLE IF NOT EXISTS retired_agent_names (name TEXT PRIMARY KEY COLLATE NOCASE)");
  if (hasTable(db, "agent_name_aliases")) {
    db.exec(`INSERT OR IGNORE INTO retired_agent_names (name) SELECT name FROM agent_name_aliases;
      DROP TABLE agent_name_aliases;`);
  }

  // The rule the removed OpenCode flags followed: a command named for OpenCode, unless it is a Claude or Codex alias.
  const openCode = (software: unknown) => typeof software === "string" && /opencode/i.test(software) && !/claude|codex/i.test(software);
  const disable = db.prepare("UPDATE worker_templates SET spec = ?, revision = revision + 1 WHERE id = ?");
  for (const { id, spec } of db.prepare("SELECT id, spec FROM worker_templates").all() as { id: string; spec: string }[]) {
    const saved = JSON.parse(spec) as { software?: unknown; enabled?: unknown };
    if (saved.enabled === true && openCode(saved.software)) disable.run(JSON.stringify({ ...saved, enabled: false }), id);
  }
}
