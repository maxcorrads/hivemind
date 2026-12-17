import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BRAIN_APPROVAL_TIMEOUT_MS, type AuthorizationRule } from "../shared/authorization.ts";
import type { TaskContract, TaskSnapshot } from "../shared/tasks.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { startServer } from "./serve.ts";
import { markInboxRead, readValue, updateRows } from "./test-fixtures.ts";

/**
 * Brain approvals (docs/authorization-rules.md, #467): an authorization request the rules leave to the brain that
 * assigned the task goes to that brain, which approves or denies it, and escalates to Human when that brain does not
 * answer in time or is offline.
 */

const contract: TaskContract = { objective: "Ship the importer", scope: [], nonGoals: [], acceptanceCriteria: ["Tests pass"],
  evidenceSeqs: [] };
const RULES: AuthorizationRule[] = [
  { action: "merge_pull_request", decision: "ask" },
  { action: "push_branch", decision: "brain" },
  { action: "custom", decision: "brain", text: "Rerun a flaky CI job" },
];
const push = { action: "push_branch", request: "Push the importer branch" } as const;

function fixture(t: TestContext, rules: AuthorizationRule[] = RULES) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-brain-approvals-"));
  const file = path.join(dir, "hive.db");
  let hive = new Hive(file);
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const brain = hive.identity.join({ role: "brain" }), worker = hive.identity.join({ role: "worker", seniority: "mid" });
  const human = hive.identity.getAgent("human");
  const project = hive.projects.getProjectBySlug("acme");
  if (rules.length) hive.authorization.update(human, project.id, { expectedRevision: 0, rules });
  const task = hive.tasks.assign(brain.agent, { requestId: "assign-1", worker: worker.agent.name, contract }).task as TaskSnapshot;
  markInboxRead(hive);
  const agent = (id: string) => hive.identity.getAgent(id);
  const ask = (authorization: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    hive.questions.ask(agent(worker.agent.id), { authorization, channel: task.channelId, threadId: task.id, ...extra });
  const sessions = new Map<string, string>();
  const wait = (id: string) => {
    if (!sessions.has(id)) sessions.set(id, hive.delivery.openInboxSession(agent(id), crypto.randomUUID()));
    return hive.delivery.wait(agent(id), 1, undefined, { sessionId: sessions.get(id)!, compact: true });
  };
  const openForHuman = () => hive.questions.open(human).items.map(item => item.message.id);
  const notices = () => hive.needsYou.notices().notices;
  /** Ages a request past the brain's deadline, as if it had been asked that long ago. */
  const age = (id: string, by = BRAIN_APPROVAL_TIMEOUT_MS) => updateRows(hive, "question_sets",
    { created_at: Number(readValue(hive, "question_sets", "created_at", { message_id: id })) - by }, { message_id: id });
  return { get hive() { return hive; }, human, brain, worker, task, project, agent, ask, wait, openForHuman, notices, age,
    /** The server stops and starts again on the same database. */
    restart() { hive.db.close(); hive = new Hive(file); sessions.clear(); } };
}

test("a worker's request for a Brain approves action goes to the brain that assigned its task, in the thread, not to Human", async t => {
  const f = fixture(t);
  const asked = f.ask(push, { requestId: "push-1" });
  assert.equal(asked.approver, f.brain.agent.name, "the worker is told who decides");
  const message = f.hive.messageQueries.getMessageById(asked.id);
  assert.deepEqual(message.recipientIds, [f.brain.agent.id], "it wakes the brain, not Human");
  assert.equal(message.threadId, f.task.id);
  assert.match(message.body, new RegExp(`^Authorization request for ${f.brain.agent.name}, the brain that assigned this task\\n1\\. \\[Authorize\\] Push to a branch`));
  assert.deepEqual(message.questionSet!.approver, { id: f.brain.agent.id, name: f.brain.agent.name });
  assert.equal(message.questionSet!.status, "open");
  // Not Human's: neither Human's list of open sets nor Needs you shows it.
  assert.ok(!f.openForHuman().includes(asked.id));
  assert.ok(!f.notices().some(notice => notice.id === `question:${asked.id}`));
  // The brain's compact wait offers it with the marker it decides by.
  const mail = (await f.wait(f.brain.agent.id)).mail!.find(item => item.messageId === asked.id)!;
  assert.deepEqual(mail.authorizationRequest, { ...push, contractVersion: 1 }, "with the task contract it was asked under");
  assert.equal(message.questionSet!.contractVersion, 1);
  assert.match(mail.body!, /^Authorization request for /);
  // A retry answers the same request.
  assert.deepEqual(f.ask(push, { requestId: "push-1" }), { ...asked, duplicate: true });
});

