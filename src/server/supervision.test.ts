import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ACTIVITY_STALL_MS } from "../shared/agent-activity.ts";
import { BRAIN_APPROVAL_TIMEOUT_MS } from "../shared/authorization.ts";
import { DEFAULT_STALLED_AFTER_MS } from "../shared/needs-you.ts";
import { WAKE_UP_REPORT_MAX_AGE_MS, type SupervisionMetrics, type SupervisionView } from "../shared/supervision.ts";
import type { TaskSnapshot } from "../shared/tasks.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
import { HiveError, type Agent } from "../shared/types.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { deleteRows, insertRow, listRows, markInboxRead, queryPlan, rerunMigration, seedMessages, storedSnapshot, updateRows } from "./test-fixtures.ts";

// Supervision statistics (#470): from question sets, task events, Human's messages and the episodes Needs you records of
// what it keeps no other history of; per project and overall, for 7, 30 and 90 days.

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const HOST = "4f1c2b8e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";
const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] });
const result = { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] };
const question = { question: "Which database should the service use?", header: "Database", options: [
  { label: "PostgreSQL", description: "Relational" }, { label: "SQLite", description: "Embedded" }] };
const status = (code: number) => (error: unknown) => error instanceof HiveError && error.status === code;
/** A group of resolutions: how many, their median and p90. */
const timed = (count: number, medianMs: number | null = null, p90Ms: number | null = medianMs) => ({ count, medianMs, p90Ms });
const none = timed(0);

function open(file: string) {
  return new Hive(file, { routineBatchMs: 0 });
}

function fixture(t: TestContext) {
  const home = mkdtempSync(path.join(os.tmpdir(), "hive-supervision-"));
  const file = path.join(home, "hive.db");
  const state = { hive: open(file) };
  t.after(() => { try { state.hive.close(); } catch { /* closed by the test */ } rmSync(home, { recursive: true, force: true }); });
  const hive = state.hive, human = hive.identity.getAgent("human");
  const alpha = hive.projects.createProject(human, { name: "Alpha", slug: "alpha", worktree: home });
  const beta = hive.projects.createProject(human, { name: "Beta", slug: "beta", worktree: home });
  const brainA = hive.identity.join({ role: "brain", project: alpha.slug }).agent;
  const workerA = hive.identity.join({ role: "worker", seniority: "mid", project: alpha.slug, terminalSession: "hm-alpha-forge" }).agent;
  const brainB = hive.identity.join({ role: "brain", project: beta.slug }).agent;
  const workerB = hive.identity.join({ role: "worker", seniority: "mid", project: beta.slug }).agent;
  markInboxRead(hive);
  const revision = (taskId: string) => state.hive.tasks.get(human, taskId).revision;
  const event = (actor: Agent, task: { id: string }, action: unknown) =>
    state.hive.tasks.event(actor, task.id, { requestId: randomUUID(), expectedRevision: revision(task.id), action });
  const assign = (brain: Agent, worker: Agent, objective: string) =>
    state.hive.tasks.assign(brain, { requestId: randomUUID(), worker: worker.name, contract: contract(objective) }).task as TaskSnapshot;
  /** Moves a message (a task event's, a question's) to `at`. */
  const at = (messageId: string, when: number) => updateRows(state.hive, "messages", { created_at: when }, { id: messageId });
  const view = (now?: number) => state.hive.supervision.view(human, now);
  const scope = (result: SupervisionView, slug: string) => result.projects.find(entry => entry.project.slug === slug)!.stats;
  /** Reopens the hive on the same file, as a server restart does: what lived in memory is gone. */
  const restart = () => { state.hive.close(); state.hive = open(file); return state.hive; };
  return { state, home, hive, human, alpha, beta, brainA, workerA, brainB, workerB, event, assign, at, view, scope, restart };
}

/** The metrics of one window, without the parts a test does not look at. */
const windows = (stats: Record<string, SupervisionMetrics>, pick: (metrics: SupervisionMetrics) => unknown) =>
  Object.fromEntries(Object.entries(stats).map(([window, metrics]) => [window, pick(metrics)]));

test("questions and authorization requests: asked, answered by Human with the time it took, waiting or closed", t => {
  const f = fixture(t), now = Date.now();
  const brain2 = f.hive.identity.join({ role: "brain", project: f.alpha.slug }).agent;
  const answered = f.hive.questions.ask(f.brainA, { questions: [question] });
  f.hive.questions.answer(f.human, answered.id, { answers: [{ selected: ["SQLite"] }] });
  updateRows(f.hive, "question_sets", { created_at: now - 3 * HOUR, answered_at: now - HOUR }, { message_id: answered.id });
  const waiting = f.hive.questions.ask(f.brainA, { questions: [{ ...question, header: "Cache" }] });
  updateRows(f.hive, "question_sets", { created_at: now - 10 * DAY }, { message_id: waiting.id });
  // Its agent archived: no answer can reach it any more, so it closed unanswered.
  f.hive.questions.ask(brain2, { questions: [question] });
  updateRows(f.hive, "agents", { archived_at: now }, { id: brain2.id });
  const old = f.hive.questions.ask(f.brainB, { questions: [question] });
  f.hive.questions.answer(f.human, old.id, { answers: [{ selected: ["PostgreSQL"] }] });
  updateRows(f.hive, "question_sets", { created_at: now - 40 * DAY, answered_at: now - 40 * DAY + 4 * HOUR }, { message_id: old.id });
  // Authorization requests from a worker in its task thread: approved, denied, answered in words, still waiting.
  const task = f.assign(f.brainA, f.workerA, "Ship the importer");
  f.event(f.workerA, task, { type: "accept" });
  const authorize = (request: string) => f.hive.questions.ask(f.workerA, { authorization: { action: "merge_pull_request", request },
    channel: task.channelId, threadId: task.id });
  const decide = (request: string, choice: { selected: string[]; other?: string }, took: number) => {
    const asked = authorize(request);
    f.hive.questions.answer(f.human, asked.id, { answers: [choice] });
    updateRows(f.hive, "question_sets", { created_at: now - DAY, answered_at: now - DAY + took }, { message_id: asked.id });
  };
  decide("Merge pull request 12 into main", { selected: ["Approve"] }, 10 * MINUTE);
  decide("Merge pull request 13 into main", { selected: ["Deny"] }, 20 * MINUTE);
  decide("Merge pull request 14 into main", { selected: [], other: "Yes, after the release tag" }, 30 * MINUTE);
  authorize("Merge pull request 15 into main");

  const result = f.view(now);
  const alpha = f.scope(result, "alpha"), beta = f.scope(result, "beta");
  assert.deepEqual(windows(alpha, m => m.questions), {
    "7d": { asked: 2, answered: 1, waiting: 0, closed: 1 },
    "30d": { asked: 3, answered: 1, waiting: 1, closed: 1 },
    "90d": { asked: 3, answered: 1, waiting: 1, closed: 1 } });
  assert.deepEqual(windows(beta, m => m.questions.asked), { "7d": 0, "30d": 0, "90d": 1 }, "each set counts in the window it was asked in");
  assert.deepEqual(alpha["30d"].resolution.question, { appeared: 3, waiting: 1, byYou: timed(1, 2 * HOUR), otherwise: none, untimed: 1 },
    "answered by Human, waiting, and closed unanswered (counted, not timed)");
  assert.deepEqual(result.overall["90d"].resolution.question, { appeared: 4, waiting: 1, byYou: timed(2, 3 * HOUR, 4 * HOUR), otherwise: none,
    untimed: 1 });
  const brains = { asked: 0, approved: 0, denied: 0, waiting: 0, escalated: 0 };
  assert.deepEqual(alpha["7d"].authorizations, { asked: 4, approved: 1, denied: 1, inWords: 1, waiting: 1, closed: 0, brain: brains });
  assert.deepEqual(alpha["7d"].resolution.authorization, { appeared: 4, waiting: 1, byYou: timed(3, 20 * MINUTE, 30 * MINUTE), otherwise: none,
    untimed: 0 });
  assert.deepEqual(beta["90d"].authorizations.asked, 0);
  // Human cancels the worker's task: its open request closes, unanswered.
  f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "cancel", reason: "Not needed" } });
  assert.deepEqual(f.scope(f.view(now), "alpha")["7d"].authorizations, { asked: 4, approved: 1, denied: 1, inWords: 1, waiting: 0, closed: 1,
    brain: brains });
  assert.deepEqual(Object.keys(result.unavailable), ["allowedByRule"], "a brain's decisions are counted, not unavailable");
  assert.deepEqual(result.unavailable.allowedByRule.startsWith("Not recorded"), true);
});

