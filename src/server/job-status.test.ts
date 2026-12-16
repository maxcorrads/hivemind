import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { JOB_FINISHED_LIMIT, jobBaseline, jobChanges, jobTaskPhase, type JobStatus } from "../shared/job-status.ts";
import type { NeedsYouSummary, NeedsYouView } from "../shared/needs-you.ts";
import type { TaskSnapshot } from "../shared/tasks.ts";
import { HiveError, type Agent } from "../shared/types.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { deleteRows, findRow, insertRows, markInboxRead, queryPlan, storedSnapshot, updateRows } from "./test-fixtures.ts";

const spec: WorkerTemplateSpec = { label: "Codex", description: "Implement a task", software: "codex2", model: "", effort: "",
  extraFlags: "", environment: {}, secretNames: [], seniority: "mid", focus: "implementation", maxConcurrent: 4, enabled: true };
const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] });
const checkpoint = (nextAction: string, completedSteps = ["Read the code"]) => ({ completedSteps, unresolvedQuestions: [], nextAction,
  artifacts: [], checks: [], evidenceSeqs: [] });
const result = { summary: "The settings page ships", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] };
const status = (code: number) => (error: unknown) => error instanceof HiveError && error.status === code;
const LAUNCHER = "http://127.0.0.1:7520";

