import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { QUESTION_LIMITS, type AskHumanInput, type OpenQuestionsPage } from "../shared/questions.ts";
import type { Message } from "../shared/types.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { countTables, findRow, markInboxRead, queryPlan, seedMessages, updateRows } from "./test-fixtures.ts";

const database = { question: "Which database should the service use?", header: "Database", options: [
  { label: "PostgreSQL", description: "Relational, already used by the team" },
  { label: "SQLite", description: "Embedded, nothing to operate" }] };
const scope = { question: "Which parts ship in the first release?", header: "Scope", multiSelect: true, options: [
  { label: "Sign-in", description: "Accounts and sessions" },
  { label: "Search", description: "Full-text search" },
  { label: "Export", description: "CSV export" }] };
const ask = (extra: Partial<AskHumanInput> = {}): AskHumanInput => ({ questions: [database, scope], ...extra });

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-questions-"));
  const file = path.join(dir, "hive.db"); let hive = new Hive(file);
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const brain = hive.identity.join({ role: "brain" }), worker = hive.identity.join({ role: "worker", seniority: "mid" });
  const room = hive.channels.createChannel(brain.agent, { name: "work", type: "private", memberNames: [worker.agent.name] });
  markInboxRead(hive);
  const sessions = new Map<string, string>();
  const session = (agentId: string) => {
    if (!sessions.has(agentId)) sessions.set(agentId, hive.delivery.openInboxSession(hive.identity.getAgent(agentId), crypto.randomUUID()));
    return sessions.get(agentId)!;
  };
  const wait = (agentId: string) => hive.delivery.wait(hive.identity.getAgent(agentId), 1, undefined, { sessionId: session(agentId), compact: true });
  return { get hive() { return hive; }, get human() { return hive.identity.getAgent("human"); }, brain, worker, room, wait,
    reopen() { hive.db.close(); hive = new Hive(file); sessions.clear(); } };
}

