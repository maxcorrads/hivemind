import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * Resuming a template worker (docs/worker-templates.md#resuming-a-template-worker): `agents.resumed_launch` is what
 * Human's latest resume from the apps started a worker with (JSON `{at, settings}`; NULL until one does), so its next
 * resume, `whoami` and its standing orders read the profile it runs with. No existing row gets a value.
 */
export function agentResumedLaunch(db: DatabaseSync): void {
  if (!hasColumn(db, "agents", "resumed_launch")) db.exec("ALTER TABLE agents ADD COLUMN resumed_launch TEXT");
}