test("each authorization decision counts for whoever made it: the brain the rules left it to, or Human once it escalated", t => {
  const f = fixture(t), now = Date.now();
  f.hive.authorization.update(f.human, f.alpha.id, { expectedRevision: 0, rules: [{ action: "push_branch", decision: "brain" }] });
  const task = f.assign(f.brainA, f.workerA, "Ship the importer");
  f.event(f.workerA, task, { type: "accept" });
  const brain = () => f.hive.identity.getAgent(f.brainA.id);
  const ask = (request: string) => f.hive.questions.ask(f.workerA, { authorization: { action: "push_branch", request },
    channel: task.channelId, threadId: task.id }).id;
  const times = (id: string, times: { created_at: number; escalated_at?: number; answered_at?: number }) =>
    updateRows(f.hive, "question_sets", times, { message_id: id });
  /** Sends a request to Human as the sweep does once its brain's time is up. */
  const escalate = (id: string) => assert.equal(f.hive.questions.escalate(Date.now() + BRAIN_APPROVAL_TIMEOUT_MS, id), 1);
  const approve = { answers: [{ selected: ["Approve"] }] };

  // The brain approves one and denies another (asked 10 days ago): its own decisions, never in Needs you.
  const approved = ask("Push the importer branch");
  f.hive.questions.decide(brain(), approved, { decision: "approve", reason: "The branch is the task's" });
  times(approved, { created_at: now - DAY, answered_at: now - DAY + 2 * MINUTE });
  const denied = ask("Force-push the importer branch");
  f.hive.questions.decide(brain(), denied, { decision: "deny" });
  times(denied, { created_at: now - 10 * DAY, answered_at: now - 10 * DAY + MINUTE });
  // One still waits for the brain: not Human's to wait on.
  const withBrain = ask("Push the fixtures branch");
  times(withBrain, { created_at: now - HOUR });
  // One escalates and Human approves it: timed from the escalation, not from when it was asked.
  const escalated = ask("Push the migration branch");
  escalate(escalated);
  f.hive.questions.answer(f.human, escalated, approve);
  times(escalated, { created_at: now - DAY, escalated_at: now - DAY + 10 * MINUTE, answered_at: now - DAY + 40 * MINUTE });
  // One escalates and waits for Human.
  const waiting = ask("Push the docs branch");
  escalate(waiting);
  times(waiting, { created_at: now - HOUR, escalated_at: now - 50 * MINUTE });
  // Human approves one before the brain decides: Human's, timed from when it was asked.
  const early = ask("Push the release branch");
  f.hive.questions.answer(f.human, early, approve);
  times(early, { created_at: now - DAY, answered_at: now - DAY + 30 * MINUTE });
  assert.equal(f.hive.messageQueries.getMessageById(approved).questionSet!.approver?.decided?.reason, "The branch is the task's");

  const alpha = f.scope(f.view(now), "alpha");
  assert.deepEqual(windows(alpha, m => m.authorizations), {
    "7d": { asked: 5, approved: 2, denied: 0, inWords: 0, waiting: 1, closed: 0,
      brain: { asked: 5, approved: 1, denied: 0, waiting: 1, escalated: 2 } },
    "30d": { asked: 6, approved: 2, denied: 0, inWords: 0, waiting: 1, closed: 0,
      brain: { asked: 6, approved: 1, denied: 1, waiting: 1, escalated: 2 } },
    "90d": { asked: 6, approved: 2, denied: 0, inWords: 0, waiting: 1, closed: 0,
      brain: { asked: 6, approved: 1, denied: 1, waiting: 1, escalated: 2 } } });
  assert.deepEqual(alpha["30d"].resolution.authorization, { appeared: 3, waiting: 1, byYou: timed(2, 30 * MINUTE), otherwise: none,
    untimed: 0 }, "only what reached Human: the brain's decisions and the request it still holds are not in Needs you");
  assert.deepEqual(f.view(now).overall["30d"].authorizations, alpha["30d"].authorizations);

  // The task is cancelled: both open requests close unanswered, the brain's as Human's.
  f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "cancel", reason: "Not needed" } });
  const closed = f.scope(f.view(now), "alpha")["30d"];
  assert.deepEqual(closed.authorizations, { asked: 6, approved: 2, denied: 0, inWords: 0, waiting: 0, closed: 2,
    brain: { asked: 6, approved: 1, denied: 1, waiting: 0, escalated: 2 } });
  assert.deepEqual(closed.resolution.authorization, { appeared: 3, waiting: 0, byYou: timed(2, 30 * MINUTE), otherwise: none, untimed: 1 },
    "the escalated one closed unanswered; the one the brain held never reached Needs you");
});

test("an escalated request is timed in the windows it escalated in, and asked in those it was asked in", t => {
  const f = fixture(t), now = Date.now();
  f.hive.authorization.update(f.human, f.alpha.id, { expectedRevision: 0, rules: [{ action: "push_branch", decision: "brain" }] });
  const task = f.assign(f.brainA, f.workerA, "Ship the importer");
  f.event(f.workerA, task, { type: "accept" });
  const ask = (request: string) => {
    const id = f.hive.questions.ask(f.workerA, { authorization: { action: "push_branch", request }, channel: task.channelId,
      threadId: task.id }).id;
    assert.equal(f.hive.questions.escalate(Date.now() + BRAIN_APPROVAL_TIMEOUT_MS, id), 1);
    return id;
  };
  // At each window's edge, a request asked 5 minutes before it escalates 5 minutes after it, and Human approves it 2
  // minutes later: it reached Needs you inside the window.
  for (const days of [7, 30, 90]) {
    const id = ask(`Push branch ${days}`);
    f.hive.questions.answer(f.human, id, { answers: [{ selected: ["Approve"] }] });
    updateRows(f.hive, "question_sets", { created_at: now - days * DAY - 5 * MINUTE, escalated_at: now - days * DAY + 5 * MINUTE,
      answered_at: now - days * DAY + 7 * MINUTE }, { message_id: id });
  }
  // One that escalated across the 7-day edge still waits for Human.
  updateRows(f.hive, "question_sets", { created_at: now - 7 * DAY - 5 * MINUTE, escalated_at: now - 7 * DAY + 5 * MINUTE },
    { message_id: ask("Push the docs branch") });

  const alpha = f.scope(f.view(now), "alpha");
  assert.deepEqual(windows(alpha, m => m.resolution.authorization), {
    "7d": { appeared: 2, waiting: 1, byYou: timed(1, 2 * MINUTE), otherwise: none, untimed: 0 },
    "30d": { appeared: 3, waiting: 1, byYou: timed(2, 2 * MINUTE), otherwise: none, untimed: 0 },
    "90d": { appeared: 4, waiting: 1, byYou: timed(3, 2 * MINUTE), otherwise: none, untimed: 0 } },
  "each wait counts where it reached Needs you, the one asked before the 90 days included");
  assert.deepEqual(windows(alpha, m => [m.authorizations.asked, m.authorizations.brain.escalated, m.authorizations.waiting]),
    { "7d": [0, 0, 0], "30d": [2, 2, 1], "90d": [3, 3, 1] }, "each request counts where it was asked");
});

