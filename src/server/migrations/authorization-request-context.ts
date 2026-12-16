import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * Why an authorization request came, and which rules running agents hold (docs/authorization-rules.md).
 * `question_sets.rule_state` is the project's rule for the requested catalog action when the request arrived (JSON of
 * src/shared/authorization.ts AuthorizationRuleState); NULL for any other set, for `other` requests and for requests
 * asked before this migration. `authorization_rule_reads` holds, per agent, the revision of the rules in the standing
 * orders it was last given; an agent without a row has none recorded. Both start empty: nothing is backfilled.
 */
export function authorizationRequestContext(db: DatabaseSync): void {
  if (!hasColumn(db, "question_sets", "rule_state")) db.exec("ALTER TABLE question_sets ADD COLUMN rule_state TEXT");
  db.exec(`CREATE TABLE IF NOT EXISTS authorization_rule_reads (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    read_at INTEGER NOT NULL
  )`);
}
