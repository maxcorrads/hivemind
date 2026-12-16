import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive } from "../hive.ts";
import { insertRow, listRows, rerunMigration } from "../test-fixtures.ts";
import { applyMigrations, LATEST_VERSION, MIGRATIONS, schemaVersion } from "./index.ts";
import { hasColumn, hasTable } from "./schema.ts";

const VERSION = MIGRATIONS.find(migration => migration.name === "drop_unused_configuration")!.version;
const AT = 1_700_000_000_000;
const JOB = "00000000-0000-4000-8000-0000000000a1";
const contract = { objective: "Fixture", scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] };
/** A template spec as the previous release saved it: environment variables and secret names included. */
const savedSpec = (extra: Record<string, unknown> = {}) => ({ label: "Worker", description: "Task work", software: "codex", model: "",
  effort: "", extraFlags: "", environment: {}, secretNames: [], seniority: "mid", focus: "tasks", maxConcurrent: 2, enabled: true,
  permissionProfile: "development", ...extra });

/**
 * A home as the previous release left it, with a row in everything this migration removes: a read cursor, a consumed
 * request ID, a closed job, an edited identity, templates with and without variables and secrets, and shadow accounts.
 */
function previousHome(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-drop-unused-configuration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.db");
  const db = new DatabaseSync(file);
  applyMigrations(db, { target: VERSION - 1 });
  insertRow(db, "projects", { id: "p", slug: "p", name: "P", worktree: dir, created_at: AT });
  const agent = (id: string, name: string, role: string, extra: Record<string, string | number | null> = {}) => insertRow(db, "agents",
    { id, name, role, token_hash: `hash-${id}`, last_seen_at: AT, created_at: AT, project_id: "p", ...extra });
  agent("human", "Human", "human", { project_id: null });
  agent("b", "Atlas", "brain", { focus: "planning" });
  // Human edited this worker's identity: a new revision and both override flags.
  agent("w", "Forge", "worker", { seniority: "senior", focus: "human focus", identity_revision: 3, seniority_overridden: 1, focus_overridden: 1 });
  insertRow(db, "agent_lifecycle_events", { agent_id: "w", project_id: "p", actor_id: "human", kind: "identity_edited",
    summary: "Human updated this agent identity.", at: AT, source: "server" });
  insertRow(db, "channels", { id: "c", name: "work", type: "public", created_by: "b", created_at: AT, project_id: "p" });
  const message = (id: string, author: string, threadId: string | null = null) =>
    insertRow(db, "messages", { id, channel_id: "c", thread_id: threadId, author_id: author, body: id, kind: "chat", mentions: "[]", created_at: AT });
  const seqs = {
    root: message("root", "b"), reply: message("reply", "w", "root"), own: message("own", "human"), last: message("last", "b"),
    after: message("after", "w"),
  };
  // Human's cursor reads through `last`; a cursor of an agent the hive no longer has, and one in a channel that is gone.
  insertRow(db, "reads", { agent_id: "human", channel_id: "c", last_read_seq: seqs.last });
  insertRow(db, "reads", { agent_id: "gone", channel_id: "c", last_read_seq: seqs.after });
  insertRow(db, "reads", { agent_id: "w", channel_id: "missing", last_read_seq: 99 });
  // Human closed this job once its task was done.
  insertRow(db, "jobs", { id: JOB, project_id: "p", brain_id: "b", title: "Closed request", state: "done", revision: 4,
    created_at: AT, updated_at: AT + 1, closed_at: AT + 1 });
  // A task with a request ID a room consumed.
  insertRow(db, "messages", { id: "t1", channel_id: "c", author_id: "b", body: "Task assign", kind: "chat", mentions: "[]", created_at: AT });
  insertRow(db, "task_records", { id: "t1", channel_id: "c", worker_id: "w", dispatch_seq: 1, received_at: null,
    snapshot: JSON.stringify({ id: "t1", channelId: "c", assignerId: "b", assignerName: "Atlas", workerId: "w", workerName: "Forge",
      revision: 1, contractVersion: 1, state: "accepted_complete", contract, dispatchSeq: 1, receivedAt: null, lastEventSeq: 1,
      updatedAt: AT, result: null, review: null, jobId: JOB }), job_id: JOB });
  insertRow(db, "task_request_aliases", { actor_id: "b", request_id: "consumed", request_hash: "h", task_id: "t1" });
  const template = (id: string, spec: Record<string, unknown>) => insertRow(db, "worker_templates",
    { id, project_id: "p", slug: id, revision: 2, spec: JSON.stringify(spec), created_at: AT, updated_at: AT });
  template("with-both", savedSpec({ environment: { TOOL_DISABLE_CACHE: "1" }, secretNames: ["GITHUB_TOKEN"] }));
  template("with-secret", savedSpec({ secretNames: ["GITHUB_TOKEN"] }));
  template("empty", savedSpec());
  const { environment: _environment, secretNames: _secretNames, ...newer } = savedSpec({ label: "Newer" });
  template("newer", newer);
  const account = (id: string, driver: string, position: number, home: string, shadow: string) => insertRow(db, "agent_accounts",
    { id, driver, label: id, position, home_path: home, shadow_path: shadow, revision: 1, created_at: AT, updated_at: AT });
  account("codex-primary", "codex", 0, "", "");
  account("codex-shadow", "codex", 1, "", "~/.codex_personal");
  account("claude-shadow", "claude", 0, "~/.claude-shared", "/Users/test/claude work");
  db.close();
  /** The upgraded home, opened as the server opens it. */
  const open = () => {
    const hive = new Hive(file);
    t.after(() => hive.db.close());
    return hive;
  };
  return { file, seqs, open };
}