function fixture(t: TestContext) {
  // A clock the test moves, so every change has its own time.
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const tick = (ms = 60_000) => (now += ms);
  const home = mkdtempSync(path.join(os.tmpdir(), "hive-job-status-"));
  const hive = new Hive(path.join(home, "hive.db"), { routineBatchMs: 0 });
  t.after(() => { hive.close(); rmSync(home, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const alpha = hive.projects.createProject(human, { name: "Alpha", slug: "alpha", worktree: home });
  const beta = hive.projects.createProject(human, { name: "Beta", slug: "beta", worktree: home });
  const brain = hive.identity.join({ role: "brain", project: alpha.slug });
  const other = hive.identity.join({ role: "brain", project: beta.slug }).agent;
  const forge = hive.identity.join({ role: "worker", seniority: "mid", project: alpha.slug }).agent;
  const quill = hive.identity.join({ role: "worker", seniority: "mid", project: alpha.slug }).agent;
  hive.workerTemplates.create(human, alpha.id, { slug: "codex", spec });
  markInboxRead(hive);
  const events: NeedsYouSummary[] = [];
  hive.bus.on("needs-you", summary => events.push(summary));
  const event = (actor: Agent, task: { id: string }, action: unknown) => hive.tasks.event(actor, task.id,
    { requestId: randomUUID(), expectedRevision: hive.tasks.get(human, task.id).revision, action });
  const control = (task: { id: string }, action: unknown) => hive.tasks.control(human, task.id,
    { requestId: randomUUID(), expectedRevision: hive.tasks.get(human, task.id).revision, action });
  /** A task for a joined worker, in its DM with the brain or (to hand it to another worker later) a shared channel. */
  const assign = (worker: Agent, objective: string, jobId: string, channel?: string) => {
    const task = hive.tasks.assign(brain.agent, { requestId: randomUUID(), worker: worker.name, contract: contract(objective),
      ...(channel ? { channel } : {}) }).task as TaskSnapshot;
    return hive.jobs.attach(brain.agent, task.id, jobId);
  };
  /** A template worker launched for a task of the job: reserved until its launch joins. */
  const launch = (objective: string, job: { id: string } | { title: string }) => {
    const requested = hive.workerOrchestration.request(brain.agent, { requestId: randomUUID(), template: "codex",
      contract: contract(objective), job });
    return { ...requested, join: () => {
      const command = hive.launcherQueue.next(LAUNCHER);
      assert.ok(command && command.kind === "launch");
      hive.launcherQueue.result(command.id, { status: "launched", session: command.session });
      return hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(command.command)![0] }).agent;
    } };
  };
  const view = () => hive.needsYou.view(human);
  const jobsOf = (result: NeedsYouView, slug: string) => result.projects.find(group => group.project.slug === slug)!.jobs;
  const job = (id: string) => hive.needsYou.view(human).projects.flatMap(group => group.jobs).find(entry => entry.id === id);
  const task = (jobId: string, taskId: string) => job(jobId)!.tasks.find(entry => entry.id === taskId)!;
  const seen = (jobId: string) => hive.needsYou.markJobsSeen(human, { jobs: [{ id: jobId, seq: job(jobId)!.seq }] });
  return { hive, human, alpha, beta, brain: brain.agent, brainToken: brain.token, other, forge, quill, events, event, control, assign,
    launch, view, jobsOf, job, task, seen, tick, now: () => now };
}

test("each open job lists its open tasks: the worker, the phase and since when, the next action and the last progress line", t => {
  const f = fixture(t);
  // A brain launches a worker for a new job: the task waits for the launch.
  const started = f.now();
  const launched = f.launch("Write the migration", { title: "Ship the settings page" });
  const jobId = launched.task.jobId!;
  const first = f.job(jobId)!;
  assert.deepEqual([first.title, first.brain.name, first.state, first.counts, first.seenSeq, first.seq],
    ["Ship the settings page", f.brain.name, "active", { accepted: 0, cancelled: 0, total: 1 }, null, 1]);
  assert.deepEqual(first.tasks.map(task => [task.objective, task.worker.id, task.phase, task.since, task.note, task.checkpoint]),
    [["Write the migration", launched.worker.id, "launching", started, null, null]]);
  assert.equal(f.jobsOf(f.view(), "beta").length, 0, "a job is listed under its own project");

  // A fixed worker's task in the same job: sent, accepted and checkpointed (a checkpoint keeps the time in the phase).
  f.tick();
  const forms = f.assign(f.forge, "Wire the form", jobId);
  assert.deepEqual([f.task(jobId, forms.id).phase, f.task(jobId, forms.id).since], ["assigned", f.now()]);
  const acceptedAt = f.tick();
  f.event(f.forge, forms, { type: "accept" });
  f.tick();
  f.event(f.forge, forms, { type: "checkpoint", checkpoint: checkpoint("Validate the inputs", ["Read the code", "Built the form"]) });
  const working = f.task(jobId, forms.id);
  assert.deepEqual([working.phase, working.since, working.checkpoint?.nextAction, working.checkpoint?.lastStep,
    working.checkpoint?.freshness, working.checkpoint?.worker.id], ["working", acceptedAt, "Validate the inputs", "Built the form", "current", f.forge.id]);

  // Blocked: what the worker needs, counted from the first block; another block changes what it needs, not since when.
  const blockedAt = f.tick();
  f.event(f.forge, forms, { type: "block", needed: "Which validation library?" });
  f.tick();
  f.event(f.forge, forms, { type: "checkpoint", checkpoint: checkpoint("Wait for the answer") });
  const before = f.task(jobId, forms.id);
  assert.deepEqual([before.phase, before.note, before.since, before.checkpoint?.nextAction],
    ["blocked", "Which validation library?", blockedAt, "Wait for the answer"]);
  f.tick();
  f.event(f.forge, forms, { type: "block", needed: "Which validation library, and which version?" });
  const again = f.task(jobId, forms.id);
  assert.deepEqual([again.note, again.since, again.checkpoint?.freshness], ["Which validation library, and which version?", blockedAt,
    "task_changed"], "the task moved on since its checkpoint");
  assert.ok(again.seq > before.seq, "what it needs changed");
  f.tick();
  f.event(f.forge, forms, { type: "accept" });
  const submittedAt = f.tick();
  f.event(f.forge, forms, { type: "result", result });
  const review = f.task(jobId, forms.id);
  assert.deepEqual([review.phase, review.note, review.since], ["review", "The settings page ships", submittedAt]);

  // Accepted, the task leaves the open ones and counts; a paused one stays, paused since its pause.
  f.tick();
  f.event(f.brain, forms, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] });
  const docs = f.assign(f.quill, "Write the docs", jobId);
  f.event(f.quill, docs, { type: "accept" });
  const pausedAt = f.tick();
  f.control(docs, { type: "pause", mode: "soft" });
  const now = f.job(jobId)!;
  assert.deepEqual(now.counts, { accepted: 1, cancelled: 0, total: 3 });
  assert.deepEqual(now.tasks.map(task => [task.objective, task.phase, task.since]),
    [["Write the migration", "launching", started], ["Write the docs", "paused", pausedAt]]);
  assert.deepEqual(now.finished.map(task => task.outcome), ["accepted"]);
  assert.equal(now.seq, Math.max(...now.tasks.map(task => task.seq), ...now.finished.map(task => task.seq)),
    "the newest change of any of its tasks, finished ones too");
});

