import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive, hashToken } from "../hive.ts";
import { LauncherQueueCipher } from "../launcher-queue-crypto.ts";
import { AGENT_NAMES } from "../names.ts";
import { findRow, insertRow, listRows, readValue, rerunMigration, updateRows } from "../test-fixtures.ts";
import type { WorkerTemplateSpec } from "../../shared/worker-templates.ts";
import { applyMigrations, LATEST_VERSION, MIGRATIONS, schemaVersion } from "./index.ts";
import { hasColumn, hasTable } from "./schema.ts";

const VERSION = MIGRATIONS.find(migration => migration.name === "drop_launch_approval_and_name_aliases")!.version;
const SERVER = "http://127.0.0.1:7520";
const spec = (overrides: Partial<WorkerTemplateSpec> = {}): WorkerTemplateSpec => ({ label: "Worker", description: "Task work",
  software: "codex", model: "", effort: "", extraFlags: "", environment: {}, secretNames: [], seniority: "mid", focus: "tasks",
  maxConcurrent: 4, enabled: true, ...overrides });
type Extra = Record<string, string | number | null>;

/**
 * A home as the previous release left it: one project with an Approval brain (Atlas) and an Auto one (Nova). A request
 * reserves its worker and seals the claim ticket with the home's queue key, as the previous release did, so the
 * upgraded hive can open and start it.
 */
function previousHome(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-drop-approval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.db");
  const db = new DatabaseSync(file);
  applyMigrations(db, { target: VERSION - 1, validate: false });
  const cipher = new LauncherQueueCipher(dir, false);
  const at = Date.now() - 60_000;
  let order = 0;
  insertRow(db, "projects", { id: "p1", slug: "project", name: "Project", worktree: dir, created_at: at });
  const agent = (id: string, name: string, role: string, extra: Extra = {}) => insertRow(db, "agents",
    { id, name, role, token_hash: `hash-${id}`, online: 0, last_seen_at: at, created_at: at, inbox_cursor: 0, project_id: "p1", ...extra });
  agent("b-approval", "Atlas", "brain");
  agent("b-auto", "Nova", "brain", { launch_mode: "auto" });
  const template = (id: string, overrides: Partial<WorkerTemplateSpec> = {}) => insertRow(db, "worker_templates",
    { id, project_id: "p1", slug: id, spec: JSON.stringify(spec(overrides)), revision: 1, created_at: at, updated_at: at });
  const request = (templateId: string, state: string, extra: Extra = {}) => {
    const id = randomUUID(), agentId = `w-${++order}`, ticket = `hmc_${randomBytes(24).toString("hex")}`, requestedAt = at + order;
    agent(agentId, `Forge-${order}`, "worker", { seniority: "mid", template_id: templateId, pending_until: Date.now() + 30 * 60_000,
      claim_hash: hashToken(ticket), reserved_by_brain_id: "b-approval" });
    insertRow(db, "launch_requests", { id, project_id: "p1", brain_id: "b-approval", template_id: templateId,
      template_snapshot: JSON.stringify({ id: templateId, label: "Worker" }), agent_id: agentId, ticket_hash: hashToken(ticket), state,
      reason: "Test task", requested_at: requestedAt, ...extra });
    insertRow(db, "launcher_commands", { id: randomUUID(), request_id: id, kind: "launch",
      state: state === "rejected" ? "cancelled" : "queued", payload: state === "rejected" ? "" : cipher.seal({ ticket }),
      created_at: requestedAt, updated_at: requestedAt });
    return { id, agentId, ticket };
  };
  const upgrade = () => applyMigrations(db, { target: VERSION }).map(migration => migration.name);
  /** The upgraded home, opened as the server opens it. */
  const open = () => {
    db.close();
    const hive = new Hive(file);
    t.after(() => hive.db.close());
    return hive;
  };
  return { db, at, agent, template, request, upgrade, open };
}

/** What Hivemind Server.app is handed next, as it polls. */
type Launch = { id: string; kind: "launch"; requestId: string; session: string; command: string };
const next = (hive: Hive) => hive.launcherQueue.next(SERVER) as Launch | { id: string; kind: "kill"; session: string } | null;

