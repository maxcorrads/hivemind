import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { TemplateStatistics } from "./services/template-stats.ts";
import { readValue, updateRows } from "./test-fixtures.ts";
import { HiveError, type Agent, type Message } from "../shared/types.ts";
import { TEMPLATE_STATS_WINDOWS, type TemplateStats, type TemplateStatsMetrics, type TemplateStatsView } from "../shared/template-stats.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";

// Statistics per worker template (#427): computed from task events, launch records and what each worker recorded of its
// template; Human-only, per revision.

const SERVER = "http://127.0.0.1:7520";
const HOUR = 60 * 60 * 1000, DAY = 24 * HOUR;
const spec = (patch: Partial<WorkerTemplateSpec> = {}): WorkerTemplateSpec => ({ label: "Codex", description: "Implement a task",
  software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "", seniority: "mid",
  focus: "", maxConcurrent: 8, enabled: true, ...patch });
const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"],
  evidenceSeqs: [] });
const result = { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] };
const status = (code: number) => (error: unknown) => error instanceof HiveError && error.status === code;
/** The counts of a set of metrics, without the time and the blocks. */
const counts = (metrics: TemplateStatsMetrics) => ({ tasks: metrics.tasks, accepted: metrics.accepted, open: metrics.open,
  closed: metrics.closed, reviewed: metrics.reviewed, reworked: metrics.reworked, reworkShare: metrics.reworkShare,
  reviewRounds: metrics.reviewRounds });

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-template-stats-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 });
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const project = hive.projects.createProject(human, { name: "Stats", slug: "stats", worktree: dir });
  hive.projects.updateProject(human, project.slug, { maxPermissionProfile: "full" });
  const brain = hive.identity.join({ role: "brain", project: project.slug }).agent;
  const template = hive.workerTemplates.create(human, project.id, { slug: "codex", spec: spec() });
  const other = hive.workerTemplates.create(human, project.id, { slug: "claude", spec: spec({ label: "Claude", software: "claude" }) });
  /** Hands out queued commands until the next launch, confirming kills on the way. */
  const dispatch = () => {
    for (;;) {
      const command = hive.launcherQueue.next(SERVER);
      assert.ok(command, "a launch is queued");
      if (command.kind === "launch") return command;
      hive.launcherQueue.result(command.id, { status: "killed" });
    }
  };
  const revision = (taskId: string) => hive.tasks.get(human, taskId).revision;
  const event = (actor: Agent, taskId: string, action: unknown) => hive.tasks.event(actor, taskId,
    { requestId: randomUUID(), expectedRevision: revision(taskId), action });
  const control = (taskId: string, action: unknown) => hive.tasks.control(human, taskId,
    { requestId: randomUUID(), expectedRevision: revision(taskId), action });
  /** The task as one worker has it: its own events, and the brain's reviews of its results. */
  const handle = (taskId: string, worker: Agent) => ({ taskId, worker,
    work: (action: unknown) => event(worker, taskId, action),
    review: (decision: "accepted" | "changes_requested") => event(brain, taskId,
      { type: "review", decision, summary: decision === "accepted" ? "Good" : "Fix the edge case", evidenceSeqs: [] }) });
  /** A brain's request for a worker of `slug` (to replace a task's worker with `extra.taskId`), launched by Server.app and joined. */
  const run = (objective: string, extra: Record<string, unknown> = {}, slug = "codex") => {
    const requested = hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: slug, contract: contract(objective), ...extra });
    const launch = dispatch();
    hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
    const worker = hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(launch.command)![0] }).agent;
    return { requestId: requested.request.id, ...handle(requested.task.id, worker) };
  };
  /** The brain replaces the task's ended worker (cancelled, or its launch failed) with a new worker of `slug`. */
  const replace = (taskId: string, slug = "codex") => run("Replacement", { taskId, expectedRevision: revision(taskId) }, slug);
  const cancel = (taskId: string) => control(taskId, { type: "cancel", reason: "Not needed" });
  /**
   * The worker blocks on a permission and its brain relaunches it with Full: Server.app closes the worker's session, then
   * starts the relaunch, which succeeds or fails.
   */
  const relaunch = async ({ taskId, worker }: { taskId: string; worker: Agent }, outcome: "launched" | "failed") => {
    event(worker, taskId, { type: "block", needed: "git push was refused by the sandbox", reason: "permission" });
    await hive.workerOrchestration.relaunch(brain, { requestId: randomUUID(), worker: worker.name, permissionProfile: "full" }, async () => ({}));
    const launch = dispatch();
    hive.launcherQueue.result(launch.id, outcome === "launched" ? { status: "launched", session: launch.session } : { status: "failed" });
    return launch;
  };
  /** Moves the time a task was first given to a worker (its first assignment message). */
  const assignedAgo = (taskId: string, ago: number) => updateRows(hive, "messages", { created_at: Date.now() - ago }, { id: taskId });
  const edit = (patch: Partial<WorkerTemplateSpec>) => hive.workerTemplates.update(human, template.id,
    { expectedRevision: hive.workerTemplates.get(template.id).revision, spec: spec(patch) });
  const stats = (window?: string): TemplateStatsView => hive.templateStats.forProject(human, project.id, window);
  const of = (view: TemplateStatsView, id = template.id): TemplateStats => view.templates.find(entry => entry.templateId === id)!;
  return { dir, hive, human, project, brain, template, other, dispatch, event, control, handle, run, replace, cancel, relaunch,
    assignedAgo, edit, stats, of };
}