test("the phases: launch, acceptance, work, block, review and pause, and a hard pause's resume waiting for its launch", () => {
  assert.equal(jobTaskPhase("sent", true, false), "launching");
  assert.equal(jobTaskPhase("delivered", false, false), "assigned");
  assert.equal(jobTaskPhase("accepted", false, false), "working");
  assert.equal(jobTaskPhase("changes_requested", false, false), "working");
  assert.equal(jobTaskPhase("blocked", false, false), "blocked");
  assert.equal(jobTaskPhase("result_submitted", false, false), "review");
  assert.equal(jobTaskPhase("paused", false, false), "paused");
  assert.equal(jobTaskPhase("paused", false, true), "launching");
  for (const state of ["accepted_complete", "rejected", "cancelled"] as const) assert.equal(jobTaskPhase(state, false, false), null);
});

test("only open jobs are listed: a job before its first task is, a finished or closed one is not", t => {
  const f = fixture(t);
  f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title: "Plan the release" });
  f.tick();
  const done = f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title: "Fix the build" });
  const task = f.assign(f.forge, "Fix the build", done.id);
  assert.deepEqual(f.jobsOf(f.view(), "alpha").map(job => [job.title, job.tasks.length, job.seq]),
    [["Plan the release", 0, 0], ["Fix the build", 1, 1]], "oldest first");
  f.control(task, { type: "cancel", reason: "Not needed" });
  assert.deepEqual(f.jobsOf(f.view(), "alpha").map(job => job.title), ["Plan the release"], "a cancelled job is not open");
  // Removed brains and workers keep their label.
  const before = f.view().revision;
  f.hive.identity.removeAgent(f.human, f.brain.name);
  const shown = f.jobsOf(f.view(), "alpha");
  assert.match(shown[0]!.brain.name, /\(removed\)$/);
  assert.notEqual(f.view().revision, before, "the view moved with what it shows");
});

test("Human's seen marker per job: what changed since it was last shown, never moved back or past the newest change", t => {
  const f = fixture(t);
  const job = f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title: "Ship the settings page" });
  const forms = f.assign(f.forge, "Wire the form", job.id);
  const docs = f.assign(f.quill, "Write the docs", job.id);
  f.event(f.quill, docs, { type: "accept" });
  f.event(f.quill, docs, { type: "result", result });
  f.event(f.brain, docs, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] });
  const fresh = f.job(job.id)!;
  assert.equal(fresh.seenSeq, null);
  assert.deepEqual(jobBaseline(fresh), { isNew: true, seq: fresh.seq }, "a job never shown is new as a whole, from what is shown first");
  assert.equal(jobBaseline(fresh, 3).isNew, false, "unless this window marked it already");

  const quiet = f.hive.needsYou.refresh();
  f.events.length = 0;
  f.seen(job.id);
  const seen = f.job(job.id)!;
  assert.equal(seen.seenSeq, fresh.seq);
  assert.equal(jobChanges(seen, jobBaseline(seen)).any, false);
  assert.equal(f.events.length, 1, "every window learns of it");
  assert.notEqual(f.events[0]!.revision, quiet.revision);

  // What a view showed first stays its baseline: the task that moved since, and the task accepted since.
  const baseline = jobBaseline(seen);
  f.event(f.forge, forms, { type: "accept" });
  const third = f.assign(f.quill, "Review the copy", job.id);
  f.event(f.quill, third, { type: "accept" });
  f.event(f.quill, third, { type: "result", result });
  f.event(f.brain, third, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] });
  const moved = f.job(job.id)!;
  assert.deepEqual([...jobChanges(moved, baseline).tasks], [forms.id]);
  assert.deepEqual([jobChanges(moved, baseline).accepted, jobChanges(moved, baseline).cancelled], [1, 0]);
  f.seen(job.id);
  const marked = f.job(job.id)!;
  assert.deepEqual([...jobChanges(marked, baseline).tasks], [forms.id], "a view keeps what it marked once shown");
  assert.equal(jobChanges(marked, jobBaseline(marked)).any, false, "the next view starts from the marker");

  // Never back, never past the newest change; a job that went is skipped.
  f.events.length = 0;
  f.hive.needsYou.markJobsSeen(f.human, { jobs: [{ id: job.id, seq: 1 }, { id: randomUUID(), seq: 5 }] });
  assert.equal(f.job(job.id)!.seenSeq, moved.seq);
  assert.deepEqual(f.events, [], "nothing moved, nothing announced");
  f.hive.needsYou.markJobsSeen(f.human, { jobs: [{ id: job.id, seq: moved.seq + 1_000 }] });
  assert.equal(f.job(job.id)!.seenSeq, moved.seq);
  assert.throws(() => f.hive.needsYou.markJobsSeen(f.brain, { jobs: [{ id: job.id, seq: 1 }] }), status(403));
  assert.throws(() => f.hive.needsYou.markJobsSeen(f.human, { jobs: [] }), status(400));
  assert.throws(() => f.hive.needsYou.markJobsSeen(f.human, { jobs: [{ id: "x", seq: 1 }] }), status(400));
});

