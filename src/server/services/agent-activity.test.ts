import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ACTIVITY_ACTION_GRACE_MS, ACTIVITY_ACTIVE_PUBLISH_MS, ACTIVITY_SCREEN_IDLE_GAP_MS, ACTIVITY_STALL_MS, ACTIVITY_TURN_END_STALL_MS,
  ACTIVITY_WAIT_GRACE_MS } from "../../shared/agent-activity.ts";
import type { RecordAgentLifecycleEvent } from './agent-lifecycle-log.ts';
import { PRESENCE_IDLE_MS, type Agent } from "../../shared/types.ts";
import { AgentActivityService } from "./agent-activity.ts";
import { Hive } from "../hive.ts";
import { createApp } from "../app.ts";
import { executedStatements } from "../test-fixtures.ts";

const START = 1_800_000_000_000;

function fixture() {
  const agent: Agent = { id: "worker-1", name: "Forge", role: "worker", seniority: "mid", focus: null,
    online: true, lastSeenAt: START, createdAt: START, projectId: "project-1", project: "acme" };
  let queued = 0;
  let launch: { state: string; since: number } | null = null;
  const published: Agent[] = [];
  const logged: RecordAgentLifecycleEvent[] = [];
  const make = () => new AgentActivityService({
    identity: { getAgent: () => agent, listAgents: () => [agent] },
    delivery: { queuedCountsOf: agents => new Map(agents.map(({ id }) => [id, queued])) },
    launcherQueue: { launchPresence: () => launch },
    bus: { emit: (_type, value) => { published.push(value); }, get published() { return published.length; } },
    lifecycleLog: { record: input => { logged.push(input); return { ...input, at: input.at ?? START, seq: logged.length }; } },
  });
  const activity = make();
  return { agent, activity, published, logged, make,
    queue(value: number, at: number) { queued = value; activity.queueChanged(agent.id, value, at); },
    launch(value: { state: string; since: number } | null) { launch = value; },
    heartbeat(at: number) { agent.lastSeenAt = at; },
  };
}

test('lifecycle activity logs only real stalled, offline and superseded transitions', () => {
  const f = fixture();
  assert.equal(f.activity.forAgent(f.agent, 0, START).state, 'offline');
  assert.equal(f.logged.length, 0, 'initial conservative projection is not a lifecycle transition');
  const wait = f.activity.waitStarted(f.agent.id, 'session-1', START);
  f.activity.sessionSuperseded(f.agent.id, START + 1);
  f.activity.waitEnded(f.agent.id, wait, 'superseded', START + 1);
  f.activity.sessionSuperseded(f.agent.id, START + 1);
  assert.deepEqual(f.logged.map(event => event.kind), ['superseded']);
  f.activity.action(f.agent.id, START + 2);
  f.queue(1, START + 3);
  const stalledAt = START + 3 + ACTIVITY_STALL_MS;
  f.heartbeat(stalledAt);
  f.activity.sweep(stalledAt);
  f.activity.sweep(stalledAt);
  assert.deepEqual(f.logged.map(event => event.kind), ['superseded', 'stalled']);
  f.activity.action(f.agent.id, stalledAt + 1);
  f.queue(0, stalledAt + 1);
  const offlineAt = stalledAt + 1 + ACTIVITY_ACTION_GRACE_MS + 1;
  f.heartbeat(offlineAt);
  f.activity.sweep(offlineAt);
  assert.deepEqual(f.logged.map(event => event.kind), ['superseded', 'stalled', 'offline']);
  assert.ok(f.logged.every(event => event.source === 'server' && event.agentId === f.agent.id &&
    event.actorId === null && event.projectId === f.agent.projectId));
  assert.ok(f.logged.every(event => event.summary.length <= 400));
});

test("#258: continuing heartbeats cannot mask a stopped wait with queued mail", () => {
  const f = fixture();
  assert.equal(f.activity.forAgent(f.agent, 0, START).state, "offline", "heartbeat alone is not readiness");
  const token = f.activity.waitStarted(f.agent.id, "session-1", START);
  assert.equal(f.activity.forAgent(f.agent, 0, START).state, "ready");
  f.activity.waitEnded(f.agent.id, token, "idle", START + 20_000);
  const queuedAt = START + 20_001;
  f.queue(1, queuedAt);
  f.heartbeat(queuedAt + ACTIVITY_STALL_MS - 1);
  f.activity.sweep(queuedAt + ACTIVITY_STALL_MS - 1);
  assert.notEqual(f.activity.forAgent(f.agent, 1, queuedAt + ACTIVITY_STALL_MS - 1).state, "stalled");
  f.heartbeat(queuedAt + ACTIVITY_STALL_MS);
  f.activity.sweep(queuedAt + ACTIVITY_STALL_MS);
  const stalled = f.activity.forAgent(f.agent, 1, queuedAt + ACTIVITY_STALL_MS);
  assert.equal(stalled.state, "stalled");
  assert.equal(stalled.since, queuedAt + ACTIVITY_STALL_MS);
  assert.match(stalled.hint ?? "", /Mail is queued/);
  f.heartbeat(queuedAt + ACTIVITY_STALL_MS + 60_000);
  f.activity.sweep(queuedAt + ACTIVITY_STALL_MS + 60_000);
  assert.deepEqual(f.activity.forAgent(f.agent, 1, queuedAt + ACTIVITY_STALL_MS + 60_000), stalled,
    "heartbeats do not clear the delivery stall or reset since");
  assert.ok(f.published.length >= 3, "transitions are published as agent events");
  f.activity.waitStarted(f.agent.id, "session-1", queuedAt + ACTIVITY_STALL_MS + 60_001);
  assert.equal(f.activity.forAgent(f.agent, 1, queuedAt + ACTIVITY_STALL_MS + 60_001).state, "ready");
});

