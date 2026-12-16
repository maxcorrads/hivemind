import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { readValue, updateRows } from "./test-fixtures.ts";
import { HiveError, type Agent } from "../shared/types.ts";
import type { TemplateStatsView } from "../shared/template-stats.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";

// Statistics per worker template (#427): computed from task events and launch records, Human-only, per revision.

const SERVER = "http://127.0.0.1:7520";
const HOUR = 60 * 60 * 1000, DAY = 24 * HOUR;
const spec = (patch: Partial<WorkerTemplateSpec> = {}): WorkerTemplateSpec => ({ label: "Codex", description: "Implement a task",
  software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "", environment: {}, secretNames: [], seniority: "mid",
  focus: "", maxConcurrent: 8, enabled: true, ...patch });
const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [],
  evidenceSeqs: [] });
const result = { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] };
const status = (code: number) => (error: unknown) => error instanceof HiveError && error.status === code;

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-template-stats-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 });
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const project = hive.projects.createProject(human, { name: "Stats", slug: "stats", worktree: dir });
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
  /** A brain's request for a worker of `slug`, launched by Server.app and joined by the worker. */
  const run = (objective: string, extra: Record<string, unknown> = {}, slug = "codex") => {
    const requested = hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: slug, contract: contract(objective), ...extra });
    const launch = dispatch();
    hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
    const worker = hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(launch.command)![0] }).agent;
    const event = (actor: Agent, action: unknown) => hive.tasks.event(actor, requested.task.id,
      { requestId: randomUUID(), expectedRevision: hive.tasks.get(human, requested.task.id).revision, action });
    return { requestId: requested.request.id, taskId: requested.task.id, worker,
      work: (action: unknown) => event(worker, action), review: (decision: "accepted" | "changes_requested") =>
        event(brain, { type: "review", decision, summary: decision === "accepted" ? "Good" : "Fix the edge case", evidenceSeqs: [] }) };
  };
  const cancel = (taskId: string) => hive.tasks.control(human, taskId, { requestId: randomUUID(),
    expectedRevision: hive.tasks.get(human, taskId).revision, action: { type: "cancel", reason: "Not needed" } });
  const stats = (window?: string): TemplateStatsView => hive.templateStats.forProject(human, project.id, window);
  return { dir, hive, human, project, brain, template, other, run, cancel, stats };
}

