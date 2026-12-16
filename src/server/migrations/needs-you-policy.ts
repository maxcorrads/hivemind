import type { DatabaseSync } from "node:sqlite";

/**
 * Needs you (docs/needs-you.md): Human's settings for the view, in one row. `disconnected_after_ms` is how long an
 * agent must have been disconnected from Hivemind before its still-open session is listed. With no row the default
 * applies (src/shared/needs-you.ts), so the migration writes none and changes no existing table.
 */
export function needsYouPolicy(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS needs_you_policy (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    disconnected_after_ms INTEGER NOT NULL CHECK (disconnected_after_ms > 0)
  )`);
}