test("a change no task event carries moves the job too: a reserved worker joining, a removed worker's task cancelled", t => {
  const f = fixture(t);
  const requestedAt = f.now();
  const launched = f.launch("Write the migration", { title: "Ship the settings page" });
  const jobId = launched.task.jobId!;
  const forms = f.assign(f.forge, "Wire the form", jobId);
  f.event(f.forge, forms, { type: "accept" });
  const docs = f.assign(f.quill, "Write the docs", jobId);
  f.seen(jobId);
  const seen = f.job(jobId)!, baseline = jobBaseline(seen);
  assert.deepEqual([f.task(jobId, launched.task.id).phase, f.task(jobId, launched.task.id).since], ["launching", requestedAt]);

  // The launch is reported (a task event that changes nothing shown), then the worker joins (no task event).
  f.tick(10 * 60_000);
  const command = f.hive.launcherQueue.next(LAUNCHER);
  assert.ok(command && command.kind === "launch");
  f.hive.launcherQueue.result(command.id, { status: "launched", session: command.session });
  assert.equal(f.job(jobId)!.seq, seen.seq, "a launch report alone changes nothing the status shows");
  const joinedAt = f.tick();
  f.hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(command.command)![0] });
  const joined = f.job(jobId)!;
  const migration = joined.tasks.find(task => task.id === launched.task.id)!;
  assert.deepEqual([migration.phase, migration.since], ["assigned", joinedAt], "not accepted yet since it joined, not since it was sent");
  assert.ok(joined.seq > seen.seq);
  assert.deepEqual([...jobChanges(joined, baseline).tasks], [launched.task.id]);

  // Removing a worker cancels its task without a task event: the job moves, and the task counts as cancelled since.
  f.tick();
  f.hive.identity.removeAgent(f.human, f.quill.name);
  const removed = f.job(jobId)!;
  assert.deepEqual(removed.tasks.map(task => task.id), [launched.task.id, forms.id]);
  assert.deepEqual(removed.counts, { accepted: 0, cancelled: 1, total: 3 });
  const changes = jobChanges(removed, baseline);
  assert.deepEqual([changes.cancelled, changes.accepted, changes.any], [1, 0, true]);
  assert.ok(removed.seq > joined.seq);
  assert.equal(storedSnapshot<TaskSnapshot>(f.hive, "task_records", docs.id).state, "cancelled");
});