test("a brain's question set goes to its Human DM, wakes no agent and waits in Human's list until answered once", async t => {
  const f = fixture(t), events: Message[] = [], answered: Message[] = [];
  f.hive.bus.on("message", message => events.push(message));
  f.hive.bus.on("question", ({ message }) => answered.push(message));
  const asked = f.hive.questions.ask(f.brain.agent, ask());
  assert.equal(asked.status, "open");
  assert.equal(asked.rootId, asked.id, "a set posted outside a thread starts its own");
  const dm = f.hive.channels.getChannel(asked.channelId);
  assert.equal(dm.type, "dm");
  assert.deepEqual([...dm.memberIds].sort(), [f.brain.agent.id, "human"].sort());

  const question = f.hive.messageQueries.getMessageById(asked.id);
  assert.deepEqual(events.map(message => message.id), [asked.id]);
  assert.deepEqual(events[0]!.questionSet, question.questionSet, "the live event carries the card's data");
  assert.equal(question.eventType, "question");
  assert.deepEqual(question.recipientIds, ["human"]);
  assert.deepEqual(question.mentions, []);
  assert.deepEqual(question.questionSet, { askerId: f.brain.agent.id, status: "open", questions: [
    { ...database, multiSelect: false }, scope] });
  assert.match(question.body, /^Questions for Human\n1\. \[Database\] Which database should the service use\? \(choose one\)\n {3}- PostgreSQL: Relational/);
  assert.match(question.body, /2\. \[Scope\] .* \(choose any\)/);
  for (const agent of [f.brain.agent, f.worker.agent]) assert.equal(f.hive.delivery.isFor(agent, question), false);
  assert.equal((await f.wait(f.brain.agent.id)).idle, true, "asking is not mail for the agent that asked");

  // Human sees it in For you and in the list of what waits for an answer.
  assert.equal(f.hive.reads.activityItem(f.human, question)?.reason, "direct");
  assert.deepEqual(f.hive.questions.open(f.human).items.map(item => [item.message.id, item.project, item.message.questionSet!.status]),
    [[asked.id, "acme", "open"]]);
  assert.equal(f.hive.reads.readSnapshot(f.human).unread[dm.id], 1);

  const done = f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Export", "Sign-in"], other: "Search can wait" }] });
  assert.equal(done.message.questionSet!.status, "answered");
  // Labels are stored in the order they were asked, whatever order Human clicked them in.
  assert.deepEqual(done.message.questionSet!.answers, [{ selected: ["SQLite"] }, { selected: ["Sign-in", "Export"], other: "Search can wait" }]);
  assert.equal(done.message.questionSet!.answerMessageId, done.answer.id);
  assert.equal(done.answer.threadId, asked.id, "the answer is a reply in the set's thread");
  assert.equal(done.answer.authorId, "human");
  assert.equal(done.answer.eventType, "decision");
  assert.deepEqual(done.answer.recipientIds, [f.brain.agent.id]);
  assert.equal(done.answer.body, `Human answered question set #${asked.seq}\nDatabase: SQLite\nScope: Sign-in; Export; Other: Search can wait`);
  assert.deepEqual(done.answer.questionAnswer, { questionId: asked.id, questionSeq: asked.seq, answers: [
    { header: "Database", selected: ["SQLite"] }, { header: "Scope", selected: ["Sign-in", "Export"], other: "Search can wait" }] });
  assert.deepEqual(answered.map(message => [message.id, message.questionSet!.status]), [[asked.id, "answered"]]);
  assert.deepEqual(events.map(message => message.id), [asked.id, done.answer.id]);
  assert.equal(f.hive.reads.readSnapshot(f.human).unread[dm.id], 0, "answering reads the question");
  assert.deepEqual(f.hive.questions.open(f.human), { items: [], hasMore: false });

  // The asking agent's wait returns the answer like other mail: its header line and the structured choices.
  const mail = await f.wait(f.brain.agent.id);
  assert.deepEqual(mail.delivery!.messageSeqs, [done.answer.seq]);
  const item = mail.mail![0]!;
  assert.equal(item.rootId, asked.id);
  assert.equal(item.channelId, dm.id);
  assert.equal(item.authorRole, "human");
  assert.equal(item.body, `Human answered question set #${asked.seq}`);
  assert.deepEqual(item.questionAnswer, done.answer.questionAnswer);
  assert.equal(f.hive.delivery.isFor(f.worker.agent, done.answer), false);

  // Answered once: a second answer changes nothing and says why.
  const before = countTables(f.hive, ["messages", "question_sets"]);
  assert.throws(() => f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: ["PostgreSQL"] }, { selected: ["Search"] }] }),
    { status: 409, message: "This question set was already answered" });
  assert.deepEqual(countTables(f.hive, ["messages", "question_sets"]), before);
  assert.deepEqual(f.hive.messageQueries.getMessageById(asked.id).questionSet!.answers![0], { selected: ["SQLite"] });

  // The agent reads the state again from the thread, also after a restart.
  f.reopen();
  const thread = f.hive.messageQueries.listMessages(f.hive.identity.getAgent(f.brain.agent.id), dm.id, { threadId: asked.id }).messages;
  assert.deepEqual(thread.map(message => message.questionSet?.status ?? message.questionAnswer?.questionId), ["answered", asked.id]);
});