test("the last action is part of the projection and is published at most once a period, besides state changes", () => {
  const f = fixture();
  assert.equal(f.activity.forAgent(f.agent, 0, START).lastActiveAt, undefined, "none seen yet");
  f.activity.action(f.agent.id, START + 1);
  assert.equal(f.activity.forAgent(f.agent, 0, START + 1).lastActiveAt, START + 1);
  const published = f.published.length;
  assert.ok(published >= 1, "the first action is news");
  f.activity.action(f.agent.id, START + 2);
  f.activity.action(f.agent.id, START + ACTIVITY_ACTIVE_PUBLISH_MS);
  assert.equal(f.published.length, published, "actions within a period publish nothing more");
  assert.equal(f.activity.forAgent(f.agent, 0, START + ACTIVITY_ACTIVE_PUBLISH_MS).lastActiveAt, START + ACTIVITY_ACTIVE_PUBLISH_MS,
    "but the projection has the latest");
  f.activity.action(f.agent.id, START + 2 * ACTIVITY_ACTIVE_PUBLISH_MS);
  assert.equal(f.published.length, published + 1, "a period after the last one, the action is news again");
  // A wait that returns mail is an action too; an idle one is not.
  const at = START + 3 * ACTIVITY_ACTIVE_PUBLISH_MS;
  const idle = f.activity.waitStarted(f.agent.id, "session-1", at);
  f.activity.waitEnded(f.agent.id, idle, "idle", at + 1);
  assert.equal(f.activity.forAgent(f.agent, 0, at + 1).lastActiveAt, START + 2 * ACTIVITY_ACTIVE_PUBLISH_MS);
  const mail = f.activity.waitStarted(f.agent.id, "session-1", at + 2);
  f.activity.waitEnded(f.agent.id, mail, "mail", at + 3);
  assert.equal(f.activity.forAgent(f.agent, 0, at + 3).lastActiveAt, at + 3);
  // A new server has seen nothing.
  assert.equal(f.make().forAgent(f.agent, 0, at + 4).lastActiveAt, undefined);
});

test("an agent acting more often than the period is still published once a period, and the sweep sends a burst's last action", () => {
  const f = fixture();
  const lastPublished = () => f.published.length;
  f.activity.action(f.agent.id, START);
  const first = lastPublished();
  // An action every 30 seconds for three minutes: each period's first action after the last event goes out.
  for (let at = START + 30_000; at <= START + 3 * ACTIVITY_ACTIVE_PUBLISH_MS; at += 30_000) {
    f.heartbeat(at);
    f.activity.action(f.agent.id, at);
  }
  assert.equal(lastPublished() - first, 3, "one event a period, however often it acts");
  // A burst within one period, then quiet: the sweep publishes its last action once the period has passed, and only once.
  const burst = START + 4 * ACTIVITY_ACTIVE_PUBLISH_MS;
  f.heartbeat(burst);
  f.activity.action(f.agent.id, burst);
  f.activity.action(f.agent.id, burst + 10_000);
  const afterBurst = lastPublished();
  f.activity.sweep(burst + 20_000);
  assert.equal(lastPublished(), afterBurst, "not before the period");
  f.heartbeat(burst + ACTIVITY_ACTIVE_PUBLISH_MS);
  f.activity.sweep(burst + ACTIVITY_ACTIVE_PUBLISH_MS);
  assert.equal(lastPublished(), afterBurst + 1);
  assert.equal(f.activity.forAgent(f.agent, 0, burst + ACTIVITY_ACTIVE_PUBLISH_MS).lastActiveAt, burst + 10_000);
  f.activity.sweep(burst + 3 * ACTIVITY_ACTIVE_PUBLISH_MS);
  assert.ok(lastPublished() <= afterBurst + 2, "nothing new to say: at most the state change to offline");
});

test("wait completion distinguishes an idle poll from delivered work and fences older cleanup", () => {
  const f = fixture();
  const old = f.activity.waitStarted(f.agent.id, "session-1", START);
  const current = f.activity.waitStarted(f.agent.id, "session-1", START + 1);
  f.activity.waitEnded(f.agent.id, old, "superseded", START + 2);
  assert.equal(f.activity.forAgent(f.agent, 0, START + 2).state, "ready", "same-session replacement is not a superseded inbox");
  f.activity.waitEnded(f.agent.id, current, "mail", START + 3);
  assert.equal(f.activity.forAgent(f.agent, 0, START + 3).state, "working");
  const idle = f.activity.waitStarted(f.agent.id, "session-1", START + 4);
  f.activity.waitEnded(f.agent.id, idle, "idle", START + 5);
  assert.equal(f.activity.forAgent(f.agent, 0, START + 5 + ACTIVITY_WAIT_GRACE_MS).state, "ready");
  assert.equal(f.activity.forAgent(f.agent, 0, START + 6 + ACTIVITY_WAIT_GRACE_MS).state, "working",
    "past action evidence may remain working after the between-polls grace");
});

test("real inbox replacement is superseded until a new wait or successful action", () => {
  const f = fixture();
  const old = f.activity.waitStarted(f.agent.id, "session-1", START);
  f.activity.sessionSuperseded(f.agent.id, START + 1);
  f.activity.waitEnded(f.agent.id, old, "superseded", START + 1);
  assert.equal(f.activity.forAgent(f.agent, 0, START + 1).state, "superseded");
  f.activity.action(f.agent.id, START + 2);
  assert.equal(f.activity.forAgent(f.agent, 0, START + 2).state, "working");
  f.activity.sessionSuperseded(f.agent.id, START + 3);
  f.activity.waitStarted(f.agent.id, "session-2", START + 4);
  assert.equal(f.activity.forAgent(f.agent, 0, START + 4).state, "ready");
});

