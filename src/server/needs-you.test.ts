import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ACTIVITY_STALL_MS, ACTIVITY_TURN_END_STALL_MS } from "../shared/agent-activity.ts";
import { currentNeedsYou, DEFAULT_DISCONNECTED_AFTER_MS, DEFAULT_STALLED_AFTER_MS, doneOutcome, HOST_PROBLEM_GRACE_MS, NEEDS_YOU_NOTICE_LIMIT,
  NEEDS_YOU_QUESTION_LIMIT, noticeText, type NeedsYouStalled, type NeedsYouSummary, type NeedsYouView } from "../shared/needs-you.ts";
import type { TaskSnapshot } from "../shared/tasks.ts";
import { HiveError, WAIT_SCAN_MAX, type Agent } from "../shared/types.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { launcherSignature } from "./launcher-channel.ts";
import { startServer } from "./serve.ts";
import { insertRows, markInboxRead, queryPlan, updateRows } from "./test-fixtures.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const HOST = "4f1c2b8e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";
const SECRET = Buffer.alloc(32, 0x62);
const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"], evidenceSeqs: [] });
const checkpoint = (nextAction: string) => ({ completedSteps: ["Read the code"], unresolvedQuestions: [], nextAction, artifacts: [],
  checks: [], evidenceSeqs: [] });
const question = { question: "Which database should the service use?", header: "Database", options: [
  { label: "PostgreSQL", description: "Relational" }, { label: "SQLite", description: "Embedded" }] };
const status = (code: number) => (error: unknown) => error instanceof HiveError && error.status === code;

function fixture(t: TestContext) {
  const home = mkdtempSync(path.join(os.tmpdir(), "hive-needs-you-"));
  const hive = new Hive(path.join(home, "hive.db"), { routineBatchMs: 0 });
  t.after(() => { hive.close(); rmSync(home, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const alpha = hive.projects.createProject(human, { name: "Alpha", slug: "alpha", worktree: home });
  const beta = hive.projects.createProject(human, { name: "Beta", slug: "beta", worktree: home });
  const brainA = hive.identity.join({ role: "brain", project: alpha.slug }).agent;
  const workerA = hive.identity.join({ role: "worker", seniority: "mid", project: alpha.slug, terminalSession: "hm-alpha-forge" }).agent;
  const brainB = hive.identity.join({ role: "brain", project: beta.slug }).agent;
  const workerB = hive.identity.join({ role: "worker", seniority: "mid", project: beta.slug }).agent;
  markInboxRead(hive);
  const events: NeedsYouSummary[] = [];
  hive.bus.on("needs-you", summary => events.push(summary));
  const event = (worker: Agent, task: TaskSnapshot, action: unknown) => {
    const current = hive.tasks.get(hive.identity.getAgent("human"), task.id);
    return hive.tasks.event(worker, task.id, { requestId: randomUUID(), expectedRevision: current.revision, action }).task as TaskSnapshot;
  };
  const assign = (brain: Agent, worker: Agent, objective: string) =>
    hive.tasks.assign(brain, { requestId: randomUUID(), worker: worker.name, contract: contract(objective) }).task as TaskSnapshot;
  const view = (at?: number) => hive.needsYou.view(human, at);
  const group = (result: NeedsYouView, slug: string) => result.projects.find(entry => entry.project.slug === slug)!;
  const lastSeen = (agent: Agent, at: number) => updateRows(hive, "agents", { last_seen_at: at, online: 0 }, { id: agent.id });
  return { home, hive, human, alpha, beta, brainA, workerA, brainB, workerB, events, event, assign, view, group, lastSeen };
}

test("Needs you lists each project's blocked tasks with the reason and its open question sets, with what runs there", t => {
  const f = fixture(t);
  const empty = f.view();
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.projects.filter(entry => entry.project.slug !== "acme").map(entry => [entry.project.slug, entry.items.length]),
    [["alpha", 0], ["beta", 0]], "every project, in order");
  assert.deepEqual(f.group(empty, "alpha").running, { tasks: 0, brains: 1, workers: 1, checkpoint: null });

  const blocked = f.assign(f.brainA, f.workerA, "Ship the settings page");
  f.event(f.workerA, blocked, { type: "accept" });
  f.event(f.workerA, blocked, { type: "checkpoint", checkpoint: checkpoint("Wire the form") });
  f.event(f.workerA, blocked, { type: "block", needed: "Which settings backend should I use?" });
  // A checkpoint while blocked keeps the same blocked item: it is the same block.
  f.event(f.workerA, blocked, { type: "checkpoint", checkpoint: checkpoint("Wait for the decision") });
  const running = f.assign(f.brainB, f.workerB, "Write the release notes");
  f.event(f.workerB, running, { type: "accept" });
  const asked = f.hive.questions.ask(f.brainB, { questions: [question, { ...question, header: "Cache" }] });

  const result = f.view();
  assert.equal(result.count, 2);
  const alpha = f.group(result, "alpha"), beta = f.group(result, "beta");
  assert.equal(alpha.items.length, 1);
  const item = alpha.items[0]!;
  assert.equal(item.kind, "blocked");
  if (item.kind !== "blocked") return;
  assert.deepEqual([item.needed, item.worker.name, item.brain.name, item.task.objective, item.task.channelId],
    ["Which settings backend should I use?", f.workerA.name, f.brainA.name, "Ship the settings page", blocked.channelId]);
  assert.equal(item.id, `blocked:${blocked.id}:4`, "the id names the block, not the task's latest revision");
  assert.deepEqual(alpha.running.checkpoint && [alpha.running.checkpoint.taskId, alpha.running.checkpoint.nextAction,
    alpha.running.checkpoint.workerName, alpha.running.checkpoint.stale], [blocked.id, "Wait for the decision", f.workerA.name, false]);
  assert.deepEqual([alpha.running.tasks, beta.running.tasks, beta.running.checkpoint], [1, 1, null]);
  assert.deepEqual(beta.items.map(entry => [entry.kind, entry.id]), [["question", `question:${asked.id}`]]);
  assert.equal(beta.items[0]!.kind === "question" && beta.items[0]!.message.questionSet?.status, "open");

  // Unblocked, the item goes; blocked again, it comes back as a new item.
  f.event(f.workerA, blocked, { type: "accept" });
  assert.equal(f.group(f.view(), "alpha").items.length, 0);
  f.event(f.workerA, blocked, { type: "block", needed: "Still need the backend" });
  const again = f.group(f.view(), "alpha").items[0]!;
  assert.notEqual(again.id, item.id);
  assert.equal(again.kind === "blocked" && again.needed, "Still need the backend");

  // Answered, the question set leaves Needs you.
  f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: ["SQLite"] }, { selected: ["PostgreSQL"] }] });
  assert.deepEqual(f.group(f.view(), "beta").items, []);
  // A cancelled task no longer runs.
  f.hive.tasks.control(f.human, running.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, running.id).revision,
    action: { type: "cancel", reason: "Not needed" } });
  assert.equal(f.group(f.view(), "beta").running.tasks, 0);

  assert.throws(() => f.hive.needsYou.view(f.brainA), status(403));
  assert.throws(() => f.hive.needsYou.setSettings(f.workerA, { disconnectedAfterMs: HOUR }), status(403));
});

test("the revision moves, and a needs-you event goes out, only when what the view lists changes", t => {
  const f = fixture(t);
  const first = f.hive.needsYou.summary();
  assert.deepEqual(f.hive.needsYou.refresh(), first, "nothing changed");
  assert.deepEqual(f.events, []);
  const task = f.assign(f.brainA, f.workerA, "Fix the build");
  f.event(f.workerA, task, { type: "accept" });
  const running = f.hive.needsYou.refresh();
  assert.notEqual(running.revision, first.revision, "a new running task changes the view");
  assert.equal(running.count, 0);
  f.event(f.workerA, task, { type: "block", needed: "Access to the CI logs" });
  const blocked = f.hive.needsYou.refresh();
  assert.equal(blocked.count, 1);
  assert.deepEqual(f.events, [running, blocked]);
  assert.match(blocked.revision, /^[0-9a-f]{8}\.\d+$/);
  // Each project's share of the count, by project id, so picking a project with something waiting opens Needs you.
  assert.deepEqual([running.projects, blocked.projects], [{}, { [f.alpha.id]: 1 }]);
  assert.equal(f.view().revision, blocked.revision, "the view carries the revision of what it shows");
  // Every set that waits counts, also beyond the ones the view lists inline.
  assert.deepEqual(f.hive.needsYou.summary(), blocked);
});

