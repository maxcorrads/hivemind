import type { DatabaseSync } from "node:sqlite";

/** More levels than any thread ever nested: a pass lifts every nested reply one level. */
const MAX_PASSES = 64;

/**
 * Threads are one level deep (docs/unread-navigation.md#settled-task-threads). Since #461 a reply posted with another
 * reply's id joins the root's thread; an older build stored it under that reply. Such replies, any depth down, move to
 * their root here, so they settle with the root's task, count as its thread's, and open where the jump to them lands.
 * Ids, sequence numbers, receipts and the timeline's provenance (which keeps what each reply answered) stay as they
 * are. A parent is always older than its reply; one that is not (no build wrote one) is left alone, so no pass loops.
 * When a reply moved, the read revision moves too: unread and For you change without a new message (ReadState keeps
 * its last summary while the revision stays).
 */
export function flattenNestedReplies(db: DatabaseSync): void {
  const lift = db.prepare(`UPDATE messages SET thread_id = (SELECT p.thread_id FROM messages p WHERE p.id = messages.thread_id)
    WHERE thread_id IS NOT NULL AND EXISTS (SELECT 1 FROM messages p
      WHERE p.id = messages.thread_id AND p.thread_id IS NOT NULL AND p.seq < messages.seq)`);
  let moved = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const changes = Number(lift.run().changes);
    if (changes === 0) break;
    moved += changes;
  }
  if (moved > 0) db.exec("UPDATE ui_read_revision SET revision = revision + 1 WHERE singleton = 1");
}