test("blocks by reason, and how long a blocked task waited: a block while blocked starts nothing", t => {
  const f = fixture(t), now = Date.now();
  const task = f.assign(f.brainA, f.workerA, "Ship the settings page");
  f.event(f.workerA, task, { type: "accept" });
  const first = f.event(f.workerA, task, { type: "block", needed: "Permission to push the branch", reason: "permission" });
  f.event(f.workerA, task, { type: "checkpoint", checkpoint: { completedSteps: [], unresolvedQuestions: [], nextAction: "Wait",
    artifacts: [], checks: [], evidenceSeqs: [] } });
  const again = f.event(f.workerA, task, { type: "block", needed: "The sandbox refused the write: operation not permitted" });
  const unblocked = f.event(f.workerA, task, { type: "accept" });
  const later = f.event(f.workerA, task, { type: "block", needed: "Which backend should I use?", reason: "decision" });
  f.at(first.message.id, now - 2 * HOUR);
  f.at(again.message.id, now - 2 * HOUR + 5 * MINUTE);
  f.at(unblocked.message.id, now - 2 * HOUR + 30 * MINUTE);
  f.at(later.message.id, now - HOUR);
  // A task blocked before the window and blocked again in it while still blocked: its episode began before the window.
  const old = f.assign(f.brainB, f.workerB, "Write the release notes");
  f.event(f.workerB, old, { type: "accept" });
  const before = f.event(f.workerB, old, { type: "block", needed: "Approval of the wording", reason: "authorization" });
  const inside = f.event(f.workerB, old, { type: "block", needed: "Still the approval", reason: "authorization" });
  const submitted = f.event(f.workerB, old, { type: "result", result });
  f.at(before.message.id, now - 100 * DAY);
  f.at(inside.message.id, now - 20 * DAY);
  f.at(submitted.message.id, now - 19 * DAY);

  const view = f.view(now);
  const alpha = f.scope(view, "alpha")["7d"], beta = f.scope(view, "beta");
  assert.deepEqual(alpha.tasks.blocks, { total: 3, estimated: 1,
    byReason: { authorization: 0, permission: 2, environment: 0, decision: 1, other: 0 } }, "a block without a reason is estimated from its text");
  assert.deepEqual(alpha.resolution.blocked, { appeared: 2, waiting: 1, byYou: none, otherwise: timed(1, 30 * MINUTE), untimed: 0 },
    "the second block while blocked is the same wait, which the worker ended; the latest one still waits");
  assert.deepEqual(windows(beta, m => [m.tasks.blocks.total, m.resolution.blocked.appeared]),
    { "7d": [0, 0], "30d": [1, 0], "90d": [1, 0] }, "a block counts where it was raised; its wait where it began");
  assert.equal(view.overall["7d"].tasks.blocks.total, 3);
});

/** A task-bound worker launched from a template that runs read-only (a relaunch needs one), on its task, accepted. */
async function templateTask(t: TestContext) {
  const f = fixture(t);
  f.hive.projects.updateProject(f.human, f.alpha.slug, { maxPermissionProfile: "development" });
  const spec: WorkerTemplateSpec = { label: "Worker", description: "Task worker", software: "codex2", model: "", effort: "", extraFlags: "",
    seniority: "mid", focus: "implementation", maxConcurrent: 1, enabled: true, permissionProfile: "read-only" };
  const template = f.hive.workerTemplates.create(f.human, f.alpha.id, { slug: "worker", spec });
  const brain = () => f.hive.identity.getAgent(f.brainA.id);
  const requested = f.hive.workerOrchestration.request(brain(), { requestId: randomUUID(), template: template.slug,
    contract: contract("Ship the exporter") });
  const next = (kind: "launch" | "kill") => {
    const command = f.hive.launcherQueue.next("http://127.0.0.1:7520");
    assert.equal(command?.kind, kind);
    return command!;
  };
  const launch = next("launch");
  assert.ok(launch.kind === "launch");
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  const worker = f.hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(launch.command)![0] }).agent;
  const task = { id: requested.task.id };
  f.event(worker, task, { type: "accept" });
  /**
   * The brain relaunches its blocked worker with a wider profile: its running session closes first (`running`), then the
   * relaunch is handed out.
   */
  const relaunch = async (running = true) => {
    await f.hive.workerOrchestration.relaunch(brain(), { requestId: randomUUID(), worker: worker.name, permissionProfile: "development" },
      async () => ({}));
    if (running) f.hive.launcherQueue.result(next("kill").id, { status: "killed" });
    return next("launch");
  };
  return { ...f, worker, task, next, relaunch };
}

test("a blocked task whose worker is relaunched waits on under its block, whether the relaunch fails or starts, until taken out", async t => {
  const f = await templateTask(t), now = Date.now();
  const blocked = () => f.scope(f.view(now), "alpha")["7d"].resolution.blocked;
  const listed = () => f.hive.needsYou.view(f.human).projects.flatMap(group => group.items).filter(item => item.kind === "blocked")
    .map(item => [item.id, item.since]);
  const block = f.event(f.worker, f.task, { type: "block", needed: "git push was refused by the sandbox", reason: "permission" });
  f.at(block.message.id, now - 3 * HOUR);
  const item = listed();
  assert.equal(item.length, 1);
  // A relaunch whose launch fails: the task stays blocked, listed under the same block, and its wait goes on.
  f.hive.launcherQueue.result((await f.relaunch()).id, { status: "failed" });
  assert.equal(f.hive.tasks.get(f.human, f.task.id).state, "blocked");
  assert.deepEqual(listed(), item, "Needs you lists it under the same block");
  assert.deepEqual(blocked(), { appeared: 1, waiting: 1, byYou: none, otherwise: none, untimed: 0 }, "a failed relaunch ends nothing");
  // The session the failed launch may have started closed, the brain relaunches again and the worker starts: still
  // blocked, still the one wait.
  f.hive.launcherQueue.result(f.next("kill").id, { status: "killed" });
  const relaunched = await f.relaunch(false);
  f.hive.launcherQueue.result(relaunched.id, { status: "launched", session: relaunched.session });
  f.hive.identity.join({ role: "worker", resumeName: f.worker.name });
  assert.equal(f.hive.tasks.get(f.human, f.task.id).state, "blocked");
  assert.deepEqual(listed(), item);
  assert.deepEqual(blocked(), { appeared: 1, waiting: 1, byYou: none, otherwise: none, untimed: 0 }, "a started relaunch ends nothing");
  // The worker takes it up: one wait, from the block, through both relaunches.
  f.at(f.event(f.worker, f.task, { type: "accept" }).message.id, now - HOUR);
  assert.deepEqual(blocked(), { appeared: 1, waiting: 0, byYou: none, otherwise: timed(1, 2 * HOUR), untimed: 0 });
  // Blocked again later and cancelled by Human: a new wait, Human's.
  f.at(f.event(f.worker, f.task, { type: "block", needed: "Which region?", reason: "decision" }).message.id, now - 20 * MINUTE);
  f.at(f.hive.tasks.control(f.human, f.task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, f.task.id).revision,
    action: { type: "cancel", reason: "Not needed" } }).message.id, now - 5 * MINUTE);
  assert.deepEqual(blocked(), { appeared: 2, waiting: 0, byYou: timed(1, 15 * MINUTE), otherwise: timed(1, 2 * HOUR), untimed: 0 });
});

/** Writes one of Human's task events as a thread from before #474 holds it: nothing writes these any more. */
function legacyEvent(hive: Hive, task: TaskSnapshot, action: Record<string, unknown>, at: number, requestId: string = randomUUID()) {
  const id = randomUUID();
  insertRow(hive, "messages", { id, channel_id: task.channelId, thread_id: task.id, author_id: "human", kind: "chat", event_type: "progress",
    body: `Task ${String(action.type)} · ${task.id}`, mentions: "[]", recipients: "[]", created_at: at });
  insertRow(hive, "task_events", { message_id: id, task_id: task.id, actor_id: "human", request_id: requestId, request_hash: "h",
    envelope: JSON.stringify({ taskId: task.id, channelId: task.channelId, revision: task.revision, contractVersion: 1, actorId: "human",
      actorRole: "human", assignerId: task.assignerId, workerId: task.workerId, action }) });
}