test("an open session whose agent has been disconnected past the threshold is listed, with its host", t => {
  const f = fixture(t), now = Date.now();
  f.lastSeen(f.workerA, now - 7 * HOUR);
  const unknown = f.view(now);
  assert.equal(unknown.sessionsKnown, false, "no session list from Server.app yet");
  assert.equal(f.group(unknown, "alpha").items.length, 0);

  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: f.workerA.name, createdAt: 0 }] });
  const listed = f.view(now);
  assert.equal(listed.sessionsKnown, true);
  const item = f.group(listed, "alpha").items[0]!;
  assert.equal(item.kind, "disconnected");
  if (item.kind !== "disconnected") return;
  assert.deepEqual([item.agent.id, item.session, item.since, item.id],
    [f.workerA.id, { name: "hm-alpha-forge", host: null, createdAt: 0 }, now - 7 * HOUR, `disconnected:${f.workerA.id}:${now - 7 * HOUR}`]);
  assert.deepEqual([item.tasks, item.moreTasks, item.queued], [[], 0, { atLeast: 0, exact: true }], "nothing left behind");
  assert.equal(listed.settings.disconnectedAfterMs, DEFAULT_DISCONNECTED_AFTER_MS);

  // The card names the open tasks the agent works on, newest first and at most three, and the mail queued for it.
  const objectives = ["Fix the build", "Write the docs", "Ship the importer", "Tag the release"];
  const tasks = objectives.map(objective => f.assign(f.brainA, f.workerA, objective));
  f.hive.messages.postMessage(f.brainA, { channel: f.hive.channels.openDm(f.brainA, f.workerA.name).id, body: "Status?" });
  f.lastSeen(f.workerA, now - 7 * HOUR);
  const busy = f.group(f.view(now), "alpha").items.find(entry => entry.kind === "disconnected");
  assert.ok(busy?.kind === "disconnected");
  assert.equal(busy.tasks.length, 3);
  assert.deepEqual(new Set(busy.tasks.map(task => task.objective)).size, 3);
  assert.ok(busy.tasks.every(task => objectives.includes(task.objective) && task.state === "sent" && task.as === "worker" &&
    tasks.some(entry => entry.id === task.id && entry.channelId === task.channelId)));
  assert.equal(busy.moreTasks, 1);
  assert.ok(busy.queued.atLeast >= 1, "the brain's message waits for it");
  // A disconnected brain leaves the work it delegated and reviews: the same tasks, as their assigner.
  updateRows(f.hive, "agents", { terminal_session: "hm-alpha-lead" }, { id: f.brainA.id });
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: f.workerA.name, createdAt: 0 },
    { name: "hm-alpha-lead", project: "alpha", agent: f.brainA.name, createdAt: 0 }] });
  f.lastSeen(f.brainA, now - 7 * HOUR);
  const lead = f.group(f.view(now), "alpha").items.find(entry => entry.kind === "disconnected" && entry.agent.id === f.brainA.id);
  assert.ok(lead?.kind === "disconnected", "the brain is listed with its session");
  assert.deepEqual([lead.tasks.length, lead.moreTasks, lead.tasks.every(task => task.as === "assigner")], [3, 1, true]);
  updateRows(f.hive, "agents", { terminal_session: null, last_seen_at: now, online: 1 }, { id: f.brainA.id });
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: f.workerA.name, createdAt: 0 }] });
  for (const task of tasks) f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(),
    expectedRevision: f.hive.tasks.get(f.human, task.id).revision, action: { type: "cancel", reason: "Not needed" } });

  // Under the threshold, or with the session gone, nothing is listed.
  f.lastSeen(f.workerA, now - 5 * HOUR);
  assert.equal(f.group(f.view(now), "alpha").items.length, 0);
  f.lastSeen(f.workerA, now - 7 * HOUR);
  assert.deepEqual(f.hive.needsYou.setSettings(f.human, { disconnectedAfterMs: 12 * HOUR }),
    { disconnectedAfterMs: 12 * HOUR, stalledAfterMs: DEFAULT_STALLED_AFTER_MS });
  assert.equal(f.group(f.view(now), "alpha").items.length, 0);
  assert.throws(() => f.hive.needsYou.setSettings(f.human, { disconnectedAfterMs: 5 * HOUR }), status(400));
  assert.throws(() => f.hive.needsYou.setSettings(f.human, { disconnectedAfterMs: HOUR, extra: true }), status(400));
  f.hive.needsYou.setSettings(f.human, { disconnectedAfterMs: HOUR });
  f.hive.terminalSessions.replace({ sessions: [] });
  assert.equal(f.group(f.view(now), "alpha").items.length, 0);

  // A session on a remote host carries the host's label from the catalog; one launched as a new agent (no name) is the
  // agent's when it reported it and the broker recorded its project.
  f.hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: true }] });
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", host: HOST, project: "alpha", agent: null, createdAt: 0 }] });
  const remote = f.group(f.view(now), "alpha").items[0]!;
  assert.deepEqual(remote.kind === "disconnected" && remote.session,
    { name: "hm-alpha-forge", host: { id: HOST, label: "Build Mac" }, createdAt: 0 });

  // An agent with no reported session label: the one unclaimed session launched for its project and name stands in.
  f.lastSeen(f.workerB, now - 2 * HOUR);
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-beta-worker", project: "beta", agent: f.workerB.name.toUpperCase(), createdAt: 0 }] });
  assert.deepEqual(f.group(f.view(now), "beta").items.map(entry => entry.kind === "disconnected" && entry.session.name), ["hm-beta-worker"]);
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-beta-worker", project: "beta", agent: f.workerB.name, createdAt: 0 },
    { name: "hm-beta-worker-2", project: "beta", agent: f.workerB.name, createdAt: 0 }] });
  assert.equal(f.group(f.view(now), "beta").items.length, 0, "two candidates prove nothing");
  // A removed agent's session is not listed: there is nobody to resume.
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-beta-worker", project: "beta", agent: f.workerB.name, createdAt: 0 }] });
  f.hive.identity.removeAgent(f.human, f.workerB.name);
  assert.equal(f.group(f.view(now), "beta").items.length, 0);
  assert.throws(() => f.hive.terminalSessions.replace({ sessions: [{ name: "not-a-session", project: null, agent: null, createdAt: 0 }] }), status(400));
  assert.throws(() => f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: null, agent: null }] }), status(400),
    "a session's creation time is required");
});

test("a reported label the broker contradicts claims nothing, and a name may repeat on another host", t => {
  const f = fixture(t), now = Date.now();
  f.hive.needsYou.setSettings(f.human, { disconnectedAfterMs: HOUR });
  f.hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: true }] });
  // An agent of another project reports the label of the session the broker launched for workerA (taking the label over).
  const beta = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.beta.slug, terminalSession: "hm-alpha-forge" }).agent;
  assert.equal(f.hive.identity.getAgent(f.workerA.id).terminalSession, undefined);
  f.lastSeen(beta, now - 2 * HOUR);
  f.lastSeen(f.workerA, now - 2 * HOUR);
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: f.workerA.name, createdAt: 0 }] });
  const view = f.view(now);
  assert.deepEqual(f.group(view, "beta").items, [], "a label for another project's session is refused");
  assert.deepEqual(f.group(view, "alpha").items.map(item => item.kind === "disconnected" && [item.agent.id, item.session.name]),
    [[f.workerA.id, "hm-alpha-forge"]], "the agent the broker launched it for still finds it");

  // A name the agent reported, but for a session created after the agent was last seen: a later session reusing it.
  updateRows(f.hive, "agents", { terminal_session: null }, { id: beta.id });
  updateRows(f.hive, "agents", { terminal_session: "hm-alpha-forge" }, { id: f.workerA.id });
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: null, createdAt: now - HOUR }] });
  assert.deepEqual(f.group(f.view(now), "alpha").items, [], "a session younger than the agent's last contact is not its");
  // The broker names another agent: contradicted.
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: "Somebody", createdAt: 0 }] });
  assert.deepEqual(f.group(f.view(now), "alpha").items, []);

  // The same name on this Mac and on a host is a valid report; the agent's claim is then ambiguous and claims nothing.
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: null, createdAt: 0 },
    { name: "hm-alpha-forge", host: HOST, project: "alpha", agent: null, createdAt: 0 }] });
  assert.deepEqual(f.group(f.view(now), "alpha").items, [], "two sessions of that name prove nothing");
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "beta", agent: null, createdAt: 0 },
    { name: "hm-alpha-forge", host: HOST, project: "alpha", agent: null, createdAt: 0 }] });
  assert.deepEqual(f.group(f.view(now), "alpha").items.map(item => item.kind === "disconnected" && item.session.host?.id), [HOST],
    "only the one the broker's record agrees with");
  assert.throws(() => f.hive.terminalSessions.replace({ sessions: [{ name: "hm-x", host: HOST, project: null, agent: null, createdAt: 0 },
    { name: "hm-x", host: HOST, project: null, agent: null, createdAt: 1 }] }), status(400), "a name repeats on one host never");
});

test("an agent left online by a server that slept is disconnected, never also running, and the sweep keeps its last contact", t => {
  const f = fixture(t), now = Date.now();
  updateRows(f.hive, "agents", { last_seen_at: now - 7 * HOUR, online: 1 }, { id: f.workerA.id });
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: f.workerA.name, createdAt: 0 }] });
  const before = f.view(now);
  assert.equal(f.group(before, "alpha").running.workers, 0, "silent past the threshold is not running");
  assert.deepEqual(f.group(before, "alpha").items.map(item => item.kind), ["disconnected"]);
  f.hive.identity.sweepPresence();
  const swept = f.hive.identity.getAgent(f.workerA.id);
  assert.deepEqual([swept.online, swept.lastSeenAt], [false, now - 7 * HOUR], "offline, with its real last contact");
  assert.deepEqual(f.group(f.view(now), "alpha").items.map(item => item.kind === "disconnected" && item.id),
    [`disconnected:${f.workerA.id}:${now - 7 * HOUR}`], "the same item, not a new one six hours later");
});

test("the newest checkpoint names the worker that saved it and is marked stale after a reassignment", t => {
  const f = fixture(t);
  const next = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.alpha.slug }).agent;
  const room = f.hive.channels.createChannel(f.brainA, { name: "parser", type: "private", memberNames: [f.workerA.name, next.name] });
  const task = f.hive.tasks.assign(f.brainA, { requestId: randomUUID(), worker: f.workerA.name, channel: room.id,
    contract: contract("Finish the parser") }).task as TaskSnapshot;
  f.event(f.workerA, task, { type: "accept" });
  f.event(f.workerA, task, { type: "checkpoint", checkpoint: checkpoint("Parse the header") });
  f.hive.tasks.event(f.brainA, task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "revise", reason: "Reassigned", worker: next.name, contract: contract("Handle the revised input format") } });
  const stale = f.group(f.view(), "alpha").running.checkpoint!;
  assert.deepEqual([stale.workerName, stale.objective, stale.nextAction, stale.stale, stale.task],
    [f.workerA.name, "Finish the parser", "Parse the header", true, "Handle the revised input format"],
    "the old worker's checkpoint, for its old objective, tied to the task as it is now");
  f.event(next, task, { type: "accept" });
  f.event(next, task, { type: "checkpoint", checkpoint: checkpoint("Inspect revised inputs") });
  const fresh = f.group(f.view(), "alpha").running.checkpoint!;
  assert.deepEqual([fresh.workerName, fresh.objective, fresh.nextAction, fresh.stale],
    [next.name, "Handle the revised input format", "Inspect revised inputs", false]);
});