test("rework over every task, review rounds, time to acceptance and blocks per template, by the revision each worker ran", t => {
  const f = fixture(t);
  // Reworked once, then accepted, two hours after it was assigned; one block with its reason.
  const reworked = f.run("Reworked task");
  reworked.work({ type: "accept" });
  reworked.work({ type: "block", needed: "The sandbox refuses writes to the cache", reason: "permission" });
  reworked.work({ type: "accept" });
  reworked.work({ type: "result", result });
  reworked.review("changes_requested");
  reworked.work({ type: "result", result });
  reworked.review("accepted");
  f.assignedAgo(reworked.taskId, 2 * HOUR);
  // Its result waits for review: no change request yet.
  const waiting = f.run("Waiting task");
  waiting.work({ type: "accept" });
  waiting.work({ type: "result", result });

  // Started before workers recorded their revision; blocked without a reason, cancelled, then moved to another template.
  const legacy = f.run("Legacy task");
  updateRows(f.hive, "launch_requests", { template_snapshot: JSON.stringify({ id: f.template.id, label: "Codex" }) }, { id: legacy.requestId });
  updateRows(f.hive, "agents", { template_snapshot: null }, { id: legacy.worker.id });
  legacy.work({ type: "accept" });
  legacy.work({ type: "block", needed: "Docker is not installed on this machine" });
  f.cancel(legacy.taskId);
  const moved = f.replace(legacy.taskId, "claude");
  moved.work({ type: "accept" });
  moved.work({ type: "result", result });
  moved.review("accepted");

  // Human edits the template: later workers run revision 2.
  const edited = f.edit({ model: "gpt-6-terra", effort: "low" });
  f.run("Open task").work({ type: "accept" });
  // A task of another template, and one of this template outside the window.
  f.run("Other template", {}, "claude").work({ type: "accept" });
  const old = f.run("Old task");
  old.work({ type: "accept" });
  old.work({ type: "block", needed: "Which API version should I target?" });
  f.assignedAgo(old.taskId, 40 * DAY);

  const view = f.stats();
  assert.equal(view.window, "30d");
  assert.ok(view.since !== null && Math.abs(view.since - (view.computedAt - 30 * DAY)) < 1000);
  assert.deepEqual(view.accountUsage.available, false);
  assert.match(view.accountUsage.reason, /latest usage reading/);
  const codex = f.of(view);
  assert.deepEqual(counts(codex), { tasks: 4, accepted: 1, open: 2, closed: 1, reviewed: 1, reworked: 1, reworkShare: 0.25,
    reviewRounds: 2 });
  assert.deepEqual(codex.blocks, { total: 2, perTask: 0.5, estimated: 1,
    byReason: { authorization: 0, permission: 1, environment: 1, decision: 0, other: 0 } });
  assert.ok(codex.medianAcceptMs !== null && Math.abs(codex.medianAcceptMs - 2 * HOUR) < 60_000, `median ${codex.medianAcceptMs}`);

  assert.deepEqual(codex.revisions.map(group => [group.revision, group.recorded, group.model, group.effort, group.tasks]), [
    [edited.revision, true, "gpt-6-terra", "low", 1],
    [1, true, "gpt-6-sol", "high", 2],
    // Workers that recorded no revision show the template's current settings.
    [null, false, "gpt-6-terra", "low", 1],
  ]);
  assert.equal(codex.mixed, null);
  // One reworked and accepted, one awaiting review: half the tasks were reworked.
  const first = codex.revisions.find(group => group.revision === 1)!;
  assert.deepEqual(counts(first), { tasks: 2, accepted: 1, open: 1, closed: 0, reviewed: 1, reworked: 1, reworkShare: 0.5, reviewRounds: 2 });
  const legacyGroup = codex.revisions.find(group => group.revision === null)!;
  assert.deepEqual([legacyGroup.closed, legacyGroup.reworkShare, legacyGroup.blocks.byReason.environment, legacyGroup.blocks.estimated],
    [1, 0, 1, 1]);

  // The moved task counts for the template that finished it too, with only its own worker's events.
  const claude = f.of(view, f.other.id);
  assert.deepEqual(counts(claude), { tasks: 2, accepted: 1, open: 1, closed: 0, reviewed: 1, reworked: 0, reworkShare: 0, reviewRounds: 1 });
  assert.equal(claude.blocks.total, 0);

  const all = f.of(f.stats("all"));
  assert.equal(all.tasks, 5, "all time includes the old task");
  assert.deepEqual([all.blocks.total, all.blocks.byReason.decision], [3, 1]);
  assert.equal(f.of(f.stats("7d")).tasks, 4);
});