test("the upgrade moves Approval brains to automatic launches, queues waiting requests and retires former names", t => {
  const home = previousHome(t), { db } = home;
  home.template("t1");
  const waiting = home.request("t1", "awaiting_approval");
  const rejected = home.request("t1", "rejected", { decided_by: "human", decided_at: home.at + 1 });
  const queued = home.request("t1", "approved", { decided_by: "human", decided_at: home.at + 2 });
  home.agent("w-renamed", "Quill", "worker", { seniority: "mid" });
  insertRow(db, "agent_name_aliases", { name: "Scribe", agent_id: "w-renamed", created_at: home.at });
  const before = { agents: listRows(db, "agents", { orderBy: "id" }), requests: listRows(db, "launch_requests", { orderBy: "id" }),
    commands: listRows(db, "launcher_commands", { orderBy: "id" }), templates: listRows(db, "worker_templates") };

  assert.deepEqual(home.upgrade(), ["drop_launch_approval_and_name_aliases"]);
  assert.equal(hasColumn(db, "agents", "launch_mode"), false);
  assert.equal(hasColumn(db, "launch_requests", "decided_by"), false);
  assert.equal(hasColumn(db, "launch_requests", "decided_at"), false);
  assert.equal(hasTable(db, "agent_name_aliases"), false);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_agent_aliases_agent'").get(), undefined);
  assert.deepEqual(listRows(db, "retired_agent_names"), [{ name: "Scribe" }]);
  assert.deepEqual(listRows(db, "agents", { orderBy: "id" }), before.agents.map(({ launch_mode: _mode, ...row }) => row),
    "every agent keeps its name and every other field");
  const expected: Record<string, string> = { [waiting.id]: "approved", [rejected.id]: "cancelled", [queued.id]: "approved" };
  assert.deepEqual(listRows(db, "launch_requests", { orderBy: "id" }),
    before.requests.map(({ decided_by: _by, decided_at: _at, ...row }) => ({ ...row, state: expected[String(row.id)] })));
  // The sealed claim of a waiting request is kept for its launch, which joins the queue behind the one already there.
  const commands = listRows(db, "launcher_commands", { orderBy: "id" });
  assert.deepEqual(commands.map(({ created_at: _at, ...row }) => row), before.commands.map(({ created_at: _at, ...row }) => row));
  const queuedAt = (rows: typeof commands, request: { id: string }) => Number(rows.find(row => row.request_id === request.id)!.created_at);
  assert.deepEqual([queued, rejected].map(request => queuedAt(commands, request)), [queued, rejected].map(request => queuedAt(before.commands, request)));
  assert.ok(queuedAt(commands, waiting) > queuedAt(commands, queued));
  assert.deepEqual(listRows(db, "worker_templates"), before.templates);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  // Running it again changes nothing.
  const tables = ["agents", "launch_requests", "launcher_commands", "worker_templates", "retired_agent_names"];
  const after = tables.map(table => listRows(db, table));
  rerunMigration(db, "drop_launch_approval_and_name_aliases");
  assert.deepEqual(tables.map(table => listRows(db, table)), after);

  // The upgraded home opens: the brain that was in Approval mode launches like any other.
  const hive = home.open();
  assert.equal(schemaVersion(hive.db), LATEST_VERSION);
  const brain = hive.identity.getAgent("b-approval");
  assert.equal("launchMode" in brain, false);
  assert.equal(hive.launcherQueue.get(waiting.id).state, "approved");
  assert.equal(hive.launcherQueue.get(rejected.id).state, "cancelled");
  // The request that was already queued goes first; the one that waited for approval follows, with the claim ticket
  // its worker was reserved with.
  const first = next(hive) as Launch;
  assert.deepEqual({ kind: first.kind, requestId: first.requestId }, { kind: "launch", requestId: queued.id });
  hive.launcherQueue.result(first.id, { status: "launched", session: first.session });
  const second = next(hive) as Launch;
  assert.deepEqual({ kind: second.kind, requestId: second.requestId }, { kind: "launch", requestId: waiting.id });
  assert.ok(second.command.includes(waiting.ticket));
  assert.equal(hive.launcherQueue.get(waiting.id).state, "launching");
  const requested = hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: "t1",
    contract: { objective: "Build a view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], dependencies: [], evidenceSeqs: [] } });
  assert.equal(requested.request.state, "approved");
});

test("requests that waited for approval beyond a template's limit start only as its slots free up, or expire", t => {
  // Approval checked the limit when Human approved: any number of requests could wait for the template's one slot,
  // which a request Human had approved, still queued when the server stopped, already holds.
  const home = previousHome(t);
  home.template("t1", { maxConcurrent: 1 });
  const a = home.request("t1", "awaiting_approval"), b = home.request("t1", "awaiting_approval");
  const holder = home.request("t1", "approved", { decided_by: "human", decided_at: home.at });
  const c = home.request("t1", "awaiting_approval");
  assert.deepEqual(home.upgrade(), ["drop_launch_approval_and_name_aliases"]);
  const hive = home.open(), states = () => [holder, a, b, c].map(request => hive.launcherQueue.get(request.id).state);
  assert.deepEqual(states(), ["approved", "approved", "approved", "approved"]);
  assert.equal(hive.identity.templateWorkerCount("t1"), 4, "four reserved workers for one slot");

  // The request that held the slot before the upgrade keeps it, though the others were made first.
  const first = next(hive) as Launch;
  assert.equal(first.requestId, holder.id);
  assert.ok(first.command.includes(holder.ticket));
  assert.deepEqual(next(hive), first, "a dispatched command is handed out again until its result");
  hive.launcherQueue.result(first.id, { status: "launched", session: first.session });
  assert.equal(next(hive), null, "the template's one slot is taken: the others wait");
  assert.deepEqual(states(), ["launched", "approved", "approved", "approved"]);
  for (const request of [a, b, c]) assert.equal(readValue(hive, "launcher_commands", "state", { request_id: request.id }), "queued");

  // One that is still waiting when its reservation runs out expires, like any queued request.
  updateRows(hive, "agents", { pending_until: 1 }, { id: c.agentId });
  hive.launcherQueue.sweepExpired();
  assert.deepEqual(states(), ["launched", "approved", "approved", "expired"]);
  assert.equal(readValue(hive, "launcher_commands", "payload", { request_id: c.id }), "");
  assert.equal(next(hive), null);

  // The running worker's session ends: only once Server.app confirms it closed does the slot go to the next request,
  // in the order the requests were made.
  hive.launcherQueue.kill(holder.id);
  const kill = next(hive)!;
  assert.deepEqual({ kind: kill.kind, session: kill.session }, { kind: "kill", session: first.session });
  hive.launcherQueue.result(kill.id, { status: "killed" });
  const second = next(hive) as Launch;
  assert.equal(second.requestId, a.id);
  assert.ok(second.command.includes(a.ticket));
  hive.launcherQueue.result(second.id, { status: "launched", session: second.session });
  assert.equal(next(hive), null);
  assert.deepEqual(states(), ["cancelled", "launched", "approved", "expired"]);
});

test("a former name is never assigned again and no longer resumes its agent", t => {
  const home = previousHome(t), { db } = home;
  home.agent("b-renamed", "Merlin", "brain");
  home.agent("w-renamed", "Quill", "worker", { seniority: "mid" });
  // Every name of the pool but two was once somebody's (Quill was Scribe): a session started under any of them may
  // still be running.
  const current = ["Atlas", "Quill"], free = ["Vertex", "Lathe"];
  for (const name of AGENT_NAMES) {
    if (current.includes(name) || free.includes(name)) continue;
    insertRow(db, "agent_name_aliases", { name, agent_id: name === "Scribe" ? "w-renamed" : "b-renamed", created_at: home.at });
  }
  const former = listRows(db, "agent_name_aliases").map(row => String(row.name)).sort();
  assert.ok(former.includes("Scribe") && former.length === AGENT_NAMES.length - 4);
  assert.deepEqual(home.upgrade(), ["drop_launch_approval_and_name_aliases"]);
  assert.deepEqual(listRows(db, "retired_agent_names", { orderBy: "name" }).map(row => String(row.name)).sort(), former);
  assert.equal(hasColumn(db, "retired_agent_names", "agent_id"), false, "a retired name leads to no agent");

  const hive = home.open();
  assert.equal(hive.identity.getAgentByName("Quill")?.id, "w-renamed");
  assert.equal(hive.identity.getAgentByName("Scribe"), null);
  assert.throws(() => hive.identity.join({ role: "worker", resumeName: "scribe" }),
    /No brain or worker named scribe: it is a former name and no longer resumes its agent\. Resume by the agent's current name/);
  assert.throws(() => hive.identity.join({ role: "worker", resumeName: "Nobody" }), /join without resume to get a new name/);
  // New agents get the names nobody held, then numbered ones: never a former name.
  assert.equal(hive.identity.join({ role: "brain", project: "project" }).agent.name, "Vertex");
  assert.equal(hive.identity.join({ role: "worker", seniority: "mid", project: "project" }).agent.name, "Lathe");
  assert.equal(hive.identity.join({ role: "brain", project: "project" }).agent.name, "Brain1");
  assert.equal(hive.identity.join({ role: "worker", seniority: "mid", project: "project" }).agent.name, "Worker1");
  assert.throws(() => hive.identity.join({ role: "worker", resumeName: "Scribe" }), /No brain or worker named Scribe/,
    "a session launched under the former name cannot take over a newer agent");
});

test("the upgrade turns OpenCode templates off and expires their queued launches; other Software is untouched", t => {
  const home = previousHome(t), { db } = home;
  const openCode = { software: "opencode", model: "opencode/muse-spark-1.3-contributor-free", effort: "xhigh" } as const;
  home.template("t-opencode", openCode);
  home.template("t-opencode-alias", { software: "opencode-work" });
  home.template("t-opencode-off", { ...openCode, enabled: false });
  home.template("t-codex", { software: "codex2" });
  home.template("t-custom", { software: "mycli" });
  home.template("t-claude-alias", { software: "claude-opencode-router" });
  const waiting = home.request("t-opencode", "awaiting_approval");
  const queued = home.request("t-opencode-alias", "approved", { decided_by: "human", decided_at: home.at });
  const codex = home.request("t-codex", "approved", { decided_by: "human", decided_at: home.at });
  const before = listRows(db, "worker_templates", { orderBy: "id" });

  assert.deepEqual(home.upgrade(), ["drop_launch_approval_and_name_aliases"]);
  const off = new Set(["t-opencode", "t-opencode-alias"]);
  assert.deepEqual(listRows(db, "worker_templates", { orderBy: "id" }), before.map(row => !off.has(String(row.id)) ? row
    : { ...row, revision: 2, spec: JSON.stringify({ ...JSON.parse(String(row.spec)), enabled: false }) }),
    "only enabled OpenCode templates change: they are turned off, with every other setting kept");
  const after = listRows(db, "worker_templates", { orderBy: "id" });
  rerunMigration(db, "drop_launch_approval_and_name_aliases");
  assert.deepEqual(listRows(db, "worker_templates", { orderBy: "id" }), after);

  const hive = home.open(), human = hive.identity.getAgent("human");
  // Server.app never gets an OpenCode launch: each queued one expires as the queue reaches it, and the rest go on.
  const handed: Launch[] = [];
  for (let poll = 0; poll < 6; poll++) {
    const command = next(hive) as Launch | null;
    if (!command) continue;
    handed.push(command);
    hive.launcherQueue.result(command.id, { status: "launched", session: command.session });
  }
  assert.deepEqual(handed.map(command => command.requestId), [codex.id]);
  assert.match(handed[0]!.command, /^HIVEMIND_ROLE='worker' codex2 /);
  for (const request of [waiting, queued]) {
    assert.equal(hive.launcherQueue.get(request.id).state, "expired");
    assert.deepEqual({ ...findRow(hive, "launcher_commands", { request_id: request.id }, ["state", "payload"]) }, { state: "cancelled", payload: "" });
    assert.notEqual(hive.identity.getAgent(request.agentId).removedAt, undefined, "its reserved worker is withdrawn");
  }
  assert.deepEqual(hive.workerOrchestration.templates(hive.identity.getAgent("b-approval")).templates.map(template => template.slug).sort(),
    ["t-claude-alias", "t-codex", "t-custom"]);

  // Human sees why when turning it back on, and the template works again with another Software.
  const template = hive.workerTemplates.get("t-opencode");
  assert.throws(() => hive.workerTemplates.update(human, template.id, { expectedRevision: template.revision,
    spec: { ...template.spec, enabled: true } }), /OpenCode is no longer supported/);
  const fixed = hive.workerTemplates.update(human, template.id, { expectedRevision: template.revision,
    spec: { ...template.spec, software: "codex", model: "", effort: "", enabled: true } });
  assert.equal(fixed.spec.enabled, true);
});
