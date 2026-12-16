import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * Per-project authorization rules (docs/authorization-rules.md). `authorization_rules` holds each project's whole list
 * in one row: `rules` is the validated JSON of src/shared/authorization.ts and `revision` fences Human's edits. A
 * project without a row has no rules, so nothing is allowed; the row goes with its project. `question_sets.authorization`
 * marks a question set that asks Human to authorize one action (`{action, request}`), NULL for any other set.
 */
export function authorizationRules(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS authorization_rules (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision > 0),
    rules TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  if (!hasColumn(db, "question_sets", "authorization")) db.exec("ALTER TABLE question_sets ADD COLUMN authorization TEXT");
}