test("a worker asks in the channel and thread it works in; only Human is addressed, and the answer wakes only the worker", async t => {
  const f = fixture(t);
  const root = f.hive.messages.postMessage(f.brain.agent, { channel: f.room.id, body: "Build the importer" });
  markInboxRead(f.hive);
  assert.throws(() => f.hive.questions.ask(f.worker.agent, ask()), { status: 400, message: /only a brain may omit it/ });
  assert.equal(f.hive.channels.findDm(f.worker.agent.id, "human"), null, "a worker's question never opens a DM with Human");
  const asked = f.hive.questions.ask(f.worker.agent, ask({ questions: [database], channel: `#${f.room.name}`, threadId: root.id }));
  assert.equal(asked.channelId, f.room.id);
  assert.equal(asked.rootId, root.id);
  const question = f.hive.messageQueries.getMessageById(asked.id);
  assert.equal(question.threadId, root.id);
  assert.equal(question.body.split("\n")[0], "Question for Human");
  assert.equal(f.hive.delivery.isFor(f.brain.agent, question), false, "the brain reads it in the thread, it is not woken");
  assert.equal(f.hive.reads.activityItem(f.human, question)?.reason, "mention");

  // A reply to the set's own message is posted in the thread the set belongs to.
  const nested = f.hive.questions.ask(f.worker.agent, ask({ questions: [scope], channel: f.room.id, threadId: asked.id }));
  assert.equal(nested.rootId, root.id);

  const done = f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: [], other: "  Use what staging uses  " }] });
  assert.equal(done.answer.threadId, root.id);
  assert.deepEqual(done.answer.questionAnswer!.answers, [{ header: "Database", selected: [], other: "Use what staging uses" }]);
  assert.equal(f.hive.delivery.isFor(f.brain.agent, done.answer), false);
  const mail = await f.wait(f.worker.agent.id);
  assert.deepEqual(mail.mail!.map(item => [item.seq, item.rootId, item.questionAnswer?.answers[0]?.other]),
    [[done.answer.seq, root.id, "Use what staging uses"]]);
  assert.equal(f.hive.messageQueries.replyCounts(f.room.id, [root.id])[root.id], 3);
});

test("a question set is validated before anything is written", t => {
  const f = fixture(t), tables = ["messages", "question_sets", "channels", "threads"];
  const before = countTables(f.hive, tables);
  const option = (label: string) => ({ label, description: `About ${label}` });
  const invalid: Array<[string, unknown]> = [
    ["no question", { questions: [] }],
    ["five questions", { questions: ["A", "B", "C", "D", "E"].map(header => ({ ...database, header })) }],
    ["a header of 13 characters", { questions: [{ ...database, header: "x".repeat(QUESTION_LIMITS.header + 1) }] }],
    ["an empty header", { questions: [{ ...database, header: "  " }] }],
    ["one option", { questions: [{ ...database, options: [option("Only")] }] }],
    ["five options", { questions: [{ ...database, options: ["A", "B", "C", "D", "E"].map(option) }] }],
    ["an option without a description", { questions: [{ ...database, options: [option("A"), { label: "B" }] }] }],
    ["the same label twice", { questions: [{ ...database, options: [option("Same"), option("same")] }] }],
    ["an Other option", { questions: [{ ...database, options: [option("A"), option("other")] }] }],
    ["the same header twice", { questions: [database, { ...scope, header: "database" }] }],
    ["a non-boolean multiSelect", { questions: [{ ...database, multiSelect: "yes" }] }],
    ["an unknown field", { questions: [{ ...database, recommended: "PostgreSQL" }] }],
    ["an invalid thread id", { questions: [database], threadId: "not-a-uuid" }],
    ["an invalid requestId", { questions: [database], requestId: "has space" }],
  ];
  for (const [name, input] of invalid)
    assert.throws(() => f.hive.questions.ask(f.brain.agent, input), { status: 400, message: /^Invalid request field: / }, name);
  assert.throws(() => f.hive.questions.ask(f.human, ask()), { status: 403 });
  assert.throws(() => f.hive.questions.ask(f.worker.agent, ask({ channel: "brains" })), { status: 403, message: "You cannot post to #brains" });
  assert.throws(() => f.hive.questions.ask(f.brain.agent, ask({ channel: "nowhere" })), { status: 404 });
  const elsewhere = f.hive.messages.postMessage(f.brain.agent, { channel: "general", body: "Another thread" });
  assert.throws(() => f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id, threadId: elsewhere.id })),
    { status: 400, message: "Thread not in this channel" });
  assert.throws(() => f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id, threadId: crypto.randomUUID() })),
    { status: 400, message: "Thread not in this channel" });
  assert.deepEqual(countTables(f.hive, tables), { ...before, messages: before.messages! + 1 }, "only the ordinary message was written");
  // The limits themselves are accepted: four questions, four options, a 12-character header.
  const full = f.hive.questions.ask(f.brain.agent, { channel: f.room.id, questions: ["One", "Two", "Three", "x".repeat(QUESTION_LIMITS.header)]
    .map(header => ({ ...database, header, options: ["A", "B", "C", "D"].map(option) })) });
  assert.equal(f.hive.messageQueries.getMessageById(full.id).questionSet!.questions.length, 4);
});