test("the time in a phase starts at the change that entered it: a retried stop and a failed resume, and a pause migrated from a room", t => {
  const f = fixture(t);
  const launched = f.launch("Write the migration", { title: "Ship the settings page" });
  const jobId = launched.task.jobId!, worker = launched.join();
  f.event(worker, launched.task, { type: "accept" });
  const since = () => f.task(jobId, launched.task.id);

  // A hard pause whose stop failed and is retried: another pause event, the same pause.
  const pausedAt = f.tick();
  const pause = f.control(launched.task, { type: "pause", mode: "hard" });
  f.tick();
  f.hive.tasks.sweepHardPauses(pause.task.pause!.graceUntil!);
  const failedKill = f.hive.launcherQueue.next(LAUNCHER);
  assert.ok(failedKill && failedKill.kind === "kill");
  f.hive.launcherQueue.result(failedKill.id, { status: "failed" });
  f.tick();
  f.control(launched.task, { type: "pause", mode: "hard", reason: "Retry the close" });
  const kill = f.hive.launcherQueue.next(LAUNCHER);
  assert.ok(kill && kill.kind === "kill");
  f.hive.launcherQueue.result(kill.id, { status: "killed" });
  assert.deepEqual([since().phase, since().since], ["paused", pausedAt], "paused since the pause, not its retried stop");

  // A resume waits for its launch, which fails: paused again from the failure.
  const resumedAt = f.tick();
  f.control(launched.task, { type: "resume" });
  assert.deepEqual([since().phase, since().since], ["launching", resumedAt]);
  const failedAt = f.tick();
  const relaunch = f.hive.launcherQueue.next(LAUNCHER);
  assert.ok(relaunch && relaunch.kind === "launch");
  f.hive.launcherQueue.result(relaunch.id, { status: "failed" });
  assert.deepEqual([since().phase, since().since], ["paused", failedAt]);

  // A task the status has not followed yet (opened before migration 58) is read from its history, the same.
  deleteRows(f.hive, "job_task_status", { task_id: launched.task.id });
  assert.deepEqual([since().phase, since().since, since().seq], ["paused", failedAt, 0]);
  const forms = f.assign(f.forge, "Wire the form", jobId);
  f.event(f.forge, forms, { type: "accept" });
  const blockedAt = f.tick();
  f.event(f.forge, forms, { type: "block", needed: "Which library?" });
  f.tick();
  f.event(f.forge, forms, { type: "block", needed: "Which library, and which version?" });
  deleteRows(f.hive, "job_task_status", { task_id: forms.id });
  assert.deepEqual([f.task(jobId, forms.id).phase, f.task(jobId, forms.id).since], ["blocked", blockedAt], "from its first block");

  // A room's pause was migrated without a pause event: paused since its own time.
  const roomPause = f.now() - 3 * 60 * 60_000;
  const snapshot = storedSnapshot<TaskSnapshot>(f.hive, "task_records", forms.id);
  updateRows(f.hive, "task_records", { snapshot: JSON.stringify({ ...snapshot, state: "paused",
    pause: { mode: "soft", requestId: randomUUID(), previousState: "blocked", requestedAt: roomPause, graceUntil: null } }) }, { id: forms.id });
  assert.deepEqual([f.task(jobId, forms.id).phase, f.task(jobId, forms.id).since], ["paused", roomPause]);
  // Its next change starts following it, from the same time.
  f.tick();
  f.event(f.forge, forms, { type: "checkpoint", checkpoint: checkpoint("Wait for Human") });
  assert.equal(findRow(f.hive, "job_task_status", { task_id: forms.id }, "since")?.since, roomPause);
});

test("finished since is counted by each task's own change: a task reopened since is open again, another cancelled since counts", t => {
  const f = fixture(t);
  const job = f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title: "Ship the settings page" });
  const forms = f.assign(f.forge, "Wire the form", job.id, "general");
  const docs = f.assign(f.quill, "Write the docs", job.id);
  f.control(forms, { type: "cancel", reason: "Forge is busy" });
  f.seen(job.id);
  const baseline = jobBaseline(f.job(job.id)!);
  assert.deepEqual(f.job(job.id)!.counts, { accepted: 0, cancelled: 1, total: 2 });

  // The brain hands the cancelled task to Quill (it reopens), then Human cancels the docs: still one cancelled in all.
  f.event(f.brain, forms, { type: "revise", reason: "Quill takes it", worker: f.quill.name, contract: contract("Wire the form") });
  f.control(docs, { type: "cancel", reason: "Not needed" });
  const now = f.job(job.id)!;
  assert.deepEqual(now.counts, { accepted: 0, cancelled: 1, total: 2 });
  const changes = jobChanges(now, baseline);
  assert.deepEqual([[...changes.tasks], changes.cancelled, changes.accepted], [[forms.id], 1, 0], "the docs were cancelled since");
  assert.deepEqual(now.finished.map(task => task.outcome), ["cancelled"], "the reopened task is no longer listed");
});

