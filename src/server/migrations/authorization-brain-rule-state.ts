import type { DatabaseSync } from "node:sqlite";

/**
 * Why an authorization request came (docs/authorization-rules.md#why-a-request-came): migration 60's
 * `question_sets.rule_state` recorded a rule set to Brain approves as one that allows the action (#535). This
 * migration records `{revision, decision: "brain"}` instead, for each request it can tell was asked under such a rule:
 *
 * - a request the rules sent to a brain without a custom rule named (`approver_id` set, no `rule` in the marker): it
 *   went there only because the action's own rule was Brain approves;
 * - a request asked under the revision of the rules the project still has, whose rule for the action is Brain approves
 *   in it, whoever decides it: that revision's rules are the ones stored. A request a brain decides under a custom rule
 *   it names is one of them when the action's own rule is Brain approves too.
 *
 * Any other request keeps what it recorded: the rules of an older revision are not stored, so whether it was Allowed
 * cannot be told. No schema change.
 */
export function authorizationBrainRuleState(db: DatabaseSync): void {
  const brain = "json_object('revision', json_extract(rule_state, '$.revision'), 'decision', 'brain')";
  const allowed = "rule_state IS NOT NULL AND json_extract(rule_state, '$.decision') = 'allow'";
  db.exec(`UPDATE question_sets SET rule_state = ${brain}
    WHERE ${allowed} AND approver_id IS NOT NULL AND json_extract(authorization, '$.rule') IS NULL`);
  db.exec(`UPDATE question_sets SET rule_state = ${brain}
    WHERE ${allowed} AND EXISTS (SELECT 1 FROM messages m JOIN channels c ON c.id = m.channel_id
      JOIN authorization_rules r ON r.project_id = c.project_id, json_each(r.rules) e
      WHERE m.id = question_sets.message_id AND r.revision = json_extract(question_sets.rule_state, '$.revision')
        AND json_extract(e.value, '$.action') = json_extract(question_sets.authorization, '$.action')
        AND json_extract(e.value, '$.decision') = 'brain')`);
}