test("history from before #474: a pause took a blocked task out, a resume back to blocked continued its wait", t => {
  const f = fixture(t), now = Date.now();
  const blocked = () => f.scope(f.view(now), "alpha")["7d"].resolution.blocked;
  const task = f.assign(f.brainA, f.workerA, "Ship the importer");
  f.event(f.workerA, task, { type: "accept" });
  const block = f.event(f.workerA, task, { type: "block", needed: "Access to the staging database", reason: "permission" });
  f.at(block.message.id, now - 3 * HOUR);
  const legacy = (action: Record<string, unknown>, at: number, requestId?: string) => legacyEvent(f.hive, task, action, at, requestId);
  // A soft pause, resumed to blocked: the same wait goes on.
  legacy({ type: "pause", mode: "soft" }, now - 160 * MINUTE);
  legacy({ type: "resume" }, now - 150 * MINUTE);
  assert.deepEqual(blocked(), { appeared: 1, waiting: 1, byYou: none, otherwise: none, untimed: 0 });
  // A hard pause, its stop, a resume whose relaunch failed, then one whose relaunch started: blocked again under the
  // same block.
  legacy({ type: "pause", mode: "hard" }, now - 2 * HOUR);
  legacy({ type: "hard_stop_requested" }, now - 119 * MINUTE);
  legacy({ type: "hard_stopped" }, now - 118 * MINUTE);
  const resume = randomUUID();
  legacy({ type: "resume" }, now - 100 * MINUTE, resume);
  legacy({ type: "launch", state: "failed", requestId: resume }, now - 99 * MINUTE);
  const again = randomUUID();
  legacy({ type: "resume" }, now - 90 * MINUTE, again);
  legacy({ type: "launch", state: "launched", requestId: again }, now - 89 * MINUTE);
  assert.deepEqual(blocked(), { appeared: 1, waiting: 1, byYou: none, otherwise: none, untimed: 0 });
  // The worker takes it up: one wait, from the block through both pauses.
  f.at(f.event(f.workerA, task, { type: "accept" }).message.id, now - HOUR);
  assert.deepEqual(blocked(), { appeared: 1, waiting: 0, byYou: none, otherwise: timed(1, 2 * HOUR), untimed: 0 });
});

test("a pause the removal of task pause ended: blocked again, the same wait to the worker's accept; cancelled, Human's", t => {
  const f = fixture(t), now = Date.now();
  const blocked = (slug: string) => f.scope(f.view(now), slug)["7d"].resolution.blocked;
  /** A task blocked 3 hours ago that Human paused before #474 (`pause`, with its events), still paused at the upgrade. */
  const held = (brain: Agent, worker: Agent, pause: Record<string, unknown>, events: Array<[Record<string, unknown>, number]>) => {
    const task = f.assign(brain, worker, "Ship the importer");
    f.event(worker, task, { type: "accept" });
    f.at(f.event(worker, task, { type: "block", needed: "Access to the staging database", reason: "permission" }).message.id, now - 3 * HOUR);
    for (const [action, at] of events) legacyEvent(f.hive, task, action, at);
    const snapshot = storedSnapshot(f.hive, "task_records", task.id);
    updateRows(f.hive, "task_records", { snapshot: JSON.stringify({ ...snapshot, state: "paused",
      pause: { requestId: randomUUID(), previousState: "blocked", requestedAt: events[0]![1], graceUntil: null, ...pause } }) }, { id: task.id });
    return task;
  };
  const soft = held(f.brainA, f.workerA, { mode: "soft" }, [[{ type: "pause", mode: "soft" }, now - 160 * MINUTE]]);
  // A hard pause whose stop was asked: the upgrade cancels the task.
  const hard = held(f.brainB, f.workerB, { mode: "hard", stopRequestedAt: now - 119 * MINUTE },
    [[{ type: "pause", mode: "hard" }, now - 2 * HOUR], [{ type: "hard_stop_requested" }, now - 119 * MINUTE]]);
  rerunMigration(f.hive, "drop_task_pause_and_dependencies");
  assert.deepEqual([soft, hard].map(task => f.hive.tasks.get(f.human, task.id).state), ["blocked", "cancelled"]);
  assert.ok(f.hive.needsYou.view(f.human).projects.flatMap(group => group.items).some(item => item.kind === "blocked"
    && item.id.startsWith(`blocked:${soft.id}:`)), "Needs you lists the soft-paused task again");
  assert.deepEqual(blocked("alpha"), { appeared: 1, waiting: 1, byYou: none, otherwise: none, untimed: 0 },
    "the pause the upgrade put back to blocked continues the wait, as Needs you lists it");
  const human = { appeared: 1, waiting: 0, byYou: timed(1, HOUR), otherwise: none, untimed: 0 };
  assert.deepEqual(blocked("beta"), human, "the hard pause that stopped the worker ended it as Human's, at the pause");
  // The worker takes it up: one wait from the block, the worker's. Blocked again later: a new wait.
  f.at(f.event(f.workerA, soft, { type: "accept" }).message.id, now - HOUR);
  assert.deepEqual(blocked("alpha"), { appeared: 1, waiting: 0, byYou: none, otherwise: timed(1, 2 * HOUR), untimed: 0 });
  f.at(f.event(f.workerA, soft, { type: "block", needed: "Which region?", reason: "decision" }).message.id, now - 30 * MINUTE);
  assert.deepEqual(blocked("alpha"), { appeared: 2, waiting: 1, byYou: none, otherwise: timed(1, 2 * HOUR), untimed: 0 });
  // Its brain revises the cancelled task: still Human's pause.
  f.event(f.brainB, hard, { type: "revise", reason: "Start again", worker: f.workerB.name, contract: contract("Write the release notes") });
  assert.deepEqual(blocked("beta"), human);
});

test("the assigning brain's cancel ends a blocked task's wait as the brain's, not Human's (#541)", t => {
  const f = fixture(t), now = Date.now();
  const blocked = (slug: string) => f.scope(f.view(now), slug)["7d"].resolution.blocked;
  const block = (brain: Agent, worker: Agent, at: number) => {
    const task = f.assign(brain, worker, "Ship the importer");
    f.event(worker, task, { type: "accept" });
    f.at(f.event(worker, task, { type: "block", needed: "Which region?", reason: "decision" }).message.id, at);
    return task;
  };
  const cancel = (brain: Agent, task: TaskSnapshot, at: number) =>
    f.at(f.event(brain, task, { type: "cancel", reason: "The worker stopped listening" }).message.id, at);
  // Blocked an hour ago, cancelled by its brain 20 minutes ago.
  cancel(f.brainA, block(f.brainA, f.workerA, now - HOUR), now - 20 * MINUTE);
  assert.deepEqual(blocked("alpha"), { appeared: 1, waiting: 0, byYou: none, otherwise: timed(1, 40 * MINUTE), untimed: 0 });
  // Blocked, then paused softly by Human before #474: the upgrade put it back to blocked, so the brain's cancel since
  // ends the wait from the block, and it is not Human's at the pause.
  const held = block(f.brainB, f.workerB, now - 3 * HOUR);
  legacyEvent(f.hive, held, { type: "pause", mode: "soft" }, now - 160 * MINUTE);
  updateRows(f.hive, "task_records", { snapshot: JSON.stringify({ ...storedSnapshot(f.hive, "task_records", held.id), state: "paused",
    pause: { requestId: randomUUID(), previousState: "blocked", requestedAt: now - 160 * MINUTE, graceUntil: null, mode: "soft" } }) },
  { id: held.id });
  rerunMigration(f.hive, "drop_task_pause_and_dependencies");
  assert.equal(f.hive.tasks.get(f.human, held.id).state, "blocked");
  cancel(f.brainB, held, now - HOUR);
  assert.deepEqual(blocked("beta"), { appeared: 1, waiting: 0, byYou: none, otherwise: timed(1, 2 * HOUR), untimed: 0 });
});