test("who decides follows the rules: Ask me wins, approver names a custom rule's brain or Human, and a brain alone asks Human", t => {
  const f = fixture(t);
  const route = (authorization: Record<string, unknown>) => {
    const asked = f.ask(authorization);
    return [asked.approver, f.hive.messageQueries.getMessageById(asked.id).questionSet!.approver?.name ?? null];
  };
  const brain = f.brain.agent.name;
  // The action's own rule decides; without one, or with Ask me, Human does.
  assert.deepEqual(route({ action: "merge_pull_request", request: "Merge pull request 12" }), ["Human", null]);
  assert.deepEqual(route({ action: "deploy_non_production", request: "Deploy to staging" }), ["Human", null]);
  assert.deepEqual(route({ action: "other", request: "Rerun the flaky CI job" }), ["Human", null]);
  // approver "brain" when only a custom rule leaves it to the brain, naming that rule as the orders of the current
  // revision give it; approver "human" when an Ask me rule also covers it.
  const flaky = { text: "Rerun a flaky CI job", revision: 1 };
  assert.deepEqual(route({ action: "other", request: "Rerun the flaky CI job on main", approver: "brain", rule: flaky }), [brain, brain]);
  assert.deepEqual(route({ ...push, request: "Push a migration", approver: "human" }), ["Human", null]);
  // The brain, and Human should it escalate, read the rule the worker relies on with the request.
  const underRule = f.ask({ action: "other", request: "Rerun the importer's CI job", approver: "brain", rule: flaky });
  const ruled = f.hive.messageQueries.getMessageById(underRule.id);
  assert.deepEqual(ruled.questionSet!.authorization, { action: "other", request: "Rerun the importer's CI job", rule: "Rerun a flaky CI job" });
  assert.equal(ruled.body.split("\n")[1], 'Under the custom rule set to Brain approves: "Rerun a flaky CI job"');
  // The timeline keeps the rule with the request; the redacted export drops it like the request.
  const onTimeline = f.hive.timeline.traceForTask(f.human, f.task.id).events.find(event => event.kind === "message" && event.messageId === underRule.id)!;
  assert.equal(onTimeline.kind === "message" && onTimeline.authorization?.rule, "Rerun a flaky CI job");
  assert.doesNotMatch(JSON.stringify(f.hive.timeline.exportTask(f.human, f.task.id)), /flaky/);
  // An unrelated custom rule set to Brain approves gives the brain nothing: a request must name the rule it relies on.
  assert.throws(() => f.ask({ action: "deploy_non_production", request: "Deploy the CI fix", approver: "brain" }),
    { status: 400, message: /^Only a custom rule leaves "deploy to a non-production environment" to the assigning brain: name the one set to Brain approves/ });
  // Stale orders: a rule read in another revision is refused until the worker rereads the rules, and so is one since removed.
  f.hive.authorization.update(f.human, f.project.id, { expectedRevision: 1, rules: [...RULES.slice(0, 2), { action: "custom", decision: "brain", text: "Restart a stuck preview" }] });
  assert.throws(() => f.ask({ action: "other", request: "Rerun the flaky CI job again", approver: "brain", rule: flaky }),
    { status: 409, message: "The authorization rules changed since revision 1 (now 2): reread them (whoami with orders=true), then ask again" });
  assert.throws(() => f.ask({ action: "other", request: "Rerun the flaky CI job again", approver: "brain", rule: { ...flaky, revision: 2 } }),
    { status: 400, message: /No custom rule "Rerun a flaky CI job" set to Brain approves in revision 2/ });
  f.hive.authorization.update(f.human, f.project.id, { expectedRevision: 2, rules: RULES });
  // Ask me always wins: the worker cannot send it to the brain.
  assert.throws(() => f.ask({ action: "merge_pull_request", request: "Merge it", approver: "brain" }),
    { status: 400, message: /The rules leave "merge a pull request" to Human \(Ask me\)/ });

  // The brain's own request in its task's thread goes to Human when no other brain of the project is online, and says so.
  const own = f.hive.questions.ask(f.agent(f.brain.agent.id), { authorization: push, channel: f.task.channelId, threadId: f.task.id });
  assert.equal(own.approver, "Human");
  const ownMessage = f.hive.messageQueries.getMessageById(own.id);
  assert.deepEqual(ownMessage.recipientIds, ["human"]);
  assert.equal(ownMessage.body.split("\n")[0], "Authorization request for Human (no other brain of this project is online)");
  assert.deepEqual([ownMessage.questionSet!.approver, ownMessage.questionSet!.ruleState], [undefined, { revision: 3, decision: "brain" }]);
  assert.ok(f.openForHuman().includes(own.id));
  assert.equal(f.hive.questions.ask(f.agent(f.brain.agent.id), { authorization: { ...push, approver: "brain" } }).approver, "Human");
});

test("approver brain needs a rule that leaves something to the brain, and a task a brain assigned", t => {
  const f = fixture(t, [{ action: "push_branch", decision: "allow" }]);
  assert.throws(() => f.ask({ action: "other", request: "Rerun CI", approver: "brain" }),
    { status: 400, message: /No rule leaves "another action" to the assigning brain/ });
  assert.throws(() => f.ask({ ...push, approver: "brain" }), { status: 400, message: /No rule leaves "push to a branch other than the default branch"/ });
  // Once the task is over, a worker asks where it works, and nothing goes to a brain.
  f.hive.tasks.control(f.human, f.task.id, { requestId: crypto.randomUUID(), expectedRevision: f.hive.tasks.get(f.human, f.task.id).revision,
    action: { type: "cancel", reason: "Not needed" } });
  assert.throws(() => f.hive.questions.ask(f.agent(f.worker.agent.id), { authorization: { ...push, approver: "brain" }, channel: f.task.channelId }),
    { status: 400, message: /Only a request in the thread of a task a brain assigned you goes to that brain/ });
});