test("a change of what the view shows moves the revision even when no item comes or goes", t => {
  const f = fixture(t), now = Date.now();
  const host = (message: string, label = "Build Mac") => f.hive.hosts.replace({ hosts: [{ id: HOST, label, online: false,
    problem: { kind: "unreachable", message, since: now - 10 * HOUR } }] });
  host("The SSH connection timed out.");
  const first = f.hive.needsYou.refresh(now);
  host("SSH refused the login: check the key login to the host.");
  const message = f.hive.needsYou.refresh(now);
  assert.notEqual(message.revision, first.revision, "a host's new message");
  host("SSH refused the login: check the key login to the host.", "Studio Mac");
  const label = f.hive.needsYou.refresh(now);
  assert.notEqual(label.revision, message.revision, "a host's new label");
  f.lastSeen(f.workerA, now - 7 * HOUR);
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: null, createdAt: 0 }] });
  const local = f.hive.needsYou.refresh(now);
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", host: HOST, project: "alpha", agent: null, createdAt: 0 }] });
  const moved = f.hive.needsYou.refresh(now);
  assert.notEqual(moved.revision, local.revision, "the session moved to a host");
  updateRows(f.hive, "projects", { name: "Alpha Prime" }, { id: f.alpha.id });
  const renamed = f.hive.needsYou.refresh(now);
  assert.notEqual(renamed.revision, moved.revision, "a project's new name");
  assert.deepEqual(f.hive.needsYou.refresh(now + 1000), renamed, "time alone changes nothing shown");
  assert.equal(f.events.at(-1)?.revision, renamed.revision, "each change was published");
});

test("an event that arrived while the snapshot was fetched outlives it, also across a server restart", () => {
  assert.deepEqual(currentNeedsYou({ count: 1, revision: "aa.3" }, { count: 2, revision: "aa.4" }), { count: 2, revision: "aa.4" });
  assert.deepEqual(currentNeedsYou({ count: 3, revision: "aa.5" }, { count: 2, revision: "aa.4" }), { count: 3, revision: "aa.5" });
  assert.deepEqual(currentNeedsYou({ count: 1, revision: "aa.9" }, { count: 0, revision: "bb.1" }), { count: 0, revision: "bb.1" });
  assert.deepEqual(currentNeedsYou(undefined, { count: 0, revision: "bb.1" }), { count: 0, revision: "bb.1" });
});

test("a host problem is listed once it has lasted the grace period, and notices name every item", t => {
  const f = fixture(t), now = Date.now();
  const host = (since: number, kind = "unreachable", message = "The network cannot reach the host.") =>
    f.hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: false, problem: { kind, message, since } }] });
  host(now - HOST_PROBLEM_GRACE_MS + 1000);
  assert.deepEqual(f.view(now).hosts, [], "a short drop raises nothing");
  host(now - HOST_PROBLEM_GRACE_MS);
  const listed = f.view(now);
  assert.equal(listed.count, 1);
  assert.deepEqual(listed.hosts, [{ kind: "host", id: `host:${HOST}:unreachable:${now - HOST_PROBLEM_GRACE_MS}`,
    since: now - HOST_PROBLEM_GRACE_MS, host: { id: HOST, label: "Build Mac" },
    problem: { kind: "unreachable", message: "The network cannot reach the host." } }]);
  assert.throws(() => f.hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: false,
    problem: { kind: "melted", message: "x", since: 1 } }] }), status(400));
  assert.throws(() => f.hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: false,
    problem: { kind: "listing", message: "line\nbreak", since: 1 } }] }), status(400));

  const task = f.assign(f.brainA, f.workerA, "Migrate the database");
  f.event(f.workerA, task, { type: "accept" });
  f.event(f.workerA, task, { type: "block", needed: "Production credentials" });
  const asked = f.hive.questions.ask(f.brainB, { questions: [question, { ...question, header: "Cache" }] });
  f.lastSeen(f.workerA, now - 7 * HOUR);
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", host: HOST, project: "alpha", agent: f.workerA.name, createdAt: 0 }] });
  host(now - 10 * HOUR, "listing", "The host's tmux sessions could not be listed.");
  const answer = f.hive.needsYou.notices(now);
  const { notices } = answer;
  assert.deepEqual(notices.map(notice => [notice.title, notice.body]), [
    ["Build Mac: its sessions cannot be listed", "The host's tmux sessions could not be listed."],
    [`${f.workerA.name} is disconnected · Alpha`, "Its session hm-alpha-forge on Build Mac is still open. Resume or stop it in Needs you."],
    [`${f.workerA.name} is blocked · Alpha`, "Production credentials"],
    [`${f.brainB.name} asks · Beta`, "Which database should the service use? (+1 more)"],
  ], "oldest first");
  assert.ok(notices.some(notice => notice.id === `question:${asked.id}`));
  assert.deepEqual([answer.active, answer.truncated, answer.sessionsKnown, answer.hostsKnown],
    [notices.map(notice => notice.id), false, true, true], "every item by id, and both catalogs known");
});

test("notices say whether Server.app's session list and host catalog are known yet", t => {
  const f = fixture(t);
  assert.deepEqual([f.hive.needsYou.notices().sessionsKnown, f.hive.needsYou.notices().hostsKnown], [false, false]);
  f.hive.terminalSessions.replace({ sessions: [] });
  f.hive.hosts.replace({ hosts: [] });
  assert.deepEqual([f.hive.needsYou.notices().sessionsKnown, f.hive.needsYou.notices().hostsKnown], [true, true]);
});

test("#533: a failing backup is listed with its reason and what to do, counted and notified, until a backup succeeds", t => {
  const f = fixture(t), now = Date.now();
  const report = (problem: object | null, lastBackupAt: number | null = null) => f.hive.backupStatus.replace({ problem, lastBackupAt });
  assert.equal(f.view(now).backup, null);
  assert.equal(f.hive.needsYou.notices(now).backupKnown, false, "Server.app has not reported yet");
  report(null, now - 30 * HOUR);
  const fine = f.hive.needsYou.notices(now);
  assert.deepEqual([f.view(now).backup, f.view(now).count, fine.backupKnown], [null, 0, true], "backups that work wait for nothing");

  // The default folder already holds other files: every run is refused, and Human is told what to do.
  const since = now - 5 * MINUTE;
  const inUse = { kind: "folder-in-use", folder: "~/.hivemind-backups", since,
    message: "/Users/example/.hivemind-backups holds other files and is not a Hivemind backups folder; choose a new or an empty folder" };
  report(inUse);
  const listed = f.view(now);
  assert.equal(listed.count, 1);
  assert.deepEqual(listed.backup, { kind: "backup", id: `backup:${since}`, since, lastBackupAt: null,
    problem: { kind: "folder-in-use", folder: "~/.hivemind-backups", message: inUse.message } });
  const notices = f.hive.needsYou.notices(now);
  assert.deepEqual(notices.notices, [{ id: `backup:${since}`, title: "No backup: ~/.hivemind-backups holds other files",
    body: "Hivemind keeps its backups only in a folder of its own. Empty ~/.hivemind-backups (move its files elsewhere), " +
      "then choose Try Backup Again in the Hivemind Server menu." }]);
  assert.deepEqual(notices.active, [`backup:${since}`]);
  // Ordered by when the backups began to fail, among the other items.
  const task = f.assign(f.brainA, f.workerA, "Migrate the database");
  f.event(f.workerA, task, { type: "accept" });
  f.event(f.workerA, task, { type: "block", needed: "Production credentials" });
  assert.deepEqual(f.hive.needsYou.notices(now).notices.map(notice => notice.id.split(":")[0]), ["backup", "blocked"]);

  // Each failed run keeps the item (one notice), but what it says moves the revision.
  const first = f.hive.needsYou.refresh(now);
  report({ ...inUse, kind: "failed", message: "ENOSPC: no space left on device, write" }, now - 30 * HOUR);
  const failed = f.view(now);
  assert.notEqual(f.hive.needsYou.refresh(now).revision, first.revision);
  assert.deepEqual([failed.backup?.id, failed.backup?.lastBackupAt], [`backup:${since}`, now - 30 * HOUR]);
  const notice = f.hive.needsYou.notices(now).notices.find(entry => entry.id === `backup:${since}`)!;
  assert.equal(notice.title, "The daily backup failed");
  assert.match(notice.body, /^ENOSPC: no space left on device, write\. Hivemind Server tries again within an hour/);
  report({ ...inUse, kind: "folder", message: "/Users/example/.hivemind-backups is a symbolic link; give the backups folder itself" });
  assert.equal(f.hive.needsYou.notices(now).notices.find(entry => entry.id === `backup:${since}`)!.title,
    "No backup: ~/.hivemind-backups cannot hold backups");

  // A backup succeeds: the item leaves, and the next failure is a new one.
  report(null, now);
  assert.deepEqual([f.view(now).backup, f.view(now).count], [null, 1]);
  assert.equal(f.hive.needsYou.notices(now).active.some(id => id.startsWith("backup:")), false);
  report({ ...inUse, since: now + MINUTE }, now);
  assert.equal(f.view(now + 2 * MINUTE).backup?.id, `backup:${now + MINUTE}`);

  // Refused whole: an unknown kind, a reason on two lines, a missing or unknown key, a folder too long.
  for (const bad of [{ problem: { ...inUse, kind: "melted" }, lastBackupAt: null }, { problem: { ...inUse, message: "line\nbreak" }, lastBackupAt: null },
    { problem: { ...inUse, message: "  " }, lastBackupAt: null }, { problem: null }, { problem: null, lastBackupAt: null, extra: 1 },
    { problem: { ...inUse, folder: "~/".padEnd(513, "x") }, lastBackupAt: null }, { problem: { ...inUse, since: -1 }, lastBackupAt: null }])
    assert.throws(() => f.hive.backupStatus.replace(bad), status(400), JSON.stringify(bad).slice(0, 80));
  assert.equal(f.view(now + 2 * MINUTE).backup?.id, `backup:${now + MINUTE}`, "a refused report changes nothing");
});