test("a hard pause whose resume was starting at the upgrade and failed since: blocked again, the brain ends the wait (#541)", async t => {
  const now = Date.now();
  /**
   * A task-bound worker's task, blocked an hour ago, that Human hard-paused before #474: the stop closed the worker's
   * session, and Human's resume was starting in Hivemind Server.app when the upgrade came, so migration 72 put the task
   * back to blocked. The resume fails since, as a relaunch does: the task stays blocked, its wait goes on.
   */
  const held = async () => {
    const f = await templateTask(t), task = f.task;
    const blocked = () => f.scope(f.view(now), "alpha")["7d"].resolution.blocked;
    f.at(f.event(f.worker, task, { type: "block", needed: "Which region?", reason: "decision" }).message.id, now - HOUR);
    const snapshot = storedSnapshot(f.hive, "task_records", task.id) as unknown as TaskSnapshot, resume = randomUUID();
    legacyEvent(f.hive, snapshot, { type: "pause", mode: "hard" }, now - 50 * MINUTE);
    legacyEvent(f.hive, snapshot, { type: "hard_stop_requested" }, now - 49 * MINUTE);
    legacyEvent(f.hive, snapshot, { type: "hard_stopped" }, now - 48 * MINUTE);
    legacyEvent(f.hive, snapshot, { type: "resume" }, now - 40 * MINUTE, resume);
    insertRow(f.hive, "launch_requests", { id: resume, project_id: f.alpha.id, brain_id: f.brainA.id, template_snapshot: "{}",
      task_id: task.id, agent_id: f.worker.id, ticket_hash: "", state: "launching", requested_at: now - 40 * MINUTE, launch_kind: "resume" });
    updateRows(f.hive, "task_records", { snapshot: JSON.stringify({ ...snapshot, state: "paused", pause: { requestId: randomUUID(),
      previousState: "blocked", requestedAt: now - 50 * MINUTE, graceUntil: null, mode: "hard", stopRequestedAt: now - 49 * MINUTE,
      closedAt: now - 48 * MINUTE, resumeRequestId: resume } }) }, { id: task.id });
    rerunMigration(f.hive, "drop_task_pause_and_dependencies");
    assert.equal(f.hive.tasks.get(f.human, task.id).state, "blocked");
    f.hive.tasks.relaunchOutcome(task.id, resume, f.worker.id, "failed");
    assert.equal(f.hive.tasks.get(f.human, task.id).state, "blocked");
    assert.deepEqual(blocked(), { appeared: 1, waiting: 1, byYou: none, otherwise: none, untimed: 0 });
    return { ...f, blocked };
  };
  // Its brain cancels it 15 minutes ago: the brain's, timed from the block, not Human's at the pause.
  const cancelled = await held();
  cancelled.at(cancelled.event(cancelled.brainA, cancelled.task, { type: "cancel", reason: "The worker stopped listening" }).message.id,
    now - 15 * MINUTE);
  assert.equal(cancelled.hive.tasks.get(cancelled.human, cancelled.task.id).state, "cancelled");
  assert.deepEqual(cancelled.blocked(), { appeared: 1, waiting: 0, byYou: none, otherwise: timed(1, 45 * MINUTE), untimed: 0 });
  // Or revises it 10 minutes ago: the brain's too.
  const revised = await held();
  revised.at(revised.event(revised.brainA, revised.task, { type: "revise", reason: "Start again", worker: revised.worker.name,
    contract: contract("Ship the exporter to S3") }).message.id, now - 10 * MINUTE);
  assert.deepEqual(revised.blocked(), { appeared: 1, waiting: 0, byYou: none, otherwise: timed(1, 50 * MINUTE), untimed: 0 });
});

test("tasks assigned in the window and the share reworked after a review", t => {
  const f = fixture(t), now = Date.now();
  const review = (task: TaskSnapshot, decision: "accepted" | "changes_requested") =>
    f.event(f.brainA, task, { type: "review", decision, summary: decision === "accepted" ? "Good" : "Fix it", evidenceSeqs: [] });
  const work = (objective: string, decisions: Array<"accepted" | "changes_requested">) => {
    const task = f.assign(f.brainA, f.workerA, objective);
    f.event(f.workerA, task, { type: "accept" });
    for (const decision of decisions) {
      f.event(f.workerA, task, { type: "result", result });
      review(task, decision);
      if (decision === "changes_requested") f.event(f.workerA, task, { type: "accept" });
    }
    return task;
  };
  work("Reworked once", ["changes_requested", "accepted"]);
  work("Accepted at once", ["accepted"]);
  work("Not reviewed yet", []);
  const older = work("Reworked a month ago", ["changes_requested"]);
  f.at(older.id, now - 40 * DAY);
  const ancient = work("Before the window", ["changes_requested"]);
  f.at(ancient.id, now - 100 * DAY);

  const alpha = f.scope(f.view(now), "alpha");
  assert.deepEqual(windows(alpha, m => ({ ...m.tasks, blocks: undefined })), {
    "7d": { tasks: 3, reviewed: 2, reworked: 1, reworkShare: 1 / 3, blocks: undefined },
    "30d": { tasks: 3, reviewed: 2, reworked: 1, reworkShare: 1 / 3, blocks: undefined },
    "90d": { tasks: 4, reviewed: 3, reworked: 2, reworkShare: 0.5, blocks: undefined } });
  assert.equal(f.scope(f.view(now), "beta")["90d"].tasks.reworkShare, null, "no tasks, no share");
});

test("Human's short status checks among its messages to agents, per project", t => {
  const f = fixture(t), now = Date.now();
  const dmA = f.hive.channels.openDm(f.human, f.brainA.name), dmB = f.hive.channels.openDm(f.human, f.brainB.name);
  const say = (channel: string, body: string) => f.hive.messages.postMessage(f.human, { channel, body });
  say(dmA.id, "status?");
  say(dmA.id, `@${f.brainA.name} any update on the importer?`);
  say(dmA.id, "a che punto sei?");
  say(dmA.id, "Please update the README and fix the status bar colour");
  say(dmA.id, `Status: ${"the importer needs a second pass over the edge cases, ".repeat(4)}`);
  const old = say(dmB.id, "how is it going?");
  f.at(old.id, now - 10 * DAY);
  // An answer to a question set is not a chat message.
  const asked = f.hive.questions.ask(f.brainA, { questions: [question] });
  f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: ["SQLite"] }] });
  // Only messages delivery takes to an agent count: a mention in a public channel does, untargeted chat there reaches no
  // one, a private channel reaches its agents, and one without agents (Human's notes) reaches none.
  const square = f.hive.channels.createChannel(f.human, { name: "square", type: "public", project: f.alpha.slug });
  say(square.id, "status?");
  say(square.id, `@${f.workerA.name} status?`);
  const notes = f.hive.channels.createChannel(f.human, { name: "notes", type: "private", project: f.alpha.slug });
  say(notes.id, "any update?");
  const room = f.hive.channels.createChannel(f.human, { name: "room", type: "private", project: f.alpha.slug, memberNames: [f.workerA.name] });
  say(room.id, "any update?");

  const view = f.view(now);
  assert.deepEqual(f.scope(view, "alpha")["7d"].statusChecks, { messages: 7, statusChecks: 5, share: 5 / 7 });
  assert.deepEqual(windows(f.scope(view, "beta"), m => m.statusChecks.statusChecks), { "7d": 0, "30d": 1, "90d": 1 });
  assert.deepEqual(view.overall["30d"].statusChecks, { messages: 8, statusChecks: 6, share: 6 / 8 });
  // A private channel whose agent wrote there and has left since (an archived task worker): Human's mail there reached it.
  f.hive.messages.postMessage(f.workerA, { channel: room.id, body: "On it" });
  deleteRows(f.hive, "channel_members", { channel_id: room.id, agent_id: f.workerA.id });
  assert.equal(f.scope(f.view(now), "alpha")["7d"].statusChecks.messages, 7);
  deleteRows(f.hive, "messages", { channel_id: room.id, author_id: f.workerA.id });
  assert.equal(f.scope(f.view(now), "alpha")["7d"].statusChecks.messages, 6, "with no agent ever there, it is as Human's notes");
});