test("the brain approves or denies through decide; the worker receives it, the timeline records it, and only that brain decides once", async t => {
  const f = fixture(t);
  const app = createApp(f.hive);
  const decide = async (token: string, id: string, body: unknown) => {
    const response = await app.request(`/api/agent/questions/${id}/decision`, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() as Record<string, any> };
  };
  const asked = f.ask(push);
  const other = f.hive.identity.join({ role: "brain" });
  // Not the worker, not another brain, not a malformed decision.
  assert.equal((await decide(f.worker.token, asked.id, { decision: "approve" })).status, 403);
  const stranger = await decide(other.token, asked.id, { decision: "approve" });
  assert.ok([403, 404].includes(stranger.status), `another brain is refused (${stranger.status})`);
  assert.equal((await decide(f.brain.token, asked.id, { decision: "maybe" })).status, 400);
  assert.equal((await decide(f.brain.token, asked.id, { decision: "deny", reason: "line\nbreak" })).status, 400);
  assert.equal((await decide(f.brain.token, crypto.randomUUID(), { decision: "approve" })).status, 404);

  const decided = await decide(f.brain.token, asked.id, { decision: "approve", reason: "CI is green and the branch is the task's" });
  assert.equal(decided.status, 200);
  assert.deepEqual({ ...decided.data, id: undefined, seq: undefined }, { ok: true, questionId: asked.id, questionSeq: asked.seq,
    decision: "approved", id: undefined, seq: undefined });
  const answer = f.hive.messageQueries.getMessageById(decided.data.id);
  assert.equal(answer.authorId, f.brain.agent.id);
  assert.equal(answer.eventType, "decision");
  assert.deepEqual(answer.recipientIds, [f.worker.agent.id]);
  assert.equal(answer.threadId, f.task.id);
  assert.equal(answer.body, `${f.brain.agent.name} approved authorization request #${asked.seq}\n"Authorize": "Approve"\nReason: "CI is green and the branch is the task's"`);
  assert.deepEqual(answer.questionAnswer!.authorization, { ...push, decision: "approved", reason: "CI is green and the branch is the task's" });
  const set = f.hive.messageQueries.getMessageById(asked.id).questionSet!;
  assert.equal(set.status, "answered");
  assert.deepEqual(set.approver, { id: f.brain.agent.id, name: f.brain.agent.name, decided: { reason: "CI is green and the branch is the task's" } });

  // The worker receives the decision as it would receive Human's.
  const mail = (await f.wait(f.worker.agent.id)).mail!.find(item => item.messageId === answer.id)!;
  assert.equal(mail.body, `${f.brain.agent.name} approved authorization request #${asked.seq}`);
  assert.equal(mail.questionAnswer!.authorization!.decision, "approved");
  assert.equal(mail.questionAnswer!.authorization!.reason, "CI is green and the branch is the task's");

  // The same decision again answers the same; another is refused, and so is Human now.
  const again = await decide(f.brain.token, asked.id, { decision: "approve", reason: "CI is green and the branch is the task's" });
  assert.deepEqual([again.status, again.data.id, again.data.duplicate], [200, answer.id, true]);
  const changed = await decide(f.brain.token, asked.id, { decision: "deny" });
  assert.deepEqual([changed.status, changed.data.error], [409, "This authorization request was already decided, by you"]);
  assert.throws(() => f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: ["Deny"] }] }), { status: 409 });

  // A denial without a reason reads as one.
  const second = f.ask({ ...push, request: "Push the importer branch again" });
  const denied = f.hive.questions.decide(f.agent(f.brain.agent.id), second.id, { decision: "deny" });
  assert.equal(denied.decision, "denied");
  const deniedAnswer = f.hive.messageQueries.getMessageById(denied.id);
  assert.equal(deniedAnswer.body, `${f.brain.agent.name} denied authorization request #${second.seq}\n"Authorize": "Deny"`);
  assert.deepEqual(deniedAnswer.questionAnswer!.authorization, { ...push, request: "Push the importer branch again", decision: "denied" });

  // Human may decide a request still with the brain; the brain is then told who did.
  const third = f.ask({ ...push, request: "Push the docs branch" });
  f.hive.questions.answer(f.human, third.id, { answers: [{ selected: ["Approve"] }] });
  assert.throws(() => f.hive.questions.decide(f.agent(f.brain.agent.id), third.id, { decision: "deny" }),
    { status: 409, message: "This authorization request was already decided, by Human" });
  assert.deepEqual(f.hive.messageQueries.getMessageById(third.id).questionSet!.approver, { id: f.brain.agent.id, name: f.brain.agent.name });
  // An ordinary request (Human's) is not the brain's to decide.
  const human = f.ask({ action: "merge_pull_request", request: "Merge pull request 12" });
  assert.throws(() => f.hive.questions.decide(f.agent(f.brain.agent.id), human.id, { decision: "approve" }), { status: 403, message: /not yours to decide/ });

  // The timeline records the request, who it was for, and the brain's decision with its reason.
  const events = f.hive.timeline.traceForTask(f.human, f.task.id).events
    .flatMap(event => event.kind === "message" && event.authorization ? [event] : []).sort((a, b) => a.seq - b.seq);
  assert.deepEqual(events.slice(0, 2).map(event => [event.authorName, event.eventType, event.authorization]), [
    [f.worker.agent.name, "question", { ...push, approver: { name: f.brain.agent.name } }],
    [f.brain.agent.name, "decision", { ...push, decision: "approved", questionId: asked.id, questionSeq: asked.seq,
      reason: "CI is green and the branch is the task's" }],
  ]);
  // The redacted export keeps that a brain was to decide, never its name or its reason.
  const exported = f.hive.timeline.exportTask(f.human, f.task.id);
  const redacted = exported.events.flatMap(event => event.kind === "message" && event.authorization ? [event.authorization] : []);
  assert.deepEqual(redacted.slice(0, 2), [{ action: "push_branch", approver: {} },
    { action: "push_branch", decision: "approved", questionId: asked.id, questionSeq: asked.seq }]);
  assert.doesNotMatch(JSON.stringify(exported), /CI is green|Push the importer branch/);
  assert.ok(!JSON.stringify(exported).includes(f.brain.agent.name));
});