test("a new server forgets wait/action evidence and does not infer ready from a fresh heartbeat", () => {
  const f = fixture();
  f.activity.waitStarted(f.agent.id, "session-1", START);
  f.heartbeat(START + 1000);
  const afterRestart = f.make();
  assert.equal(afterRestart.forAgent(f.agent, 0, START + 1000).state, "offline");
  assert.equal(afterRestart.forAgent(f.agent, 1, START + 1000).state, "offline");
  f.heartbeat(START + 1000 + ACTIVITY_STALL_MS);
  assert.equal(afterRestart.forAgent(f.agent, 1, START + 1000 + ACTIVITY_STALL_MS).state, "stalled");
});

test("queued-but-unclaimed and launched-but-unclaimed reservations are distinct", () => {
  const f = fixture();
  f.agent.pending = { until: START + 30 * 60_000 };
  f.agent.online = false;
  f.launch({ state: "approved", since: START });
  assert.equal(f.activity.forAgent(f.agent, 0, START + ACTIVITY_STALL_MS).state, "offline");
  f.launch({ state: "launched", since: START });
  const unclaimed = f.activity.forAgent(f.agent, 0, START + ACTIVITY_STALL_MS);
  assert.equal(unclaimed.state, "stalled");
  assert.match(unclaimed.hint ?? "", /has not joined/);
  f.agent.pending = undefined;
  f.agent.online = true;
  f.heartbeat(START + ACTIVITY_STALL_MS + 1);
  f.activity.waitStarted(f.agent.id, "claimed-session", START + ACTIVITY_STALL_MS + 1);
  assert.equal(f.activity.forAgent(f.agent, 0, START + ACTIVITY_STALL_MS + 1).state, "ready");
});

test("#258 integration: an actual wait stops, mail queues, heartbeats continue, and the worker stalls", async t => {
  let at = START;
  t.mock.method(Date, "now", () => at);
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-agent-activity-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const project = hive.projects.listProjects()[0] ?? hive.projects.createProject(human, { name: "Acme", slug: "acme" });
  const brain = hive.identity.join({ role: "brain", project: project.slug }).agent;
  const worker = hive.identity.join({ role: "worker", seniority: "mid", project: project.slug }).agent;
  const sessionId = hive.delivery.openInboxSession(worker, randomUUID());
  const idle = await hive.delivery.wait(worker, 1, undefined, { sessionId });
  assert.equal(idle.idle, true);
  at += 20_000;
  const dm = hive.channels.openDm(brain, worker.name);
  hive.messages.postMessage(brain, { channel: dm.id, body: "Please take this task.", eventType: "assignment" });
  assert.ok(hive.delivery.queuedCount(worker.id) > 0);
  assert.notEqual(hive.activity.forAgent(hive.identity.getAgent(worker.id), undefined, at).state, "stalled");
  at += ACTIVITY_STALL_MS;
  hive.identity.touch(worker.id); // The MCP heartbeat remains healthy even though wait stopped.
  hive.activity.sweep(at);
  assert.equal(hive.identity.getAgent(worker.id).online, true);
  assert.equal(hive.activity.forAgent(hive.identity.getAgent(worker.id), undefined, at).state, "stalled");
});

