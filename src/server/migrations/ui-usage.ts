import type { DatabaseSync } from "node:sqlite";

/**
 * The local UI usage counter (docs/ui-usage.md). `ui_usage` keeps one count per UI event name per local day
 * (YYYY-MM-DD); the maintenance pass deletes days older than 90. `ui_usage_policy` is Human's on/off in one row, with
 * the revision each change moves on (a batch counted under another revision is dropped); with no row the counter is on
 * at revision 0. The migration adds no row and changes no existing table.
 */
export function uiUsage(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ui_usage (
    day TEXT NOT NULL,
    event TEXT NOT NULL,
    count INTEGER NOT NULL CHECK (count > 0),
    PRIMARY KEY (day, event)
  );
  CREATE TABLE IF NOT EXISTS ui_usage_policy (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    revision INTEGER NOT NULL CHECK (revision >= 0)
  )`);
}
