import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { AuthorizationRule } from "../shared/authorization.ts";
import type { TaskContract, TaskEnvelope, TaskSnapshot } from "../shared/tasks.ts";
import { WAIT_MAX_BYTES, type Message, type WaitMailItem } from "../shared/types.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { countRows, listRows, markInboxRead } from "./test-fixtures.ts";
import { waitWireBytes } from "./wait-format.ts";

const contract: TaskContract = { objective: "Ship the importer", scope: [], nonGoals: [], acceptanceCriteria: ["Tests pass"],
  dependencies: [], evidenceSeqs: [] };
const merge: AuthorizationRule = { action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: false };

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-authorization-"));
  const file = path.join(dir, "hive.db"); let hive = new Hive(file);
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const brain = hive.identity.join({ role: "brain" }), worker = hive.identity.join({ role: "worker", seniority: "mid" });
  markInboxRead(hive);
  const sessions = new Map<string, string>();
  const session = (agentId: string) => {
    if (!sessions.has(agentId)) sessions.set(agentId, hive.delivery.openInboxSession(hive.identity.getAgent(agentId), crypto.randomUUID()));
    return sessions.get(agentId)!;
  };
  const wait = (agentId: string) => hive.delivery.wait(hive.identity.getAgent(agentId), 1, undefined, { sessionId: session(agentId), compact: true });
  const project = () => hive.projects.getProjectBySlug("acme");
  return { get hive() { return hive; }, get human() { return hive.identity.getAgent("human"); }, brain, worker, wait, project,
    reopen() { hive.db.close(); hive = new Hive(file); sessions.clear(); } };
}

test("a project has no rules until Human saves some: nothing is allowed, and the list is saved whole, in order, once per revision", t => {
  const f = fixture(t), id = f.project().id;
  assert.deepEqual(f.hive.authorization.get(id), { projectId: id, revision: 0, updatedAt: null, rules: [] });
  assert.deepEqual(f.hive.authorization.snapshot(id), { revision: 0, rules: [] });
  assert.deepEqual(f.hive.authorization.snapshot(null), { revision: 0, rules: [] });

  const saved = f.hive.authorization.update(f.human, id, { expectedRevision: 0, rules: [
    { action: "custom", decision: "ask", text: "  Touch the production database  " },
    { action: "deploy_non_production", decision: "allow" },
    { action: "merge_pull_request", decision: "allow", requireCiGreen: true },
    { action: "custom", decision: "allow", text: "Rerun a flaky CI job" },
  ] });
  // Catalog actions come first, in catalog order; an allowed merge states both conditions; custom rules keep Human's order.
  assert.deepEqual(saved.rules, [
    { action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: false },
    { action: "deploy_non_production", decision: "allow" },
    { action: "custom", decision: "ask", text: "Touch the production database" },
    { action: "custom", decision: "allow", text: "Rerun a flaky CI job" },
  ]);
  assert.equal(saved.revision, 1);
  assert.equal(typeof saved.updatedAt, "number");

  // Another window still holding revision 0 cannot overwrite it.
  assert.throws(() => f.hive.authorization.update(f.human, id, { expectedRevision: 0, rules: [] }),
    { status: 409, message: /changed since you opened them/ });
  const cleared = f.hive.authorization.update(f.human, id, { expectedRevision: 1, rules: [] });
  assert.deepEqual([cleared.revision, cleared.rules], [2, []]);
  f.reopen();
  assert.equal(f.hive.authorization.get(id).revision, 2, "the rules survive a restart");

  for (const actor of [f.brain.agent, f.worker.agent])
    assert.throws(() => f.hive.authorization.update(f.hive.identity.getAgent(actor.id), id, { expectedRevision: 2, rules: [] }),
      { status: 403, message: "Only Human sets authorization rules" });
  assert.throws(() => f.hive.authorization.get("missing"), { status: 404 });
});

test("rules are validated before anything is written, with the reason", t => {
  const f = fixture(t), id = f.project().id;
  const refused = (rules: unknown[], reason: RegExp) =>
    assert.throws(() => f.hive.authorization.update(f.human, id, { expectedRevision: 0, rules }), { status: 400, message: reason });
  refused([{ action: "push_branch", decision: "allow" }, { action: "push_branch", decision: "ask" }], /more than one rule/);
  refused([{ action: "custom", decision: "allow" }], /rules\.0\.text: A custom rule needs its text/);
  refused([{ action: "push_branch", decision: "allow", text: "Push" }], /Only a custom rule has text/);
  refused([{ action: "push_branch", decision: "allow", requireCiGreen: true }], /Only the merge rule has conditions/);
  refused([{ action: "merge_pull_request", decision: "ask", requireCiGreen: true }], /Conditions apply to an allowed merge only/);
  refused([{ action: "custom", decision: "allow", text: "Deploy\nto production" }], /one line of visible text/);
  refused([{ action: "custom", decision: "allow", text: "x".repeat(241) }], /rules\.0\.text/);
  refused([{ action: "custom", decision: "allow", text: "Rerun CI" }, { action: "custom", decision: "ask", text: "rerun  ci" }], /same text/);
  refused(Array.from({ length: 9 }, (_, index) => ({ action: "custom", decision: "allow", text: `Rule ${index}` })), /At most 8 custom rules/);
  refused([{ action: "delete_repository", decision: "allow" }], /rules\.0\.action/);
  refused([{ action: "push_branch", decision: "always" }], /rules\.0\.decision/);
  assert.throws(() => f.hive.authorization.update(f.human, id, { expectedRevision: 0, rules: [], extra: true }), { status: 400 });
  assert.equal(countRows(f.hive, "authorization_rules"), 0);
  // Every catalog action plus eight custom rules is the most a project holds.
  const full = f.hive.authorization.update(f.human, id, { expectedRevision: 0, rules: [
    merge, { action: "push_branch", decision: "allow" }, { action: "open_pull_request", decision: "ask" }, { action: "deploy_non_production", decision: "ask" },
    ...Array.from({ length: 8 }, (_, index) => ({ action: "custom", decision: "allow", text: `Rule ${index}` })),
  ] });
  assert.equal(full.rules.length, 12);
});