test("an answer must fit its questions: every question, known labels, one choice unless several are allowed", t => {
  const f = fixture(t);
  const asked = f.hive.questions.ask(f.brain.agent, ask());
  const before = countTables(f.hive, ["messages"]);
  const refused: Array<[unknown, RegExp]> = [
    [{ answers: [{ selected: ["SQLite"] }] }, /^Expected 2 answers, one per question$/],
    [{ answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }, { selected: [] }] }, /^Expected 2 answers/],
    [{ answers: [{ selected: ["MySQL"] }, { selected: ["Search"] }] }, /^Question 1 \(Database\): unknown option$/],
    [{ answers: [{ selected: ["SQLite", "PostgreSQL"] }, { selected: ["Search"] }] }, /^Question 1 \(Database\): choose one option or write an answer, not both$/],
    [{ answers: [{ selected: ["SQLite"], other: "or both" }, { selected: ["Search"] }] }, /^Question 1 \(Database\): choose one option/],
    [{ answers: [{ selected: ["SQLite"] }, { selected: [] }] }, /^Question 2 \(Scope\): choose an option or write an answer$/],
    [{ answers: [{ selected: ["SQLite"] }, { selected: ["Search", "Search"] }] }, /^Question 2 \(Scope\): an option is selected twice$/],
  ];
  for (const [input, message] of refused)
    assert.throws(() => f.hive.questions.answer(f.human, asked.id, input), { status: 400, message }, JSON.stringify(input));
  for (const input of [{}, { answers: [] }, { answers: [{ selected: "SQLite" }, { selected: [] }] }, { answers: [{ selected: ["SQLite"], other: " " }, { selected: ["Search"] }] },
    { answers: [{ selected: ["SQLite"], extra: 1 }, { selected: ["Search"] }] }, { answers: [{ selected: [], other: "x".repeat(QUESTION_LIMITS.other + 1) }, { selected: ["Search"] }] }])
    assert.throws(() => f.hive.questions.answer(f.human, asked.id, input), { status: 400, message: /^Invalid request field: answers/ }, JSON.stringify(input));
  for (const actor of [f.brain.agent, f.worker.agent])
    assert.throws(() => f.hive.questions.answer(actor, asked.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] }),
      { status: 403, message: "Only Human answers a question set" });
  assert.throws(() => f.hive.questions.answer(f.human, crypto.randomUUID(), { answers: [{ selected: ["SQLite"] }] }), { status: 404 });
  const ordinary = f.hive.messages.postMessage(f.brain.agent, { channel: "general", body: "Not a question set" });
  assert.throws(() => f.hive.questions.answer(f.human, ordinary.id, { answers: [{ selected: ["SQLite"] }] }), { status: 404 });
  assert.deepEqual(countTables(f.hive, ["messages"]), { messages: before.messages! + 1 });
  assert.equal(f.hive.messageQueries.getMessageById(asked.id).questionSet!.status, "open");
  // Free text alone answers either kind of question.
  const done = f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: [], other: "Neither" }, { selected: [], other: "All of them" }] });
  assert.deepEqual(done.message.questionSet!.answers, [{ selected: [], other: "Neither" }, { selected: [], other: "All of them" }]);
});

