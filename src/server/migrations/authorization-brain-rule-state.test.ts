import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { questionViews } from "../services/questions.ts";
import { applyMigrations, MIGRATIONS } from "./index.ts";

test("authorization_brain_rule_state records Brain approves for the requests it can tell were asked under it, and nothing else", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  const version = MIGRATIONS.find(m => m.name === "authorization_brain_rule_state")!.version;
  applyMigrations(db, { target: version - 1 });
  const push = JSON.stringify({ action: "push_branch", request: "Push the importer branch" });
  const merge = JSON.stringify({ action: "merge_pull_request", request: "Merge pull request 12" });
  const underCustom = JSON.stringify({ action: "push_branch", request: "Push the migration", rule: "Change a database migration" });
  const allowed = (revision: number, extra = "") => `{"revision":${revision},"decision":"allow"${extra}}`;
  // Project p is at revision 2: pushes Brain approves, merges allowed when CI is green. Project q is at revision 2 too,
  // with pushes allowed.
  db.exec(`INSERT INTO projects(id,slug,name,worktree,created_at) VALUES('p','p','P',NULL,1),('q','q','Q',NULL,1);
    INSERT INTO agents(id,name,role,token_hash,last_seen_at,created_at,project_id) VALUES('b','Brain','brain','hb',1,1,'p'),
      ('w','Worker','worker','hw',1,1,'p'),('x','Other','brain','hx',1,1,'q');
    INSERT INTO channels(id,name,type,created_by,created_at,project_id) VALUES('c','work','private','b',1,'p'),('d','work','private','x',1,'q');
    INSERT INTO authorization_rules(project_id,revision,rules,updated_at) VALUES
      ('p',2,'[{"action":"merge_pull_request","decision":"allow","requireCiGreen":true,"requireBrainAccepted":false},{"action":"push_branch","decision":"brain"}]',1),
      ('q',2,'[{"action":"push_branch","decision":"allow"}]',1);`);
  const message = db.prepare("INSERT INTO messages(id,channel_id,author_id,body,kind,mentions,created_at) VALUES(?,?,?,'Authorize','chat','[]',1)");
  const set = db.prepare(`INSERT INTO question_sets(message_id,asker_id,request_id,request_hash,questions,created_at,authorization,rule_state,approver_id)
    VALUES(?,?,?,'h','[]',1,?,?,?)`);
  const rows: Array<[id: string, channel: string, asker: string, authorization: string | null, state: string | null, approver: string | null]> = [
    // Sent to the brain by the action's own rule: it was Brain approves, at any revision.
    ["toBrain", "c", "w", push, allowed(1), "b"],
    // Sent to the brain under a custom rule the worker named, at an older revision: the action's own rule may have
    // allowed it then.
    ["underCustom", "c", "w", underCustom, allowed(1), "b"],
    // The same at the revision the project still has: its rule for pushes then is the one stored, Brain approves.
    ["underCustomCurrent", "c", "w", underCustom, allowed(2), "b"],
    // Human's, asked under the revision the project still has: its rule for pushes then is the one stored.
    ["current", "c", "b", push, allowed(2), null],
    // Human's, asked under an older revision: that revision's rules are not stored.
    ["older", "c", "b", push, allowed(1), null],
    // An allowed merge stays allowed, with its condition.
    ["merge", "c", "w", merge, allowed(2, ',"requireCiGreen":true'), null],
    // Another project's rules decide its requests.
    ["otherProject", "d", "x", push, allowed(2), null],
    ["ask", "c", "w", push, '{"revision":2,"decision":"ask"}', null],
    ["question", "c", "w", null, null, null],
  ];
  for (const [id, channel, asker, authorization, state, approver] of rows) {
    message.run(id, channel, asker);
    set.run(id, asker, id, authorization, state, approver);
  }
  const states = () => Object.fromEntries((db.prepare("SELECT message_id, rule_state FROM question_sets ORDER BY rowid").all() as
    Array<{ message_id: string; rule_state: string | null }>).map(row => [row.message_id, row.rule_state === null ? null : JSON.parse(row.rule_state)]));
  const before = states();
  const others = db.prepare("SELECT message_id, asker_id, authorization, approver_id, created_at FROM question_sets ORDER BY rowid").all();

  assert.deepEqual(applyMigrations(db, { target: version }).map(m => m.name), ["authorization_brain_rule_state"]);
  assert.deepEqual(states(), { ...before, toBrain: { revision: 1, decision: "brain" }, underCustomCurrent: { revision: 2, decision: "brain" },
    current: { revision: 2, decision: "brain" } });
  assert.deepEqual(db.prepare("SELECT message_id, asker_id, authorization, approver_id, created_at FROM question_sets ORDER BY rowid").all(), others,
    "only the rule state changes");
  // The card, on the schema the later migrations make, reads the rule as it was.
  applyMigrations(db);
  assert.deepEqual(questionViews(db, ["toBrain"]).get("toBrain")!.questionSet!.ruleState, { revision: 1, decision: "brain" });
  // Running it again changes nothing.
  const after = states();
  MIGRATIONS.find(m => m.name === "authorization_brain_rule_state")!.up(db);
  assert.deepEqual(states(), after);
});