test("a task moved to another worker of the template counts once; another revision makes it mixed, a worker that never ran does not", t => {
  const f = fixture(t);
  // Changes requested of the first worker, which Human then cancels; a replacement from the same revision finishes it.
  const first = f.run("Replaced task");
  first.work({ type: "accept" });
  first.work({ type: "block", needed: "Missing fixtures", reason: "environment" });
  first.work({ type: "accept" });
  first.work({ type: "result", result });
  first.review("changes_requested");
  f.cancel(first.taskId);
  const second = f.replace(first.taskId);
  second.work({ type: "accept" });
  second.work({ type: "result", result });
  second.review("accepted");
  f.assignedAgo(first.taskId, HOUR);

  let codex = f.of(f.stats());
  assert.deepEqual(counts(codex), { tasks: 1, accepted: 1, open: 0, closed: 0, reviewed: 1, reworked: 1, reworkShare: 1, reviewRounds: 2 });
  assert.deepEqual([codex.blocks.total, codex.blocks.perTask], [1, 1]);
  assert.ok(codex.medianAcceptMs !== null && Math.abs(codex.medianAcceptMs - HOUR) < 60_000, "from the first assignment");
  assert.deepEqual(codex.revisions.map(group => [group.revision, group.tasks]), [[1, 1]]);

  // Started on revision 1, finished by a replacement started from revision 2: no single revision ran it.
  const before = f.run("Mixed task");
  before.work({ type: "accept" });
  f.cancel(before.taskId);
  f.edit({ effort: "low" });
  const after = f.replace(before.taskId);
  after.work({ type: "accept" });
  after.work({ type: "result", result });
  after.review("accepted");

  // Revision 2's launch fails, so its worker never runs; a replacement from revision 3 does the task.
  const failing = f.hive.workerOrchestration.request(f.brain, { requestId: randomUUID(), template: "codex", contract: contract("Failed launch") });
  const launch = f.dispatch();
  f.hive.launcherQueue.result(launch.id, { status: "failed" });
  assert.equal(f.hive.tasks.get(f.human, failing.task.id).state, "cancelled");
  const edited = f.edit({ effort: "medium" });
  f.replace(failing.task.id).work({ type: "accept" });

  codex = f.of(f.stats());
  assert.deepEqual(counts(codex), { tasks: 3, accepted: 2, open: 1, closed: 0, reviewed: 2, reworked: 1, reworkShare: 1 / 3,
    reviewRounds: 1.5 });
  assert.deepEqual(codex.revisions.map(group => [group.revision, group.effort, group.tasks, group.open]),
    [[edited.revision, "medium", 1, 1], [1, "high", 1, 0]]);
  assert.deepEqual(counts(codex.mixed!), { tasks: 1, accepted: 1, open: 0, closed: 0, reviewed: 1, reworked: 0, reworkShare: 0,
    reviewRounds: 1 });
});