test("the upgrade keeps what was read, drops the removed tables and columns, and cleans template specs and accounts", t => {
  const home = previousHome(t);
  const db = new DatabaseSync(home.file);
  t.after(() => { if (db.isOpen) db.close(); });
  const lifecycle = listRows(db, "agent_lifecycle_events");
  assert.deepEqual(applyMigrations(db).map(migration => migration.name), ["drop_unused_configuration"]);
  assert.equal(schemaVersion(db), LATEST_VERSION);

  assert.equal(hasTable(db, "reads"), false);
  assert.equal(hasTable(db, "task_request_aliases"), false);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'reads' OR name = 'agent_accounts_shadow'").all(), []);
  for (const [table, column] of [["jobs", "closed_at"], ["agents", "identity_revision"], ["agents", "seniority_overridden"],
    ["agents", "focus_overridden"], ["agent_accounts", "shadow_path"]]) assert.equal(hasColumn(db, table!, column!), false, `${table}.${column}`);

  // Human's cursor became a receipt for each message it covered that Human did not write; the others had nothing to keep.
  assert.deepEqual(listRows(db, "message_reads", { orderBy: "message_id" }),
    ["last", "reply", "root"].map(message_id => ({ agent_id: "human", message_id })));
  assert.deepEqual(listRows(db, "jobs", { columns: ["id", "state", "revision"] }), [{ id: JOB, state: "done", revision: 4 }]);
  assert.deepEqual(listRows(db, "agents", { where: { id: "w" }, columns: ["seniority", "focus"] }), [{ seniority: "senior", focus: "human focus" }]);
  assert.deepEqual(listRows(db, "agent_lifecycle_events"), lifecycle, "the identity edit stays in the history");

  const templates = Object.fromEntries(listRows(db, "worker_templates").map(row => [row.id, { revision: row.revision, spec: JSON.parse(String(row.spec)) }]));
  const { environment: _environment, secretNames: _secretNames, ...clean } = savedSpec();
  assert.deepEqual(templates["with-both"], { revision: 3, spec: clean }, "a template that had variables or secrets takes a new revision");
  assert.deepEqual(templates["with-secret"], { revision: 3, spec: clean });
  assert.deepEqual(templates.empty, { revision: 2, spec: clean }, "empty fields go without a new revision");
  assert.deepEqual(templates.newer, { revision: 2, spec: { ...clean, label: "Newer" } });

  // A shadow becomes an account in its own folder: its CLI reads the same folder, so its login is where it was.
  assert.deepEqual(listRows(db, "agent_accounts", { columns: ["id", "home_path", "revision"], orderBy: "id" }), [
    { id: "claude-shadow", home_path: "/Users/test/claude work", revision: 2 },
    { id: "codex-primary", home_path: "", revision: 1 },
    { id: "codex-shadow", home_path: "~/.codex_personal", revision: 2 },
  ]);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  const after = Object.fromEntries(["message_reads", "jobs", "agents", "worker_templates", "agent_accounts"]
    .map(table => [table, listRows(db, table)]));
  rerunMigration(db, "drop_unused_configuration");
  assert.deepEqual(Object.fromEntries(Object.keys(after).map(table => [table, listRows(db, table)])), after, "running it again changes nothing");
  db.close();

  // The upgraded home opens as a hive and reads all of it.
  const hive = home.open();
  const human = hive.identity.getAgent("human"), brain = hive.identity.getAgent("b");
  assert.equal(hive.reads.unreadCounts(human).c, 2, "only the messages past the cursor are unread");
  assert.equal(hive.reads.firstUnreadSeq(human, "c"), home.seqs.after);
  assert.deepEqual(hive.workerTemplates.list("p").map(template => [template.slug, "environment" in template.spec, "secretNames" in template.spec]),
    [["empty", false, false], ["newer", false, false], ["with-both", false, false], ["with-secret", false, false]]);
  const accounts = hive.accounts.list().accounts;
  assert.deepEqual(accounts.map(account => [account.id, account.homePath, "shadowPath" in account]), [
    ["claude-shadow", "/Users/test/claude work", false], ["codex-primary", "", false], ["codex-shadow", "~/.codex_personal", false]]);
  const worker = hive.identity.getAgent("w");
  assert.deepEqual([worker.seniority, worker.focus, "identityRevision" in worker], ["senior", "human focus", false]);
  // The job a release closed reads with its state and takes new work; the consumed request ID can be used again.
  const job = hive.jobs.get(human, JOB);
  assert.equal(job.state, "done");
  assert.equal("closedAt" in job, false);
  assert.equal(hive.jobs.resolve(brain, { id: JOB }, randomUUID()).id, JOB);
  assert.equal(hive.tasks.get(human, "t1").state, "accepted_complete");
});