test("notice text is one line of visible text, cut on whole characters", () => {
  assert.equal(noticeText("  Need\nthe\u0007 key\u200b now\u2028please ", 100), "Need the key now please");
  assert.equal(noticeText("abcdef", 4), "abc…");
  const cut = noticeText("😀".repeat(10), 5);
  assert.equal(cut, "😀😀😀😀…", "a surrogate pair is never split");
  assert.equal(noticeText(`ok \ud800 end`, 20), "ok end", "a lone surrogate is dropped");
});

test("notices are bounded, oldest dropped first, cover every open question set, and the open tasks are read with the task index", t => {
  const f = fixture(t);
  const brain = f.brainB;
  const agents = Array.from({ length: 6 }, () => f.hive.identity.join({ role: "worker", seniority: "mid", project: f.beta.slug }).agent);
  const room = f.hive.channels.createChannel(brain, { name: "work", type: "private", memberNames: agents.map(agent => agent.name) });
  for (const [index, agent] of agents.entries())
    for (let i = 0; i < 20; i++)
      f.hive.questions.ask(agent, { channel: room.id, requestId: `r-${index}-${i}`, questions: [{ ...question, question: `Q${index}-${i}?` }] });
  const view = f.view();
  assert.equal(view.count, 120);
  assert.equal(f.group(view, "beta").items.length, NEEDS_YOU_QUESTION_LIMIT, "the oldest of the project inline");
  assert.equal(f.group(view, "beta").moreQuestions, 120 - NEEDS_YOU_QUESTION_LIMIT);
  assert.equal(f.group(view, "beta").moreAuthorizations, 0);
  // An authorization request among the unlisted sets is counted by its kind, so the view can offer its chip.
  const unlisted = f.hive.questions.open(f.human, { projectId: f.beta.id, afterSeq: 0, limit: 100 }).items.at(-1)!.message;
  updateRows(f.hive, "question_sets", { authorization: JSON.stringify({ action: "merge_pull_request", request: "Merge #12" }) },
    { message_id: unlisted.id });
  assert.deepEqual([f.group(f.view(), "beta").moreQuestions, f.group(f.view(), "beta").moreAuthorizations],
    [120 - NEEDS_YOU_QUESTION_LIMIT, 1]);
  const before = f.hive.needsYou.notices();
  assert.equal(before.notices.length, NEEDS_YOU_NOTICE_LIMIT);
  assert.equal(before.active.length, 120, "every open set by id");
  // The 121st set is notified with its text and listed among the active ones, though the view lists it nowhere inline.
  const late = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.beta.slug }).agent;
  f.hive.channels.invite(brain, room.id, [late.name]);
  const latest = f.hive.questions.ask(late, { channel: room.id, requestId: "r-late", questions: [{ ...question, question: "Late?" }] });
  const after = f.hive.needsYou.notices();
  assert.notEqual(after.revision, before.revision);
  assert.equal(after.notices.at(-1)?.id, `question:${latest.id}`);
  assert.match(after.notices.at(-1)!.body, /Late\?/);
  assert.ok(after.active.includes(before.active[0]!), "the oldest set, cut from the notices' text, is still active");
  assert.equal(after.truncated, false);
  // Answered beyond the inline limit while another arrives: the count stays, the revision moves.
  const quiet = f.hive.needsYou.refresh();
  f.hive.questions.answer(f.human, latest.id, { answers: [{ selected: ["SQLite"] }] });
  f.hive.questions.ask(late, { channel: room.id, requestId: "r-later", questions: [question] });
  const swapped = f.hive.needsYou.refresh();
  assert.equal(swapped.count, quiet.count);
  assert.notEqual(swapped.revision, quiet.revision);
  // By task: through its events, or the partial index of block events (migration 61).
  assert.match(queryPlan(f.hive, `SELECT 1 FROM task_events e WHERE e.task_id = ? AND json_extract(e.envelope,'$.action.type')='block'
    ORDER BY e.rowid DESC LIMIT 1`, ["x"]), /task_event_task|idx_task_events_block \(task_id=\?\)/);
});

