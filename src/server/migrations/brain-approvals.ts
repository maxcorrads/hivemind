import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * Brain approvals (docs/authorization-rules.md): an authorization request the rules leave to the brain that assigned
 * the task. `question_sets.approver_id` is that brain, NULL for a request Human decides (and every other set);
 * `escalated_at` and `escalation` say when and why the request went to Human instead (`timeout`: the brain did not
 * answer in time; `offline`: it was offline); `decision_reason` is the reason the brain gave with its decision.
 * `contract_version` is the task contract a worker's authorization request in its task's thread was asked under: the
 * request closes once that contract is replaced. Every existing set keeps NULL in all five: it stays Human's, bound as
 * before.
 */
export function brainApprovals(db: DatabaseSync): void {
  if (!hasColumn(db, "question_sets", "approver_id")) db.exec("ALTER TABLE question_sets ADD COLUMN approver_id TEXT");
  if (!hasColumn(db, "question_sets", "escalated_at")) db.exec("ALTER TABLE question_sets ADD COLUMN escalated_at INTEGER");
  if (!hasColumn(db, "question_sets", "escalation"))
    db.exec("ALTER TABLE question_sets ADD COLUMN escalation TEXT CHECK (escalation IN ('timeout', 'offline'))");
  if (!hasColumn(db, "question_sets", "decision_reason")) db.exec("ALTER TABLE question_sets ADD COLUMN decision_reason TEXT");
  if (!hasColumn(db, "question_sets", "contract_version")) db.exec("ALTER TABLE question_sets ADD COLUMN contract_version INTEGER");
}