test("standing orders carry the project's rules: on a first join and on every whoami with orders, never another project's", async t => {
  const f = fixture(t), app = createApp(f.hive);
  const request = async (method: string, url: string, body?: unknown, token?: string) => {
    const response = await app.request(url, { method, headers: { "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, any> };
  };
  // Human's routes: read, save (whole list, fenced by revision), and agents refused.
  const empty = await request("GET", "/api/ui/projects/acme/authorization-rules");
  assert.deepEqual([empty.status, empty.data.rules.revision, empty.data.rules.rules], [200, 0, []]);
  assert.equal((await request("GET", "/api/ui/projects/acme/authorization-rules", undefined, f.brain.token)).status, 403);
  assert.equal((await request("PUT", "/api/ui/projects/acme/authorization-rules", { expectedRevision: 0, rules: [] }, f.worker.token)).status, 403);
  assert.equal((await request("GET", "/api/ui/projects/missing/authorization-rules")).status, 404);
  const bad = await request("PUT", "/api/ui/projects/acme/authorization-rules", { expectedRevision: 0, rules: [{ action: "custom", decision: "allow" }] });
  assert.deepEqual([bad.status, bad.data.error], [400, "Invalid authorization rules: rules.0.text: A custom rule needs its text"]);

  const before = await request("GET", "/api/agent/me?orders=1", undefined, f.worker.token);
  assert.match(before.data.standingOrders, /## Authorization rules \(project acme, revision 0\)\n.*\n- No rules: ask Human before every such action\./);

  const saved = await request("PUT", "/api/ui/projects/acme/authorization-rules", { expectedRevision: 0, rules: [merge,
    { action: "custom", decision: "allow", text: "Rerun a flaky CI job" }] });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.rules.revision, 1);
  const stale = await request("PUT", "/api/ui/projects/acme/authorization-rules", { expectedRevision: 0, rules: [] });
  assert.equal(stale.status, 409);

  // A running agent reads the change on its next whoami with orders; without orders nothing is resent.
  for (const token of [f.brain.token, f.worker.token]) {
    const orders = (await request("GET", "/api/agent/me?orders=1", undefined, token)).data.standingOrders as string;
    assert.match(orders, /## Authorization rules \(project acme, revision 1\)/);
    assert.match(orders, /- Allowed without asking: merge a pull request, only when its CI checks are green\./);
    assert.match(orders, /- Allowed without asking \(Human's words\): Rerun a flaky CI job/);
    assert.doesNotMatch(orders, /No rules/);
  }
  const me = (await request("GET", "/api/agent/me", undefined, f.worker.token)).data;
  assert.deepEqual([me.standingOrders, me.authorizationRevision, me.ordersRef], [undefined, 1, undefined]);

  // A new agent gets them with its first join; another project's agents never see them.
  const joined = await request("POST", "/api/agent/join", { role: "worker", seniority: "junior", project: "acme" });
  assert.match(joined.data.standingOrders, /revision 1\)[\s\S]*Rerun a flaky CI job/);
  assert.equal(joined.data.authorizationRevision, 1);
  f.hive.projects.createProject(f.human, { name: "Other", slug: "other" });
  const other = await request("POST", "/api/agent/join", { role: "brain", project: "other" });
  assert.match(other.data.standingOrders, /## Authorization rules \(project other, revision 0\)/);
  assert.doesNotMatch(other.data.standingOrders, /Rerun a flaky CI job/);
});

test("a returning agent learns the current revision, so rules Human revoked since are never reported unchanged", async t => {
  const f = fixture(t), app = createApp(f.hive), id = f.project().id;
  const request = async (method: string, url: string, body?: unknown, token?: string) => {
    const response = await app.request(url, { method, headers: { "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, any> };
  };
  // The worker reads revision 1, which allows merging; Human then revokes it in revision 2.
  f.hive.authorization.update(f.human, id, { expectedRevision: 0, rules: [merge] });
  const held = (await request("GET", "/api/agent/me?orders=1", undefined, f.worker.token)).data;
  assert.equal(held.authorizationRevision, 1);
  assert.match(held.standingOrders, /revision 1\)[\s\S]*Allowed without asking: merge a pull request/);
  f.hive.authorization.update(f.human, id, { expectedRevision: 1, rules: [{ action: "merge_pull_request", decision: "ask" }] });

  // Both kinds of return name revision 2 and claim nothing about the orders the agent holds.
  const byToken = await request("POST", "/api/agent/join", { role: "worker" }, f.worker.token);
  const byName = await request("POST", "/api/agent/join", { role: "worker", resume: f.worker.agent.name, project: "acme" });
  for (const back of [byToken, byName]) {
    assert.equal(back.status, 200);
    assert.deepEqual([back.data.created, back.data.agent.id, back.data.standingOrders, back.data.ordersRef, back.data.authorizationRevision],
      [false, f.worker.agent.id, undefined, undefined, 2]);
  }
  // The orders it then rereads hold the revocation.
  const fresh = (await request("GET", "/api/agent/me?orders=1", undefined, byName.data.token)).data;
  assert.equal(fresh.authorizationRevision, 2);
  assert.match(fresh.standingOrders, /## Authorization rules \(project acme, revision 2\)\n[\s\S]*- Ask Human first: merge a pull request\./);
  assert.doesNotMatch(fresh.standingOrders, /Allowed without asking/);
});

test("a task assignment and each revision carry the rules in force when they were sent", t => {
  const f = fixture(t), id = f.project().id;
  const assigned = f.hive.tasks.assign(f.brain.agent, { requestId: "assign-1", worker: f.worker.agent.name, contract });
  const first = f.hive.messageQueries.getMessageById(assigned.message.id);
  assert.deepEqual(first.taskEvent!.authorization, { revision: 0, rules: [] });
  assert.match(first.body, /\nAuthorization rules \(revision 0, from the project settings, as in taskEvent\.authorization\):\n- No rules: ask Human before every such action\.$/);

  f.hive.authorization.update(f.human, id, { expectedRevision: 0, rules: [merge, { action: "push_branch", decision: "allow" }] });
  // The task assigned before the change keeps the rules it was sent with: its worker reads the new ones in its orders.
  assert.deepEqual(f.hive.messageQueries.getMessageById(assigned.message.id).taskEvent!.authorization, { revision: 0, rules: [] });
  const task = assigned.task as TaskSnapshot;
  const revised = f.hive.tasks.event(f.brain.agent, task.id, { requestId: "revise-1", expectedRevision: task.revision,
    action: { type: "revise", reason: "Narrow the scope", worker: f.worker.agent.name, contract: { ...contract, objective: "Ship the importer, CSV only" } } });
  const second = f.hive.messageQueries.getMessageById(revised.message.id);
  assert.deepEqual(second.taskEvent!.authorization, { revision: 1, rules: [merge, { action: "push_branch", decision: "allow" }] });
  assert.match(second.body, /Authorization rules \(revision 1, from the project settings, as in taskEvent\.authorization\):\n- Allowed without asking: merge a pull request, only when its CI checks are green\.\n- Allowed without asking: push to a branch other than the default branch\.$/);
  // Other task events carry no rules.
  const accepted = f.hive.tasks.event(f.hive.identity.getAgent(f.worker.agent.id), task.id, { requestId: "accept-1",
    expectedRevision: revised.task.revision, action: { type: "accept" } });
  assert.equal(f.hive.messageQueries.getMessageById(accepted.message.id).taskEvent!.authorization, undefined);
  // A retried assignment answers the event it wrote, with the rules it carried then.
  const retried = f.hive.tasks.assign(f.brain.agent, { requestId: "assign-1", worker: f.worker.agent.name, contract });
  assert.equal(retried.duplicate, true);
  assert.deepEqual(retried.message.taskEvent!.authorization, { revision: 0, rules: [] });
});

test("an assignment and a revision with the most rules reach the worker whole, in compact and in full waits", async t => {
  const f = fixture(t), id = f.project().id;
  // Quotes escape to two characters each, so the stored envelope passes the brain's 16,000 limit once the rules are in,
  // while both wire formats stay within the wait budget.
  const fill = (length: number, tag: string) => `${tag} ${'""""""a'.repeat(120)}`.slice(0, length);
  const big: TaskContract = { objective: fill(700, "objective"), scope: Array.from({ length: 8 }, (_, i) => fill(240, `scope ${i}`)),
    nonGoals: Array.from({ length: 8 }, (_, i) => fill(240, `non-goal ${i}`)),
    acceptanceCriteria: Array.from({ length: 8 }, (_, i) => fill(240, `criterion ${i}`)), dependencies: [], evidenceSeqs: [] };
  const rules = Array.from({ length: 8 }, (_, i) => ({ action: "custom" as const, decision: "allow" as const, text: fill(240, `Rule ${i}`) }));
  f.hive.authorization.update(f.human, id, { expectedRevision: 0, rules });
  const worker = () => f.hive.identity.getAgent(f.worker.agent.id);
  const session = f.hive.delivery.openInboxSession(worker(), crypto.randomUUID());
  const delivered = async (messageId: string) => {
    const stored = f.hive.db.prepare("SELECT length(envelope) AS chars FROM task_events WHERE message_id = ?").get(messageId) as { chars: number };
    const envelope = f.hive.messageQueries.getMessageById(messageId).taskEvent!;
    assert.ok(Buffer.byteLength(JSON.stringify({ ...envelope, authorization: undefined })) <= 16000, "within the brain's budget");
    assert.ok(stored.chars > 16000, `the stored envelope (${stored.chars} characters) passes the brain's budget with the rules`);
    // A compact wait offers it; a full wait on the same session replays the same delivery.
    const compact = await f.hive.delivery.wait(worker(), 1, undefined, { sessionId: session, compact: true });
    const full = await f.hive.delivery.wait(worker(), 1, undefined, { sessionId: session, compact: false });
    const items: Array<WaitMailItem | Message> = [compact.mail!.find(item => item.messageId === messageId)!,
      [...full.mentions, ...full.messages].find(item => item.id === messageId)!];
    for (const [index, result] of [compact, full].entries()) {
      assert.ok(waitWireBytes(result) <= WAIT_MAX_BYTES, `${index ? "full" : "compact"} wait fits the budget`);
      const item = items[index]!;
      assert.deepEqual((item.taskEvent as TaskEnvelope).authorization, { revision: 1, rules }, `${index ? "full" : "compact"} wait`);
      assert.doesNotMatch(item.body ?? "", /exceeds the wait budget/);
      assert.equal(item.recovery, undefined);
    }
    f.hive.delivery.acknowledgeInbox(worker(), session, compact.delivery!.id);
  };
  const assigned = f.hive.tasks.assign(f.brain.agent, { requestId: "big-assign", worker: f.worker.agent.name, contract: big });
  await delivered(assigned.message.id);
  const task = assigned.task as TaskSnapshot;
  const revised = f.hive.tasks.event(f.brain.agent, task.id, { requestId: "big-revise", expectedRevision: task.revision,
    action: { type: "revise", reason: "Same scope, new owner notes", worker: f.worker.agent.name, contract: { ...big, objective: fill(700, "revised") } } });
  await delivered(revised.message.id);
});

test("an authorization request is a one-question card Human approves or denies; the decision reaches the agent and the task timeline", async t => {
  const f = fixture(t);
  const assigned = f.hive.tasks.assign(f.brain.agent, { requestId: "assign-1", worker: f.worker.agent.name, contract });
  const task = assigned.task as TaskSnapshot;
  markInboxRead(f.hive);
  const worker = () => f.hive.identity.getAgent(f.worker.agent.id);
  const authorization = { action: "merge_pull_request", request: "Merge pull request 12 (importer) into main: CI is green" } as const;

  // Questions or authorization, never both or neither.
  for (const input of [{ channel: task.channelId, threadId: task.id },
    { authorization, questions: [{ question: "Merge?", header: "Merge", options: [{ label: "Yes", description: "Merge" }, { label: "No", description: "Wait" }] }],
      channel: task.channelId, threadId: task.id }])
    assert.throws(() => f.hive.questions.ask(worker(), input), { status: 400, message: /Invalid request field: questions/ });
  assert.throws(() => f.hive.questions.ask(worker(), { authorization: { action: "delete_repository", request: "x" }, channel: task.channelId }),
    { status: 400, message: /authorization\.action/ });
  assert.throws(() => f.hive.questions.ask(worker(), { authorization: { ...authorization, request: "x".repeat(401) }, channel: task.channelId }),
    { status: 400, message: /authorization\.request/ });
  assert.equal(countRows(f.hive, "question_sets"), 0);

  const asked = f.hive.questions.ask(worker(), { authorization, channel: task.channelId, threadId: task.id, requestId: "merge-12" });
  assert.equal(asked.rootId, task.id, "asked in the task thread");
  const message = f.hive.messageQueries.getMessageById(asked.id);
  // The project had no rules when it came: the card says why it came (docs/authorization-rules.md#why-a-request-came).
  assert.deepEqual(message.questionSet, { askerId: f.worker.agent.id, status: "open", authorization, ruleState: { revision: 0, decision: "none" }, questions: [{
    header: "Authorize", multiSelect: false, question: "Merge a pull request: Merge pull request 12 (importer) into main: CI is green",
    options: [{ label: "Approve", description: "Allow this once, exactly as requested" }, { label: "Deny", description: "Do not do it" }] }],
    contractVersion: 1 }, "bound to the task contract it was asked under");
  assert.match(message.body, /^Authorization request for Human\n1\. \[Authorize\] Merge a pull request: Merge pull request 12/);
  assert.deepEqual(message.recipientIds, ["human"]);
  // A retry with the same key answers the same card; the same key for another request is refused.
  assert.deepEqual(f.hive.questions.ask(worker(), { authorization, channel: task.channelId, threadId: task.id, requestId: "merge-12" }),
    { ...asked, duplicate: true });
  assert.throws(() => f.hive.questions.ask(worker(), { authorization: { ...authorization, action: "push_branch" }, channel: task.channelId,
    threadId: task.id, requestId: "merge-12" }), { status: 409 });

  // Needs you lists it as a question set and notifies it as an authorization request.
  const notice = f.hive.needsYou.notices().notices.find(entry => entry.id === `question:${asked.id}`)!;
  assert.deepEqual([notice.title, notice.body], [`${f.worker.agent.name} asks for authorization · acme`,
    "Merge a pull request: Merge pull request 12 (importer) into main: CI is green"]);

  const done = f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: ["Approve"] }] });
  assert.equal(done.answer.body, `Human approved authorization request #${asked.seq}\n"Authorize": "Approve"`);
  assert.deepEqual(done.answer.questionAnswer, { questionId: asked.id, questionSeq: asked.seq,
    answers: [{ header: "Authorize", selected: ["Approve"] }], authorization: { ...authorization, decision: "approved" } });
  assert.deepEqual(done.answer.recipientIds, [f.worker.agent.id]);
  const mail = await f.wait(f.worker.agent.id);
  const item = mail.mail!.find(entry => entry.messageId === done.answer.id)!;
  assert.equal(item.body, `Human approved authorization request #${asked.seq}`);
  assert.equal(item.questionAnswer!.authorization!.decision, "approved");

  // A denial and an answer in words read as such.
  const deny = f.hive.questions.ask(worker(), { authorization: { action: "deploy_non_production", request: "Deploy the importer to staging" },
    channel: task.channelId, threadId: task.id });
  const denied = f.hive.questions.answer(f.human, deny.id, { answers: [{ selected: ["Deny"] }] });
  assert.equal(denied.answer.questionAnswer!.authorization!.decision, "denied");
  assert.match(denied.answer.body, /^Human denied authorization request #\d+\n/);
  const other = f.hive.questions.ask(worker(), { authorization: { action: "other", request: "Rotate the staging API key" },
    channel: task.channelId, threadId: task.id });
  const worded = f.hive.questions.answer(f.human, other.id, { answers: [{ selected: [], other: "Ask the brain first" }] });
  assert.equal(worded.answer.questionAnswer!.authorization!.decision, "other");
  assert.match(worded.answer.body, /^Human answered authorization request #\d+ in words\n"Authorize": Other: "Ask the brain first"$/);
  assert.equal(f.hive.messageQueries.getMessageById(other.id).questionSet!.questions[0]!.question, "Another action: Rotate the staging API key");

  // The task timeline records who asked and who decided, when, and what.
  const timeline = f.hive.timeline.traceForTask(f.human, task.id);
  // Events of the same millisecond may come in any order: read them by seq.
  const recorded = timeline.events.flatMap(event => event.kind === "message" && event.authorization ? [event] : [])
    .sort((a, b) => a.seq - b.seq).map(event => [event.messageId, event.authorName, event.eventType, event.authorization]);
  // Each decision names the request it answers; an answer in words keeps Human's words.
  assert.deepEqual(recorded, [
    [asked.id, f.worker.agent.name, "question", authorization],
    [done.answer.id, "Human", "decision", { ...authorization, decision: "approved", questionId: asked.id, questionSeq: asked.seq }],
    [deny.id, f.worker.agent.name, "question", { action: "deploy_non_production", request: "Deploy the importer to staging" }],
    [denied.answer.id, "Human", "decision", { action: "deploy_non_production", request: "Deploy the importer to staging", decision: "denied",
      questionId: deny.id, questionSeq: deny.seq }],
    [other.id, f.worker.agent.name, "question", { action: "other", request: "Rotate the staging API key" }],
    [worded.answer.id, "Human", "decision", { action: "other", request: "Rotate the staging API key", decision: "other",
      questionId: other.id, questionSeq: other.seq, other: "Ask the brain first" }],
  ]);
  const at = timeline.events.find(event => event.kind === "message" && event.messageId === done.answer.id)!.at;
  assert.equal(at, done.answer.createdAt);
  // The redacted export keeps the action, the decision and the request it answers, never either party's words.
  const exported = f.hive.timeline.exportTask(f.human, task.id);
  const redacted = exported.events.flatMap(event => event.kind === "message" && event.authorization ? [event] : [])
    .sort((a, b) => a.seq - b.seq).map(event => event.kind === "message" && event.authorization);
  assert.deepEqual(redacted, [{ action: "merge_pull_request" }, { action: "merge_pull_request", decision: "approved", questionId: asked.id, questionSeq: asked.seq },
    { action: "deploy_non_production" }, { action: "deploy_non_production", decision: "denied", questionId: deny.id, questionSeq: deny.seq },
    { action: "other" }, { action: "other", decision: "other", questionId: other.id, questionSeq: other.seq }]);
  assert.doesNotMatch(JSON.stringify(exported), /Merge pull request 12|Ask the brain first|Rotate the staging API key/);

  // An ordinary question set stays one: no authorization on it, its answer or its timeline event.
  const plain = f.hive.questions.ask(worker(), { questions: [{ question: "CSV or JSON?", header: "Format",
    options: [{ label: "CSV", description: "Comma separated" }, { label: "JSON", description: "Structured" }] }], channel: task.channelId, threadId: task.id });
  const answered = f.hive.questions.answer(f.human, plain.id, { answers: [{ selected: ["CSV"] }] });
  assert.equal(f.hive.messageQueries.getMessageById(plain.id).questionSet!.authorization, undefined);
  assert.equal(answered.answer.questionAnswer!.authorization, undefined);
  assert.equal(answered.answer.body.split("\n")[0], `Human answered question set #${plain.seq}`);
  assert.equal(f.hive.timeline.traceForTask(f.human, task.id).events.some(event => event.kind === "message" && event.messageId === plain.id &&
    event.authorization !== undefined), false);
  assert.ok(f.hive.needsYou.notices().notices.every(entry => !entry.title.includes("authorization")));
});

test("two identical requests in one task keep their own decisions on the timeline", t => {
  const f = fixture(t);
  const task = f.hive.tasks.assign(f.brain.agent, { requestId: "assign-1", worker: f.worker.agent.name, contract }).task as TaskSnapshot;
  const worker = () => f.hive.identity.getAgent(f.worker.agent.id);
  const authorization = { action: "push_branch", request: "Push the importer branch" } as const;
  const first = f.hive.questions.ask(worker(), { authorization, channel: task.channelId, threadId: task.id, requestId: "push-1" });
  const second = f.hive.questions.ask(worker(), { authorization, channel: task.channelId, threadId: task.id, requestId: "push-2" });
  // Answered out of order: the second in words, with a condition, then the first denied.
  const conditional = f.hive.questions.answer(f.human, second.id, { answers: [{ selected: [], other: "Yes, after the release tag" }] });
  const denied = f.hive.questions.answer(f.human, first.id, { answers: [{ selected: ["Deny"] }] });
  const decisions = f.hive.timeline.traceForTask(f.human, task.id).events
    .flatMap(event => event.kind === "message" && event.authorization?.decision ? [[event.messageId, event.authorization] as const] : []);
  assert.deepEqual(new Map(decisions), new Map([
    [conditional.answer.id, { ...authorization, decision: "other", questionId: second.id, questionSeq: second.seq, other: "Yes, after the release tag" }],
    [denied.answer.id, { ...authorization, decision: "denied", questionId: first.id, questionSeq: first.seq }],
  ]));
  // The agent reads the same link in the answer it receives.
  assert.equal(f.hive.messageQueries.getMessageById(conditional.answer.id).questionAnswer!.questionId, second.id);
});

test("an authorization request belongs to its task: only its worker or assigning brain asks there, and it closes when the task moves on", t => {
  const f = fixture(t);
  const human = f.human, worker = () => f.hive.identity.getAgent(f.worker.agent.id), brain = () => f.hive.identity.getAgent(f.brain.agent.id);
  const other = f.hive.identity.join({ role: "worker", seniority: "mid" });
  const replacement = () => f.hive.identity.getAgent(other.agent.id);
  // A shared channel both workers are members of, so a reassignment keeps the first worker in it.
  const channel = f.hive.channels.createChannel(brain(), { name: "importer", type: "private", memberNames: [f.worker.agent.name, other.agent.name] });
  markInboxRead(f.hive);
  const task = f.hive.tasks.assign(brain(), { requestId: "assign-1", worker: f.worker.agent.name, channel: channel.id, contract }).task as TaskSnapshot;
  const push = { action: "push_branch", request: "Push the importer branch" } as const;

  // A worker with an unfinished task asks in its thread, so the decision lands on the task's timeline.
  assert.throws(() => f.hive.questions.ask(worker(), { authorization: push, channel: channel.id }),
    { status: 400, message: new RegExp(`thread of the task it concerns.*${task.id}`) });
  // Another worker of the channel cannot ask in this task's thread.
  assert.throws(() => f.hive.questions.ask(replacement(), { authorization: push, channel: channel.id, threadId: task.id }),
    { status: 403, message: /task's worker or the brain that assigned it/ });
  // Ordinary questions are not bound: anyone in the channel may ask them anywhere.
  f.hive.questions.ask(replacement(), { questions: [{ question: "CSV or JSON?", header: "Format",
    options: [{ label: "CSV", description: "Comma separated" }, { label: "JSON", description: "Structured" }] }], channel: channel.id, threadId: task.id });
  // The brain that assigned it may ask in its thread, and anywhere else (its DM with Human here).
  const fromBrain = f.hive.questions.ask(brain(), { authorization: { action: "deploy_non_production", request: "Deploy the importer to staging" },
    channel: channel.id, threadId: task.id });
  assert.equal(fromBrain.status, "open");
  assert.equal(f.hive.questions.ask(brain(), { authorization: { action: "other", request: "Create a staging database" } }).status, "open");

  const asked = f.hive.questions.ask(worker(), { authorization: push, channel: channel.id, threadId: task.id, requestId: "push-1" });
  assert.equal(asked.status, "open");
  const open = () => f.hive.questions.open(human).items.map(item => item.message.id);
  assert.ok(open().includes(asked.id));

  // The brain reassigns the task to the other worker: the first worker's request closes, everywhere, and cannot be answered.
  f.hive.tasks.event(brain(), task.id, { requestId: "revise-1", expectedRevision: task.revision,
    action: { type: "revise", reason: "Hand it over", worker: other.agent.name, contract } });
  assert.ok(f.hive.channels.canSeeChannel(worker(), f.hive.channels.getChannel(channel.id)), "the first worker is still in the channel");
  assert.equal(f.hive.messageQueries.getMessageById(asked.id).questionSet!.status, "closed");
  assert.ok(!open().includes(asked.id));
  assert.ok(!f.hive.needsYou.notices().notices.some(entry => entry.id === `question:${asked.id}`));
  assert.throws(() => f.hive.questions.answer(human, asked.id, { answers: [{ selected: ["Approve"] }] }),
    { status: 409, message: /no longer works on this task, or it was cancelled or rejected: this authorization request is closed/ });
  assert.equal(f.hive.messageQueries.getMessageById(asked.id).questionSet!.answers, undefined, "nothing was delivered");
  // Its retry answers the closed request; a new one from the first worker is refused.
  assert.equal(f.hive.questions.ask(worker(), { authorization: push, channel: channel.id, threadId: task.id, requestId: "push-1" }).status, "closed");
  assert.throws(() => f.hive.questions.ask(worker(), { authorization: push, channel: channel.id, threadId: task.id }), { status: 403 });
  // The brain's own request in the thread stays open: it still assigned the task.
  assert.equal(f.hive.messageQueries.getMessageById(fromBrain.id).questionSet!.status, "open");

  // The new worker asks; when Human cancels the task, the request closes too.
  const fromReplacement = f.hive.questions.ask(replacement(), { authorization: push, channel: channel.id, threadId: task.id });
  assert.equal(fromReplacement.status, "open");
  f.hive.tasks.control(human, task.id, { requestId: crypto.randomUUID(), expectedRevision: f.hive.tasks.get(human, task.id).revision,
    action: { type: "cancel", reason: "Not needed any more" } });
  assert.equal(f.hive.messageQueries.getMessageById(fromReplacement.id).questionSet!.status, "closed");
  assert.throws(() => f.hive.questions.ask(replacement(), { authorization: push, channel: channel.id, threadId: task.id }),
    { status: 409, message: /This task was cancelled: it needs no authorization/ });
  // With no unfinished task, a worker may ask where it works.
  assert.equal(f.hive.questions.ask(worker(), { authorization: push, channel: channel.id }).status, "open");
});

test("deleting a project deletes its rules", t => {
  const f = fixture(t);
  const other = f.hive.projects.createProject(f.human, { name: "Other", slug: "other" });
  f.hive.authorization.update(f.human, other.id, { expectedRevision: 0, rules: [merge] });
  f.hive.authorization.update(f.human, f.project().id, { expectedRevision: 0, rules: [merge] });
  assert.equal(countRows(f.hive, "authorization_rules"), 2);
  f.hive.projects.deleteProject(f.human, "other");
  assert.equal(countRows(f.hive, "authorization_rules"), 1);
  assert.equal(countRows(f.hive, "authorization_rules", { project_id: f.project().id }), 1);
});

test("why a request came: the project's rule for its action when it arrived is kept with the request", t => {
  const f = fixture(t), id = f.project().id;
  const ask = (action: "merge_pull_request" | "push_branch" | "deploy_non_production" | "other", request: string) => {
    const asked = f.hive.questions.ask(f.brain.agent, { authorization: { action, request } });
    return () => f.hive.messageQueries.getMessageById(asked.id).questionSet!.ruleState;
  };
  const none = ask("merge_pull_request", "Merge pull request 12");
  f.hive.authorization.update(f.human, id, { expectedRevision: 0, rules: [merge, { action: "push_branch", decision: "ask" },
    { action: "deploy_non_production", decision: "allow" }, { action: "custom", decision: "allow", text: "Rotate the staging key" }] });
  const allowed = ask("merge_pull_request", "Merge pull request 13"), asked = ask("push_branch", "Push the importer branch");
  const plain = ask("deploy_non_production", "Deploy to staging"), other = ask("other", "Rotate the staging key");
  // A later change does not rewrite why an earlier request came.
  f.hive.authorization.update(f.human, id, { expectedRevision: 1, rules: [] });
  assert.deepEqual(none(), { revision: 0, decision: "none" });
  assert.deepEqual(allowed(), { revision: 1, decision: "allow", requireCiGreen: true }, "only the conditions that hold are named");
  assert.deepEqual(asked(), { revision: 1, decision: "ask" });
  assert.deepEqual(plain(), { revision: 1, decision: "allow" });
  assert.equal(other(), undefined, "no catalog rule speaks for another action");
  // Ordinary question sets carry none.
  const set = f.hive.questions.ask(f.brain.agent, { questions: [{ question: "Ship?", header: "Ship",
    options: [{ label: "Yes", description: "Now" }, { label: "No", description: "Later" }] }] });
  assert.equal(f.hive.messageQueries.getMessageById(set.id).questionSet!.ruleState, undefined);
});

test("after a change, the running agents that hold older rules are named, and one message asks those shown to reread", async t => {
  const f = fixture(t), app = createApp(f.hive), id = f.project().id;
  const request = async (method: string, url: string, body?: unknown, token?: string) => {
    const response = await app.request(url, { method, headers: { "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const reads = () => Object.fromEntries(listRows(f.hive, "authorization_rule_reads", { columns: ["agent_id", "revision"] })
    .map(row => [row.agent_id, row.revision]));
  // The fixture's agents joined without the orders being sent: nothing is recorded for them, so they hold older rules.
  assert.deepEqual(reads(), {});
  const empty = await request("GET", `/api/ui/projects/${id}/authorization-rules`);
  assert.deepEqual(empty.data.holders, [], "with revision 0 nobody can hold an older one");
  const saved = await request("PUT", `/api/ui/projects/${id}/authorization-rules`, { expectedRevision: 0, rules: [merge] });
  const names = [f.brain.agent.name, f.worker.agent.name].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(saved.data.holders.map((holder: { name: string }) => holder.name), names);
  assert.ok(saved.data.holders.every((holder: { revision: number | null }) => holder.revision === null));

  // Orders read on a whoami with orders, or with a first join, record the revision they held.
  await request("GET", "/api/agent/me?orders=1", undefined, f.worker.token);
  await request("GET", "/api/agent/me", undefined, f.brain.token);
  const joined = await request("POST", "/api/agent/join", { role: "worker", seniority: "junior", project: "acme" });
  assert.deepEqual(reads(), { [f.worker.agent.id]: 1, [joined.data.agent.id]: 1 }, "a whoami without orders reads none");
  const now = await request("GET", `/api/ui/projects/${id}/authorization-rules`);
  assert.deepEqual(now.data.holders, [{ id: f.brain.agent.id, name: f.brain.agent.name, revision: null }]);

  // The next change: the worker and the new one hold revision 1, the brain none.
  f.hive.authorization.update(f.human, id, { expectedRevision: 1, rules: [] });
  assert.deepEqual(f.hive.authorization.holders(id).map(holder => [holder.name, holder.revision]).sort(),
    [[f.brain.agent.name, null], [f.worker.agent.name, 1], [joined.data.agent.name, 1]].sort());
  // An agent that is offline, or left, is not running.
  f.hive.identity.removeAgent(f.human, joined.data.agent.name);
  assert.equal(f.hive.authorization.holders(id).length, 2);

  // Ask them to reread: one message in #general, addressed to each of them; Human only. The request names the revision
  // Human was shown and the agents named to Human.
  const ask = (body: unknown, token?: string) => request("POST", `/api/ui/projects/${id}/authorization-rules/reread`, body, token);
  const both = [f.brain.agent.id, f.worker.agent.id];
  assert.equal((await ask({ revision: 2, agents: both, requestId: "reread-1" }, f.brain.token)).status, 403);
  assert.equal((await ask(undefined)).status, 400, "the revision and the agents are required");
  const stale = await ask({ revision: 1, agents: both, requestId: "reread-0" });
  assert.deepEqual([stale.status, stale.data.error], [409,
    "The rules of acme changed again (now revision 2), so nobody was asked: ask from the newest change"]);
  const asked = await ask({ revision: 2, agents: both, requestId: "reread-1" });
  assert.equal(asked.status, 200);
  assert.deepEqual(asked.data.agents.map((agent: { name: string }) => agent.name), names);
  assert.deepEqual(asked.data.skipped, []);
  assert.equal(asked.data.messages.length, 1);
  const message = f.hive.messageQueries.getMessageById(asked.data.messages[0].id);
  assert.equal(message.channelId, f.hive.channels.generalChannelId(id));
  assert.deepEqual([...message.recipientIds!].sort(), [f.brain.agent.id, f.worker.agent.id].sort());
  assert.equal(message.eventType, "action_required");
  assert.equal(message.body, "Human changed the authorization rules of acme: they are now at revision 2. Reread your standing orders now "
    + "(whoami with orders=true, or GET /api/agent/me?orders=1) and follow revision 2 from here on.");
  for (const agent of [f.brain.agent, f.worker.agent]) assert.equal(f.hive.delivery.isFor(f.hive.identity.getAgent(agent.id), message), true);
  // A retry after a lost answer sends nothing again, even once some of them reread.
  await request("GET", "/api/agent/me?orders=1", undefined, f.worker.token);
  const retried = await ask({ revision: 2, agents: both, requestId: "reread-1" });
  assert.deepEqual([retried.status, retried.data.messages.map((entry: { id: string }) => entry.id)], [200, [message.id]]);
  assert.equal(listRows(f.hive, "messages", { where: { event_type: "action_required" } }).length, 1, "one message");
  // Only those named, and only while they hold older rules: the worker reread, so the brain alone is asked.
  const again = await ask({ revision: 2, agents: both, requestId: "reread-2" });
  assert.deepEqual(again.data.agents.map((agent: { id: string }) => agent.id), [f.brain.agent.id]);
  assert.deepEqual(again.data.skipped, [{ id: f.worker.agent.id, name: f.worker.agent.name }]);
  assert.deepEqual(f.hive.messageQueries.getMessageById(again.data.messages[0].id).recipientIds, [f.brain.agent.id]);

  // Once they reread, nobody is left to ask.
  for (const token of [f.brain.token, f.worker.token]) await request("GET", "/api/agent/me?orders=1", undefined, token);
  assert.deepEqual(f.hive.authorization.holders(id), []);
  const nobody = await ask({ revision: 2, agents: both, requestId: "reread-3" });
  assert.deepEqual([nobody.status, nobody.data.error], [409, "None of them holds older rules any more: there is nobody to ask"]);
  // A stale read never moves an agent back.
  f.hive.authorization.recordRead(f.hive.identity.getAgent(f.worker.agent.id), 1);
  assert.equal(reads()[f.worker.agent.id], 2);
});

test("asking more agents than one message addresses sends one message per 32 of them, and asks each", async t => {
  const f = fixture(t), id = f.project().id;
  f.hive.authorization.update(f.human, id, { expectedRevision: 0, rules: [merge] });
  for (let i = 0; i < 33; i++) f.hive.identity.join({ role: "worker", seniority: "junior", project: "acme" });
  const holders = f.hive.authorization.holders(id);
  assert.equal(holders.length, 35, "the fixture's brain and worker, and the 33 new workers");
  const result = f.hive.authorization.askToReread(f.human, id, { revision: 1, agents: holders.map(holder => holder.id), requestId: "many" });
  assert.deepEqual(result.messages.map(message => message.recipientIds!.length), [32, 3]);
  assert.deepEqual(result.messages.flatMap(message => message.recipientIds!).sort(), holders.map(holder => holder.id).sort(), "nobody is left out");
  assert.equal(result.agents.length, 35);
  // The retry returns both messages, and sends neither again.
  const retried = f.hive.authorization.askToReread(f.human, id, { revision: 1, agents: holders.map(holder => holder.id), requestId: "many" });
  assert.deepEqual(retried.messages.map(message => message.id), result.messages.map(message => message.id));
  assert.equal(retried.agents.length, 35);
});

test("a save that committed is answered as saved even when what follows it fails", async t => {
  const f = fixture(t), app = createApp(f.hive), id = f.project().id;
  t.mock.method(f.hive.needsYou, "refresh", () => { throw new Error("Needs you failed"); });
  t.mock.method(f.hive.authorization, "holders", () => { throw new Error("Holders failed"); });
  const logged: unknown[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logged.push(args); });
  const response = await app.request(`/api/ui/projects/${id}/authorization-rules`, { method: "PUT",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: 0, rules: [merge] }) });
  assert.equal(response.status, 200);
  const data = await response.json() as { rules: { revision: number }; holders: unknown[] };
  assert.deepEqual([data.rules.revision, data.holders], [1, []], "the save, with nobody named");
  assert.equal(f.hive.authorization.get(id).revision, 1);
  assert.equal(logged.length, 2, "both failures are logged");
});