test("a retried ask returns the set it already posted, with its current status", t => {
  const f = fixture(t);
  const first = f.hive.questions.ask(f.brain.agent, ask({ requestId: "ask-1" }));
  assert.equal(first.requestId, "ask-1");
  assert.equal(first.duplicate, undefined);
  const before = countTables(f.hive, ["messages", "question_sets"]);
  assert.deepEqual(f.hive.questions.ask(f.brain.agent, ask({ requestId: "ask-1" })), { ...first, duplicate: true });
  assert.throws(() => f.hive.questions.ask(f.brain.agent, ask({ requestId: "ask-1", questions: [database] })),
    { status: 409, message: "requestId was already used for another question set" });
  assert.throws(() => f.hive.questions.ask(f.brain.agent, ask({ requestId: "ask-1", channel: f.room.id })), { status: 409 });
  f.hive.questions.answer(f.human, first.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] });
  assert.deepEqual(f.hive.questions.ask(f.brain.agent, ask({ requestId: "ask-1" })), { ...first, status: "answered", duplicate: true });
  assert.deepEqual(countTables(f.hive, ["question_sets"]), { question_sets: before.question_sets });
  // The key belongs to the agent that chose it; without one, every call is a new set with a returned key.
  const other = f.hive.identity.join({ role: "brain" });
  assert.notEqual(f.hive.questions.ask(other.agent, ask({ requestId: "ask-1" })).id, first.id);
  const keyed = f.hive.questions.ask(f.brain.agent, ask());
  assert.match(keyed.requestId, /^[0-9a-f-]{36}$/);
  assert.notEqual(f.hive.questions.ask(f.brain.agent, ask()).id, keyed.id);
});

test("a set whose agent left is closed: it leaves Human's list and can no longer be answered", t => {
  const f = fixture(t);
  const mine = f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id }));
  const theirs = f.hive.questions.ask(f.worker.agent, ask({ channel: f.room.id }));
  assert.deepEqual(f.hive.questions.open(f.human).items.map(item => item.message.id), [mine.id, theirs.id], "oldest first");
  f.hive.identity.removeAgent(f.human, f.worker.agent.name);
  assert.equal(f.hive.messageQueries.getMessageById(theirs.id).questionSet!.status, "closed");
  assert.deepEqual(f.hive.questions.open(f.human).items.map(item => item.message.id), [mine.id]);
  const before = countTables(f.hive, ["messages"]);
  assert.throws(() => f.hive.questions.answer(f.human, theirs.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] }),
    { status: 409, message: `${f.worker.agent.name} (removed) left the hive: this question set is closed` });
  assert.deepEqual(countTables(f.hive, ["messages"]), before);
  // An archived task-bound worker has left as well.
  const bound = f.hive.identity.join({ role: "worker", seniority: "mid" });
  f.hive.channels.invite(f.brain.agent, f.room.id, [bound.agent.name]);
  const archived = f.hive.questions.ask(bound.agent, ask({ channel: f.room.id }));
  updateRows(f.hive, "agents", { archived_at: 1 }, { id: bound.agent.id });
  assert.equal(f.hive.messageQueries.getMessageById(archived.id).questionSet!.status, "closed");
  assert.deepEqual(f.hive.questions.open(f.human).items.map(item => item.message.id), [mine.id]);
  assert.throws(() => f.hive.questions.answer(f.human, archived.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] }),
    { status: 409, message: `${bound.agent.name} (archived) left the hive: this question set is closed` });
  // An answer given before the agent left stays an answer.
  f.hive.questions.answer(f.human, mine.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] });
  f.hive.identity.removeAgent(f.human, f.brain.agent.name);
  assert.equal(f.hive.messageQueries.getMessageById(mine.id).questionSet!.status, "answered");
});