test("a checkpoint keeps who saved it, for which objective, and how it stands: after a reassignment it says so", t => {
  const f = fixture(t);
  const job = f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title: "Ship the settings page" });
  const forms = f.assign(f.forge, "Wire the form", job.id, "general");
  f.event(f.forge, forms, { type: "accept" });
  f.event(f.forge, forms, { type: "checkpoint", checkpoint: checkpoint("Validate the inputs", ["Built the form"]) });
  f.event(f.brain, forms, { type: "revise", reason: "Quill takes it", worker: f.quill.name, contract: contract("Wire and test the form") });
  const handed = f.task(job.id, forms.id);
  assert.deepEqual([handed.worker.id, handed.objective, handed.phase], [f.quill.id, "Wire and test the form", "assigned"]);
  assert.deepEqual(handed.checkpoint, { nextAction: "Validate the inputs", lastStep: "Built the form", savedAt: handed.checkpoint!.savedAt,
    worker: { id: f.forge.id, name: f.forge.name }, objective: "Wire the form", freshness: "contract_changed" });
  // Forge leaves the hive: its checkpoint keeps its label.
  f.hive.identity.removeAgent(f.human, f.forge.name);
  assert.match(f.task(job.id, forms.id).checkpoint!.worker.name, /\(removed\)$/);
});

