import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ACTIVITY_STALL_MS } from "../shared/agent-activity.ts";
import { DEFAULT_STALLED_AFTER_MS } from "../shared/needs-you.ts";
import { WAKE_UP_REPORT_MAX_AGE_MS, type SupervisionMetrics, type SupervisionView } from "../shared/supervision.ts";
import type { TaskSnapshot } from "../shared/tasks.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
import { HiveError, type Agent } from "../shared/types.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { deleteRows, listRows, markInboxRead, queryPlan, seedMessages, updateRows } from "./test-fixtures.ts";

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
  assert.deepEqual(alpha["7d"].authorizations, { asked: 4, approved: 1, denied: 1, inWords: 1, waiting: 1, closed: 0 });
  assert.deepEqual(alpha["7d"].resolution.authorization, { appeared: 4, waiting: 1, byYou: timed(3, 20 * MINUTE, 30 * MINUTE), otherwise: none,
    untimed: 0 });
  assert.deepEqual(beta["90d"].authorizations.asked, 0);
  // Human cancels the worker's task: its open request closes, unanswered.
  f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "cancel", reason: "Not needed" } });
  assert.deepEqual(f.scope(f.view(now), "alpha")["7d"].authorizations, { asked: 4, approved: 1, denied: 1, inWords: 1, waiting: 0, closed: 1 });
  assert.deepEqual(result.unavailable.allowedByRule.startsWith("Not recorded"), true);
  assert.deepEqual(result.unavailable.approvedByBrain.startsWith("Not available"), true);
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

test("a blocked task paused and resumed to blocked waits on, under its block; the wait ends with whoever took it out", t => {
  const f = fixture(t), now = Date.now();
  const control = (task: { id: string }, action: unknown) => f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(),
    expectedRevision: f.hive.tasks.get(f.human, task.id).revision, action });
  const blocked = () => f.scope(f.view(now), "alpha")["7d"].resolution.blocked;
  const listed = () => f.hive.needsYou.view(f.human).projects.flatMap(group => group.items).filter(item => item.kind === "blocked");
  const task = f.assign(f.brainA, f.workerA, "Ship the importer");
  f.event(f.workerA, task, { type: "accept" });
  const block = f.event(f.workerA, task, { type: "block", needed: "Access to the staging database", reason: "permission" });
  f.at(block.message.id, now - 2 * HOUR);
  const [item] = listed();
  // A soft pause takes it out of Needs you; the resume puts it back, blocked, under the same block.
  f.at(control(task, { type: "pause", mode: "soft" }).message.id, now - 100 * MINUTE);
  assert.deepEqual(blocked(), { appeared: 1, waiting: 0, byYou: timed(1, 20 * MINUTE), otherwise: none, untimed: 0 }, "paused by Human");
  control(task, { type: "resume" });
  assert.equal(f.hive.tasks.get(f.human, task.id).state, "blocked");
  assert.deepEqual(listed().map(entry => [entry.id, entry.since]), [[item!.id, now - 2 * HOUR]], "Needs you lists it again");
  assert.deepEqual(blocked(), { appeared: 1, waiting: 1, byYou: none, otherwise: none, untimed: 0 }, "the resume ends nothing: it waits");
  // Paused again and left paused: Human's own resolution, at the last pause.
  f.at(control(task, { type: "pause", mode: "soft" }).message.id, now - HOUR);
  assert.deepEqual(blocked(), { appeared: 1, waiting: 0, byYou: timed(1, HOUR), otherwise: none, untimed: 0 });
  // Resumed, then the worker goes on: the one wait, from the block to the worker's event.
  control(task, { type: "resume" });
  f.at(f.event(f.workerA, task, { type: "accept" }).message.id, now - 30 * MINUTE);
  assert.deepEqual(blocked(), { appeared: 1, waiting: 0, byYou: none, otherwise: timed(1, 90 * MINUTE), untimed: 0 });
  // Blocked again later and cancelled by Human: a new wait, Human's.
  f.at(f.event(f.workerA, task, { type: "block", needed: "Which region?", reason: "decision" }).message.id, now - 20 * MINUTE);
  f.at(control(task, { type: "cancel", reason: "Not needed" }).message.id, now - 5 * MINUTE);
  assert.deepEqual(blocked(), { appeared: 2, waiting: 0, byYou: timed(1, 15 * MINUTE), otherwise: timed(1, 90 * MINUTE), untimed: 0 });
});