test("a request the brain does not decide in time escalates to Human, in Needs you, and the brain may no longer decide it", t => {
  const f = fixture(t);
  const asked = f.ask(push);
  const created = f.hive.messageQueries.getMessageById(asked.id).createdAt;
  assert.equal(f.hive.questions.escalate(created + BRAIN_APPROVAL_TIMEOUT_MS - 1), 0, "not before its time");
  const published: string[] = [];
  f.hive.bus.on("question", ({ message }) => published.push(message.id));
  assert.equal(f.hive.questions.escalate(created + BRAIN_APPROVAL_TIMEOUT_MS), 1);
  assert.deepEqual(published, [asked.id], "the card in the thread takes the new state");
  assert.equal(f.hive.questions.escalate(created + 2 * BRAIN_APPROVAL_TIMEOUT_MS), 0, "once");
  const set = f.hive.messageQueries.getMessageById(asked.id).questionSet!;
  assert.deepEqual(set.approver, { id: f.brain.agent.id, name: f.brain.agent.name,
    escalated: { at: created + BRAIN_APPROVAL_TIMEOUT_MS, reason: "timeout" } });
  assert.equal(set.status, "open");
  // Human's card says why it came: the rule is Brain approves, not a rule that allows it (so Human may make it one).
  assert.deepEqual(set.ruleState, { revision: 1, decision: "brain" });
  // Now Human's: listed, notified with the reason first, and the worker is told Human decides when it retries.
  assert.ok(f.openForHuman().includes(asked.id));
  const notice = f.notices().find(entry => entry.id === `question:${asked.id}`)!;
  assert.deepEqual([notice.title, notice.body], [`${f.worker.agent.name} asks for authorization · acme`,
    `${f.brain.agent.name} did not answer · Push to a branch other than the default branch: Push the importer branch`]);
  assert.throws(() => f.hive.questions.decide(f.agent(f.brain.agent.id), asked.id, { decision: "approve" }),
    { status: 409, message: "This authorization request went to Human: you did not decide it within 10 minutes" });
  const done = f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: ["Approve"] }] });
  assert.equal(done.answer.body.split("\n")[0], `Human approved authorization request #${asked.seq}`);
  assert.ok(!f.openForHuman().includes(asked.id));
  // The timeline keeps when and why it went to Human.
  const request = f.hive.timeline.traceForTask(f.human, f.task.id).events
    .find(event => event.kind === "message" && event.messageId === asked.id)!;
  assert.deepEqual(request.kind === "message" && request.authorization, { ...push,
    approver: { name: f.brain.agent.name, escalated: { at: created + BRAIN_APPROVAL_TIMEOUT_MS, reason: "timeout" } } });
  const redacted = f.hive.timeline.exportTask(f.human, f.task.id).events.find(event => event.kind === "message" && event.messageId === asked.id)!;
  assert.deepEqual(redacted.kind === "message" && redacted.authorization,
    { action: "push_branch", approver: { escalated: { at: created + BRAIN_APPROVAL_TIMEOUT_MS, reason: "timeout" } } });
});

test("an offline brain sends the request to Human: at once when it asks, and as soon as the brain goes offline later", t => {
  const f = fixture(t);
  const waiting = f.ask(push);
  f.hive.identity.setOffline(f.brain.agent.id);
  // The sweep escalates a waiting request as soon as its brain is offline, whatever its age.
  const at = Date.now();
  assert.equal(f.hive.questions.escalate(at), 1);
  assert.equal(f.hive.messageQueries.getMessageById(waiting.id).questionSet!.approver!.escalated!.reason, "offline");
  assert.throws(() => f.hive.questions.decide(f.agent(f.brain.agent.id), waiting.id, { decision: "approve" }),
    { status: 409, message: "This authorization request went to Human: you were offline, or could no longer read it" });
  assert.match(f.notices().find(entry => entry.id === `question:${waiting.id}`)!.body, new RegExp(`^${f.brain.agent.name} is offline or out of the conversation · `));

  // Asked while the brain is offline: straight to Human, marked as escalated, and its body says why.
  const asked = f.ask({ ...push, request: "Push the docs branch" });
  assert.equal(asked.approver, "Human");
  const message = f.hive.messageQueries.getMessageById(asked.id);
  assert.deepEqual(message.recipientIds, ["human"]);
  assert.match(message.body, new RegExp(`^Authorization request for Human \\(${f.brain.agent.name}, the brain that assigned this task, is offline\\)\\n`));
  assert.equal(message.questionSet!.approver!.escalated!.reason, "offline");
  assert.equal(message.questionSet!.approver!.escalated!.at, message.createdAt);
  assert.ok(f.openForHuman().includes(asked.id));
});