test("delivery reports a real inbox replacement, while a same-session wait replacement stays ready", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-agent-session-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => { hive.delivery.cancelWaits(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const project = hive.projects.listProjects()[0] ?? hive.projects.createProject(human, { name: "Acme", slug: "acme" });
  const worker = hive.identity.join({ role: "worker", seniority: "mid", project: project.slug }).agent;
  const firstSession = hive.delivery.openInboxSession(worker, randomUUID());
  const first = hive.delivery.wait(worker, 60_000, undefined, { sessionId: firstSession });
  const second = hive.delivery.wait(worker, 60_000, undefined, { sessionId: firstSession });
  await assert.rejects(first, /superseded/);
  assert.equal(hive.activity.forAgent(hive.identity.getAgent(worker.id)).state, "ready");
  const newSession = hive.delivery.openInboxSession(worker, randomUUID());
  await assert.rejects(second, /superseded/);
  assert.equal(hive.activity.forAgent(hive.identity.getAgent(worker.id)).state, "superseded");
  const current = hive.delivery.wait(worker, 1, undefined, { sessionId: newSession });
  assert.equal(hive.activity.forAgent(hive.identity.getAgent(worker.id)).state, "ready");
  assert.equal((await current).idle, true);
});

test("stall (Needs you) reads a queued-mail stall and its start without moving the projection", () => {
  const f = fixture();
  f.queue(2, START);
  f.heartbeat(START + ACTIVITY_STALL_MS - 1);
  assert.equal(f.activity.stall(f.agent, START + ACTIVITY_STALL_MS - 1), null, "not yet stalled");
  const at = START + ACTIVITY_STALL_MS;
  f.heartbeat(at);
  // Read before the sweep: the stall starts now, and the sweep still publishes the change.
  assert.deepEqual(f.activity.stall(f.agent, at), { since: at, queued: 2, quietSince: START, turnEnded: false },
    "quiet since its mail started waiting, the last this server saw of it");
  const published = f.published.length;
  f.activity.sweep(at);
  assert.equal(f.published.length, published + 1, "the stall is still the sweep's to publish");
  f.heartbeat(at + 60_000);
  assert.deepEqual(f.activity.stall(f.agent, at + 60_000), { since: at, queued: 2, quietSince: START, turnEnded: false },
    "the same stall keeps its start");
  // A wait in flight, an empty queue, or a launched worker that never joined is no stall of this kind.
  const token = f.activity.waitStarted(f.agent.id, "session-1", at + 60_001);
  assert.equal(f.activity.stall(f.agent, at + 60_001), null);
  f.activity.waitEnded(f.agent.id, token, "aborted", at + 60_002);
  f.queue(0, at + 60_002);
  f.heartbeat(at + 60_002 + ACTIVITY_STALL_MS);
  assert.equal(f.activity.stall(f.agent, at + 60_002 + ACTIVITY_STALL_MS), null);
  const pending = { ...f.agent, online: false, pending: { until: START + 3_600_000 } } as Agent;
  f.launch({ state: "launched", since: START });
  assert.equal(f.activity.forAgent(pending, 0, at).state, "stalled");
  assert.equal(f.activity.stall(pending, at), null);
});

test("an estimate that did not reach the end of the inbox never lowers the queued count the projection holds", () => {
  const f = fixture();
  f.queue(3, START);
  // A first window of others' chatter says "at least 0": the 3 queued stay, and so does when they started waiting.
  f.activity.queueChanged(f.agent.id, 0, START + 1, false);
  f.heartbeat(START + ACTIVITY_STALL_MS);
  assert.deepEqual(f.activity.stall(f.agent, START + ACTIVITY_STALL_MS),
    { since: START + ACTIVITY_STALL_MS, queued: 3, quietSince: START, turnEnded: false });
  // An exact count is the count.
  f.activity.queueChanged(f.agent.id, 0, START + ACTIVITY_STALL_MS + 1, true);
  assert.equal(f.activity.stall(f.agent, START + ACTIVITY_STALL_MS + 1), null);
});

test("#463: after a finished turn, mail makes the agent stalled in a minute; anything it does after the turn takes that back", () => {
  const f = fixture();
  const token = f.activity.waitStarted(f.agent.id, "session-1", START);
  f.activity.waitEnded(f.agent.id, token, "mail", START + 1_000);
  f.activity.action(f.agent.id, START + 2_000);
  // The CLI reports the turn ended (Codex's notify, or Claude's Stop hook letting it end): no wait and no action, so it
  // is not taken for one, and alone it is no stall.
  f.activity.turnEnded(f.agent.id, START + 3_000);
  assert.equal(f.activity.stall(f.agent, START + 3_000 + ACTIVITY_TURN_END_STALL_MS), null, "no mail, no stall");
  const queuedAt = START + 10_000;
  f.queue(1, queuedAt);
  f.heartbeat(queuedAt + ACTIVITY_TURN_END_STALL_MS - 1);
  assert.equal(f.activity.stall(f.agent, queuedAt + ACTIVITY_TURN_END_STALL_MS - 1), null, "a minute after the mail");
  const at = queuedAt + ACTIVITY_TURN_END_STALL_MS;
  f.heartbeat(at);
  assert.deepEqual(f.activity.stall(f.agent, at), { since: at, queued: 1, quietSince: queuedAt, turnEnded: true });
  assert.equal(f.activity.forAgent(f.agent, 1, at).state, "stalled");
  // Waiting again ends it, and the old turn is no evidence any more: today's five minutes apply again.
  const again = f.activity.waitStarted(f.agent.id, "session-1", at + 1);
  assert.equal(f.activity.stall(f.agent, at + 1), null);
  f.activity.waitEnded(f.agent.id, again, "aborted", at + 2);
  f.heartbeat(at + 2 + ACTIVITY_TURN_END_STALL_MS);
  assert.equal(f.activity.stall(f.agent, at + 2 + ACTIVITY_TURN_END_STALL_MS), null);
  f.heartbeat(at + 2 + ACTIVITY_STALL_MS);
  assert.equal(f.activity.stall(f.agent, at + 2 + ACTIVITY_STALL_MS)?.turnEnded, false, "the fallback still stalls it");

  // Mail that already waited when the turn ended: a minute after the turn end, not at once.
  const g = fixture();
  g.queue(2, START);
  g.activity.action(g.agent.id, START + 1_000);
  g.activity.turnEnded(g.agent.id, START + 2_000);
  g.heartbeat(START + 2_000 + ACTIVITY_TURN_END_STALL_MS - 1);
  assert.equal(g.activity.stall(g.agent, START + 2_000 + ACTIVITY_TURN_END_STALL_MS - 1), null);
  g.heartbeat(START + 2_000 + ACTIVITY_TURN_END_STALL_MS);
  assert.equal(g.activity.stall(g.agent, START + 2_000 + ACTIVITY_TURN_END_STALL_MS)?.turnEnded, true);
  // A wait in flight wins over a finished turn: the agent listens.
  g.activity.waitStarted(g.agent.id, "session-1", START + 2_000 + ACTIVITY_TURN_END_STALL_MS + 1);
  g.activity.turnEnded(g.agent.id, START + 2_000 + ACTIVITY_TURN_END_STALL_MS + 2);
  g.heartbeat(START + 3 * ACTIVITY_STALL_MS);
  assert.equal(g.activity.forAgent(g.agent, 2, START + 3 * ACTIVITY_STALL_MS).state, "ready");
});

test("#463: POST /api/agent/turn-ended records the finished turn for the caller only, and is no action", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-turn-ended-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const app = createApp(hive);
  const human = hive.identity.getAgent("human");
  const project = hive.projects.listProjects()[0] ?? hive.projects.createProject(human, { name: "Acme", slug: "acme" });
  const worker = hive.identity.join({ role: "worker", seniority: "mid", project: project.slug });
  const turnEnded = (token?: string, body = "{}") => app.request("/api/agent/turn-ended", { method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body });
  assert.equal((await turnEnded()).status, 401);
  assert.equal((await turnEnded(worker.token, JSON.stringify({ agent: "Atlas" }))).status, 400, "it names nobody: the caller is the agent");
  const response = await turnEnded(worker.token);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  const agent = () => hive.identity.getAgent(worker.agent.id);
  assert.equal(hive.activity.forAgent(agent()).state, "offline", "a finished turn is no work: the agent is not shown working");
  hive.messages.postMessage(human, { channel: hive.channels.openDm(human, worker.agent.name).id, body: "Still there?" });
  assert.equal(hive.activity.stall(agent(), Date.now() + ACTIVITY_TURN_END_STALL_MS + 1_000)?.turnEnded, true);
});

