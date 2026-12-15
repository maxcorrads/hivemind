import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Hive } from "../hive.ts";
import { deleteRows, insertRow, listRows, rerunMigration, updateRows } from "../test-fixtures.ts";
import type { WorkerTemplateSpec } from "../../shared/worker-templates.ts";
import { applyMigrations, LATEST_VERSION, MIGRATIONS, schemaVersion } from "./index.ts";
import { hasColumn, hasTable } from "./schema.ts";

const VERSION = MIGRATIONS.find(migration => migration.name === "drop_launch_approval_and_name_aliases")!.version;
const spec: WorkerTemplateSpec = { label: "Worker", description: "Task work", software: "codex", model: "", effort: "",
  extraFlags: "", environment: {}, secretNames: [], seniority: "mid", focus: "tasks", maxConcurrent: 4, enabled: true };

test("the upgrade moves Approval brains to automatic launches, queues waiting requests and drops former names", t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-drop-approval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.db");

  // A home as the previous release left it: an Approval brain and an Auto one, a request waiting for Human, a
  // rejected one, one already queued, and a renamed worker with its former name.
  const db = new DatabaseSync(file);
  applyMigrations(db, { target: VERSION - 1, validate: false });
  const at = 1_800_000_000_000;
  insertRow(db, "projects", { id: "p1", slug: "project", name: "Project", worktree: dir, created_at: at });
  const agent = (id: string, name: string, role: string, extra: Record<string, string | number | null> = {}) => insertRow(db, "agents",
    { id, name, role, token_hash: `hash-${id}`, online: 0, last_seen_at: at, created_at: at, inbox_cursor: 0, project_id: "p1", ...extra });
  agent("b-approval", "Atlas", "brain");
  agent("b-auto", "Nova", "brain", { launch_mode: "auto" });
  for (const id of ["w-waiting", "w-rejected", "w-queued"]) {
    agent(id, `Forge-${id}`, "worker", { seniority: "mid", template_id: "t1", pending_until: at + 30 * 60_000, claim_hash: `claim-${id}` });
  }
  agent("w-renamed", "Quill", "worker", { seniority: "mid" });
  insertRow(db, "worker_templates", { id: "t1", project_id: "p1", slug: "worker", spec: JSON.stringify(spec), revision: 1,
    created_at: at, updated_at: at });
  const request = (id: string, agentId: string, state: string, extra: Record<string, string | number | null> = {}) => insertRow(db,
    "launch_requests", { id, project_id: "p1", brain_id: "b-approval", template_id: "t1",
      template_snapshot: JSON.stringify({ id: "t1", label: "Worker" }), agent_id: agentId, ticket_hash: `ticket-${id}`, state,
      reason: "Test task", requested_at: at, ...extra });
  const [waiting, rejected, queued] = [randomUUID(), randomUUID(), randomUUID()];
  request(waiting, "w-waiting", "awaiting_approval");
  request(rejected, "w-rejected", "rejected", { decided_by: "human", decided_at: at + 1 });
  request(queued, "w-queued", "approved", { decided_by: "human", decided_at: at + 2 });
  insertRow(db, "launcher_commands", { id: randomUUID(), request_id: waiting, kind: "launch", state: "queued", payload: "v1:sealed",
    created_at: at, updated_at: at });
  insertRow(db, "agent_name_aliases", { name: "Scribe", agent_id: "w-renamed", created_at: at });
  const before = { agents: listRows(db, "agents", { orderBy: "id" }), requests: listRows(db, "launch_requests", { orderBy: "id" }),
    commands: listRows(db, "launcher_commands") };

  assert.deepEqual(applyMigrations(db, { target: VERSION }).map(migration => migration.name), ["drop_launch_approval_and_name_aliases"]);
  assert.equal(hasColumn(db, "agents", "launch_mode"), false);
  assert.equal(hasColumn(db, "launch_requests", "decided_by"), false);
  assert.equal(hasColumn(db, "launch_requests", "decided_at"), false);
  assert.equal(hasTable(db, "agent_name_aliases"), false);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_agent_aliases_agent'").get(), undefined);
  assert.deepEqual(listRows(db, "agents", { orderBy: "id" }), before.agents.map(({ launch_mode: _mode, ...row }) => row),
    "every agent keeps its name and every other field");
  const expected: Record<string, string> = { [waiting]: "approved", [rejected]: "cancelled", [queued]: "approved" };
  assert.deepEqual(listRows(db, "launch_requests", { orderBy: "id" }),
    before.requests.map(({ decided_by: _by, decided_at: _at, ...row }) => ({ ...row, state: expected[String(row.id)] })));
  assert.deepEqual(listRows(db, "launcher_commands"), before.commands, "the sealed claim of a waiting request is kept for its launch");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  // Running it again changes nothing, and the result is the schema a fresh home gets.
  const after = { agents: listRows(db, "agents"), requests: listRows(db, "launch_requests") };
  rerunMigration(db, "drop_launch_approval_and_name_aliases");
  assert.deepEqual({ agents: listRows(db, "agents"), requests: listRows(db, "launch_requests") }, after);
  updateRows(db, "agents", { pending_until: Date.now() + 30 * 60_000 }, { id: "w-waiting" });
  // The fixture's sealed claim has no key in this home, and a hive refuses to open with a pending command it cannot read.
  deleteRows(db, "launcher_commands");
  db.close();

  // The upgraded home opens: the brain that was in Approval mode launches like any other.
  const hive = new Hive(file);
  t.after(() => hive.db.close());
  assert.equal(schemaVersion(hive.db), LATEST_VERSION);
  const brain = hive.identity.getAgent("b-approval");
  assert.equal("launchMode" in brain, false);
  assert.equal(hive.launcherQueue.get(waiting).state, "approved");
  assert.equal(hive.identity.getAgentByName("Quill")?.id, "w-renamed");
  assert.equal(hive.identity.getAgentByName("Scribe"), null);
  assert.throws(() => hive.identity.join({ role: "worker", resumeName: "Scribe" }), /No brain or worker named Scribe/);
  const requested = hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: "worker",
    contract: { objective: "Build a view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], dependencies: [], evidenceSeqs: [] } });
  assert.equal(requested.request.state, "approved");
});
