import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * Read floors (#538, docs/unread-navigation.md#badges): an unread walk starts each channel at its floor, below which
 * every message is the reader's own or has the reader's receipt, so it skips the history already read. Only a receipt
 * that goes or a message that moves to another channel can bring an unreceipted message below a floor, so both move
 * `ui_read_revision.floor_revision` in the same transaction; the server drops the floors it kept once it moved. Every
 * other change of what counts (a settlement, an archive, a DM joined) keeps them. No row changes.
 *
 * Each also moves the read revision, in the same trigger: a receipt that goes already did (its trigger is recreated to
 * move both, so "Mark unread" of a long backlog runs one per receipt, not two), and a message moved to another channel
 * changes both channels' counts without a new message, whoever moves it.
 */
export function readFloors(db: DatabaseSync): void {
  if (!hasColumn(db, "ui_read_revision", "floor_revision")) {
    db.exec("ALTER TABLE ui_read_revision ADD COLUMN floor_revision INTEGER NOT NULL DEFAULT 0");
  }
  db.exec(`DROP TRIGGER IF EXISTS ui_read_message_reads_delete;
    CREATE TRIGGER ui_read_message_reads_delete AFTER DELETE ON message_reads BEGIN
      UPDATE ui_read_revision SET revision = revision + 1, floor_revision = floor_revision + 1 WHERE singleton = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS ui_read_floor_message_move AFTER UPDATE OF channel_id ON messages
      WHEN OLD.channel_id IS NOT NEW.channel_id
    BEGIN
      UPDATE ui_read_revision SET revision = revision + 1, floor_revision = floor_revision + 1 WHERE singleton = 1;
    END;`);
}