test("#463: reads of a stall before any sweep name it the same, and the sweep keeps that start while still publishing it", () => {
  const f = fixture();
  f.activity.action(f.agent.id, START);
  f.activity.turnEnded(f.agent.id, START + 1_000);
  f.queue(1, START + 2_000);
  const at = START + 2_000 + ACTIVITY_TURN_END_STALL_MS;
  f.heartbeat(at + 2_000);
  // Needs you reads the stall on every view, notice and long poll; none of them moves the projection.
  const reads = [at, at + 1, at + 1_000, at + 2_000].map(time => f.activity.stall(f.agent, time));
  assert.deepEqual(reads.map(read => [read?.since, read?.turnEnded]), [[at, true], [at, true], [at, true], [at, true]]);
  const published = f.published.length;
  f.activity.sweep(at + 2_000);
  assert.equal(f.published.length, published + 1, "the stall is still the sweep's to publish");
  assert.equal(f.activity.forAgent(f.agent, 1, at + 2_000).since, at, "it starts when it was first seen");
  assert.equal(f.activity.stall(f.agent, at + 3_000)?.since, at);
  // Once it is over, the next stall is another one, with its own start.
  f.activity.action(f.agent.id, at + 4_000);
  const next = at + 4_000 + ACTIVITY_STALL_MS;
  f.heartbeat(next + 1);
  assert.equal(f.activity.stall(f.agent, next)?.since, next);
  assert.equal(f.activity.stall(f.agent, next + 1)?.since, next);
  // A read that sees no stall forgets the start it saw: the agent went quiet past presence, then came back.
  const g = fixture();
  g.queue(1, START);
  g.heartbeat(START + ACTIVITY_STALL_MS);
  assert.equal(g.activity.stall(g.agent, START + ACTIVITY_STALL_MS)?.since, START + ACTIVITY_STALL_MS);
  assert.equal(g.activity.stall(g.agent, START + ACTIVITY_STALL_MS + ACTIVITY_ACTION_GRACE_MS + 1), null, "offline");
  const back = START + ACTIVITY_STALL_MS + ACTIVITY_ACTION_GRACE_MS + 2;
  g.heartbeat(back);
  assert.equal(g.activity.stall(g.agent, back)?.since, back);
});

test("#463: a turn that ends after the fallback already stalled the agent is taken for a finished turn only a minute later", () => {
  const f = fixture();
  f.activity.action(f.agent.id, START);
  f.queue(1, START + 1_000);
  // Its mail has waited six minutes: stalled by today's detection, which Needs you lists after its threshold.
  const ended = START + 1_000 + ACTIVITY_STALL_MS + 60_000;
  f.heartbeat(ended);
  assert.equal(f.activity.stall(f.agent, ended)?.turnEnded, false);
  f.activity.turnEnded(f.agent.id, ended);
  assert.equal(f.activity.stall(f.agent, ended)?.turnEnded, false, "the turn ended just now");
  f.heartbeat(ended + ACTIVITY_TURN_END_STALL_MS - 1);
  assert.equal(f.activity.stall(f.agent, ended + ACTIVITY_TURN_END_STALL_MS - 1)?.turnEnded, false);
  f.heartbeat(ended + ACTIVITY_TURN_END_STALL_MS);
  const stall = f.activity.stall(f.agent, ended + ACTIVITY_TURN_END_STALL_MS);
  assert.deepEqual([stall?.turnEnded, stall?.since], [true, ended], "the same stall, now a finished turn's");
});

test("#534: reads of the CLI at its composer confirm a finished turn its CLI did not report, at a read a minute after the first and the mail", () => {
  const f = fixture();
  const at = (ms: number) => { f.heartbeat(START + ms); return START + ms; };
  const idle = (ms: number) => f.activity.screenChecked(f.agent.id, "clear", undefined, at(ms), "session-1", true);
  f.activity.action(f.agent.id, START);
  f.queue(1, START + 1_000);
  // Codex ran no notify: its turn ended in an error. Three minutes on, the broker reads its CLI waiting at its composer.
  idle(180_000);
  // One read is no proof: someone may have started a turn in the session right after it. Nothing a minute later.
  assert.equal(f.activity.stall(f.agent, at(180_000 + ACTIVITY_TURN_END_STALL_MS)), null);
  assert.equal(f.activity.stall(f.agent, at(299_999)), null);
  // The next read, two minutes later, finds it there still: its turn ended, confirmed at this read.
  idle(299_999);
  assert.deepEqual(f.activity.stall(f.agent, at(299_999)), { since: START + 299_999, queued: 1, quietSince: START + 1_000, turnEnded: true });
  // A later read of a running turn takes nothing back: the stall stays a finished turn's, from the same start.
  f.activity.screenChecked(f.agent.id, "clear", undefined, at(420_000), "session-1", false);
  assert.deepEqual([f.activity.stall(f.agent, at(420_001))?.since, f.activity.stall(f.agent, at(420_001))?.turnEnded],
    [START + 299_999, true]);
  // Anything the agent does takes it back, as a reported turn's end.
  f.activity.action(f.agent.id, at(430_000));
  assert.equal(f.activity.stall(f.agent, at(430_000 + ACTIVITY_TURN_END_STALL_MS)), null);
});

