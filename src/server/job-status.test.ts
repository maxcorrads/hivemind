import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { jobBaseline, jobChanges, jobTaskPhase, type JobStatus } from "../shared/job-status.ts";
import type { NeedsYouSummary, NeedsYouView } from "../shared/needs-you.ts";
import type { TaskSnapshot } from "../shared/tasks.ts";
import { HiveError, type Agent } from "../shared/types.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { backdate, insertRows, markInboxRead, queryPlan } from "./test-fixtures.ts";

const spec: WorkerTemplateSpec = { label: "Codex", description: "Implement a task", software: "codex2", model: "", effort: "",
  extraFlags: "", environment: {}, secretNames: [], seniority: "mid", focus: "implementation", maxConcurrent: 4, enabled: true };
const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] });
const checkpoint = (nextAction: string, completedSteps = ["Read the code"]) => ({ completedSteps, unresolvedQuestions: [], nextAction,
  artifacts: [], checks: [], evidenceSeqs: [] });
const result = { summary: "The settings page ships", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] };
const status = (code: number) => (error: unknown) => error instanceof HiveError && error.status === code;

function fixture(t: TestContext) {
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
  const assign = (worker: Agent, objective: string, jobId: string) => {
    const task = hive.tasks.assign(brain.agent, { requestId: randomUUID(), worker: worker.name, contract: contract(objective) }).task as TaskSnapshot;
    return hive.jobs.attach(brain.agent, task.id, jobId);
  };
  const view = () => hive.needsYou.view(human);
  const jobsOf = (result: NeedsYouView, slug: string) => result.projects.find(group => group.project.slug === slug)!.jobs;
  const job = (id: string) => hive.needsYou.view(human).projects.flatMap(group => group.jobs).find(entry => entry.id === id);
  return { hive, human, alpha, beta, brain: brain.agent, brainToken: brain.token, other, forge, quill, events, event, assign, view, jobsOf, job };
}