test("the deadline holds at the decision itself: before the sweep comes by, and after a restart", t => {
  const f = fixture(t);
  const late = f.ask(push);
  f.age(late.id);
  // No sweep ran: deciding it now sends it to Human, and the brain is refused.
  assert.throws(() => f.hive.questions.decide(f.agent(f.brain.agent.id), late.id, { decision: "approve" }),
    { status: 409, message: "This authorization request went to Human: you did not decide it within 10 minutes" });
  const set = f.hive.messageQueries.getMessageById(late.id).questionSet!;
  assert.deepEqual([set.status, set.answers, set.approver!.escalated!.reason], ["open", undefined, "timeout"]);
  assert.ok(f.openForHuman().includes(late.id), "it is Human's now");
  assert.ok(f.notices().some(notice => notice.id === `question:${late.id}`));

  // A request that passed its deadline while the server was stopped is refused the same way after the restart.
  const asked = f.ask({ ...push, request: "Push the docs branch" });
  f.restart();
  f.age(asked.id, BRAIN_APPROVAL_TIMEOUT_MS + 60_000);
  assert.throws(() => f.hive.questions.decide(f.agent(f.brain.agent.id), asked.id, { decision: "deny" }), { status: 409 });
  assert.equal(f.hive.messageQueries.getMessageById(asked.id).questionSet!.approver!.escalated!.reason, "timeout");
  // Just within the deadline, the brain still decides.
  const inTime = f.ask({ ...push, request: "Push the fixtures branch" });
  f.age(inTime.id, BRAIN_APPROVAL_TIMEOUT_MS - 60_000);
  assert.equal(f.hive.questions.decide(f.agent(f.brain.agent.id), inTime.id, { decision: "approve" }).decision, "approved");
});

test("the server escalates at once when the brain goes offline, and at start what passed its deadline while it was stopped", { timeout: 15_000 }, async t => {
  const f = fixture(t);
  const overdue = f.ask(push), waiting = f.ask({ ...push, request: "Push the docs branch" });
  f.age(overdue.id);
  const server = startServer({ port: 0, hive: f.hive, shutdownGraceMs: 1_000 });
  t.after(() => server.shutdown());
  // At start, before any sweep: the overdue request is Human's, the other still the brain's.
  assert.equal(f.hive.messageQueries.getMessageById(overdue.id).questionSet!.approver!.escalated!.reason, "timeout");
  assert.equal(f.hive.messageQueries.getMessageById(waiting.id).questionSet!.approver!.escalated, undefined);
  const base = `http://127.0.0.1:${await server.ready}`;
  const agentPost = async (token: string, url: string, body: unknown) => {
    const response = await fetch(base + url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() as Record<string, any> };
  };
  // The brain goes offline (the presence sweep found it silent): its request goes to Human now, not at the next sweep,
  // so coming back does not let it decide.
  f.hive.identity.setOffline(f.brain.agent.id);
  assert.equal(f.hive.messageQueries.getMessageById(waiting.id).questionSet!.approver!.escalated!.reason, "offline");
  const back = await agentPost(f.brain.token, `/api/agent/questions/${waiting.id}/decision`, { decision: "approve" });
  assert.deepEqual([back.status, back.data.error], [409, "This authorization request went to Human: you were offline, or could no longer read it"]);
  assert.equal(f.agent(f.brain.agent.id).online, true, "the brain is back online");
  assert.equal(f.hive.messageQueries.getMessageById(waiting.id).questionSet!.answers, undefined, "nothing was decided");
  await server.shutdown();
});

test("a request the brain decides stays bound to its task: reassignment closes it, and a closed one never escalates", t => {
  const f = fixture(t);
  const replacement = f.hive.identity.join({ role: "worker", seniority: "mid" });
  // A shared channel both workers are members of, so a reassignment keeps the first worker in it.
  const channel = f.hive.channels.createChannel(f.agent(f.brain.agent.id), { name: "importer", type: "private",
    memberNames: [f.worker.agent.name, replacement.agent.name] });
  const task = f.hive.tasks.assign(f.agent(f.brain.agent.id), { requestId: "assign-2", worker: f.worker.agent.name, channel: channel.id,
    contract }).task as TaskSnapshot;
  const asked = f.hive.questions.ask(f.agent(f.worker.agent.id), { authorization: push, channel: channel.id, threadId: task.id });
  assert.equal(asked.approver, f.brain.agent.name);
  f.hive.tasks.event(f.agent(f.brain.agent.id), task.id, { requestId: "revise-1", expectedRevision: task.revision,
    action: { type: "revise", reason: "Hand it over", worker: replacement.agent.name, contract } });
  assert.equal(f.hive.messageQueries.getMessageById(asked.id).questionSet!.status, "closed");
  assert.throws(() => f.hive.questions.decide(f.agent(f.brain.agent.id), asked.id, { decision: "approve" }),
    { status: 409, message: /this authorization request is closed/ });
  assert.equal(f.hive.questions.escalate(Date.now() + 2 * BRAIN_APPROVAL_TIMEOUT_MS), 0);
  assert.ok(!f.openForHuman().includes(asked.id));
});