test("#534: a read of anything else between them, a gap, or reads from before the progress or the mail confirm nothing", () => {
  const idle = (f: ReturnType<typeof fixture>, at: number, value = true) => {
    f.heartbeat(at);
    f.activity.screenChecked(f.agent.id, value ? "clear" : "unknown", undefined, at, "session-1", value);
  };
  const turnEnded = (f: ReturnType<typeof fixture>, at: number) => { f.heartbeat(at); return f.activity.stall(f.agent, at)?.turnEnded; };
  // Someone starts a turn in the session right after the first read: the next read finds it running (or cannot read the
  // screen, copy mode). The run is over; only today's five minutes stall the agent.
  for (const between of [false, true]) {
    const f = fixture();
    f.activity.action(f.agent.id, START);
    f.queue(1, START + 1_000);
    idle(f, START + 180_000);
    if (between) f.activity.screenChecked(f.agent.id, "clear", undefined, START + 240_000, "session-1", false);
    else idle(f, START + 240_000, false);
    idle(f, START + 290_000);
    assert.equal(turnEnded(f, START + 290_000), undefined, "a new run, not confirmed yet");
    assert.equal(turnEnded(f, START + 1_000 + ACTIVITY_STALL_MS), false, "the fallback holds it, not a turn's end");
    idle(f, START + 290_000 + ACTIVITY_TURN_END_STALL_MS);
    assert.equal(turnEnded(f, START + 290_000 + ACTIVITY_TURN_END_STALL_MS), true, "the new run, confirmed a minute on");
  }
  // Reads too far apart make no run: what the screen showed in between was not seen.
  {
    const f = fixture();
    f.activity.action(f.agent.id, START);
    f.queue(1, START + 1_000);
    idle(f, START + 180_000);
    idle(f, START + 180_001 + ACTIVITY_SCREEN_IDLE_GAP_MS);
    assert.equal(turnEnded(f, START + 180_001 + ACTIVITY_SCREEN_IDLE_GAP_MS), false);
    idle(f, START + 180_001 + ACTIVITY_SCREEN_IDLE_GAP_MS + ACTIVITY_TURN_END_STALL_MS);
    assert.equal(turnEnded(f, START + 180_001 + ACTIVITY_SCREEN_IDLE_GAP_MS + ACTIVITY_TURN_END_STALL_MS), true);
  }
  // The reads confirm a turn's end for the mail that waited then. Mail that comes after the last read waits for a read a
  // minute after it, never for the clock on an old one; and once that mail is gone, newer mail waits for a read too.
  {
    const f = fixture();
    f.activity.action(f.agent.id, START);
    idle(f, START + 180_000);
    idle(f, START + 300_000);
    f.queue(1, START + 320_000);
    assert.equal(turnEnded(f, START + 320_000 + ACTIVITY_TURN_END_STALL_MS), undefined, "no read since the mail");
    idle(f, START + 360_000);
    assert.equal(turnEnded(f, START + 360_000), undefined, "a read less than a minute after the mail");
    idle(f, START + 420_000);
    assert.equal(turnEnded(f, START + 420_000), true);
    f.queue(0, START + 430_000);
    f.queue(1, START + 440_000);
    assert.equal(turnEnded(f, START + 440_000 + ACTIVITY_TURN_END_STALL_MS), undefined, "another mail: not confirmed for it yet");
    idle(f, START + 540_000);
    assert.equal(turnEnded(f, START + 540_000), true);
  }
  // A read from before the agent's last progress, or one that is no idle composer (the CLI exited), says nothing.
  {
    const f = fixture();
    f.queue(1, START);
    f.activity.screenChecked(f.agent.id, "clear", undefined, START + 1_000, "session-1", true);
    f.activity.action(f.agent.id, START + 2_000);
    f.activity.screenChecked(f.agent.id, "clear", undefined, START + 1_500, "session-1", true);
    idle(f, START + 2_000 + ACTIVITY_TURN_END_STALL_MS);
    assert.equal(turnEnded(f, START + 2_000 + ACTIVITY_TURN_END_STALL_MS), undefined, "the first read since the progress");
    f.activity.screenChecked(f.agent.id, "clear", undefined, START + 2_000 + 2 * ACTIVITY_TURN_END_STALL_MS, "session-1", false);
    idle(f, START + 2_000 + 3 * ACTIVITY_TURN_END_STALL_MS);
    assert.equal(turnEnded(f, START + 2_000 + 3 * ACTIVITY_TURN_END_STALL_MS), undefined);
  }
  // A join with another session key: the reads so far were of the old session.
  {
    const f = fixture();
    f.activity.action(f.agent.id, START);
    f.queue(1, START + 1_000);
    idle(f, START + 180_000);
    f.activity.joined(f.agent.id, true, START + 200_000);
    idle(f, START + 300_000);
    assert.equal(turnEnded(f, START + 300_000), undefined, "a new run for the new session");
  }
});

test("#534: a read of a running turn never takes back a turn's end its CLI reported (a busy word may be the conversation's own)", () => {
  const f = fixture();
  f.activity.action(f.agent.id, START);
  f.queue(1, START + 500);
  f.activity.turnEnded(f.agent.id, START + 1_000);
  // Codex's answer says "press Esc to interrupt the command" above its idle composer: the broker reads a busy word.
  f.activity.screenChecked(f.agent.id, "clear", undefined, START + 30_000, "session-1", false);
  f.heartbeat(START + 1_000 + ACTIVITY_TURN_END_STALL_MS);
  assert.deepEqual(f.activity.stall(f.agent, START + 1_000 + ACTIVITY_TURN_END_STALL_MS),
    { since: START + 1_000 + ACTIVITY_TURN_END_STALL_MS, queued: 1, quietSince: START + 500, turnEnded: true });
  for (const read of [START + 120_000, START + 240_000]) {
    f.activity.screenChecked(f.agent.id, "clear", undefined, read, "session-1", false);
    f.heartbeat(read + 1);
    assert.deepEqual([f.activity.stall(f.agent, read + 1)?.since, f.activity.stall(f.agent, read + 1)?.turnEnded],
      [START + 1_000 + ACTIVITY_TURN_END_STALL_MS, true], "read again and again, it stays listed");
  }
});