test("a worker Human starts from a template counts under the revision it recorded; a stale launch reserves nothing", async t => {
  const f = fixture(t);
  const app = createApp(f.hive);
  const reserve = (body: Record<string, unknown>) => app.request(`/api/ui/worker-templates/${f.template.id}/reserve`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const start = async (label: string) => {
    const response = await reserve({ label, revision: f.hive.workerTemplates.get(f.template.id).revision });
    assert.equal(response.status, 201);
    const { ticket } = await response.json() as { ticket: string };
    const worker = f.hive.identity.join({ role: "worker", claim: ticket }).agent;
    // No launch request: the brain gives it a task directly (as the removed assign_task did; a revise does too).
    const assigned = f.hive.tasks.assign(f.brain, { requestId: randomUUID(), worker: worker.name, contract: contract(label) });
    return f.handle(assigned.task.id, worker);
  };
  const started = await start("Human started");
  assert.deepEqual(JSON.parse(String(readValue(f.hive, "agents", "template_snapshot", { id: started.worker.id }))),
    { id: f.template.id, label: "Codex", revision: 1, software: "codex", model: "gpt-6-sol", effort: "high",
    extraFlags: "", permissionProfile: "development", accountId: null });
  started.work({ type: "accept" });
  started.work({ type: "block", needed: "May I push to the release branch?", reason: "authorization" });
  started.work({ type: "accept" });
  started.work({ type: "result", result });
  started.review("accepted");
  // One started before workers recorded their template.
  const earlier = await start("Earlier");
  updateRows(f.hive, "agents", { template_snapshot: null }, { id: earlier.worker.id });
  earlier.work({ type: "accept" });

  // Edited after the sheet loaded it: the launch would run other settings, so nothing is reserved.
  const edited = f.edit({ model: "gpt-6-terra" });
  const workers = () => f.hive.identity.listAgents().filter(agent => agent.templateId === f.template.id).length;
  const reserved = workers();
  const stale = await reserve({ label: "Stale", revision: 1 });
  assert.equal(stale.status, 409);
  assert.match((await stale.json() as { error: string }).error, /Worker template changed/);
  assert.equal(workers(), reserved);
  assert.equal((await reserve({ label: "Older client" })).status, 201, "a body without the revision still reserves");

  const codex = f.of(f.stats());
  assert.deepEqual(counts(codex), { tasks: 2, accepted: 1, open: 1, closed: 0, reviewed: 1, reworked: 0, reworkShare: 0, reviewRounds: 1 });
  assert.deepEqual(codex.blocks.byReason.authorization, 1);
  assert.deepEqual(codex.revisions.map(group => [group.revision, group.recorded, group.model, group.tasks]),
    [[1, true, "gpt-6-sol", 1], [null, false, "gpt-6-terra", 1]]);
  assert.equal(edited.revision, 2);
});

test("a relaunch that launched another revision makes the task mixed; one that failed leaves it with its revision", async t => {
  const f = fixture(t);
  const resumed = f.run("Resumed task");
  resumed.work({ type: "accept" });
  f.edit({ model: "gpt-6-terra", effort: "low" });
  const launched = await f.relaunch(resumed, "launched");
  assert.equal(f.hive.launcherQueue.get(launched.requestId).state, "launched");
  const back = f.handle(resumed.taskId, f.hive.identity.join({ role: "worker", resumeName: resumed.worker.name }).agent);
  back.work({ type: "block", needed: "Need a decision on the schema", reason: "decision" });
  back.work({ type: "accept" });
  back.work({ type: "result", result });
  back.review("changes_requested");
  back.work({ type: "result", result });
  back.review("accepted");

  // Started on revision 2; the relaunch after another edit fails, so revision 3 never ran; Human cancels.
  const failed = f.run("Failed relaunch");
  failed.work({ type: "accept" });
  f.edit({ model: "gpt-6-luna" });
  await f.relaunch(failed, "failed");
  assert.equal(f.hive.tasks.get(f.human, failed.taskId).state, "blocked");
  f.cancel(failed.taskId);

  const codex = f.of(f.stats());
  assert.deepEqual(counts(codex), { tasks: 2, accepted: 1, open: 0, closed: 1, reviewed: 1, reworked: 1, reworkShare: 0.5, reviewRounds: 2 });
  assert.deepEqual(codex.revisions.map(group => [group.revision, group.model, group.tasks, group.closed]), [[2, "gpt-6-terra", 1, 1]]);
  assert.ok(codex.mixed);
  assert.deepEqual(counts(codex.mixed), { tasks: 1, accepted: 1, open: 0, closed: 0, reviewed: 1, reworked: 1, reworkShare: 1, reviewRounds: 2 });
  assert.equal(codex.mixed.blocks.byReason.decision, 1);
  assert.equal(codex.mixed.blocks.byReason.permission, 1);
});

test("a launch records the revision it ran, and its dispatch the one Server.app started; a relaunch what it relaunched", async t => {
  const f = fixture(t);
  const snapshot = (id: string) => JSON.parse(String(readValue(f.hive, "launch_requests", "template_snapshot", { id })));
  const requested = f.hive.workerOrchestration.request(f.brain, { requestId: randomUUID(), template: "codex", contract: contract("Queued") });
  const recorded = { id: f.template.id, label: "Codex", revision: 1, software: "codex", model: "gpt-6-sol", effort: "high",
    extraFlags: "", permissionProfile: "development", accountId: null };
  assert.deepEqual(snapshot(requested.request.id), recorded);
  assert.deepEqual(JSON.parse(String(readValue(f.hive, "agents", "template_snapshot", { id: requested.worker.id }))), recorded,
    "the reserved worker records it too");
  f.edit({ label: "Codex light", effort: "low" });
  const launch = f.hive.launcherQueue.next(SERVER);
  assert.ok(launch && launch.kind === "launch");
  const light = { id: f.template.id, label: "Codex light", revision: 2, software: "codex", model: "gpt-6-sol", effort: "low",
    extraFlags: "", permissionProfile: "development", accountId: null };
  assert.deepEqual(snapshot(requested.request.id), light);
  assert.equal(f.hive.launcherQueue.get(requested.request.id).templateLabel, "Codex light");
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  const worker = f.hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(launch.command)![0] }).agent;
  f.handle(requested.task.id, worker).work({ type: "accept" });
  // The stats count it under the revision Server.app started, not the one it was requested for.
  assert.deepEqual(f.of(f.stats()).revisions.map(group => [group.revision, group.effort]), [[2, "low"]]);

  f.edit({ label: "Codex heavy", effort: "high" });
  const relaunched = await f.relaunch({ taskId: requested.task.id, worker }, "launched");
  assert.equal(snapshot(relaunched.requestId).revision, 3);
});