test("each open job lists its open tasks: the worker, the phase and since when, the next action and the last progress line", t => {
  const f = fixture(t);
  // A brain launches a worker for a new job: the task waits for the launch.
  const launched = f.hive.workerOrchestration.request(f.brain, { requestId: randomUUID(), template: "codex",
    contract: contract("Write the migration"), job: { title: "Ship the settings page" } });
  const jobId = launched.task.jobId!;
  const first = f.job(jobId)!;
  assert.deepEqual([first.title, first.brain.name, first.state, first.counts, first.seenSeq],
    ["Ship the settings page", f.brain.name, "active", { accepted: 0, cancelled: 0, total: 1 }, null]);
  assert.deepEqual(first.tasks.map(task => [task.objective, task.worker.id, task.phase, task.note, task.checkpoint]),
    [["Write the migration", launched.worker.id, "launching", null, null]]);
  assert.equal(first.tasks[0]!.since, f.hive.messageQueries.getMessageById(launched.task.id).createdAt, "since the task was assigned");
  assert.equal(f.jobsOf(f.view(), "beta").length, 0, "a job is listed under its own project");

  // A fixed worker's task in the same job: sent, then accepted and checkpointed (a checkpoint keeps the time in the state).
  const forms = f.assign(f.forge, "Wire the form", jobId);
  assert.equal(f.job(jobId)!.tasks[1]!.phase, "assigned");
  const accepted = f.event(f.forge, forms, { type: "accept" });
  backdate(f.hive, "messages", "created_at", { id: accepted.message.id }, 1_000);
  f.event(f.forge, forms, { type: "checkpoint", checkpoint: checkpoint("Validate the inputs", ["Read the code", "Built the form"]) });
  const working = f.job(jobId)!.tasks[1]!;
  assert.deepEqual([working.phase, working.since, working.checkpoint?.nextAction, working.checkpoint?.lastStep, working.checkpoint?.stale],
    ["working", 1_000, "Validate the inputs", "Built the form", false]);

  // Blocked: what the worker needs; in review: the result. Each phase counts from its own event.
  const blocked = f.event(f.forge, forms, { type: "block", needed: "Which validation library?" });
  f.event(f.forge, forms, { type: "checkpoint", checkpoint: checkpoint("Wait for the answer") });
  const waiting = f.job(jobId)!.tasks[1]!;
  assert.deepEqual([waiting.phase, waiting.note, waiting.since, waiting.checkpoint?.nextAction],
    ["blocked", "Which validation library?", blocked.message.createdAt, "Wait for the answer"]);
  f.event(f.forge, forms, { type: "accept" });
  const submitted = f.event(f.forge, forms, { type: "result", result });
  const review = f.job(jobId)!.tasks[1]!;
  assert.deepEqual([review.phase, review.note, review.since], ["review", "The settings page ships", submitted.message.createdAt]);

  // Accepted, the task leaves the open ones and counts; a paused one stays, paused.
  f.event(f.brain, forms, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] });
  const docs = f.assign(f.quill, "Write the docs", jobId);
  f.event(f.quill, docs, { type: "accept" });
  const paused = f.hive.tasks.control(f.human, docs.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, docs.id).revision,
    action: { type: "pause", mode: "soft" } });
  const now = f.job(jobId)!;
  assert.deepEqual(now.counts, { accepted: 1, cancelled: 0, total: 3 });
  assert.deepEqual(now.tasks.map(task => [task.objective, task.phase]), [["Write the migration", "launching"], ["Write the docs", "paused"]]);
  assert.equal(now.tasks[1]!.since, paused.message.createdAt);
  assert.equal(now.seq, Math.max(...[launched.task, forms, docs].map(task => f.hive.tasks.get(f.human, task.id).lastEventSeq)),
    "the newest event of any of its tasks, finished ones too");

  // A revision of the contract leaves the old checkpoint, marked stale.
  f.hive.tasks.control(f.human, docs.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, docs.id).revision,
    action: { type: "resume" } });
  f.event(f.quill, docs, { type: "checkpoint", checkpoint: checkpoint("Draft the guide") });
  f.event(f.brain, docs, { type: "revise", reason: "Cover the API too", worker: f.quill.name, contract: contract("Write the docs and the API") });
  const revised = f.job(jobId)!.tasks[1]!;
  assert.deepEqual([revised.objective, revised.phase, revised.checkpoint?.nextAction, revised.checkpoint?.stale],
    ["Write the docs and the API", "assigned", "Draft the guide", true]);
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
  const done = f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title: "Fix the build" });
  const task = f.assign(f.forge, "Fix the build", done.id);
  assert.deepEqual(f.jobsOf(f.view(), "alpha").map(job => [job.title, job.tasks.length, job.seq]),
    [["Plan the release", 0, 0], ["Fix the build", 1, task.lastEventSeq]], "oldest first");
  f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(), expectedRevision: task.revision, action: { type: "cancel", reason: "Not needed" } });
  assert.deepEqual(f.jobsOf(f.view(), "alpha").map(job => job.title), ["Plan the release"], "a cancelled job is not open");
  // Removed brains and workers keep their label.
  const before = f.view().revision;
  f.hive.identity.removeAgent(f.human, f.brain.name);
  const shown = f.jobsOf(f.view(), "alpha");
  assert.match(shown[0]!.brain.name, /\(removed\)$/);
  assert.notEqual(f.view().revision, before, "the view moved with what it shows");
});

test("Human's seen marker per job: what changed since it was last shown, never moved back or past the newest event", t => {
  const f = fixture(t);
  const job = f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title: "Ship the settings page" });
  const forms = f.assign(f.forge, "Wire the form", job.id);
  const docs = f.assign(f.quill, "Write the docs", job.id);
  f.event(f.quill, docs, { type: "accept" });
  f.event(f.quill, docs, { type: "result", result });
  f.event(f.brain, docs, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] });
  const fresh = f.job(job.id)!;
  assert.deepEqual([fresh.seenSeq, fresh.finishedSinceSeen], [null, { accepted: 1, cancelled: 0 }]);
  assert.equal(jobChanges(fresh).isNew, true, "a job never shown is new as a whole");

  const quiet = f.hive.needsYou.refresh();
  f.events.length = 0;
  f.hive.needsYou.markJobsSeen(f.human, { jobs: [{ id: job.id, seq: fresh.seq }] });
  const seen = f.job(job.id)!;
  assert.deepEqual([seen.seenSeq, seen.finishedSinceSeen], [fresh.seq, { accepted: 0, cancelled: 0 }]);
  assert.equal(jobChanges(seen).any, false);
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
  assert.equal(jobChanges(moved, baseline).accepted, 1);
  assert.equal(jobChanges(moved).accepted, 1, "measured from the stored marker as well");
  f.hive.needsYou.markJobsSeen(f.human, { jobs: [{ id: job.id, seq: moved.seq }] });
  assert.deepEqual([...jobChanges(f.job(job.id)!, baseline).tasks], [forms.id], "a view keeps what it marked once shown");

  // Never back, never past the newest event; a job that went is skipped.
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

