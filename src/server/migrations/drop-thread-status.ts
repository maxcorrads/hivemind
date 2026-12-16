import type { DatabaseSync } from "node:sqlite";

/**
 * Thread status (open, in progress, blocked, done) is removed. The `threads` table held only that status: a thread's
 * root and channel are on its messages. It goes with its index and every status in it. Messages, replies and tasks are
 * untouched.
 */
export function dropThreadStatus(db: DatabaseSync): void {
  db.exec(`DROP INDEX IF EXISTS idx_threads_channel;
    DROP TABLE IF EXISTS threads;`);
}