test("what waits for Human is read from the index of open sets, however long the history and however many sets were answered", t => {
  const f = fixture(t);
  seedMessages(f.hive, Array.from({ length: 3000 }, (_, i) => ({ channelId: f.room.id, authorId: f.brain.agent.id, body: `History ${i}` })));
  for (let i = 0; i < 40; i++) {
    const done = f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id, questions: [database] }));
    f.hive.questions.answer(f.human, done.id, { answers: [{ selected: ["SQLite"] }] });
  }
  const waiting = f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id }));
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
  assert.deepEqual(f.hive.questions.open(f.human).items.map(item => item.message.id), [waiting.id]);
  f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id }));
  mock.mock.restore();
  const plan = (fragment: string) => {
    const found = statements.find(statement => statement.sql.includes(fragment));
    assert.ok(found, fragment);
    return queryPlan(f.hive, found.sql, found.args);
  };
  const list = plan("ORDER BY m.seq LIMIT");
  assert.match(list, /SCAN q USING (?:COVERING )?INDEX idx_question_sets_open/);
  assert.doesNotMatch(list, /SCAN (?:m|c|a)\b/, "the list never walks messages, channels or agents");
  assert.match(plan("COUNT(*) AS n FROM question_sets"), /SEARCH question_sets USING (?:COVERING )?INDEX idx_question_sets_open \(asker_id=\?\)/);
  const hydration = plan("OR q.answer_message_id IN");
  assert.match(hydration, /MULTI-INDEX OR/);
  assert.match(hydration, /SEARCH q USING INDEX idx_question_sets_answer/);
  assert.doesNotMatch(hydration, /SCAN (?:q|m|a)\b/, "a message page looks its question sets up by id");
});

test("an agent holds a bounded number of unanswered sets, and an archived channel takes no new one", t => {
  const f = fixture(t);
  const sets = Array.from({ length: QUESTION_LIMITS.openPerAsker }, () => f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id })));
  assert.throws(() => f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id })),
    { status: 409, message: `You already have ${QUESTION_LIMITS.openPerAsker} unanswered question sets; wait for Human before asking more` });
  assert.equal(f.hive.questions.ask(f.worker.agent, ask({ channel: f.room.id })).status, "open", "the bound is per agent");
  f.hive.questions.answer(f.human, sets[0]!.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] });
  const next = f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id, requestId: "after-answer" }));
  assert.equal(next.status, "open");
  // The list is paged by its limit and scoped by project.
  const page = f.hive.questions.open(f.human, { limit: 2 });
  assert.deepEqual([page.items.map(item => item.message.id), page.hasMore], [[sets[1]!.id, sets[2]!.id], true]);
  const other = f.hive.projects.createProject(f.human, { name: "Other", slug: "other" });
  assert.deepEqual(f.hive.questions.open(f.human, { projectId: other.id }), { items: [], hasMore: false });
  assert.equal(f.hive.questions.open(f.human, { projectId: f.brain.agent.projectId! }).items.length, QUESTION_LIMITS.openPerAsker + 1);
  assert.throws(() => f.hive.questions.open(f.brain.agent), { status: 403 });

  f.hive.questions.answer(f.human, sets[1]!.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] });
  f.hive.archives.setArchived(f.human, f.room.id, true);
  assert.throws(() => f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id })), { status: 409, message: /^Archived channel/ });
  assert.equal(f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id, requestId: "after-answer" })).duplicate, true,
    "a retry of a set posted before the archive still answers");
  // Human still answers what was asked there before.
  assert.equal(f.hive.questions.answer(f.human, sets[2]!.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] }).message.questionSet!.status, "answered");
});