test("kept statistics follow every change: task events, a launch's dispatch, a relaunch, a worker's removal, another connection's write", async t => {
  const f = fixture(t);
  const now = Date.now();
  // A new service has kept nothing: it reads every task, as the first request does.
  const fresh = (window: string) => new TemplateStatistics(f.hive).forProject(f.human, f.project.id, window, now);
  const same = (after: string) => {
    for (const window of TEMPLATE_STATS_WINDOWS) {
      assert.deepEqual(f.hive.templateStats.forProject(f.human, f.project.id, window, now), fresh(window), `after ${after} (${window})`);
    }
  };
  same("no task");
  const done = f.run("Done");
  same("a new task");
  done.work({ type: "accept" });
  done.work({ type: "block", needed: "Docker is not installed on this machine" });
  done.work({ type: "result", result });
  done.review("changes_requested");
  same("a worker's events and a review");
  done.work({ type: "result", result });
  done.review("accepted");
  same("an acceptance");

  // Human edits the template while a launch waits: its dispatch records the new revision, with no task event.
  const queued = f.hive.workerOrchestration.request(f.brain, { requestId: randomUUID(), template: "codex", contract: contract("Queued") });
  same("a queued launch");
  f.edit({ effort: "low" });
  same("an edit of the template");
  const launch = f.dispatch();
  same("a dispatch");
  assert.deepEqual(f.of(f.stats()).revisions.map(group => [group.revision, group.tasks, group.open]), [[2, 1, 1], [1, 1, 0]]);
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  const worker = f.hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(launch.command)![0] }).agent;
  const relaunched = f.handle(queued.task.id, worker);
  relaunched.work({ type: "accept" });
  same("a launch");
  f.edit({ effort: "medium" });
  await f.relaunch(relaunched, "launched");
  same("a relaunch on another revision");
  assert.equal(f.of(f.stats()).mixed?.open, 1);

  // Removing the worker cancels its task, with no event of the task.
  f.hive.lifecycle.removeAgent(f.human, worker.name);
  same("the worker's removal");
  assert.deepEqual([f.of(f.stats()).open, f.of(f.stats()).closed], [0, 1]);
  f.hive.workerTemplates.create(f.human, f.project.id, { slug: "gemini", spec: spec({ label: "Gemini", software: "gemini" }) });
  same("a new template");

  // Inside a transaction, which may still roll back what it changed, statistics read it all.
  const open = f.run("Open");
  same("another task");
  f.hive.storage.transaction(() => {
    open.work({ type: "accept" });
    open.work({ type: "block", needed: "Which API version should I target?", reason: "decision" });
    assert.equal(f.of(f.stats()).blocks.byReason.decision, 1, "the transaction's own block");
  });
  same("the transaction's commit");

  // Another connection moves the task's assignment back 40 days: the database's data version tells.
  const other = new DatabaseSync(path.join(f.dir, "hive.db"));
  t.after(() => other.close());
  updateRows(other, "messages", { created_at: now - 40 * DAY }, { id: open.taskId });
  same("another connection's write");
  assert.deepEqual([f.of(f.stats("30d")).tasks, f.of(f.stats("all")).tasks], [2, 3]);
});