/** A task-bound worker launched from a template (a hard pause needs one), on its task, accepted. */
function templateTask(t: TestContext) {
  const f = fixture(t);
  const spec: WorkerTemplateSpec = { label: "Worker", description: "Task worker", software: "codex2", model: "", effort: "", extraFlags: "",
    environment: {}, secretNames: [], seniority: "mid", focus: "implementation", maxConcurrent: 1, enabled: true };
  const template = f.hive.workerTemplates.create(f.human, f.alpha.id, { slug: "worker", spec });
  const requested = f.hive.workerOrchestration.request(f.hive.identity.getAgent(f.brainA.id), { requestId: randomUUID(),
    template: template.slug, contract: contract("Ship the exporter") });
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
  const control = (action: unknown) => f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(),
    expectedRevision: f.hive.tasks.get(f.human, task.id).revision, action });
  /** Hard-pauses the task and closes the worker's session, as Server.app does after the grace period. */
  const hardPause = () => {
    const pause = control({ type: "pause", mode: "hard" });
    f.hive.tasks.sweepHardPauses(pause.task.pause!.graceUntil!);
    f.hive.launcherQueue.result(next("kill").id, { status: "killed" });
    return pause;
  };
  return { ...f, worker, task, control, next, hardPause };
}

test("a hard pause of a blocked task: a relaunch that fails leaves it paused, one that succeeds puts it back to blocked", t => {
  const f = templateTask(t), now = Date.now();
  const blocked = () => f.scope(f.view(now), "alpha")["7d"].resolution.blocked;
  const block = f.event(f.worker, f.task, { type: "block", needed: "Permission to push", reason: "permission" });
  f.at(block.message.id, now - 3 * HOUR);
  f.at(f.hardPause().message.id, now - 2 * HOUR);
  f.control({ type: "resume" });
  assert.deepEqual(blocked(), { appeared: 1, waiting: 0, byYou: timed(1, HOUR), otherwise: none, untimed: 0 }, "paused until relaunched");
  f.hive.launcherQueue.result(f.next("launch").id, { status: "failed" });
  assert.equal(f.hive.tasks.get(f.human, f.task.id).state, "paused");
  assert.deepEqual(blocked(), { appeared: 1, waiting: 0, byYou: timed(1, HOUR), otherwise: none, untimed: 0 }, "a failed relaunch: still paused");
  // Its cleanup done, Human resumes again and the worker relaunches: blocked again, waiting under the same block.
  f.hive.launcherQueue.result(f.next("kill").id, { status: "killed" });
  f.control({ type: "resume" });
  const relaunch = f.next("launch");
  f.hive.identity.join({ role: "worker", resumeName: f.worker.name });
  f.hive.launcherQueue.result(relaunch.id, { status: "launched", session: relaunch.session });
  assert.equal(f.hive.tasks.get(f.human, f.task.id).state, "blocked");
  assert.deepEqual(blocked(), { appeared: 1, waiting: 1, byYou: none, otherwise: none, untimed: 0 });
  // The worker takes it up: one wait, from the block, through the pause.
  f.at(f.event(f.worker, f.task, { type: "accept" }).message.id, now - HOUR);
  assert.deepEqual(blocked(), { appeared: 1, waiting: 0, byYou: none, otherwise: timed(1, 2 * HOUR), untimed: 0 });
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
  assert.match(plan("AS needed\n      FROM task_events e"), /SCAN e USING INDEX idx_task_events_block/);
  assert.match(plan("rowid > ?"), /SEARCH task_events USING INDEX task_event_task \(task_id=\? AND rowid>\?\)/);
  assert.match(plan("idx_task_updated_page"), /SEARCH t USING INDEX idx_task_updated_page/);
  assert.match(plan("INDEXED BY idx_task_events_review"), /SEARCH task_events USING (?:COVERING )?INDEX idx_task_events_review/);
  assert.match(plan("m.author_id = 'human'"), /SEARCH m USING INDEX idx_messages_human_chat/);
  assert.match(plan("FROM channel_members WHERE channel_id"), /SEARCH channel_members USING (?:COVERING )?INDEX[^\n]*\(channel_id=\?/);
  assert.match(plan("FROM channel_members WHERE channel_id"), /SEARCH messages USING (?:COVERING )?INDEX[^\n]*\(channel_id=\?/);
  assert.match(plan("FROM needs_you_episodes WHERE listed_at"), /SEARCH needs_you_episodes USING INDEX idx_needs_you_episodes_listed/);
  assert.match(plan("INDEXED BY idx_needs_you_wake_ups_at"), /SEARCH w USING INDEX idx_needs_you_wake_ups_at/);
  for (const { sql, args } of statements) assert.doesNotMatch(queryPlan(f.hive, sql, args), /SCAN (?:m|messages|t|task_records|task_events)\b(?! USING)/, sql);
});