test("#463: a join that replaces the session starts its evidence afresh, and any join takes back a finished turn", () => {
  // The new session took over while the old one's wait was in flight: the old wait's end, early or late, is not its own.
  for (const late of [false, true]) {
    const f = fixture();
    const old = f.activity.waitStarted(f.agent.id, "session-1", START);
    if (!late) f.activity.waitEnded(f.agent.id, old, "superseded", START + 1_000);
    f.activity.joined(f.agent.id, true, START + 1_000);
    if (late) f.activity.waitEnded(f.agent.id, old, "superseded", START + 1_001);
    assert.equal(f.activity.forAgent(f.agent, 0, START + 1_001).state, "offline", `${late ? "late" : "early"} end: not superseded`);
    // Its own finished turn counts: mail stalls it a minute later.
    f.activity.turnEnded(f.agent.id, START + 2_000);
    f.queue(1, START + 3_000);
    f.heartbeat(START + 3_000 + ACTIVITY_TURN_END_STALL_MS);
    assert.equal(f.activity.stall(f.agent, START + 3_000 + ACTIVITY_TURN_END_STALL_MS)?.turnEnded, true);
  }
  // The old session's turn had ended, with no wait: that turn is not the new session's, nor the same session's joined again.
  for (const replaced of [true, false]) {
    const g = fixture();
    g.activity.action(g.agent.id, START);
    g.activity.turnEnded(g.agent.id, START + 1_000);
    g.activity.joined(g.agent.id, replaced, START + 2_000);
    g.queue(1, START + 3_000);
    g.heartbeat(START + 3_000 + ACTIVITY_TURN_END_STALL_MS);
    assert.equal(g.activity.stall(g.agent, START + 3_000 + ACTIVITY_TURN_END_STALL_MS), null, "no finished turn since the join");
    assert.equal(g.activity.forAgent(g.agent, 1, START + 3_000 + ACTIVITY_TURN_END_STALL_MS).state, "working",
      "the action before the join still counts; the join itself is no action");
    g.heartbeat(START + 3_000 + ACTIVITY_STALL_MS);
    assert.equal(g.activity.stall(g.agent, START + 3_000 + ACTIVITY_STALL_MS)?.turnEnded, false, "today's detection stays");
  }
  // A join with the same key leaves a superseded inbox as it was: only a wait or an action from the session clears it.
  const h = fixture();
  h.activity.sessionSuperseded(h.agent.id, START);
  h.activity.joined(h.agent.id, false, START + 1);
  assert.equal(h.activity.forAgent(h.agent, 0, START + 1).state, "superseded");
});