test("rework, review rounds, time to acceptance and blocks per template, by the revision each launch ran", t => {
  const f = fixture(t);
  // Reworked once, then accepted, two hours after the request that assigned it; one block with its reason.
  const reworked = f.run("Reworked task");
  reworked.work({ type: "accept" });
  reworked.work({ type: "block", needed: "The sandbox refuses writes to the cache", reason: "permission" });
  reworked.work({ type: "accept" });
  reworked.work({ type: "result", result });
  reworked.review("changes_requested");
  reworked.work({ type: "result", result });
  reworked.review("accepted");
  updateRows(f.hive, "launch_requests", { requested_at: Date.now() - 2 * HOUR }, { id: reworked.requestId });

  // Launched before launches recorded their revision; blocked without a reason, cancelled, then moved to a new worker.
  const legacy = f.run("Legacy task");
  updateRows(f.hive, "launch_requests", { template_snapshot: JSON.stringify({ id: f.template.id, label: "Codex" }) }, { id: legacy.requestId });
  legacy.work({ type: "accept" });
  legacy.work({ type: "block", needed: "Docker is not installed on this machine" });
  f.cancel(legacy.taskId);
  const moved = f.run("Legacy task", { taskId: legacy.taskId, expectedRevision: f.hive.tasks.get(f.human, legacy.taskId).revision });
  assert.equal(moved.taskId, legacy.taskId);
  moved.work({ type: "accept" });
  moved.work({ type: "result", result });
  moved.review("accepted");

  // Human edits the template: later launches run revision 2.
  const edited = f.hive.workerTemplates.update(f.human, f.template.id, { expectedRevision: 1, spec: spec({ model: "gpt-6-terra", effort: "low" }) });
  const open = f.run("Open task");
  open.work({ type: "accept" });
  // A task of another template, and one of this template outside the window.
  f.run("Other template", {}, "claude").work({ type: "accept" });
  const old = f.run("Old task");
  old.work({ type: "accept" });
  old.work({ type: "block", needed: "Which API version should I target?" });
  updateRows(f.hive, "launch_requests", { requested_at: Date.now() - 40 * DAY }, { id: old.requestId });

  const view = f.stats();
  assert.equal(view.window, "30d");
  assert.ok(view.since !== null && Math.abs(view.since - (view.computedAt - 30 * DAY)) < 1000);
  assert.deepEqual(view.accountUsage.available, false);
  assert.match(view.accountUsage.reason, /latest usage reading/);
  const codex = view.templates.find(entry => entry.templateId === f.template.id)!;
  assert.deepEqual({ tasks: codex.tasks, accepted: codex.accepted, open: codex.open, closed: codex.closed, reviewed: codex.reviewed,
    reworked: codex.reworked, reworkShare: codex.reworkShare, reviewRounds: codex.reviewRounds },
  { tasks: 4, accepted: 2, open: 1, closed: 1, reviewed: 2, reworked: 1, reworkShare: 0.5, reviewRounds: 1.5 });
  assert.deepEqual(codex.blocks, { total: 2, perTask: 0.5, estimated: 1,
    byReason: { authorization: 0, permission: 1, environment: 1, decision: 0, other: 0 } });
  // Median of the two acceptances: about two hours and about zero.
  assert.ok(codex.medianAcceptMs !== null && codex.medianAcceptMs > HOUR - 60_000 && codex.medianAcceptMs < HOUR + 60_000,
    `median ${codex.medianAcceptMs}`);

  assert.deepEqual(codex.revisions.map(group => [group.revision, group.recorded, group.model, group.effort, group.tasks]), [
    [edited.revision, true, "gpt-6-terra", "low", 1],
    [1, true, "gpt-6-sol", "high", 2],
    // Unrecorded launches show the template's current settings.
    [null, false, "gpt-6-terra", "low", 1],
  ]);
  const legacyGroup = codex.revisions.find(group => group.revision === null)!;
  assert.deepEqual([legacyGroup.closed, legacyGroup.blocks.byReason.environment, legacyGroup.blocks.estimated], [1, 1, 1]);
  const first = codex.revisions.find(group => group.revision === 1)!;
  assert.deepEqual([first.accepted, first.reworkShare, first.reviewRounds], [2, 0.5, 1.5]);

  const claude = view.templates.find(entry => entry.templateId === f.other.id)!;
  assert.deepEqual([claude.tasks, claude.open, claude.reviewed, claude.reworkShare, claude.medianAcceptMs], [1, 1, 0, null, null]);

  const all = f.stats("all").templates.find(entry => entry.templateId === f.template.id)!;
  assert.equal(all.tasks, 5, "all time includes the old task");
  assert.deepEqual([all.blocks.total, all.blocks.byReason.decision], [3, 1]);
  assert.equal(f.stats("7d").templates.find(entry => entry.templateId === f.template.id)!.tasks, 4);
});

test("a launch records the revision it ran, and its dispatch the one Server.app started", t => {
  const f = fixture(t);
  const snapshot = (id: string) => JSON.parse(String(readValue(f.hive, "launch_requests", "template_snapshot", { id })));
  const requested = f.hive.workerOrchestration.request(f.brain, { requestId: randomUUID(), template: "codex", contract: contract("Queued") });
  assert.deepEqual(snapshot(requested.request.id), { id: f.template.id, label: "Codex", revision: 1, software: "codex",
    model: "gpt-6-sol", effort: "high" });
  f.hive.workerTemplates.update(f.human, f.template.id, { expectedRevision: 1, spec: spec({ label: "Codex light", effort: "low" }) });
  const launch = f.hive.launcherQueue.next(SERVER);
  assert.ok(launch && launch.kind === "launch");
  assert.deepEqual(snapshot(requested.request.id), { id: f.template.id, label: "Codex light", revision: 2, software: "codex",
    model: "gpt-6-sol", effort: "low" });
  assert.equal(f.hive.launcherQueue.get(requested.request.id).templateLabel, "Codex light");
});

test("statistics are Human-only, check the window and are served over HTTP", async t => {
  const f = fixture(t);
  assert.throws(() => f.hive.templateStats.forProject(f.brain, f.project.id), status(403));
  assert.throws(() => f.stats("365d"), status(400));
  const empty = f.stats("all");
  assert.equal(empty.since, null);
  assert.deepEqual(empty.templates.map(entry => [entry.templateId, entry.tasks, entry.revisions.length, entry.blocks.perTask]),
    [[f.other.id, 0, 0, null], [f.template.id, 0, 0, null]]);
  f.run("Served").work({ type: "accept" });
  const app = createApp(f.hive);
  const response = await app.request(`/api/ui/projects/${f.project.slug}/worker-templates/stats?window=all`);
  assert.equal(response.status, 200);
  const served = await response.json() as TemplateStatsView;
  assert.equal(served.templates.find(entry => entry.templateId === f.template.id)!.open, 1);
  assert.equal((await app.request(`/api/ui/projects/${f.project.slug}/worker-templates/stats`)).status, 200, "30 days by default");
  assert.equal((await app.request(`/api/ui/projects/${f.project.slug}/worker-templates/stats?window=year`)).status, 400);
});