type Call = { sql: string; args: SQLInputValue[] };
/** Every statement `run` prepares and executes, with its arguments. */
function statements(t: TestContext, hive: Hive, run: () => void): Call[] {
  const calls: Call[] = [];
  const prepare = hive.db.prepare.bind(hive.db);
  const mock = t.mock.method(hive.db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    for (const method of ["all", "get"] as const) {
      const original = statement[method].bind(statement);
      Object.defineProperty(statement, method, { value: (...args: SQLInputValue[]) => { calls.push({ sql, args }); return original(...args); } });
    }
    return statement;
  });
  try { run(); } finally { mock.mock.restore(); }
  return calls;
}

test("measured on a large database: the status reads open jobs, open tasks and their state events, never every row", t => {
  const f = fixture(t);
  const job = f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title: "Ship the settings page" });
  const forms = f.assign(f.forge, "Wire the form", job.id);
  f.event(f.forge, forms, { type: "accept" });
  f.event(f.forge, forms, { type: "block", needed: "Which validation library?" });
  // 4,000 finished jobs with 20,000 finished tasks, and 5,000 checkpoints of the open task after its block.
  const at = Date.now();
  insertRows(f.hive, "jobs", Array.from({ length: 4_000 }, (_, i) => ({ id: randomUUID(), project_id: f.alpha.id, brain_id: f.brain.id,
    title: `Old job ${i}`, state: "done", created_at: at, updated_at: at, closed_at: i % 2 ? at : null })));
  insertRows(f.hive, "task_records", Array.from({ length: 20_000 }, (_, i) => ({ id: randomUUID(), channel_id: forms.channelId,
    worker_id: f.quill.id, dispatch_seq: i, received_at: null, job_id: null,
    snapshot: JSON.stringify({ state: i % 3 ? "accepted_complete" : "cancelled", lastEventSeq: i, updatedAt: at }) })));
  insertRows(f.hive, "task_events", Array.from({ length: 5_000 }, (_, i) => ({ message_id: randomUUID(), task_id: forms.id,
    actor_id: f.forge.id, request_id: `checkpoint-${i}`, request_hash: "h", envelope: JSON.stringify({ action: { type: "checkpoint" } }) })));

  const started = performance.now();
  let shown: JobStatus[] = [];
  const calls = statements(t, f.hive, () => { shown = f.jobsOf(f.view(), "alpha"); });
  const elapsed = performance.now() - started;
  assert.deepEqual(shown.map(entry => [entry.title, entry.tasks.map(task => [task.phase, task.note])]),
    [["Ship the settings page", [["blocked", "Which validation library?"]]]]);
  const touched = calls.filter(call => /\b(?:task_records|task_events|jobs)\b/.test(call.sql));
  assert.ok(touched.length >= 2, "the job and task reads were seen");
  for (const call of touched) {
    const plan = queryPlan(f.hive, call.sql, call.args);
    assert.doesNotMatch(plan, /\bSCAN (?:t|j|e|task_records|jobs|task_events)\b(?! USING (?:COVERING )?INDEX idx_(?:task_open|jobs_open))/,
      `no full scan:\n${call.sql}\n${plan}`);
  }
  // A generous bound: the reads above are indexed, so this stays far below it however many finished rows there are.
  assert.ok(elapsed < 2_000, `Needs you computed in ${Math.round(elapsed)} ms`);
});