test("#463 integration: a resume by name takes over the activity of the session its wait superseded", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-agent-takeover-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => { hive.delivery.cancelWaits(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const app = createApp(hive);
  const human = hive.identity.getAgent("human");
  const project = hive.projects.listProjects()[0] ?? hive.projects.createProject(human, { name: "Acme", slug: "acme" });
  const first = hive.identity.join({ role: "worker", seniority: "mid", project: project.slug });
  const worker = first.agent;
  const post = (route: string, body: unknown, token?: string) => app.request(`/api/agent${route}`, { method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const agent = () => hive.identity.getAgent(worker.id);
  // The old session waits; a new process resumes the agent by name, which supersedes that wait.
  const waiting = hive.delivery.wait(worker, 60_000, undefined, { sessionId: hive.delivery.openInboxSession(worker, randomUUID()) });
  const resumed = await post("/join", { role: "worker", seniority: "mid", project: project.slug, resume: worker.name });
  assert.equal(resumed.status, 200);
  const { token } = await resumed.json() as { token: string };
  assert.notEqual(token, first.token);
  await assert.rejects(waiting, /superseded/);
  assert.notEqual(hive.activity.forAgent(agent()).state, "superseded", "the new session took over");
  // Its CLI's finished turn counts: mail makes it stalled a minute later, which Needs you lists at once.
  assert.equal((await post("/turn-ended", {}, token)).status, 200);
  hive.messages.postMessage(human, { channel: hive.channels.openDm(human, worker.name).id, body: "Still there?" });
  assert.equal(hive.activity.stall(agent(), Date.now() + ACTIVITY_TURN_END_STALL_MS + 1_000)?.turnEnded, true);
  // Joined again with that key: the finished turn is taken back, as by any other request.
  assert.equal((await post("/join", { role: "worker", seniority: "mid", project: project.slug }, token)).status, 200);
  assert.equal(hive.activity.stall(agent(), Date.now() + ACTIVITY_TURN_END_STALL_MS + 1_000), null);
});

test("the sweep counts every queue once, then only those of agents whose activity reads it, and again once one is back", () => {
  const base = { seniority: "mid", focus: null, online: true, lastSeenAt: START, createdAt: START, projectId: "project-1", project: "acme" } as const;
  const present: Agent = { ...base, id: "present", name: "Present", role: "worker" };
  const offline: Agent = { ...base, id: "offline", name: "Offline", role: "brain", online: false };
  const silent: Agent = { ...base, id: "silent", name: "Silent", role: "worker", lastSeenAt: START - PRESENCE_IDLE_MS };
  const pending: Agent = { ...base, id: "pending", name: "Pending", role: "worker", online: false, pending: { until: START + 60_000 } };
  const human: Agent = { ...base, id: "human", name: "Human", role: "human", seniority: null, projectId: null, project: null };
  const agents = [present, offline, silent, pending, human];
  const counted: string[] = [];
  const queued = new Map([[present.id, 1], [offline.id, 4], [silent.id, 5], [pending.id, 6]]);
  const activity = new AgentActivityService({
    identity: { getAgent: id => agents.find(agent => agent.id === id)!, listAgents: () => agents },
    delivery: { queuedCountsOf: list => new Map(list.map(({ id }) => { counted.push(id); return [id, queued.get(id) ?? 0]; })) },
    launcherQueue: { launchPresence: () => null },
    bus: { emit: () => {}, published: 0 },
  });
  // The first sweep (as after a server start: nothing observed yet) counts every brain's and worker's queue, whatever
  // its presence, so mail already waiting dates from it.
  activity.sweep(START);
  assert.deepEqual(counted.splice(0), [present.id, offline.id, silent.id, pending.id]);
  assert.deepEqual([offline, silent, pending, human].map(agent => activity.forAgent(agent, undefined, START).state),
    ["offline", "offline", "offline", "offline"], "the others are offline whatever their mail");
  // From then on only the present, joined agent's inbox is scanned; the others keep their count, which new mail raises.
  activity.sweep(START + 15_000);
  assert.deepEqual(counted.splice(0), [present.id]);
  queued.set(offline.id, 6);
  activity.queueChanged(offline.id, 6, START + 30_000);
  // Back with its heartbeat alone: the first sweep after that counts its queue, and the stall dates from the first count.
  offline.online = true;
  offline.lastSeenAt = START + ACTIVITY_STALL_MS;
  activity.sweep(START + ACTIVITY_STALL_MS);
  assert.deepEqual(counted.splice(0), [present.id, offline.id]);
  assert.deepEqual(activity.stall(offline, START + ACTIVITY_STALL_MS), { since: START + ACTIVITY_STALL_MS, queued: 6, quietSince: START,
    turnEnded: false });
});

test("#540: what a listener changes while the sweep publishes an agent, the agents after it are read and counted as it left them", () => {
  const base = { seniority: "mid", focus: null, online: true, lastSeenAt: START, createdAt: START, projectId: "project-1", project: "acme" } as const;
  const [first, second, third] = ["first", "second", "third"].map((id): Agent => ({ ...base, id, name: id, role: "worker" }));
  let roster = [first!, second!, third!];
  const removed = new Map<string, Agent>();
  const queued = new Map(roster.map(agent => [agent.id, 0]));
  const reads: string[] = [];
  const published: Agent[] = [];
  let delivered = 0;
  /** What a listener of the next `agent` event does: it runs once, as the bus delivers that event. */
  let listener: (() => void) | null = null;
  const activity: AgentActivityService = new AgentActivityService({
    identity: { getAgent: id => removed.get(id) ?? roster.find(agent => agent.id === id)!,
      listAgents: () => { reads.push("roster"); return [...roster]; } },
    delivery: { queuedCountsOf: list => {
      reads.push(`count ${list.map(agent => agent.id).join(" ")}`);
      return new Map(list.map(({ id }) => [id, queued.get(id)!]));
    } },
    launcherQueue: { launchPresence: () => null },
    bus: { emit: (_type, agent) => { delivered++; published.push(agent); const run = listener; listener = null; run?.(); },
      get published() { return delivered; } },
  });

  // Mail for the second agent commits while the sweep publishes the first (its first publication: a listener posts it).
  listener = () => { queued.set(second!.id, 3); activity.queueChanged(second!.id, 3, START); };
  activity.sweep(START);
  assert.deepEqual(reads.splice(0), ["roster", "count first second third", "roster", "count second third"],
    "the agents after the first are read and counted again, together");
  assert.equal(activity.listenedSince(second!, START), false, "its three queued messages stand: the count read before them does not");
  // Nothing else published: one roster read, one count.
  activity.sweep(START + 15_000);
  assert.deepEqual(reads.splice(0), ["roster", "count first second third"]);
  assert.equal(activity.listenedSince(second!, START), false);

  // The first agent's work goes quiet as the second works on; the second is removed while the sweep publishes the first.
  const at = START + ACTIVITY_ACTION_GRACE_MS + 30_000;
  activity.action(first!.id, START + 15_000);
  for (const agent of roster) agent.lastSeenAt = at;
  activity.action(second!.id, at - 1);
  assert.equal(activity.forAgent(second!, undefined, at).state, "working");
  queued.set(second!.id, 4);
  published.length = 0;
  listener = () => {
    removed.set(second!.id, { ...second!, online: false, removedAt: at });
    roster = roster.filter(agent => agent.id !== second!.id);
    queued.set(second!.id, 0);
    delivered++; // The removal publishes its own event.
  };
  activity.sweep(at);
  assert.deepEqual(reads.splice(0), ["roster", "count first second third", "roster", "count second third"]);
  assert.deepEqual(published.map(agent => [agent.id, agent.removedAt]), [[first!.id, undefined], [second!.id, at]],
    "the second is published removed, as it now is, not as the sweep first read it");
  assert.equal(activity.forAgent(removed.get(second!.id)!, undefined, at).state, "offline");
  assert.equal(activity.listenedSince(second!, at), true, "with no mail left: its memberships went with it");
});

test("#540: the activity sweep reads the roster and every inbox in the same few statements for 3 agents as for 24", t => {
  const statements = (workers: number) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hive-activity-sweep-"));
    const hive = new Hive(path.join(dir, "hive.db"));
    t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
    const human = hive.identity.getAgent("human");
    const project = hive.projects.listProjects()[0] ?? hive.projects.createProject(human, { name: "Acme", slug: "acme" });
    const brain = hive.identity.join({ role: "brain", project: project.slug }).agent;
    for (let i = 0; i < workers; i++) {
      const worker = hive.identity.join({ role: "worker", seniority: "mid", project: project.slug }).agent;
      // Mail waiting for every other worker, none for the rest: both kinds of inbox are read.
      if (i % 2) hive.messages.postMessage(brain, { channel: hive.channels.openDm(brain, worker.name).id, body: "Take this task." });
    }
    // The first sweep after a start counts every brain's and worker's queue; so does a later one, for all present.
    const sweeps = [executedStatements(hive, () => hive.activity.sweep()), executedStatements(hive, () => hive.activity.sweep())];
    assert.equal(hive.identity.listAgents().filter(agent => agent.role === "worker").length, workers);
    return sweeps.map(executed => executed.length);
  };
  const few = statements(3), many = statements(24);
  assert.deepEqual(many, few, "a few statements per sweep, not a few per agent");
  assert.ok(many.every(n => n <= 3), `one roster read, one inbox read, one header read: ${many.join(", ")}`);
});
