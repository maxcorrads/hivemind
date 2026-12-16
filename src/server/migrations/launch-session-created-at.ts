import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * `launch_requests.session_created_at` is the tmux creation time (Unix ms) of the session a launch started, or reused,
 * as Hivemind Server.app read it right after the launch. With it, the launch's session close names that exact session
 * (host, name and creation time), so it never stops a later session that took the same name. NULL when Server.app
 * could not read it, for a launch that failed, and for every launch before the upgrade: their closes go by name, as
 * before.
 */
export function launchSessionCreatedAt(db: DatabaseSync): void {
  if (!hasColumn(db, "launch_requests", "session_created_at")) {
    db.exec("ALTER TABLE launch_requests ADD COLUMN session_created_at INTEGER CHECK (session_created_at >= 0)");
  }
}