test("kept statistics see a committed change even when what its commit publishes fails, and before anything it publishes", t => {
  const f = fixture(t);
  const blocks = () => f.of(f.stats("all")).blocks.total;
  const failing = f.run("Failing delivery");
  failing.work({ type: "accept" });
  assert.equal(blocks(), 0);
  // The block commits, then delivering its message fails: the rest of that post-commit effect, the `task` event
  // included, never runs.
  const errors = t.mock.method(console, "error", () => {});
  const publish = t.mock.method(f.hive.messages, "publishTaskMessage", () => { throw new Error("delivery failed"); });
  failing.work({ type: "block", needed: "Docker is not installed on this machine" });
  publish.mock.restore(); errors.mock.restore();
  assert.equal(errors.mock.callCount(), 1, "the failed delivery is logged");
  assert.equal(blocks(), 1, "the committed block counts");

  // Whatever listens to what a commit publishes, in whatever order, reads statistics that include it: the message of
  // a block, or the `task` event of the first of two tasks one transaction changed.
  const other = f.run("Second task");
  other.work({ type: "accept" });
  const seen: Array<[string, number]> = [];
  const onMessage = (message: Message) => { if (message.eventType === "blocker") seen.push(["message", blocks()]); };
  const onTask = () => { seen.push(["task", blocks()]); };
  f.hive.bus.on("message", onMessage).on("task", onTask);
  t.after(() => { f.hive.bus.off("message", onMessage).off("task", onTask); });
  f.hive.storage.transaction(() => {
    failing.work({ type: "block", needed: "Which API version should I target?", reason: "decision" });
    other.work({ type: "block", needed: "The sandbox refuses writes to the cache", reason: "permission" });
  });
  assert.deepEqual(seen, [["message", 3], ["task", 3], ["message", 3], ["task", 3]]);
});

