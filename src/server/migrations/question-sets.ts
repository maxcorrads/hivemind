import type { DatabaseSync } from "node:sqlite";

/**
 * Multiple-choice questions from an agent to Human (docs/questions.md). A row belongs to the message that carries
 * the question set and goes with it. `questions` is the validated JSON of src/shared/questions.ts; `answer` holds
 * one choice per question once Human answered, and `answer_message_id` the reply that delivered it. A set is
 * answered once: `answered_at` is written a single time. `(asker_id, request_id)` makes a retried ask return the
 * set it already posted. The partial index holds only what still waits for Human: the list of open sets and each
 * agent's count of them read it, never the whole table.
 */
export function questionSets(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS question_sets (
    message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    asker_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    questions TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    answered_at INTEGER,
    answer TEXT,
    answer_message_id TEXT,
    UNIQUE (asker_id, request_id)
  );
  CREATE INDEX IF NOT EXISTS idx_question_sets_open ON question_sets(asker_id, message_id) WHERE answered_at IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_question_sets_answer ON question_sets(answer_message_id) WHERE answer_message_id IS NOT NULL;`);
}
