import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * Needs you (docs/needs-you.md): `needs_you_policy.stalled_after_ms` is how long an agent must have been not listening
 * (mail queued, no wait in flight) before it is listed. NULL, as in the row a hive may already have, means the default
 * (src/shared/needs-you.ts), so the migration writes no value and the disconnected threshold stays as Human set it.
 */
export function needsYouStalled(db: DatabaseSync): void {
  if (!hasColumn(db, "needs_you_policy", "stalled_after_ms")) {
    db.exec("ALTER TABLE needs_you_policy ADD COLUMN stalled_after_ms INTEGER CHECK (stalled_after_ms > 0)");
  }
}