/**
 * workerA online, its mail queued and no wait in flight (a DM from Human it never reads), so the activity projection
 * marks it stalled; Needs you lists it once the threshold passed. One clock for the hive and the test.
 */
function stalledWorker(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture(t);
  const dm = f.hive.channels.openDm(f.human, f.workerA.name);
  const sweep = (at: number) => {
    t.mock.timers.setTime(at);
    for (const agent of [f.brainA, f.workerA, f.brainB, f.workerB]) updateRows(f.state.hive, "agents", { last_seen_at: at }, { id: agent.id });
    f.state.hive.activity.sweep(at);
  };
  /** Mail that waits from `at`, then the sweep that marks the agent stalled. */
  const stall = (at: number) => {
    sweep(at);
    f.state.hive.messages.postMessage(f.human, { channel: dm.id, body: "Where are you with the migration?" });
    sweep(at + ACTIVITY_STALL_MS);
    return at + ACTIVITY_STALL_MS;
  };
  const listed = (at: number) => { sweep(at); return f.state.hive.needsYou.view(f.human, at).projects.flatMap(group => group.items); };
  const episodes = () => listRows(f.state.hive, "needs_you_episodes", { orderBy: "listed_at" });
  return { ...f, sweep, stall, listed, episodes };
}

test("Needs you records each not-listening episode, its wake-ups and its end; a restart closes it as interrupted", t => {
  const f = stalledWorker(t);
  const since = f.stall(Date.now());
  const shown = since + DEFAULT_STALLED_AFTER_MS;
  const [item] = f.listed(shown);
  assert.equal(item?.kind, "stalled");
  assert.deepEqual(f.episodes(), [{ id: item!.id, kind: "stalled", project_id: f.alpha.id, since, listed_at: shown, resolved_at: null,
    outcome: null }]);
  // Human's clicks of Wake up: one refused (a prompt was on screen), one sent.
  const human = f.state.hive.identity.getAgent("human");
  const wake = (outcome: string, at: number, receivedAt = at, actor = human, itemId = item!.id) =>
    f.state.hive.needsYou.recordWakeUp(actor, { itemId, outcome, at }, receivedAt);
  wake("refused", shown + MINUTE);
  wake("sent", shown + 2 * MINUTE);
  assert.throws(() => wake("sent", shown, shown, human, `stalled:${f.workerB.id}:1`), status(404));
  assert.throws(() => wake("maybe", shown), status(400));
  assert.throws(() => wake("sent", shown, shown, f.workerA), status(403));
  // It listens again a minute after the line: the episode ends.
  f.state.hive.activity.waitStarted(f.workerA.id, "session-1", shown + 3 * MINUTE);
  assert.deepEqual(f.listed(shown + 3 * MINUTE), []);
  assert.equal(f.episodes()[0]!.resolved_at, shown + 3 * MINUTE);

  assert.equal(f.episodes()[0]!.outcome, "resolved");
  let view = f.state.hive.supervision.view(human, shown + 4 * MINUTE);
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.stalled, { appeared: 1, waiting: 0, byYou: timed(1, 3 * MINUTE), otherwise: none,
    untimed: 0 }, "it listened again a minute after the line Human sent");
  assert.deepEqual(f.scope(view, "alpha")["7d"].notListening, { episodes: 1, wokenEpisodes: 1, endedAfterWakeUp: 1,
    wakeUps: { total: 2, sent: 1, "not-sent": 0, unknown: 0, refused: 1 } });
  assert.equal(view.episodesSince, shown);

  // A second stall, still listed when the server restarts: the new server never saw it, and it cannot tell when it ended.
  const token = f.state.hive.activity.waitStarted(f.workerA.id, "session-1", shown + 5 * MINUTE);
  f.state.hive.activity.waitEnded(f.workerA.id, token, "aborted", shown + 5 * MINUTE);
  const second = f.stall(shown + 5 * MINUTE) + DEFAULT_STALLED_AFTER_MS;
  assert.equal(f.listed(second).filter(entry => entry.kind === "stalled").length, 1);
  assert.equal(f.episodes().filter(row => row.resolved_at === null).length, 1);
  f.restart();
  f.state.hive.needsYou.refresh(second + HOUR);
  assert.deepEqual(f.episodes().map(row => [row.resolved_at, row.outcome]), [[shown + 3 * MINUTE, "resolved"], [second + HOUR, "interrupted"]]);
  view = f.state.hive.supervision.view(human, second + HOUR);
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.stalled, { appeared: 2, waiting: 0, byYou: timed(1, 3 * MINUTE), otherwise: none,
    untimed: 1 }, "an interrupted episode counts, without a duration");
  assert.equal(f.scope(view, "alpha")["7d"].notListening.episodes, 2);
});

test("another request takes a not-listening agent off Needs you, but its episode ends, and a wake-up counts, only once it listens", t => {
  const f = stalledWorker(t);
  const human = f.state.hive.identity.getAgent("human");
  const since = f.stall(Date.now());
  const shown = since + DEFAULT_STALLED_AFTER_MS;
  const [item] = f.listed(shown);
  f.state.hive.needsYou.recordWakeUp(human, { itemId: item!.id, outcome: "sent", at: shown + MINUTE }, shown + MINUTE);
  // It reads its identity (GET /api/agent/me): working, so off the list, its mail still unread and no wait in flight.
  f.state.hive.activity.action(f.workerA.id, shown + 2 * MINUTE);
  assert.deepEqual(f.listed(shown + 2 * MINUTE), []);
  assert.deepEqual(f.listed(shown + 3 * MINUTE), []);
  assert.deepEqual(f.episodes().map(row => [row.resolved_at, row.outcome]), [[null, null]], "not over, nor interrupted");
  let view = f.state.hive.supervision.view(human, shown + 3 * MINUTE);
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.stalled, { appeared: 1, waiting: 1, byYou: none, otherwise: none, untimed: 0 });
  assert.equal(f.scope(view, "alpha")["7d"].notListening.endedAfterWakeUp, 0);
  // Then it listens, three minutes after the line: the episode ends there, Human's.
  f.state.hive.activity.waitStarted(f.workerA.id, "session-1", shown + 4 * MINUTE);
  assert.deepEqual(f.listed(shown + 4 * MINUTE), []);
  assert.deepEqual(f.episodes().map(row => [row.resolved_at, row.outcome]), [[shown + 4 * MINUTE, "resolved"]]);
  view = f.state.hive.supervision.view(human, shown + 5 * MINUTE);
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.stalled, { appeared: 1, waiting: 0, byYou: timed(1, 4 * MINUTE), otherwise: none,
    untimed: 0 });
  assert.equal(f.scope(view, "alpha")["7d"].notListening.endedAfterWakeUp, 1);
});

test("a not-listening agent that only made other requests and went offline never listened: counted, not timed", t => {
  const f = stalledWorker(t);
  const human = f.state.hive.identity.getAgent("human");
  const shown = f.stall(Date.now()) + DEFAULT_STALLED_AFTER_MS;
  const [item] = f.listed(shown);
  f.state.hive.needsYou.recordWakeUp(human, { itemId: item!.id, outcome: "sent", at: shown + MINUTE }, shown + MINUTE);
  f.state.hive.activity.action(f.workerA.id, shown + 2 * MINUTE);
  assert.deepEqual(f.listed(shown + 2 * MINUTE), []);
  updateRows(f.state.hive, "agents", { online: 0 }, { id: f.workerA.id });
  f.state.hive.needsYou.refresh(shown + 3 * MINUTE);
  assert.deepEqual(f.episodes().map(row => [row.resolved_at, row.outcome]), [[shown + 3 * MINUTE, "gone"]]);
  const view = f.state.hive.supervision.view(human, shown + 4 * MINUTE);
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.stalled, { appeared: 1, waiting: 0, byYou: none, otherwise: none, untimed: 1 });
  assert.equal(f.scope(view, "alpha")["7d"].notListening.endedAfterWakeUp, 0);
});