test("HTTP: Human reads Needs you and sets the threshold; the snapshot carries the count; agents are refused", async t => {
  const f = fixture(t), app = createApp(f.hive);
  const request = async (method: string, url: string, body?: unknown, token?: string) => {
    const response = await app.request(url, { method, headers: { "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const task = f.assign(f.brainA, f.workerA, "Review the PR");
  f.event(f.workerA, task, { type: "accept" });
  f.event(f.workerA, task, { type: "block", needed: "Merge rights" });
  const got = await request("GET", "/api/ui/needs-you");
  assert.equal(got.status, 200);
  assert.equal((got.data as NeedsYouView).count, 1);
  // For one release after #474 each project also says no task is paused: a page opened before the upgrade adds it up to
  // decide whether a project shows (src/server/open-pages.ts).
  const shown = (got.data as NeedsYouView).projects.map(group => group.running as NeedsYouView["projects"][number]["running"] & { paused: number });
  assert.ok(shown.length > 0 && shown.every(running => running.paused === 0));
  assert.ok(shown.some(running => running.tasks + running.paused + running.workers > 0), "the busy project is still shown");
  assert.equal(Object.hasOwn(f.hive.needsYou.view(f.hive.identity.getAgent("human")).projects[0]!.running, "paused"), false);
  const snapshot = await request("GET", "/api/ui/snapshot");
  assert.deepEqual(snapshot.data.needsYou, { count: 1, revision: got.data.revision, projects: { [f.alpha.id]: 1 }, finishedThreads: [] });
  const set = await request("PUT", "/api/ui/needs-you/settings", { disconnectedAfterMs: 24 * HOUR });
  assert.deepEqual([set.status, set.data.settings], [200, { disconnectedAfterMs: 24 * HOUR, stalledAfterMs: DEFAULT_STALLED_AFTER_MS }]);
  const stalled = await request("PUT", "/api/ui/needs-you/settings", { stalledAfterMs: 30 * MINUTE });
  assert.deepEqual([stalled.status, stalled.data.settings], [200, { disconnectedAfterMs: 24 * HOUR, stalledAfterMs: 30 * MINUTE }],
    "one threshold leaves the other as it was");
  assert.deepEqual((await request("GET", "/api/ui/needs-you")).data.settings, { disconnectedAfterMs: 24 * HOUR, stalledAfterMs: 30 * MINUTE });
  assert.equal((await request("PUT", "/api/ui/needs-you/settings", { disconnectedAfterMs: "6h" })).status, 400);
  assert.equal((await request("PUT", "/api/ui/needs-you/settings", { stalledAfterMs: 3 * MINUTE })).status, 400, "only the listed choices");
  assert.equal((await request("PUT", "/api/ui/needs-you/settings", {})).status, 400, "a threshold to set");
  const joined = f.hive.identity.join({ role: "brain", project: f.alpha.slug });
  assert.equal((await request("GET", "/api/ui/needs-you", undefined, joined.token)).status, 403);
  assert.equal((await request("GET", "/api/agent/needs-you", undefined, joined.token)).status, 404);
});

test("launcher channel: Server.app reports its sessions and long-polls the notices", async t => {
  const f = fixture(t), app = createApp(f.hive, { instanceSecret: SECRET });
  let counter = 0;
  const signed = async (method: string, target: string, body?: unknown) => {
    const raw = body === undefined ? "" : JSON.stringify(body), at = String(Math.floor(Date.now() / 1000));
    const nonce = (counter++).toString(16).padStart(64, "0");
    return app.request(target, { method, headers: { "content-type": "application/json", "x-hivemind-timestamp": at,
      "x-hivemind-nonce": nonce, "x-hivemind-signature": launcherSignature(SECRET, method, target, at, nonce, Buffer.from(raw)) },
    ...(body === undefined ? {} : { body: raw }) });
  };
  assert.equal((await app.request("/api/launcher/sessions", { method: "PUT", body: "{}" })).status, 401);
  assert.equal((await createApp(f.hive).request("/api/launcher/needs-you", {})).status, 404, "no secret, no channel");
  f.lastSeen(f.workerA, Date.now() - 7 * HOUR);
  assert.equal((await signed("PUT", "/api/launcher/sessions", { sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: null, createdAt: 0 }] })).status, 200);
  assert.equal(f.hive.terminalSessions.known, true);
  assert.equal((await signed("PUT", "/api/launcher/sessions", { sessions: [{ name: "hm-x", project: null, agent: null, createdAt: 0, extra: 1 }] })).status, 400);

  const first = await signed("GET", "/api/launcher/needs-you");
  const body = await first.json() as { revision: string; notices: { id: string }[] };
  assert.deepEqual(body.notices.map(notice => notice.id), [`disconnected:${f.workerA.id}:${f.hive.identity.getAgent(f.workerA.id).lastSeenAt}`]);
  // With the current revision the answer waits until the view changes.
  const waiting = signed("GET", `/api/launcher/needs-you?after=${body.revision}&timeoutMs=5000`);
  await new Promise(resolve => setTimeout(resolve, 20));
  const task = f.assign(f.brainA, f.workerA, "Deploy");
  f.event(f.workerA, task, { type: "accept" });
  f.event(f.workerA, task, { type: "block", needed: "A deploy key" });
  f.hive.needsYou.refresh();
  const changed = await (await waiting).json() as { revision: string; notices: { id: string }[] };
  assert.notEqual(changed.revision, body.revision);
  assert.equal(changed.notices.length, 2);
  const idle = await (await signed("GET", `/api/launcher/needs-you?after=${changed.revision}&timeoutMs=0`)).json() as { revision: string };
  assert.equal(idle.revision, changed.revision);
  assert.equal((await signed("GET", "/api/launcher/needs-you?after=bad%20rev")).status, 400);
  assert.equal((await signed("GET", "/api/launcher/needs-you?timeoutMs=31000")).status, 400);

  // #533: the backups failing, which the long poll learns at once, and their success.
  assert.equal((await app.request("/api/launcher/backup", { method: "PUT", body: "{}" })).status, 401);
  const before = await (await signed("GET", "/api/launcher/needs-you?timeoutMs=0")).json() as { revision: string; backupKnown: boolean };
  assert.equal(before.backupKnown, false);
  const told = signed("GET", `/api/launcher/needs-you?after=${before.revision}&timeoutMs=5000`);
  await new Promise(resolve => setTimeout(resolve, 20));
  const since = Date.now() - MINUTE;
  assert.equal((await signed("PUT", "/api/launcher/backup", { problem: { kind: "folder-in-use", folder: "~/.hivemind-backups",
    message: "~/.hivemind-backups holds other files and is not a Hivemind backups folder", since }, lastBackupAt: null })).status, 200);
  const failing = await (await told).json() as { notices: { id: string }[]; active: string[]; backupKnown: boolean };
  assert.equal(failing.backupKnown, true);
  assert.ok(failing.active.includes(`backup:${since}`));
  assert.equal((await signed("PUT", "/api/launcher/backup", { problem: { kind: "folder-in-use", folder: "~/x", message: "x", since: "now" },
    lastBackupAt: null })).status, 400);
  assert.equal((await signed("PUT", "/api/launcher/backup", { problem: null, lastBackupAt: Date.now() })).status, 200);
  const fixed = await (await signed("GET", "/api/launcher/needs-you?timeoutMs=0")).json() as { active: string[] };
  assert.equal(fixed.active.some(id => id.startsWith("backup:")), false, "a backup that succeeded leaves");
});

/**
 * A job brainA opens in Alpha, with tasks for workerA attached to it; `origin` opens it for a Human request in their DM.
 * `finish` gets a task accepted with a result, `cancel` has Human cancel one.
 */
function jobOf(f: ReturnType<typeof fixture>, title: string, objectives: string[], origin = true) {
  const dm = f.hive.channels.openDm(f.human, f.brainA.name);
  const request = origin ? f.hive.messages.postMessage(f.human, { channel: dm.id, body: `Please: ${title}` }) : null;
  const job = f.hive.jobs.resolve(f.brainA, { title, ...(request ? { originMessageId: request.id } : {}) }, randomUUID());
  const tasks = objectives.map(objective => {
    const task = f.assign(f.brainA, f.workerA, objective);
    f.hive.jobs.attach(f.brainA, task.id, job.id);
    return task;
  });
  const finish = (task: TaskSnapshot, summary: string) => {
    f.event(f.workerA, task, { type: "accept" });
    f.event(f.workerA, task, { type: "result", result: { summary, artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
    f.event(f.brainA, task, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] });
  };
  const cancel = (task: TaskSnapshot) => f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(),
    expectedRevision: f.hive.tasks.get(f.human, task.id).revision, action: { type: "cancel", reason: "No longer needed" } });
  const current = () => f.hive.jobs.get(f.human, job.id);
  return { dm, request, job, tasks, finish, cancel, current };
}

test("a finished job is listed apart and not counted until Human sees it; a late write keeps it, a new finish is a new item", t => {
  const f = fixture(t);
  const { dm, request, job, tasks: [built, dropped], finish, cancel, current } = jobOf(f, "Ship the settings page",
    ["Build the form", "Write the help page"]);
  finish(built!, "The form saves and validates");
  assert.deepEqual(f.view().finished, [], "a task still runs: the job is not finished");
  cancel(dropped!);
  const done = current();
  assert.equal(done.state, "done");
  const result = f.view();
  assert.equal(result.count, 0, "a finished job waits for nothing");
  assert.deepEqual(result.finished, [{ kind: "done", id: `done:${job.id}:${done.revision}`, since: result.finished[0]!.since,
    project: { id: f.alpha.id, slug: "alpha", name: "Alpha" },
    job: { id: job.id, title: "Ship the settings page", state: "done", revision: done.revision, finishedRevision: done.revision },
    brain: { id: f.brainA.id, name: f.brainA.name },
    accepted: [{ id: built!.id, channelId: built!.channelId, objective: "Build the form", summary: "The form saves and validates" }],
    cancelled: 1, total: 2, thread: { channelId: dm.id, threadId: request!.id } }]);
  assert.ok(Math.abs(result.finished[0]!.since - done.updatedAt) < 1000, "since it finished");
  assert.deepEqual(f.group(result, "alpha").items, [], "not among what waits in its project");
  const notices = f.hive.needsYou.notices();
  const notice = notices.notices.find(entry => entry.id === result.finished[0]!.id);
  assert.deepEqual(notice && [notice.title, notice.body],
    ["Job Ship the settings page finished · Alpha", "1 of 2 tasks accepted: Build the form. 1 cancelled."]);
  assert.ok(notices.active.includes(result.finished[0]!.id));
  assert.deepEqual(f.hive.needsYou.refresh().finishedThreads,
    [{ jobId: job.id, finishedRevision: done.revision, channelId: dm.id, threadId: request!.id }],
    "the summary names its thread, for the app to mark the finish seen when it shows it");

  // A late launch outcome on its cancelled task moves the job's revision, not its finish: the same item, notified once.
  f.hive.tasks.launchOutcome(dropped!.id, "late-launch", f.workerA.id, "launched");
  const late = f.view().finished;
  assert.equal(current().revision, done.revision + 1);
  assert.deepEqual(late.map(item => [item.id, item.job.revision, item.job.finishedRevision]),
    [[`done:${job.id}:${done.revision}`, done.revision + 1, done.revision]], "Close job is fenced by the current revision");

  // Seen (its thread opened from Needs you), it leaves; the job itself does not change.
  assert.throws(() => f.hive.jobs.seen(f.human, job.id, done.revision + 1), status(409), "not this finish");
  assert.throws(() => f.hive.jobs.seen(f.brainA, job.id, done.revision), status(403));
  const before = f.hive.needsYou.refresh();
  f.hive.jobs.seen(f.human, job.id, done.revision);
  assert.deepEqual(f.view().finished, []);
  assert.notEqual(f.hive.needsYou.refresh().revision, before.revision, "the view changed");
  assert.equal(current().revision, done.revision + 1, "seeing a job is not a change of the job");
  f.hive.jobs.seen(f.human, job.id, done.revision);

  // Revised, the job runs again; finished again, it is a new item.
  f.event(f.brainA, f.hive.tasks.get(f.human, dropped!.id), { type: "revise", reason: "Needed after all", worker: f.workerA.name,
    contract: contract("Write the help page") });
  assert.equal(current().state, "active");
  assert.throws(() => f.hive.jobs.seen(f.human, job.id, done.revision), status(409), "no finish to see while it runs");
  finish(f.hive.tasks.get(f.human, dropped!.id), "The help page is up");
  const again = f.view().finished;
  assert.equal(again.length, 1);
  assert.notEqual(again[0]!.id, result.finished[0]!.id);
  assert.deepEqual([again[0]!.accepted.map(task => task.objective), again[0]!.cancelled], [["Build the form", "Write the help page"], 0]);
  assert.equal(doneOutcome(again[0]!), "2 of 2 tasks accepted: Build the form; Write the help page.");

  // Closing a job went in #475.
  assert.match(queryPlan(f.hive, `SELECT j.id FROM jobs j WHERE j.finished_revision IS NOT NULL
    AND j.seen_revision IS NOT j.finished_revision AND j.state IN ('done','cancelled') ORDER BY j.finished_at, j.id`), /idx_jobs_finished/);
});

test("a cancelled job says none of its tasks was accepted, and without a Human request opens its last task's thread", t => {
  const f = fixture(t);
  const { job, tasks: [only], cancel } = jobOf(f, "Try the new parser", ["Prototype the parser"], false);
  cancel(only!);
  const [item] = f.view().finished;
  assert.deepEqual(item && [item.job.id, item.job.state, item.accepted, item.cancelled, item.total, item.thread],
    [job.id, "cancelled", [], 1, 1, { channelId: only!.channelId, threadId: only!.id }]);
  assert.equal(f.hive.needsYou.notices().notices.find(notice => notice.id === item!.id)?.body, "Cancelled: its task was not accepted.");
  assert.equal(doneOutcome({ accepted: [], cancelled: 3, total: 3 }), "Cancelled: none of its 3 tasks was accepted.");
  // A job with no task yet is never listed (closing a job went in #475).
  const empty = jobOf(f, "Nothing yet", []);
  assert.equal(empty.current().state, "active");
  assert.deepEqual(f.view().finished.map(entry => entry.job.id), [job.id]);
});

test("HTTP: Human marks a finished job seen; the body is checked and agents are refused", async t => {
  const f = fixture(t), app = createApp(f.hive);
  const post = async (url: string, body: unknown, token?: string) => (await app.request(url, { method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })).status;
  const { job, tasks: [only], finish, current } = jobOf(f, "Tag the release", ["Tag it"]);
  finish(only!, "Tagged");
  const finishedRevision = current().revision;
  const brain = f.hive.identity.join({ role: "brain", project: f.alpha.slug });
  assert.equal(await post(`/api/ui/jobs/${job.id}/seen`, { finishedRevision }, brain.token), 403);
  assert.equal(await post(`/api/ui/jobs/${job.id}/seen`, {}), 400);
  assert.equal(await post(`/api/ui/jobs/${job.id}/seen`, { finishedRevision: "1" }), 400);
  assert.equal(await post(`/api/ui/jobs/${randomUUID()}/seen`, { finishedRevision }), 404);
  assert.equal(await post(`/api/ui/jobs/${job.id}/seen`, { finishedRevision: finishedRevision + 1 }), 409);
  assert.equal(f.view().finished.length, 1);
  assert.equal(await post(`/api/ui/jobs/${job.id}/seen`, { finishedRevision }), 200);
  assert.deepEqual(f.view().finished, []);
});

test("finished jobs have their own bound among the notices: a backlog of them never pushes out an item that waits", t => {
  const f = fixture(t), now = Date.now();
  // Forge left 7 hours ago, over the 6-hour threshold now; since then, more jobs finished than one answer carries.
  f.lastSeen(f.workerA, now - 7 * HOUR);
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: f.workerA.name, createdAt: 0 }] });
  const backlog = NEEDS_YOU_NOTICE_LIMIT + 20;
  insertRows(f.hive, "jobs", Array.from({ length: backlog }, (_, i) => {
    const at = now - 6 * HOUR + i * 60_000;
    return { id: `job-${String(i).padStart(3, "0")}`, project_id: f.alpha.id, brain_id: f.brainA.id, title: `Job ${i}`, state: "done",
      revision: 2, created_at: at, updated_at: at, finished_revision: 2, finished_at: at };
  }));
  const view = f.view(now);
  assert.equal(view.finished.length, backlog);
  const disconnected = `disconnected:${f.workerA.id}:${now - 7 * HOUR}`;
  assert.deepEqual(f.group(view, "alpha").items.map(item => item.id), [disconnected]);
  const answer = f.hive.needsYou.notices(now);
  const finished = answer.notices.filter(notice => notice.id.startsWith("done:"));
  assert.equal(finished.length, NEEDS_YOU_NOTICE_LIMIT, "the newest finished jobs, up to their own bound");
  assert.equal(finished[0]!.id, `done:job-${String(backlog - NEEDS_YOU_NOTICE_LIMIT).padStart(3, "0")}:2`);
  assert.equal(answer.notices[0]?.id, disconnected, "older than every finished job, and still carried with its text");
  assert.match(answer.notices[0]!.title, /is disconnected · Alpha$/);
  assert.equal(answer.notices.length, NEEDS_YOU_NOTICE_LIMIT + 1);
  assert.deepEqual([answer.active.length, answer.active.includes(disconnected), answer.truncated], [backlog + 1, true, false]);
});

