import type { DatabaseSync } from "node:sqlite";

/**
 * Supervision statistics time an authorization request that escalated from a brain in the window it escalated in
 * (docs/supervision.md): `idx_question_sets_escalated` finds the ones asked before the longest window that escalated
 * inside it. Partial, so it holds only the few requests that escalated. Only an index; no row changes.
 */
export function questionSetsEscalated(db: DatabaseSync): void {
  db.exec("CREATE INDEX IF NOT EXISTS idx_question_sets_escalated ON question_sets(escalated_at) WHERE escalated_at IS NOT NULL");
}