test("a worker's request is bound to the contract it was asked under: a revision to the same worker closes it", t => {
  const f = fixture(t);
  const forBrain = f.ask(push), forHuman = f.ask({ action: "merge_pull_request", request: "Merge pull request 12" });
  const own = f.hive.questions.ask(f.agent(f.brain.agent.id), { authorization: { action: "deploy_non_production", request: "Deploy to staging" },
    channel: f.task.channelId, threadId: f.task.id });
  // The brain replaces the contract and keeps the worker: what the worker asked under the old contract is closed.
  const revised = f.hive.tasks.event(f.agent(f.brain.agent.id), f.task.id, { requestId: "revise-same", expectedRevision: f.task.revision,
    action: { type: "revise", reason: "Narrow the scope", worker: f.worker.agent.name, contract: { ...contract, objective: "Ship the CSV importer" } } });
  assert.equal(revised.task.contractVersion, 2);
  for (const id of [forBrain.id, forHuman.id]) assert.equal(f.hive.messageQueries.getMessageById(id).questionSet!.status, "closed", id);
  assert.throws(() => f.hive.questions.decide(f.agent(f.brain.agent.id), forBrain.id, { decision: "approve" }),
    { status: 409, message: /this authorization request is closed/ });
  assert.throws(() => f.hive.questions.answer(f.human, forHuman.id, { answers: [{ selected: ["Approve"] }] }), { status: 409 });
  assert.equal(f.hive.questions.escalate(Date.now() + 2 * BRAIN_APPROVAL_TIMEOUT_MS), 0, "a closed request never escalates");
  assert.ok(!f.openForHuman().includes(forHuman.id));
  // The brain's own request stays open: the brain revised the contract itself.
  assert.equal(f.hive.messageQueries.getMessageById(own.id).questionSet!.status, "open");
  // Under the new contract the worker asks again, and that request is open, for the brain, with the new version.
  const again = f.ask({ ...push, request: "Push the CSV importer branch" });
  const set = f.hive.messageQueries.getMessageById(again.id).questionSet!;
  assert.deepEqual([set.status, set.contractVersion, again.approver], ["open", 2, f.brain.agent.name]);
});

