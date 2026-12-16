import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ACTIVITY_STALL_MS } from "../shared/agent-activity.ts";
import { DEFAULT_STALLED_AFTER_MS } from "../shared/needs-you.ts";
import type { SupervisionMetrics, SupervisionView } from "../shared/supervision.ts";
import type { TaskSnapshot } from "../shared/tasks.ts";
import { HiveError, type Agent } from "../shared/types.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { listRows, markInboxRead, queryPlan, seedMessages, updateRows } from "./test-fixtures.ts";

// Supervision statistics (#470): from question sets, task events, Human's messages and the episodes Needs you records of
// what it keeps no other history of; per project and overall, for 7, 30 and 90 days.

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const HOST = "4f1c2b8e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";
const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] });
const result = { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] };
const question = { question: "Which database should the service use?", header: "Database", options: [
  { label: "PostgreSQL", description: "Relational" }, { label: "SQLite", description: "Embedded" }] };
const status = (code: number) => (error: unknown) => error instanceof HiveError && error.status === code;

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
  assert.deepEqual(alpha["30d"].resolution.question, { appeared: 3, resolved: 1, waiting: 1, medianMs: 2 * HOUR, p90Ms: 2 * HOUR });
  assert.deepEqual(result.overall["90d"].resolution.question, { appeared: 4, resolved: 2, waiting: 1, medianMs: 3 * HOUR, p90Ms: 4 * HOUR });
  assert.deepEqual(alpha["7d"].authorizations, { asked: 4, approved: 1, denied: 1, inWords: 1, waiting: 1, closed: 0 });
  assert.deepEqual(alpha["7d"].resolution.authorization, { appeared: 4, resolved: 3, waiting: 1, medianMs: 20 * MINUTE, p90Ms: 30 * MINUTE });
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
  assert.deepEqual(alpha.resolution.blocked, { appeared: 2, resolved: 1, waiting: 1, medianMs: 30 * MINUTE, p90Ms: 30 * MINUTE },
    "the second block while blocked is the same wait; the latest one still waits");
  assert.deepEqual(windows(beta, m => [m.tasks.blocks.total, m.resolution.blocked.appeared]),
    { "7d": [0, 0], "30d": [1, 0], "90d": [1, 0] }, "a block counts where it was raised; its wait where it began");
  assert.equal(view.overall["7d"].tasks.blocks.total, 3);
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

  const view = f.view(now);
  assert.deepEqual(f.scope(view, "alpha")["7d"].statusChecks, { messages: 5, statusChecks: 3, share: 3 / 5 });
  assert.deepEqual(windows(f.scope(view, "beta"), m => m.statusChecks.statusChecks), { "7d": 0, "30d": 1, "90d": 1 });
  assert.deepEqual(view.overall["30d"].statusChecks, { messages: 6, statusChecks: 4, share: 4 / 6 });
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
    interrupted: 0 }]);
  // Human's clicks of Wake up: one refused (a prompt was on screen), one sent.
  const human = f.state.hive.identity.getAgent("human");
  f.state.hive.needsYou.recordWakeUp(human, { itemId: item!.id, outcome: "refused" }, shown + MINUTE);
  f.state.hive.needsYou.recordWakeUp(human, { itemId: item!.id, outcome: "sent" }, shown + 2 * MINUTE);
  assert.throws(() => f.state.hive.needsYou.recordWakeUp(human, { itemId: `stalled:${f.workerB.id}:1`, outcome: "sent" }), status(404));
  assert.throws(() => f.state.hive.needsYou.recordWakeUp(human, { itemId: item!.id, outcome: "maybe" }), status(400));
  assert.throws(() => f.state.hive.needsYou.recordWakeUp(f.workerA, { itemId: item!.id, outcome: "sent" }), status(403));
  // It listens again a minute after the line: the episode ends.
  f.state.hive.activity.waitStarted(f.workerA.id, "session-1", shown + 3 * MINUTE);
  assert.deepEqual(f.listed(shown + 3 * MINUTE), []);
  assert.equal(f.episodes()[0]!.resolved_at, shown + 3 * MINUTE);

  let view = f.state.hive.supervision.view(human, shown + 4 * MINUTE);
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.stalled, { appeared: 1, resolved: 1, waiting: 0, medianMs: 3 * MINUTE,
    p90Ms: 3 * MINUTE });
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
  assert.deepEqual(f.episodes().map(row => [row.resolved_at, row.interrupted]), [[shown + 3 * MINUTE, 0], [second + HOUR, 1]]);
  view = f.state.hive.supervision.view(human, second + HOUR);
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.stalled, { appeared: 2, resolved: 1, waiting: 0, medianMs: 3 * MINUTE,
    p90Ms: 3 * MINUTE }, "an interrupted episode counts, without a duration");
  assert.equal(f.scope(view, "alpha")["7d"].notListening.episodes, 2);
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
  assert.deepEqual(listRows(hive, "needs_you_episodes", { orderBy: "kind" }).map(row => [row.kind, row.resolved_at, row.interrupted]),
    [["disconnected", now + 3 * HOUR, 0], ["host", now + 3 * HOUR, 0]]);

  const view = hive.supervision.view(hive.identity.getAgent("human"), now + 3 * HOUR);
  assert.deepEqual(view.overall["7d"].resolution.host, { appeared: 1, resolved: 1, waiting: 0, medianMs: 3 * HOUR, p90Ms: 3 * HOUR });
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.host.appeared, 0, "a host belongs to no project");
  assert.deepEqual(f.scope(view, "alpha")["7d"].resolution.disconnected, { appeared: 1, resolved: 1, waiting: 0, medianMs: 3 * HOUR,
    p90Ms: 3 * HOUR });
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
    body: JSON.stringify({ itemId: `stalled:${f.workerA.id}:1`, outcome: "sent" }) });
  assert.equal(wake.status, 404, "an item Needs you never listed");
  const bad = await app.request("/api/ui/needs-you/wake-ups", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ itemId: "question:1", outcome: "sent" }) });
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
  assert.match(plan("FROM needs_you_episodes WHERE listed_at"), /SEARCH needs_you_episodes USING INDEX idx_needs_you_episodes_listed/);
  for (const { sql, args } of statements) assert.doesNotMatch(queryPlan(f.hive, sql, args), /SCAN (?:m|messages|t|task_records|task_events)\b(?! USING)/, sql);
});