test("the running server recomputes after task events and forwards needs-you to the web UI", async t => {
  const f = fixture(t);
  const started = startServer({ port: 0, hive: f.hive, shutdownGraceMs: 1_000 });
  await started.ready;
  t.after(() => started.shutdown());
  const before = f.hive.needsYou.summary();
  const task = f.assign(f.brainA, f.workerA, "Profile the query");
  f.event(f.workerA, task, { type: "accept" });
  f.event(f.workerA, task, { type: "block", needed: "A production trace" });
  for (let i = 0; i < 100 && f.hive.needsYou.summary().count === before.count; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.hive.needsYou.summary().count, 1);
  assert.equal(f.events.at(-1)?.count, 1);

  // Seeing a finished job is a job event alone, and it is recomputed after it too.
  const { job, tasks: [only], finish, current } = jobOf(f, "Rotate the keys", ["Rotate them"]);
  finish(only!, "Rotated");
  const listed = () => f.hive.needsYou.view(f.human).finished.length;
  // Past the recomputation the task events asked for, so only the job event can ask for the next one.
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(listed(), 1);
  const shown = f.hive.needsYou.summary().revision;
  f.hive.jobs.seen(f.human, job.id, current().revision);
  for (let i = 0; i < 100 && f.hive.needsYou.summary().revision === shown; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.notEqual(f.events.at(-1)?.revision, shown, "a needs-you event went out");
  assert.equal(listed(), 0);
});

test("a snapshot taken before the coalesced refresh has the current Needs you count, as its read state does", async t => {
  const f = fixture(t);
  const started = startServer({ port: 0, hive: f.hive, shutdownGraceMs: 1_000 });
  await started.ready;
  t.after(() => started.shutdown());
  const app = createApp(f.hive);
  const snapshot = async () => await (await app.request("/api/ui/snapshot")).json() as
    { needsYou: { count: number }; questionUnread: Record<string, number> };
  assert.equal((await snapshot()).needsYou.count, 0, "the summary is computed and cached");
  // A question set arrives and a window opens at once, before the server's coalesced recomputation.
  f.hive.questions.ask(f.brainA, { questions: [question] });
  const opened = await snapshot();
  assert.equal(opened.questionUnread.alpha, 1);
  assert.equal(opened.needsYou.count, 1, "Needs you counts the set the read state already has");
  assert.equal(f.events.at(-1)?.count, 1, "and the change is published once");
  const published = f.events.length;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(f.events.length, published, "the coalesced refresh finds nothing new");
});

/**
 * workerA online, with its mail queued and no wait in flight: a DM from Human that it never reads. `stalledAt` is when
 * the activity projection first saw it stalled (the sweep after ACTIVITY_STALL_MS), its heartbeat going on meanwhile.
 */
function stalledWorker(t: TestContext) {
  // One clock for the hive and the test, so mail queued "now" and the sweeps after it agree on the time.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture(t);
  const dm = f.hive.channels.openDm(f.human, f.workerA.name);
  const mail = (body: string) => f.hive.messages.postMessage(f.human, { channel: dm.id, body });
  /** At `at`: the agents' MCP heartbeats, which keep them online, then the server's sweep. */
  const sweep = (at: number) => {
    t.mock.timers.setTime(at);
    for (const agent of [f.brainA, f.workerA, f.brainB, f.workerB]) updateRows(f.hive, "agents", { last_seen_at: at }, { id: agent.id });
    f.hive.activity.sweep(at);
  };
  const stalled = (at: number) => {
    sweep(at);
    return f.view(at).projects.flatMap(group => group.items).filter((item): item is NeedsYouStalled => item.kind === "stalled");
  };
  mail("Where are you with the migration?");
  const stalledAt = Date.now() + ACTIVITY_STALL_MS;
  sweep(stalledAt);
  assert.equal(f.hive.activity.forAgent(f.hive.identity.getAgent(f.workerA.id), undefined, stalledAt).state, "stalled");
  return { ...f, dm, mail, sweep, stalled, stalledAt };
}

test("an agent not listening past the threshold is listed with its queued mail, its session and since when", t => {
  const f = stalledWorker(t), at = f.stalledAt;
  assert.deepEqual(f.stalled(at + DEFAULT_STALLED_AFTER_MS - 1), [], "under the threshold");
  const [item, ...more] = f.stalled(at + DEFAULT_STALLED_AFTER_MS);
  assert.deepEqual(more, []);
  assert.deepEqual([item!.id, item!.since, item!.queued, item!.agent.id, item!.session],
    [`stalled:${f.workerA.id}:${at}`, at, 1, f.workerA.id, null], "no session is known before Server.app reports them");
  const view = f.view(at + DEFAULT_STALLED_AFTER_MS);
  assert.equal(view.count, 1);
  assert.equal(f.group(view, "alpha").running.workers, 1, "still online, so still counted as running");
  assert.equal(view.settings.stalledAfterMs, DEFAULT_STALLED_AFTER_MS);

  // Its session, matched as a disconnected agent's is, once Server.app reported the broker's list; on a host with its label.
  f.hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: true }] });
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", host: HOST, project: "alpha", agent: f.workerA.name, createdAt: 5 }] });
  const [named] = f.stalled(at + DEFAULT_STALLED_AFTER_MS + 1);
  assert.deepEqual(named!.session, { name: "hm-alpha-forge", host: { id: HOST, label: "Build Mac" }, createdAt: 5 });
  assert.equal(named!.id, item!.id, "the same stall is the same item");
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: "Somebody", createdAt: 5 }] });
  assert.equal(f.stalled(at + DEFAULT_STALLED_AFTER_MS + 2)[0]!.session, null, "a session the broker records for another agent is not its");

  // More mail raises the count of the same item, and that alone moves the revision (no heartbeat meanwhile).
  const quiet = at + DEFAULT_STALLED_AFTER_MS + 2;
  const before = f.hive.needsYou.refresh(quiet);
  assert.equal(f.hive.needsYou.refresh(quiet).revision, before.revision, "nothing changed yet");
  f.mail("And the rollback plan?");
  const [more2] = f.view(quiet).projects.flatMap(group => group.items).filter(entry => entry.kind === "stalled");
  assert.deepEqual(more2 && [more2.id, more2.kind === "stalled" && more2.queued], [item!.id, 2]);
  assert.notEqual(f.hive.needsYou.refresh(quiet).revision, before.revision, "the count is part of what the view shows");

  // The notice says who and how much waits, in fixed words.
  f.sweep(at + DEFAULT_STALLED_AFTER_MS + 3);
  const notice = f.hive.needsYou.notices(at + DEFAULT_STALLED_AFTER_MS + 3).notices.find(entry => entry.id === item!.id);
  assert.deepEqual(notice && [notice.title, notice.body], [`${f.workerA.name} is not listening · Alpha`,
    "2 messages wait for it, and it is not waiting for mail. Wake it up or resume it in Needs you."]);

  // A shorter threshold lists it sooner; only the listed choices, and the other threshold stays.
  assert.deepEqual(f.hive.needsYou.setSettings(f.human, { stalledAfterMs: 2 * MINUTE }),
    { disconnectedAfterMs: DEFAULT_DISCONNECTED_AFTER_MS, stalledAfterMs: 2 * MINUTE });
  assert.equal(f.stalled(at + 2 * MINUTE).length, 1);
  assert.equal(f.stalled(at + 2 * MINUTE - 1).length, 0);
  assert.throws(() => f.hive.needsYou.setSettings(f.human, { stalledAfterMs: 3 * MINUTE }), status(400));
  assert.throws(() => f.hive.needsYou.setSettings(f.human, { stalledAfterMs: 2 * HOUR }), status(400));
  assert.throws(() => f.hive.needsYou.setSettings(f.human, {}), status(400));
  assert.throws(() => f.hive.needsYou.setSettings(f.workerA, { stalledAfterMs: 2 * MINUTE }), status(403));
});