test("a brain's own request under Brain approves goes to another online brain of the project, never back to the brain asking (#542)", async t => {
  const f = fixture(t, [...RULES, { action: "open_pull_request", decision: "allow" }]);
  const atlas = f.brain.agent, vega = f.hive.identity.join({ role: "brain" }).agent;
  const brains = f.hive.channels.getChannel("brains", f.project.id), general = f.hive.channels.getChannel("general", f.project.id);
  markInboxRead(f.hive);
  const ask = (authorization: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    f.hive.questions.ask(f.agent(atlas.id), { authorization, ...extra });
  const draft = { action: "push_branch", request: "Push the importer branch and open it as a draft pull request" } as const;

  // Asked in its DM with Human, which Vega cannot read: posted in #brains, addressed to Vega, who decides it there.
  const asked = ask(draft, { requestId: "own-1" });
  assert.deepEqual([asked.approver, asked.channelId, asked.rootId], [vega.name, brains.id, asked.id]);
  const message = f.hive.messageQueries.getMessageById(asked.id);
  assert.deepEqual(message.recipientIds, [vega.id], "it wakes Vega, not Human");
  assert.equal(message.body.split("\n")[0], `Authorization request for ${vega.name}, another brain of this project`);
  assert.deepEqual(message.questionSet!.approver, { id: vega.id, name: vega.name, peer: true });
  assert.deepEqual(message.questionSet!.ruleState, { revision: 1, decision: "brain" });
  assert.ok(!f.openForHuman().includes(asked.id), "not Human's");
  assert.ok(!f.notices().some(notice => notice.id === `question:${asked.id}`));
  assert.deepEqual(ask(draft, { requestId: "own-1" }), { ...asked, duplicate: true }, "a retry answers the same request");
  const mail = (await f.wait(vega.id)).mail!.find(item => item.messageId === asked.id)!;
  assert.deepEqual(mail.authorizationRequest, draft, "no task contract: the request is the brain's own");
  // Never the brain asking.
  assert.throws(() => f.hive.questions.decide(f.agent(atlas.id), asked.id, { decision: "approve" }), { status: 403, message: /not yours to decide/ });
  const decided = f.hive.questions.decide(f.agent(vega.id), asked.id, { decision: "approve", reason: "The branch is the importer's" });
  const answer = f.hive.messageQueries.getMessageById(decided.id);
  assert.deepEqual([answer.authorId, answer.channelId, answer.threadId, answer.recipientIds], [vega.id, brains.id, asked.id, [atlas.id]]);
  assert.equal(answer.body.split("\n")[0], `${vega.name} approved authorization request #${asked.seq}`);
  const received = (await f.wait(atlas.id)).mail!.find(item => item.messageId === answer.id)!;
  assert.deepEqual(received.questionAnswer!.authorization, { ...draft, decision: "approved", reason: "The branch is the importer's" });
  assert.deepEqual(f.hive.messageQueries.getMessageById(asked.id).questionSet!.approver,
    { id: vega.id, name: vega.name, peer: true, decided: { reason: "The branch is the importer's" } });

  // Asked where Vega reads (#general, #brains), it stays there.
  for (const channel of [general, brains]) {
    const here = ask({ ...push, request: `Push from ${channel.name}` }, { channel: channel.id });
    assert.deepEqual([here.approver, here.channelId], [vega.name, channel.id], channel.name);
  }
  // In its task's thread, a DM with its worker Vega cannot read: in #brains too, where Vega decides it.
  const inTask = ask({ ...push, request: "Push the task's branch" }, { channel: f.task.channelId, threadId: f.task.id });
  assert.deepEqual([inTask.approver, inTask.channelId, inTask.rootId], [vega.name, brains.id, inTask.id]);
  // A custom rule set to Brain approves covers a brain's request too, named as a worker names it.
  const flaky = f.hive.messageQueries.getMessageById(ask({ action: "other", request: "Rerun the importer's CI job", approver: "brain",
    rule: { text: "Rerun a flaky CI job", revision: 1 } }).id);
  assert.deepEqual([flaky.recipientIds, flaky.questionSet!.authorization!.rule], [[vega.id], "Rerun a flaky CI job"]);
  assert.equal(flaky.body.split("\n")[1], 'Under the custom rule set to Brain approves: "Rerun a flaky CI job"');
  // What a rule does not leave to a brain goes to Human, as before: Ask me, Allowed (asked anyway), no rule.
  for (const action of ["merge_pull_request", "open_pull_request", "deploy_non_production"] as const) {
    const human = ask({ action, request: `${action} for the importer` });
    assert.deepEqual([human.approver, f.hive.messageQueries.getMessageById(human.id).recipientIds], ["Human", ["human"]], action);
  }
  assert.throws(() => ask({ action: "deploy_non_production", request: "Deploy the importer", approver: "brain" }),
    { status: 400, message: /^Only a custom rule leaves "deploy to a non-production environment" to another brain: / });

  // Vega goes offline: every request still with it goes to Human, and a new one has no other brain to go to.
  const waiting = ask({ ...push, request: "Push the docs branch" });
  f.hive.identity.setOffline(vega.id);
  assert.equal(f.hive.questions.escalate(), 5, "the four asked where Vega reads or in #brains, and this one");
  assert.deepEqual(f.hive.messageQueries.getMessageById(waiting.id).questionSet!.approver!.escalated!.reason, "offline");
  assert.ok(f.openForHuman().includes(waiting.id));
  assert.match(f.notices().find(entry => entry.id === `question:${waiting.id}`)!.body, new RegExp(`^${vega.name} is offline or out of the conversation · `));
  const alone = ask({ ...push, request: "Push the fixtures branch" });
  assert.deepEqual([alone.approver, alone.channelId], ["Human", f.hive.channels.openDm(f.agent(atlas.id), "Human").id]);
  assert.equal(f.hive.messageQueries.getMessageById(alone.id).body.split("\n")[0],
    "Authorization request for Human (no other brain of this project is online)");
});

test("a brain's own request posted in #brains stays bound to the task it was asked about: cancelling the task closes it (#542)", t => {
  const f = fixture(t);
  const atlas = f.brain.agent, vega = f.hive.identity.join({ role: "brain" }).agent;
  const brains = f.hive.channels.getChannel("brains", f.project.id);
  // Asked in its task's thread, a DM with its worker Vega cannot read: posted in #brains, outside the thread.
  const inTask = f.hive.questions.ask(f.agent(atlas.id), { authorization: push, channel: f.task.channelId, threadId: f.task.id });
  assert.deepEqual([inTask.approver, inTask.channelId, inTask.rootId], [vega.name, brains.id, inTask.id]);
  // Asked about no task: bound to nothing.
  const free = f.hive.questions.ask(f.agent(atlas.id), { authorization: { ...push, request: "Push the docs branch" } });
  assert.deepEqual([free.approver, free.channelId], [vega.name, brains.id]);

  f.hive.tasks.control(f.human, f.task.id, { requestId: crypto.randomUUID(), expectedRevision: f.hive.tasks.get(f.human, f.task.id).revision,
    action: { type: "cancel", reason: "Not needed" } });
  const status = (id: string) => f.hive.messageQueries.getMessageById(id).questionSet!.status;
  assert.deepEqual([status(inTask.id), status(free.id)], ["closed", "open"]);
  // Neither Vega nor Human may decide it any more, and it never escalates: not after the deadline, nor once Vega is away.
  assert.throws(() => f.hive.questions.decide(f.agent(vega.id), inTask.id, { decision: "approve" }),
    { status: 409, message: /no longer works on this task, or it was cancelled or rejected: this authorization request is closed/ });
  assert.throws(() => f.hive.questions.answer(f.human, inTask.id, { answers: [{ selected: ["Approve"] }] }), { status: 409 });
  f.hive.identity.setOffline(vega.id);
  assert.equal(f.hive.questions.escalate(Date.now() + 2 * BRAIN_APPROVAL_TIMEOUT_MS), 1, "only the request about no task");
  assert.ok(f.openForHuman().includes(free.id));
  assert.ok(!f.openForHuman().includes(inTask.id));
  assert.equal(f.hive.messageQueries.getMessageById(inTask.id).questionSet!.approver!.escalated, undefined);
});

test("a request goes to Human once the brain deciding it can no longer read it: its task's thread moved to a replacement's channel", t => {
  const f = fixture(t);
  const atlas = f.brain.agent, vega = f.hive.identity.join({ role: "brain" }).agent;
  // A task in a channel Vega reads: Atlas's own request stays in the thread, for Vega; the worker's goes to Atlas.
  const shared = f.hive.channels.createChannel(f.agent(atlas.id), { name: "importer", type: "private",
    memberNames: [f.worker.agent.name, vega.name] });
  const task = f.hive.tasks.assign(f.agent(atlas.id), { requestId: "assign-shared", worker: f.worker.agent.name, channel: shared.id,
    contract }).task as TaskSnapshot;
  const own = f.hive.questions.ask(f.agent(atlas.id), { authorization: push, channel: shared.id, threadId: task.id });
  assert.deepEqual([own.approver, own.channelId, own.rootId], [vega.name, shared.id, task.id]);
  const workers = f.hive.questions.ask(f.agent(f.worker.agent.id), { authorization: { ...push, request: "Push the fixtures" },
    channel: shared.id, threadId: task.id });
  assert.equal(workers.approver, atlas.name);
  // Elsewhere, Vega keeps reading what it decides.
  const elsewhere = f.hive.questions.ask(f.agent(atlas.id), { authorization: { ...push, request: "Push the docs branch" } });
  assert.equal(f.hive.questions.escalate(), 0, "every brain reads what it decides");

  // Atlas replaces the worker: the task's thread moves to a fresh private channel Vega is not in.
  const fresh = f.hive.channels.createChannel(f.agent(atlas.id), { name: "importer-2", type: "private", memberNames: [f.worker.agent.name] });
  f.hive.tasks.rehomeForReplacement(f.agent(atlas.id), task.id, fresh.id);
  assert.equal(f.hive.messageQueries.getMessageById(own.id).channelId, fresh.id);
  // The sweep sends it to Human at once, as for a brain that went offline; Atlas still reads its worker's request.
  assert.equal(f.hive.questions.escalate(), 1);
  const set = f.hive.messageQueries.getMessageById(own.id).questionSet!;
  assert.deepEqual([set.status, set.approver!.escalated!.reason], ["open", "offline"]);
  assert.deepEqual([workers.id, elsewhere.id].map(id => f.hive.messageQueries.getMessageById(id).questionSet!.approver!.escalated), [undefined, undefined]);
  assert.ok(f.openForHuman().includes(own.id));
  assert.match(f.notices().find(entry => entry.id === `question:${own.id}`)!.body, new RegExp(`^${vega.name} is offline or out of the conversation · `));
  // Vega cannot reach it any more; Human decides it, and the answer reaches Atlas in the task's thread.
  assert.throws(() => f.hive.questions.decide(f.agent(vega.id), own.id, { decision: "approve" }), { status: 404 });
  const { answer } = f.hive.questions.answer(f.human, own.id, { answers: [{ selected: ["Approve"] }] });
  assert.deepEqual([answer.channelId, answer.threadId, answer.recipientIds], [fresh.id, task.id, [atlas.id]]);
});

test("the brain chosen for another brain's request reads the conversation it is asked in, then is the one heard from last", t => {
  const f = fixture(t);
  const atlas = f.brain.agent;
  const vega = f.hive.identity.join({ role: "brain" }).agent, orion = f.hive.identity.join({ role: "brain" }).agent;
  const removed = f.hive.identity.join({ role: "brain" }).agent;
  f.hive.identity.removeAgent(f.human, removed.name);
  const seen = (id: string, at: number) => updateRows(f.hive, "agents", { last_seen_at: at }, { id });
  seen(vega.id, Date.now() - 60_000); seen(orion.id, Date.now());
  // Even marked online and heard from last, a removed brain never decides.
  updateRows(f.hive, "agents", { online: 1, last_seen_at: Date.now() + 60_000 }, { id: removed.id });
  const room = f.hive.channels.createChannel(f.agent(atlas.id), { name: "release", type: "private", memberNames: [vega.name] });
  const ask = (request: string, extra: Record<string, unknown> = {}) =>
    f.hive.questions.ask(f.agent(atlas.id), { authorization: { ...push, request }, ...extra });
  // Only Vega reads the release channel: Vega decides, there, though Orion was heard from since.
  assert.deepEqual([ask("Push the release branch", { channel: room.id }).approver, ask("Push it again", { channel: room.id }).channelId],
    [vega.name, room.id]);
  // Both read #brains: the one heard from last.
  assert.equal(ask("Push the importer branch").approver, orion.name);
  seen(vega.id, Date.now() + 1_000);
  assert.equal(ask("Push the docs branch").approver, vega.name);
});
