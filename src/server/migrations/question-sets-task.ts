import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * The task an authorization request is about (docs/authorization-rules.md), apart from where it is posted:
 * `question_sets.task_id`. A brain's own request that another brain decides is posted in #brains when that brain cannot
 * read the task's thread, and stays bound to the task all the same: it closes once the task is cancelled or rejected,
 * or goes to another agent. NULL for a request asked outside a task's thread, and for every other set. An existing
 * request was posted in the thread of the task it is about, so it takes that thread's task.
 */
export function questionSetsTask(db: DatabaseSync): void {
  if (hasColumn(db, "question_sets", "task_id")) return;
  db.exec("ALTER TABLE question_sets ADD COLUMN task_id TEXT");
  db.exec(`UPDATE question_sets SET task_id = (SELECT t.id FROM messages m JOIN task_records t ON t.id = m.thread_id
    WHERE m.id = question_sets.message_id) WHERE authorization IS NOT NULL`);
}