test("#463: an agent whose turn ended is listed a minute after its mail, without waiting for the threshold", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture(t);
  const sweep = (at: number) => {
    t.mock.timers.setTime(at);
    for (const agent of [f.brainA, f.workerA, f.brainB, f.workerB]) updateRows(f.hive, "agents", { last_seen_at: at }, { id: agent.id });
    f.hive.activity.sweep(at);
  };
  const stalled = (at: number) => {
    sweep(at);
    return f.view(at).projects.flatMap(group => group.items).filter((item): item is NeedsYouStalled => item.kind === "stalled");
  };
  f.hive.needsYou.setSettings(f.human, { stalledAfterMs: 60 * MINUTE });
  // Its CLI reported a finished turn (Codex's notify, or Claude's Stop hook letting the turn end), then mail came.
  const start = Date.now();
  f.hive.activity.turnEnded(f.workerA.id, start);
  f.hive.messages.postMessage(f.human, { channel: f.hive.channels.openDm(f.human, f.workerA.name).id, body: "Are you there?" });
  assert.deepEqual(stalled(start + ACTIVITY_TURN_END_STALL_MS - 1), []);
  const at = start + ACTIVITY_TURN_END_STALL_MS;
  const [item, ...more] = stalled(at);
  assert.deepEqual(more, []);
  assert.deepEqual([item?.id, item?.since, item?.queued], [`stalled:${f.workerA.id}:${at}`, at, 1], "listed at once, threshold or not");
  assert.ok(f.hive.needsYou.notices(at).active.includes(item!.id), "and notified");
  // Waiting again takes it out, and with it the turn: a later stall waits for the threshold again.
  const token = f.hive.activity.waitStarted(f.workerA.id, "session-1", at + 1);
  assert.deepEqual(stalled(at + 2), []);
  f.hive.activity.waitEnded(f.workerA.id, token, "aborted", at + 3);
  assert.deepEqual(stalled(at + 3 + ACTIVITY_STALL_MS), [], "stalled again, but not for the threshold yet");
  assert.equal(stalled(at + 3 + ACTIVITY_STALL_MS + 60 * MINUTE).length, 1);
});

test("#463: a finished turn's stall read before any sweep is one item, one notice and one session across views and notices", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture(t);
  /** The agents' MCP heartbeats, which keep them online through `until` (an agent's card shows when it was last seen). */
  const heartbeat = (until: number) => {
    for (const agent of [f.brainA, f.workerA, f.brainB, f.workerB]) updateRows(f.hive, "agents", { last_seen_at: until }, { id: agent.id });
  };
  f.hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: true }] });
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", host: HOST, project: "alpha", agent: f.workerA.name, createdAt: 5 }] });
  f.hive.needsYou.setSettings(f.human, { stalledAfterMs: 60 * MINUTE });
  const start = Date.now();
  f.hive.activity.turnEnded(f.workerA.id, start);
  f.hive.messages.postMessage(f.human, { channel: f.hive.channels.openDm(f.human, f.workerA.name).id, body: "Are you there?" });
  // The launcher's long poll and Hivemind.app read Needs you between the activity sweeps: each read is the same stall.
  const at = start + ACTIVITY_TURN_END_STALL_MS;
  const id = `stalled:${f.workerA.id}:${at}`;
  const revisions = new Set<string>();
  heartbeat(at + 3_000);
  for (const time of [at, at + 1, at + 1_000, at + 2_000]) {
    t.mock.timers.setTime(time);
    const items = f.view(time).projects.flatMap(group => group.items).filter((item): item is NeedsYouStalled => item.kind === "stalled");
    assert.deepEqual(items.map(item => [item.id, item.since, item.session?.name]), [[id, at, "hm-alpha-forge"]], `at +${time - at}`);
    const notices = f.hive.needsYou.notices(time);
    assert.deepEqual(notices.active.filter(notice => notice.startsWith("stalled:")), [id]);
    revisions.add(notices.revision);
  }
  assert.equal(revisions.size, 1, "nothing changed, so neither did the revision");
  // The sweep then records the same start.
  t.mock.timers.setTime(at + 3_000);
  f.hive.activity.sweep(at + 3_000);
  assert.equal(f.hive.activity.forAgent(f.hive.identity.getAgent(f.workerA.id), undefined, at + 3_000).since, at);
  assert.deepEqual(f.hive.needsYou.notices(at + 3_000).active.filter(notice => notice.startsWith("stalled:")), [id]);
});

test("#463: an agent the fallback stalled whose turn then ends is listed a minute after that turn, not at once", t => {
  const f = stalledWorker(t);
  f.hive.needsYou.setSettings(f.human, { stalledAfterMs: 60 * MINUTE });
  const ended = f.stalledAt + MINUTE;
  assert.deepEqual(f.stalled(ended), []);
  f.hive.activity.turnEnded(f.workerA.id, ended);
  assert.deepEqual(f.stalled(ended), [], "the turn ended just now");
  assert.deepEqual(f.stalled(ended + ACTIVITY_TURN_END_STALL_MS - 1), []);
  assert.deepEqual(f.stalled(ended + ACTIVITY_TURN_END_STALL_MS).map(item => item.id), [`stalled:${f.workerA.id}:${f.stalledAt}`],
    "the stall the sweep saw, listed once the turn's minute has passed");
});

test("a stalled agent leaves Needs you when it listens again, and a new stall is a new item", t => {
  const f = stalledWorker(t);
  f.hive.needsYou.setSettings(f.human, { stalledAfterMs: 2 * MINUTE });
  const first = f.stalledAt + 2 * MINUTE;
  const [item] = f.stalled(first);
  assert.ok(item);
  // A wait in flight: listening again, however much mail is queued.
  const events = f.events.length;
  const token = f.hive.activity.waitStarted(f.workerA.id, "session-1", first + 1);
  assert.deepEqual(f.stalled(first + 2), []);
  assert.ok(f.events.length > events, "its leaving is a change Server.app hears of");
  // The wait is interrupted (as a client's restart does) and the mail waits again: a new stall, a new item to notify.
  f.hive.activity.waitEnded(f.workerA.id, token, "aborted", first + 3);
  const again = first + 3 + ACTIVITY_STALL_MS;
  f.sweep(again);
  const [next] = f.stalled(again + 2 * MINUTE);
  assert.deepEqual([next?.since, next?.id], [again, `stalled:${f.workerA.id}:${again}`]);
  assert.notEqual(next!.id, item!.id);
  const ids = f.hive.needsYou.notices(again + 2 * MINUTE).active;
  assert.ok(ids.includes(next!.id) && !ids.includes(item!.id));
});

test("a stalled agent leaves Needs you when its mail is read, it goes offline, or it is archived or removed", async t => {
  const at = (f: ReturnType<typeof stalledWorker>) => f.stalledAt + DEFAULT_STALLED_AFTER_MS;
  const items = (f: ReturnType<typeof stalledWorker>, when: number) => f.view(when).projects.flatMap(group => group.items);
  await t.test("its queue empties (the mail read elsewhere, or withdrawn): nothing waits for it", t => {
    const f = stalledWorker(t);
    assert.equal(f.stalled(at(f)).length, 1);
    markInboxRead(f.hive, f.workerA.id);
    assert.deepEqual(f.stalled(at(f) + 1), []);
  });
  await t.test("offline: its heartbeat stopped, or its client said goodbye (Disconnected has its own threshold)", t => {
    const f = stalledWorker(t);
    assert.equal(f.stalled(at(f)).length, 1);
    updateRows(f.hive, "agents", { online: 0 }, { id: f.workerA.id });
    f.hive.activity.sweep(at(f) + 1);
    assert.deepEqual(items(f, at(f) + 1), []);
  });
  await t.test("removed or archived: nobody to wake", t => {
    const f = stalledWorker(t);
    assert.equal(f.stalled(at(f)).length, 1);
    f.hive.identity.removeAgent(f.human, f.workerA.name);
    assert.deepEqual(items(f, at(f) + 1), []);
  });
  await t.test("archived", t => {
    const f = stalledWorker(t);
    assert.equal(f.stalled(at(f)).length, 1);
    updateRows(f.hive, "agents", { archived_at: at(f) }, { id: f.workerA.id });
    assert.deepEqual(items(f, at(f) + 1), []);
  });
});