test("deleting a project deletes its question sets with their messages", t => {
  const f = fixture(t);
  const other = f.hive.projects.createProject(f.human, { name: "Other", slug: "other" });
  const brain = f.hive.identity.join({ role: "brain", project: "other" });
  const asked = f.hive.questions.ask(brain.agent, ask());
  f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] });
  const kept = f.hive.questions.ask(f.brain.agent, ask());
  f.hive.identity.setOffline(brain.agent.id);
  f.hive.projects.deleteProject(f.human, other.slug);
  assert.equal(findRow(f.hive, "question_sets", { message_id: asked.id }), undefined);
  assert.deepEqual(f.hive.questions.open(f.human).items.map(item => item.message.id), [kept.id]);
});

test("HTTP: an agent asks, Human lists and answers, and no agent credential answers", async t => {
  const f = fixture(t), app = createApp(f.hive);
  const request = async (method: string, url: string, body?: unknown, token?: string) => {
    const response = await app.request(url, { method, headers: { "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const refused = await request("POST", "/api/agent/questions", { questions: [{ ...database, header: "Much too long a header" }] }, f.brain.token);
  assert.deepEqual([refused.status, refused.data.error], [400, "Invalid request field: questions.0.header"]);
  assert.equal((await request("POST", "/api/agent/questions", ask())).status, 401);
  const asked = await request("POST", "/api/agent/questions", ask({ requestId: "http-1" }), f.brain.token);
  assert.equal(asked.status, 200);
  assert.deepEqual([asked.data.ok, asked.data.status, asked.data.requestId], [true, "open", "http-1"]);
  const workerAsked = await request("POST", "/api/agent/questions", ask({ channel: "work", questions: [database] }), f.worker.token);
  assert.equal(workerAsked.status, 200);

  const listed = await request("GET", "/api/ui/questions");
  const page = listed.data as OpenQuestionsPage;
  assert.deepEqual(page.items.map(item => [item.message.id, item.project, item.message.authorName]),
    [[asked.data.id, "acme", f.brain.agent.name], [workerAsked.data.id, "acme", f.worker.agent.name]]);
  assert.equal(page.hasMore, false);
  assert.equal(((await request("GET", "/api/ui/questions?project=acme&limit=1")).data as OpenQuestionsPage).hasMore, true);
  assert.equal((await request("GET", "/api/ui/questions?project=missing")).status, 404);
  assert.equal((await request("GET", "/api/ui/questions", undefined, f.brain.token)).status, 403);

  const answers = { answers: [{ selected: ["PostgreSQL"] }, { selected: ["Search"] }] };
  assert.equal((await request("POST", `/api/ui/questions/${asked.data.id}/answer`, answers, f.brain.token)).status, 403);
  assert.equal((await request("POST", `/api/agent/questions/${asked.data.id}/answer`, answers, f.brain.token)).status, 404);
  const bad = await request("POST", `/api/ui/questions/${asked.data.id}/answer`, { answers: [{ selected: ["PostgreSQL"] }] });
  assert.deepEqual([bad.status, bad.data.error], [400, "Expected 2 answers, one per question"]);
  const done = await request("POST", `/api/ui/questions/${asked.data.id}/answer`, answers);
  assert.equal(done.status, 200);
  assert.equal(done.data.message.questionSet.status, "answered");
  assert.equal(done.data.answer.questionAnswer.questionId, asked.data.id);
  const again = await request("POST", `/api/ui/questions/${asked.data.id}/answer`, answers);
  assert.deepEqual([again.status, again.data.error], [409, "This question set was already answered"]);

  // The asking agent reads the status in the thread, and the answer is in the history a brain may read.
  const history = await request("GET", `/api/agent/channels/${asked.data.channelId}/messages?threadId=${asked.data.rootId}`, undefined, f.brain.token);
  assert.deepEqual((history.data.messages as Message[]).map(message => message.questionSet?.status ?? message.questionAnswer?.answers[0]?.selected[0]),
    ["answered", "PostgreSQL"]);
  assert.deepEqual(((await request("GET", "/api/ui/questions")).data as OpenQuestionsPage).items.map(item => item.message.id), [workerAsked.data.id]);
});