test("a not-listening item that leaves unresolved is counted, not timed: a threshold raised, its agent gone offline", t => {
  const f = stalledWorker(t);
  const human = f.state.hive.identity.getAgent("human");
  const since = f.stall(Date.now());
  const shown = since + DEFAULT_STALLED_AFTER_MS;
  const [item] = f.listed(shown);
  f.state.hive.needsYou.recordWakeUp(human, { itemId: item!.id, outcome: "sent", at: shown + MINUTE }, shown + MINUTE);
  // Human raises the threshold: the agent is still not listening, only no longer listed. No recovery, whatever the wake-up.
  f.sweep(shown + 2 * MINUTE);
  f.state.hive.needsYou.setSettings(human, { stalledAfterMs: 30 * MINUTE });
  assert.deepEqual(f.episodes().map(row => [row.resolved_at, row.outcome]), [[shown + 2 * MINUTE, "threshold"]]);
  let view = f.state.hive.supervision.view(human, shown + 3 * MINUTE);
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.stalled, { appeared: 1, waiting: 0, byYou: none, otherwise: none, untimed: 1 });
  assert.deepEqual(f.scope(view, "alpha")["7d"].notListening, { episodes: 1, wokenEpisodes: 1, endedAfterWakeUp: 0,
    wakeUps: { total: 1, sent: 1, "not-sent": 0, unknown: 0, refused: 0 } });
  // The threshold back, the same stall is listed again; then the agent goes offline.
  f.sweep(shown + 3 * MINUTE);
  f.state.hive.needsYou.setSettings(human, { stalledAfterMs: DEFAULT_STALLED_AFTER_MS });
  assert.deepEqual(f.episodes().map(row => [row.resolved_at, row.outcome]), [[null, null]]);
  updateRows(f.state.hive, "agents", { online: 0 }, { id: f.workerA.id });
  assert.deepEqual(f.listed(shown + 4 * MINUTE).filter(entry => entry.kind === "stalled"), []);
  assert.deepEqual(f.episodes().map(row => [row.resolved_at, row.outcome]), [[shown + 4 * MINUTE, "gone"]]);
  view = f.state.hive.supervision.view(human, shown + 5 * MINUTE);
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.stalled, { appeared: 1, waiting: 0, byYou: none, otherwise: none, untimed: 1 });
  assert.equal(f.scope(view, "alpha")["7d"].notListening.endedAfterWakeUp, 0);
});

test("a wake-up counts by when it was clicked; one reported after the agent listened again still woke it", t => {
  const f = stalledWorker(t);
  const human = f.state.hive.identity.getAgent("human");
  const now = Date.now();
  // A stall listed eight days ago, still listed today.
  const since = f.stall(now - 8 * DAY);
  const [item] = f.listed(since + DEFAULT_STALLED_AFTER_MS);
  assert.deepEqual(f.listed(now).map(entry => entry.id), [item!.id]);
  const wake = (outcome: string, at: number, receivedAt: number) =>
    f.state.hive.needsYou.recordWakeUp(human, { itemId: item!.id, outcome, at }, receivedAt);
  // Human clicks Wake up now; the agent listens again before the page reports the click.
  f.state.hive.activity.waitStarted(f.workerA.id, "session-1", now + MINUTE);
  assert.deepEqual(f.listed(now + MINUTE), []);
  wake("sent", now, now + 2 * MINUTE);
  // A report from the future is now; one too old is refused.
  wake("not-sent", now + HOUR, now + 2 * MINUTE);
  assert.throws(() => wake("sent", now - WAKE_UP_REPORT_MAX_AGE_MS - MINUTE, now), status(400));
  assert.deepEqual(listRows(f.state.hive, "needs_you_wake_ups", { orderBy: "seq" }).map(row => [row.at, row.outcome]),
    [[now, "sent"], [now + 2 * MINUTE, "not-sent"]]);
  const view = f.state.hive.supervision.view(human, now + 3 * MINUTE);
  const alpha = f.scope(view, "alpha");
  assert.deepEqual(windows(alpha, m => [m.notListening.episodes, m.notListening.endedAfterWakeUp, m.notListening.wakeUps.total]),
    { "7d": [0, 0, 2], "30d": [1, 1, 2], "90d": [1, 1, 2] }, "the clicks are today's; the episode, and its recovery, eight days old");
  assert.deepEqual(alpha["30d"].resolution.stalled, { appeared: 1, waiting: 0,
    byYou: timed(1, now + MINUTE - since - DEFAULT_STALLED_AFTER_MS), otherwise: none, untimed: 0 });
});

test("recording an episode never waits for a busy database, writes only when the episodes change, and keeps the times seen", t => {
  const f = stalledWorker(t);
  const human = f.state.hive.identity.getAgent("human");
  const since = f.stall(Date.now());
  const shown = since + DEFAULT_STALLED_AFTER_MS;
  const writes = t.mock.method(f.state.hive.storage, "transaction");
  const recorded = () => writes.mock.calls.filter(call => (call.arguments[1] as { wait?: boolean } | undefined)?.wait === false).length;
  // Another connection holds the database (a `hivemind gc`): Needs you answers at once, the episode only in memory.
  f.sweep(shown);
  const other = new DatabaseSync(path.join(f.home, "hive.db"));
  t.after(() => other.close());
  other.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
  const started = performance.now();
  const listed = (at: number) => f.state.hive.needsYou.view(human, at).projects.flatMap(group => group.items).map(item => item.kind);
  assert.deepEqual(listed(shown), ["stalled"]);
  assert.deepEqual(listed(shown + MINUTE), ["stalled"]);
  assert.ok(performance.now() - started < 1000, "no wait for the busy timeout");
  assert.equal(recorded(), 2, "each pass tried once");
  other.exec("ROLLBACK");
  assert.deepEqual(f.episodes(), []);
  listed(shown + 2 * MINUTE);
  assert.deepEqual(f.episodes().map(row => [row.listed_at, row.resolved_at]), [[shown, null]], "listed when Needs you first listed it");
  // What the view shows changes (a question), the episodes do not: nothing is written.
  f.state.hive.questions.ask(f.brainA, { questions: [question] });
  assert.deepEqual(listed(shown + 3 * MINUTE).sort(), ["question", "stalled"]);
  assert.equal(recorded(), 3);
  // It listens again while the database is held: recorded later, with the time it left.
  other.exec("BEGIN IMMEDIATE");
  f.state.hive.activity.waitStarted(f.workerA.id, "session-1", shown + 4 * MINUTE);
  assert.deepEqual(listed(shown + 4 * MINUTE), ["question"]);
  other.exec("ROLLBACK");
  listed(shown + 9 * MINUTE);
  assert.deepEqual(f.episodes().map(row => [row.resolved_at, row.outcome]), [[shown + 4 * MINUTE, "resolved"]]);
});

test("the last host removed: a server with no agent listener knows there is no host, and closes its episode", t => {
  const f = fixture(t), now = Date.now();
  const problem = (since: number) => ({ hosts: [{ id: HOST, label: "Build Mac", online: false,
    problem: { kind: "unreachable", message: "The SSH connection timed out.", since } }] });
  // Removed while the server runs: gone, not resolved.
  f.hive.hosts.replace(problem(now - 10 * MINUTE));
  f.hive.needsYou.refresh(now);
  f.hive.hosts.replace({ hosts: [] });
  f.hive.needsYou.refresh(now + MINUTE);
  // Listed again, then removed as the last host: Server.app restarts the server without its agent listener and sends it no
  // catalog. startServer marks the empty catalog known then (agent-listener.test.ts), and the episode closes.
  f.hive.hosts.replace(problem(now));
  f.hive.needsYou.refresh(now + HOUR);
  const hive = f.restart();
  hive.needsYou.refresh(now + 2 * HOUR);
  const rows = () => listRows(hive, "needs_you_episodes", { orderBy: "listed_at" }).map(row => [row.resolved_at, row.outcome]);
  assert.deepEqual(rows(), [[now + MINUTE, "gone"], [null, null]], "an unknown catalog proves nothing");
  hive.hosts.noneConfigured();
  hive.needsYou.refresh(now + 3 * HOUR);
  assert.deepEqual(rows(), [[now + MINUTE, "gone"], [now + 3 * HOUR, "interrupted"]]);
  assert.deepEqual(hive.supervision.view(hive.identity.getAgent("human"), now + 3 * HOUR).overall["7d"].resolution.host,
    { appeared: 2, waiting: 0, byYou: none, otherwise: none, untimed: 2 });
});

