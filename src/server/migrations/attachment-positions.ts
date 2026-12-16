import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * Files keep the order they were sent in (#457): `attachments.position` is a file's place among its message's files,
 * from 0, as the send or the answer listed it. Every read (history, `wait`, `expand_digest`, `fetch_file` by index,
 * a question set's card) orders by it. An upload never sent has none. Files already sent take their upload order,
 * which is the order their composer or agent sent them in.
 */
export function attachmentPositions(db: DatabaseSync): void {
  if (!hasColumn(db, "attachments", "position")) {
    db.exec("ALTER TABLE attachments ADD COLUMN position INTEGER CHECK (position >= 0)");
  }
  db.exec(`WITH ranked AS (SELECT rowid AS r, ROW_NUMBER() OVER (PARTITION BY message_id ORDER BY rowid) - 1 AS p
      FROM attachments WHERE message_id IS NOT NULL)
    UPDATE attachments SET position = ranked.p FROM ranked WHERE ranked.r = attachments.rowid AND attachments.position IS NULL`);
}