test("Human, a reserved worker that never joined and an agent with no mail are never listed as not listening", t => {
  const f = stalledWorker(t);
  const later = f.stalledAt + DEFAULT_STALLED_AFTER_MS;
  // The brains never got mail: no wait in flight, but nothing waits for them either.
  assert.deepEqual(f.stalled(later).map(item => item.agent.id), [f.workerA.id]);
  assert.equal(f.hive.activity.stall(f.hive.identity.getAgent("human"), later), null);
  // A pending (reserved, unjoined) agent's stall is the launch's, not Needs you's.
  updateRows(f.hive, "agents", { pending_until: later + HOUR }, { id: f.workerA.id });
  assert.equal(f.hive.activity.stall(f.hive.identity.getAgent(f.workerA.id), later), null);
});

test("a stall names only the session the agent ran in before it stopped: a session made since, even under its name, is not it", t => {
  const f = stalledWorker(t), at = f.stalledAt + DEFAULT_STALLED_AFTER_MS;
  // The agent's session, created long before it went quiet: named, and the stall is bound to it.
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: f.workerA.name, createdAt: 5 }] });
  const [first] = f.stalled(at);
  assert.equal(first!.session?.createdAt, 5);
  // The session is made again under its name after the agent went quiet (a relaunch whose CLI never joined): not its
  // session, here as on this Mac, where no clock can differ.
  const quiet = f.stalledAt - ACTIVITY_STALL_MS;
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: f.workerA.name, createdAt: quiet + 1_000 }] });
  const [replaced] = f.stalled(at + 1);
  assert.deepEqual([replaced!.id, replaced!.session], [first!.id, null], "the same stall, with no session to act on");
  // Even one created before the agent went quiet is not the stall's, once it named another: the card names none.
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: f.workerA.name, createdAt: 7 }] });
  assert.equal(f.stalled(at + 2)[0]!.session, null);
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: f.workerA.name, createdAt: 5 }] });
  assert.equal(f.stalled(at + 3)[0]!.session?.createdAt, 5, "its own session, back in the list, is named again");
});

test("a remote host's session gets no allowance for the host's clock when a stall names it: a doubt names no session", t => {
  const other = stalledWorker(t);
  other.hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: true }] });
  const otherQuiet = other.stalledAt - ACTIVITY_STALL_MS;
  other.hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", host: HOST, project: "alpha", agent: other.workerA.name,
    createdAt: otherQuiet + 60_000 }] });
  assert.equal(other.stalled(other.stalledAt + DEFAULT_STALLED_AFTER_MS)[0]!.session, null);
});

test("after a restart, mail already waiting for an offline agent dates from the first sweep, and a session made while it was away is not its", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const home = mkdtempSync(path.join(os.tmpdir(), "hive-needs-you-restart-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "hive.db");
  // Before the restart: the worker's heartbeat stopped an hour ago, and mail waits for it.
  const before = new Hive(file, { routineBatchMs: 0 });
  const owner = before.identity.getAgent("human");
  const alpha = before.projects.createProject(owner, { name: "Alpha", slug: "alpha", worktree: home });
  const worker = before.identity.join({ role: "worker", seniority: "mid", project: alpha.slug, terminalSession: "hm-alpha-forge" }).agent;
  markInboxRead(before);
  before.messages.postMessage(owner, { channel: before.channels.openDm(owner, worker.name).id, body: "Where are you with the migration?" });
  const start = Date.now();
  updateRows(before, "agents", { online: 0, last_seen_at: start - HOUR }, { id: worker.id });
  before.close();
  // The restarted server has observed nothing. It sweeps each minute; two minutes in, Server.app reports a session made
  // then under the worker's name (a replacement, not the one it ran in); ten minutes in, its heartbeat alone comes back.
  const hive = new Hive(file, { routineBatchMs: 0 });
  t.after(() => hive.close());
  const human = hive.identity.getAgent("human");
  const stalledItems = (at: number) => hive.needsYou.view(human, at).projects.flatMap(group => group.items)
    .filter((item): item is NeedsYouStalled => item.kind === "stalled");
  const firstStall: number[] = [];
  let listedAt: number | undefined, listed: NeedsYouStalled[] = [];
  for (let at = start; at <= start + 20 * MINUTE; at += MINUTE) {
    t.mock.timers.setTime(at);
    if (at >= start + 10 * MINUTE) updateRows(hive, "agents", { online: 1, last_seen_at: at }, { id: worker.id });
    hive.activity.sweep(at);
    if (at === start + 2 * MINUTE) {
      hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: worker.name, createdAt: at }] });
    }
    const stall = hive.activity.stall(hive.identity.getAgent(worker.id), at);
    if (stall && !firstStall.length) firstStall.push(at, stall.since, stall.quietSince);
    if (listedAt === undefined && (listed = stalledItems(at)).length) listedAt = at;
  }
  // Its mail has waited since the first sweep: stalled as soon as it is back, listed the threshold after.
  assert.deepEqual(firstStall, [start + 10 * MINUTE, start + 10 * MINUTE, start], "stalled at once, quiet since the first sweep");
  assert.equal(listedAt, start + 10 * MINUTE + DEFAULT_STALLED_AFTER_MS);
  assert.deepEqual(listed.map(item => [item.since, item.queued, item.session]), [[start + 10 * MINUTE, 1, null]],
    "naming no session: the one made while it was away never answered for it");
  // A session made before its mail started waiting is the one it ran in, and is named.
  hive.terminalSessions.replace({ sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: worker.name, createdAt: start - 1 }] });
  assert.equal(stalledItems(start + 20 * MINUTE + 1)[0]?.session?.createdAt, start - 1);
});

test("mail behind a full scan window of others' chatter still makes a stall, and a snapshot does not reset it", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture(t);
  // 256 messages the worker is not addressed by (its brain talking in a public channel, which stays quiet), then a DM.
  // The estimate reads only the channels the worker is in: chatter elsewhere never fills its window.
  const room = f.hive.channels.createChannel(f.brainA, { name: "planning", type: "public", memberNames: [f.workerA.name] });
  for (let i = 0; i < WAIT_SCAN_MAX; i++) f.hive.messages.postMessage(f.brainA, { channel: room.id, body: `Note ${i}` });
  const dm = f.hive.channels.openDm(f.human, f.workerA.name);
  f.hive.messages.postMessage(f.human, { channel: dm.id, body: "Where are you with the migration?" });
  const estimate = f.hive.delivery.queueSnapshot().queued[f.workerA.id];
  assert.equal(estimate, 0, "the first window holds only the others' chatter");
  // An hour of heartbeats with no wait: stalled, and listed.
  const start = Date.now(), app = createApp(f.hive);
  for (let at = start; at <= start + HOUR; at += 150_000) {
    t.mock.timers.setTime(at);
    updateRows(f.hive, "agents", { last_seen_at: at }, { id: f.workerA.id });
    f.hive.activity.sweep(at);
    // The UI's snapshot estimates one window only (0 here); it must not cut the activity's count short.
    if (at === start + 30 * 60_000) assert.equal((await app.request("/api/ui/snapshot")).status, 200);
  }
  const stalled = f.view(start + HOUR).projects.flatMap(group => group.items).filter(item => item.kind === "stalled");
  assert.deepEqual(stalled.map(item => [item.agent.id, item.kind === "stalled" && item.queued]), [[f.workerA.id, 1]]);
  assert.ok(stalled[0]!.since < start + 30 * 60_000, "stalled since before the snapshot, not again after it");
  assert.equal(f.hive.activity.forAgent(f.hive.identity.getAgent(f.workerA.id), undefined, start + HOUR).state, "stalled");
});

test("Needs you gives each card its context: the block reason, the task a question set was asked in, and the project's rules", t => {
  const f = fixture(t);
  const task = f.assign(f.brainA, f.workerA, "Ship the settings page");
  f.event(f.workerA, task, { type: "accept" });
  f.event(f.workerA, task, { type: "block", needed: "npm install was refused by the sandbox", reason: "permission" });
  const request = f.hive.questions.ask(f.workerA, { authorization: { action: "push_branch", request: "Push the settings branch" },
    channel: task.channelId, threadId: task.id });
  const loose = f.hive.questions.ask(f.brainB, { questions: [question] });

  const alpha = f.group(f.view(), "alpha"), beta = f.group(f.view(), "beta");
  const blocked = alpha.items.find(item => item.kind === "blocked");
  assert.equal(blocked?.kind === "blocked" && blocked.reason, "permission");
  const asked = alpha.items.find(item => item.kind === "question");
  assert.deepEqual(asked?.kind === "question" && asked.task, { id: task.id, channelId: task.channelId, objective: "Ship the settings page",
    brain: { id: f.brainA.id, name: f.brainA.name } }, "a set in a task thread names its task and the brain it is from");
  const plain = beta.items.find(item => item.kind === "question");
  assert.equal(plain?.kind === "question" && plain.task, undefined, "a set asked outside a task names none");
  assert.equal(plain?.kind === "question" && plain.message.id, loose.id);
  // The same context when the questions are paged on demand.
  assert.deepEqual(f.hive.questions.open(f.human, { projectId: f.alpha.id }).items.map(item => [item.message.id, item.task?.id]),
    [[request.id, task.id]]);

  // A project without rules says so; a save changes the view.
  assert.deepEqual(alpha.rules, { revision: 0, count: 0 });
  const before = f.hive.needsYou.refresh();
  f.hive.authorization.update(f.human, f.alpha.id, { expectedRevision: 0, rules: [{ action: "push_branch", decision: "allow" },
    { action: "custom", decision: "ask", text: "Touch the billing schema" }] });
  assert.deepEqual(f.group(f.view(), "alpha").rules, { revision: 1, count: 2 });
  assert.notEqual(f.hive.needsYou.refresh().revision, before.revision);
});