test("HTTP: a brain's DM reads that brain's open jobs; Human marks them seen; agents are refused", async t => {
  const f = fixture(t), app = createApp(f.hive);
  const request = async (method: string, url: string, body?: unknown, token?: string) => {
    const response = await app.request(url, { method, headers: { "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const mine = f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title: "Ship the settings page" });
  f.assign(f.forge, "Wire the form", mine.id);
  f.hive.jobs.event(f.other, { requestId: randomUUID(), type: "open", title: "Another brain's job" });
  const listed = await request("GET", `/api/ui/jobs/status?brain=${f.brain.id}`);
  assert.equal(listed.status, 200);
  assert.deepEqual((listed.data.jobs as JobStatus[]).map(job => job.title), ["Ship the settings page"]);
  assert.equal((await request("GET", "/api/ui/jobs/status")).data.jobs.length, 2, "every brain's without a filter");
  const job = (listed.data.jobs as JobStatus[])[0]!;
  assert.equal((await request("POST", "/api/ui/jobs/seen", { jobs: [{ id: job.id, seq: job.seq }] })).status, 200);
  assert.equal(f.job(job.id)!.seenSeq, job.seq);
  assert.equal((await request("POST", "/api/ui/jobs/seen", { jobs: [{ id: job.id, seq: -1 }] })).status, 400);
  assert.equal((await request("POST", "/api/ui/jobs/seen", { jobs: [{ id: job.id, seq: 1 }], extra: true })).status, 400);
  assert.equal((await request("GET", "/api/ui/jobs/status?brain=not%20an%20id")).status, 400);
  assert.equal((await request("GET", `/api/ui/jobs/status?brain=${f.brain.id}`, undefined, f.brainToken)).status, 403);
  assert.equal((await request("POST", "/api/ui/jobs/seen", { jobs: [{ id: job.id, seq: 1 }] }, f.brainToken)).status, 403);
  assert.throws(() => f.hive.jobStatus.view(f.forge), status(403));
});

type Call = { sql: string; args: SQLInputValue[]; rows: number };
/** Every statement `run` prepares and executes, with its arguments and how many rows it returned. */
function statements(t: TestContext, hive: Hive, run: () => void): Call[] {
  const calls: Call[] = [];
  const prepare = hive.db.prepare.bind(hive.db);
  const mock = t.mock.method(hive.db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    for (const method of ["all", "get"] as const) {
      const original = statement[method].bind(statement);
      Object.defineProperty(statement, method, { value: (...args: SQLInputValue[]) => {
        const answer = original(...args);
        calls.push({ sql, args, rows: Array.isArray(answer) ? answer.length : answer === undefined ? 0 : 1 });
        return answer;
      } });
    }
    return statement;
  });
  try { run(); } finally { mock.mock.restore(); }
  return calls;
}

test("measured on a large database: a long job's finished history is counted by index, never read row by row", t => {
  const f = fixture(t);
  const job = f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title: "Ship the settings page" });
  const forms = f.assign(f.forge, "Wire the form", job.id);
  f.event(f.forge, forms, { type: "accept" });
  f.event(f.forge, forms, { type: "block", needed: "Which validation library?" });
  // The open job ran long: 20,000 finished tasks of its own. Around it, 4,000 finished jobs with 20,000 finished tasks,
  // and 5,000 checkpoints of the open task after its block.
  const at = Date.now();
  const history = Array.from({ length: 20_000 }, (_, i) => ({ id: randomUUID(), outcome: i % 3 ? "accepted" : "cancelled", seq: i + 2 }));
  insertRows(f.hive, "task_records", history.map((task, i) => ({ id: task.id, channel_id: forms.channelId, worker_id: f.quill.id,
    dispatch_seq: i, received_at: null, job_id: job.id,
    snapshot: JSON.stringify({ state: task.outcome === "accepted" ? "accepted_complete" : "cancelled", lastEventSeq: i, updatedAt: at }) })));
  insertRows(f.hive, "job_task_status", history.map(task => ({ task_id: task.id, job_id: job.id, shown: JSON.stringify([task.outcome]),
    phase: task.outcome, since: at, seq: task.seq })));
  insertRows(f.hive, "jobs", Array.from({ length: 4_000 }, (_, i) => ({ id: randomUUID(), project_id: f.alpha.id, brain_id: f.brain.id,
    title: `Old job ${i}`, state: "done", created_at: at, updated_at: at, closed_at: i % 2 ? at : null })));
  insertRows(f.hive, "task_records", Array.from({ length: 20_000 }, (_, i) => ({ id: randomUUID(), channel_id: forms.channelId,
    worker_id: f.quill.id, dispatch_seq: i, received_at: null, job_id: null,
    snapshot: JSON.stringify({ state: i % 3 ? "accepted_complete" : "cancelled", lastEventSeq: i, updatedAt: at }) })));
  insertRows(f.hive, "task_events", Array.from({ length: 5_000 }, (_, i) => ({ message_id: randomUUID(), task_id: forms.id,
    actor_id: f.forge.id, request_id: `checkpoint-${i}`, request_hash: "h", envelope: JSON.stringify({ action: { type: "checkpoint" } }) })));

  for (const read of [() => f.jobsOf(f.view(), "alpha"), () => f.hive.jobStatus.view(f.human, f.brain.id)]) {
    let shown: JobStatus[] = [];
    const started = performance.now();
    const calls = statements(t, f.hive, () => { shown = read(); });
    const elapsed = performance.now() - started;
    const accepted = history.filter(task => task.outcome === "accepted").length;
    assert.deepEqual(shown.map(entry => [entry.title, entry.counts, entry.finished.length, entry.tasks.map(task => [task.phase, task.note])]),
      [["Ship the settings page", { accepted, cancelled: 20_000 - accepted, total: 20_001 }, JOB_FINISHED_LIMIT,
        [["blocked", "Which validation library?"]]]]);
    assert.equal(shown[0]!.seq, 20_001);
    const touched = calls.filter(call => /\b(?:task_records|task_events|jobs|job_task_status)\b/.test(call.sql));
    assert.ok(touched.length >= 3, "the job, task and status reads were seen");
    for (const call of touched) {
      const plan = queryPlan(f.hive, call.sql, call.args);
      // idx_jobs_finished (#464) is partial too: it holds only the finished jobs Needs you lists, not closed and not seen.
      assert.doesNotMatch(plan, /\bSCAN (?:t|j|e|s|task_records|jobs|task_events|job_task_status)\b(?! USING (?:COVERING )?INDEX idx_(?:task_open|jobs_open|jobs_finished|job_task_status))/,
        `no full scan:\n${call.sql}\n${plan}`);
      assert.ok(call.rows <= JOB_FINISHED_LIMIT || !/\b(?:task_records|job_task_status)\b/.test(call.sql),
        `no finished task read row by row: ${call.rows} rows from\n${call.sql}`);
    }
    // A generous bound: the reads above are indexed and aggregated in SQL, so this stays far below it.
    assert.ok(elapsed < 2_000, `the status computed in ${Math.round(elapsed)} ms`);
  }
});