test("disconnected sessions and host problems end only on evidence: a restart before Server.app reports again closes nothing", t => {
  const f = fixture(t), now = Date.now();
  updateRows(f.hive, "agents", { last_seen_at: now - 7 * HOUR, online: 0 }, { id: f.workerA.id });
  const sessions = [{ name: "hm-alpha-forge", project: "alpha", agent: f.workerA.name, createdAt: 0 }];
  f.hive.terminalSessions.replace({ sessions });
  f.hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: false,
    problem: { kind: "unreachable", message: "The SSH connection timed out.", since: now - 10 * MINUTE } }] });
  f.hive.needsYou.refresh(now);
  const listed = listRows(f.hive, "needs_you_episodes", { orderBy: "kind" });
  assert.deepEqual(listed.map(row => [row.kind, row.project_id, row.since, row.listed_at, row.resolved_at]), [
    ["disconnected", f.alpha.id, now - 7 * HOUR, now, null], ["host", null, now - 10 * MINUTE, now, null]]);

  // A new server knows neither the sessions nor the hosts yet: their episodes still wait.
  const hive = f.restart();
  hive.needsYou.refresh(now + HOUR);
  assert.deepEqual(listRows(hive, "needs_you_episodes", { orderBy: "kind" }).map(row => row.resolved_at), [null, null]);
  // Reported again, the same session and the same host problem are the same episodes; then they end.
  hive.terminalSessions.replace({ sessions });
  hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: false,
    problem: { kind: "unreachable", message: "The SSH connection timed out.", since: now - 10 * MINUTE } }] });
  hive.needsYou.refresh(now + 2 * HOUR);
  hive.terminalSessions.replace({ sessions: [] });
  hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: true }] });
  hive.needsYou.refresh(now + 3 * HOUR);
  assert.deepEqual(listRows(hive, "needs_you_episodes", { orderBy: "kind" }).map(row => [row.kind, row.resolved_at, row.outcome]),
    [["disconnected", now + 3 * HOUR, "resolved"], ["host", now + 3 * HOUR, "resolved"]], "the session ended; the host is fine");

  const view = hive.supervision.view(hive.identity.getAgent("human"), now + 3 * HOUR);
  assert.deepEqual(view.overall["7d"].resolution.host, { appeared: 1, waiting: 0, byYou: none, otherwise: timed(1, 3 * HOUR), untimed: 0 });
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.host.appeared, 0, "a host belongs to no project");
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.disconnected, { appeared: 1, waiting: 0, byYou: none, otherwise: timed(1, 3 * HOUR),
    untimed: 0 });
  // The project goes, and its episodes with it.
  updateRows(hive, "agents", { online: 0 }, { project_id: f.alpha.id });
  hive.projects.deleteProject(hive.identity.getAgent("human"), f.alpha.slug);
  assert.deepEqual(listRows(hive, "needs_you_episodes").map(row => row.kind), ["host"]);
});

test("the statistics are Human's, over HTTP too, and read through their indexes", async t => {
  const f = fixture(t);
  assert.throws(() => f.hive.supervision.view(f.brainA), status(403));
  const app = createApp(f.hive);
  const got = await app.request("/api/ui/supervision");
  assert.equal(got.status, 200);
  const body = await got.json() as SupervisionView;
  assert.deepEqual(Object.keys(body.overall), ["7d", "30d", "90d"]);
  assert.deepEqual(body.projects.map(entry => entry.project.slug).filter(slug => slug !== "acme"), ["alpha", "beta"]);
  assert.equal(body.episodesSince, null);
  const wake = await app.request("/api/ui/needs-you/wake-ups", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ itemId: `stalled:${f.workerA.id}:1`, outcome: "sent", at: Date.now() }) });
  assert.equal(wake.status, 404, "an item Needs you never listed");
  const bad = await app.request("/api/ui/needs-you/wake-ups", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ itemId: "question:1", outcome: "sent", at: Date.now() }) });
  assert.equal(bad.status, 400);

  // Enough history that a scan would show: the statistics still read only their window, through their indexes.
  const dm = f.hive.channels.openDm(f.human, f.brainA.name);
  seedMessages(f.hive, Array.from({ length: 2000 }, (_, i) => ({ channelId: dm.id, authorId: f.brainA.id, body: `History ${i}` })));
  const task = f.assign(f.brainA, f.workerA, "Ship");
  f.event(f.workerA, task, { type: "accept" });
  f.event(f.workerA, task, { type: "block", needed: "Access" });
  f.event(f.workerA, task, { type: "accept" });
  f.event(f.workerA, task, { type: "result", result });
  f.event(f.brainA, task, { type: "review", decision: "accepted", summary: "Good", evidenceSeqs: [] });
  f.hive.questions.ask(f.brainA, { questions: [question] });
  f.hive.messages.postMessage(f.human, { channel: dm.id, body: "status?" });
  const room = f.hive.channels.createChannel(f.human, { name: "room", type: "private", project: f.alpha.slug });
  f.hive.messages.postMessage(f.human, { channel: room.id, body: "any update?" });
  const statements: Array<{ sql: string; args: SQLInputValue[] }> = [];
  const prepare = f.hive.db.prepare;
  const mock = t.mock.method(f.hive.db, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    for (const method of ["all", "get"] as const) {
      const original = statement[method].bind(statement);
      Object.defineProperty(statement, method, { value: (...args: SQLInputValue[]) => { statements.push({ sql, args }); return original(...args); } });
    }
    return statement;
  });
  const view = f.hive.supervision.view(f.human);
  mock.mock.restore();
  assert.equal(view.overall["7d"].tasks.tasks, 1);
  const plan = (fragment: string) => {
    const found = statements.find(statement => statement.sql.includes(fragment));
    assert.ok(found, fragment);
    return queryPlan(f.hive, found.sql, found.args);
  };
  assert.match(plan("FROM question_sets q CROSS JOIN"), /SEARCH q USING INDEX idx_question_sets_created/);
  assert.match(plan("FROM question_sets q CROSS JOIN"), /SEARCH q USING INDEX idx_question_sets_escalated/,
    "a request asked before the window that escalated in it is found through its escalation");
  assert.doesNotMatch(plan("FROM question_sets q CROSS JOIN"), /SCAN q\b/);
  assert.match(plan("AS needed\n      FROM task_events e"), /SCAN e USING INDEX idx_task_events_block/);
  assert.match(plan("rowid > ?"), /SEARCH task_events USING INDEX task_event_task \(task_id=\? AND rowid>\?\)/);
  assert.match(plan("idx_task_updated_page"), /SEARCH t USING (?:COVERING )?INDEX idx_task_updated_page/);
  assert.match(plan("INDEXED BY idx_task_events_review"), /SEARCH task_events USING (?:COVERING )?INDEX idx_task_events_review/);
  assert.match(plan("m.author_id = 'human'"), /SEARCH m USING INDEX idx_messages_human_chat/);
  assert.match(plan("FROM channel_members WHERE channel_id"), /SEARCH channel_members USING (?:COVERING )?INDEX[^\n]*\(channel_id=\?/);
  assert.match(plan("FROM channel_members WHERE channel_id"), /SEARCH messages USING (?:COVERING )?INDEX[^\n]*\(channel_id=\?/);
  assert.match(plan("FROM needs_you_episodes WHERE listed_at"), /SEARCH needs_you_episodes USING INDEX idx_needs_you_episodes_listed/);
  assert.match(plan("INDEXED BY idx_needs_you_wake_ups_at"), /SEARCH w USING INDEX idx_needs_you_wake_ups_at/);
  for (const { sql, args } of statements) assert.doesNotMatch(queryPlan(f.hive, sql, args), /SCAN (?:m|messages|t|task_records|task_events)\b(?! USING)/, sql);
});