test("kept statistics drop what a rolled-back transaction changed, and a task leaves a window with nothing written", t => {
  const f = fixture(t);
  const now = Date.now();
  const kept = (window: string, at = now) => f.hive.templateStats.forProject(f.human, f.project.id, window, at);
  const fresh = (window: string, at = now) => new TemplateStatistics(f.hive).forProject(f.human, f.project.id, window, at);
  const same = (after: string, at = now) => {
    for (const window of TEMPLATE_STATS_WINDOWS) assert.deepEqual(kept(window, at), fresh(window, at), `after ${after} (${window})`);
  };
  const task = f.run("Rolled back");
  task.work({ type: "accept" });
  f.assignedAgo(task.taskId, 29 * DAY);
  same("a task given 29 days ago");

  // A transaction reads statistics with its own block, then rolls back: neither the block nor that read stays.
  assert.throws(() => f.hive.storage.transaction(() => {
    task.work({ type: "block", needed: "Which API version should I target?", reason: "decision" });
    assert.equal(f.of(kept("all")).blocks.total, 1, "the transaction's own block");
    throw new Error("rolled back");
  }), /rolled back/);
  same("a rollback");
  assert.equal(f.of(kept("all")).blocks.total, 0);

  // Nothing is written for two days: the task, given 31 days ago by then, is no longer in the last 30.
  const later = now + 2 * DAY;
  same("two days", later);
  assert.deepEqual([f.of(kept("30d", later)).tasks, f.of(kept("90d", later)).tasks, f.of(kept("30d")).tasks], [0, 1, 1]);
});

test("statistics are Human-only, check the window and are served over HTTP", async t => {
  const f = fixture(t);
  assert.throws(() => f.hive.templateStats.forProject(f.brain, f.project.id), status(403));
  assert.throws(() => f.stats("365d"), status(400));
  const empty = f.stats("all");
  assert.equal(empty.since, null);
  assert.deepEqual(empty.templates.map(entry => [entry.templateId, entry.tasks, entry.reworkShare, entry.revisions.length, entry.mixed,
    entry.blocks.perTask]), [[f.other.id, 0, null, 0, null, null], [f.template.id, 0, null, 0, null, null]]);
  f.run("Served").work({ type: "accept" });
  const app = createApp(f.hive);
  const response = await app.request(`/api/ui/projects/${f.project.slug}/worker-templates/stats?window=all`);
  assert.equal(response.status, 200);
  const served = await response.json() as TemplateStatsView;
  assert.deepEqual([f.of(served).open, f.of(served).reworkShare], [1, 0]);
  assert.equal((await app.request(`/api/ui/projects/${f.project.slug}/worker-templates/stats`)).status, 200, "30 days by default");
  assert.equal((await app.request(`/api/ui/projects/${f.project.slug}/worker-templates/stats?window=year`)).status, 400);
});
