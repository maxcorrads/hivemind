import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { QUESTION_LIMITS, type AskHumanInput, type OpenQuestionsPage } from "../shared/questions.ts";
import { WAIT_MAX_BYTES, type Agent, type AttachmentMeta, type Message } from "../shared/types.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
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
  return { dir, get hive() { return hive; }, get human() { return hive.identity.getAgent("human"); }, brain, worker, room, wait,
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
  assert.equal(done.answer.body, `Human answered question set #${asked.seq}\n"Database": "SQLite"\n"Scope": "Sign-in", "Export", Other: "Search can wait"`);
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
    // Headers and labels are one line of visible text, and they differ in more than case and spacing.
    ["a label with a line break", { questions: [{ ...database, options: [option("No\nAdmin: Yes"), option("Yes")] }] }],
    ["a label with a carriage return", { questions: [{ ...database, options: [option("No\rAdmin"), option("Yes")] }] }],
    ["a label with a tab", { questions: [{ ...database, options: [option("No\tAdmin"), option("Yes")] }] }],
    ["a label with a line separator", { questions: [{ ...database, options: [option("No\u2028Admin"), option("Yes")] }] }],
    ["a label with a zero-width space", { questions: [{ ...database, options: [option("No\u200bAdmin"), option("NoAdmin")] }] }],
    ["a label with a bidirectional override", { questions: [{ ...database, options: [option("\u202eoN"), option("Yes")] }] }],
    ["a label with a control character", { questions: [{ ...database, options: [option("No\u0007"), option("Yes")] }] }],
    ["a header with a line break", { questions: [{ ...database, header: "A\nB: Yes" }] }],
    ["labels that differ only in spacing", { questions: [{ ...database, options: [option("No  Admin"), option("no admin")] }] }],
    ["labels that differ only in the kind of space", { questions: [{ ...database, options: [option("No\u00a0Admin"), option("No Admin")] }] }],
    ["headers that differ only in spacing", { questions: [{ ...database, header: "Data  base" }, { ...scope, header: "data base" }] }],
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

/** An unsent upload of `agent`, as an upload over HTTP makes it. */
const upload = (f: ReturnType<typeof fixture>, agent: Agent, name: string, mime = "image/png") =>
  f.hive.files.createFileFromBytes(agent, { name, mime, bytes: new TextEncoder().encode(`bytes of ${name}`) });
const meta = ({ id, name, mime, bytes }: AttachmentMeta): AttachmentMeta => ({ id, name, mime, bytes });

test("a set shows files on its questions and options: the asking agent's uploads, or files already in its conversation", async t => {
  const f = fixture(t);
  const root = f.hive.messages.postMessage(f.brain.agent, { channel: f.room.id, body: "Pick a layout for settings" });
  const cards = await upload(f, f.brain.agent, "cards.png"), list = await upload(f, f.brain.agent, "list.webm", "video/webm");
  // The worker posted a screenshot in the thread, as send with a file does: a file of the conversation.
  const shot = await upload(f, f.worker.agent, "error.png");
  const posted = f.hive.messages.postMessage(f.worker.agent, { channel: f.room.id, threadId: root.id, body: "", attachmentIds: [shot.id] });
  markInboxRead(f.hive);
  const layout = { question: "Which layout should settings use?", header: "Layout", attachmentIds: [shot.id], options: [
    { label: "Cards", description: "A grid of cards", attachmentIds: [cards.id] },
    { label: "List", description: "One row per setting", attachmentIds: [list.id, shot.id] }] };
  const asked = f.hive.questions.ask(f.brain.agent, { questions: [layout, database], channel: f.room.id, threadId: root.id, requestId: "layout-1" });
  const set = f.hive.messageQueries.getMessageById(asked.id);
  const ids = (files: AttachmentMeta[] | undefined) => (files ?? []).map(file => file.id);
  assert.deepEqual(set.questionSet!.questions, [
    { question: layout.question, header: "Layout", multiSelect: false, attachments: [meta(shot)], options: [
      { label: "Cards", description: "A grid of cards", attachments: [meta(cards)] },
      { label: "List", description: "One row per setting", attachments: [meta(list), meta(shot)] }] },
    { ...database, multiSelect: false }], "metadata in place of ids; a question without files has none");
  // The brain's uploads go with the set's message, in the card's order; the worker's screenshot stays on its own.
  assert.deepEqual(ids(set.attachments), [cards.id, list.id]);
  assert.deepEqual(f.hive.messageQueries.getMessageById(posted.id).attachments!.map(file => file.id), [shot.id]);
  // Whoever reads the conversation reads the files, as for any message: the worker downloads the brain's upload.
  assert.equal(f.hive.files.getAttachment(f.worker.agent, cards.id).channelId, f.room.id);
  const outsider = f.hive.identity.join({ role: "worker", seniority: "junior" }).agent;
  assert.throws(() => f.hive.files.getAttachment(outsider, cards.id), { status: 403 });
  // The set's files are part of the retry: the same call answers with the set, other files are another set.
  assert.equal(f.hive.questions.ask(f.brain.agent, { questions: [layout, database], channel: f.room.id, threadId: root.id,
    requestId: "layout-1" }).duplicate, true);
  assert.throws(() => f.hive.questions.ask(f.brain.agent, { questions: [{ ...layout, attachmentIds: [] }, database], channel: f.room.id,
    threadId: root.id, requestId: "layout-1" }), { status: 409 });

  // Ten distinct files on the question and on each option: thirty on the set's message, in the card's order,
  // which is not the order they were uploaded in.
  const batch = async (prefix: string) => {
    const files: AttachmentMeta[] = [];
    for (let index = 0; index < QUESTION_LIMITS.files; index++) files.push(await upload(f, f.brain.agent, `${prefix}-${index}.png`));
    return files;
  };
  const second = await batch("second"), first = await batch("first"), context = await batch("context");
  const full = f.hive.questions.ask(f.brain.agent, { channel: f.room.id, questions: [{ ...database, attachmentIds: ids(context),
    options: [{ ...database.options[0]!, attachmentIds: ids(first) }, { ...database.options[1]!, attachmentIds: ids(second).reverse() }] }] });
  const fullSet = f.hive.messageQueries.getMessageById(full.id);
  assert.deepEqual(fullSet.questionSet!.questions[0]!.attachments, context.map(meta));
  assert.deepEqual(fullSet.questionSet!.questions[0]!.options[0]!.attachments, first.map(meta));
  assert.deepEqual(fullSet.questionSet!.questions[0]!.options[1]!.attachments, [...second].reverse().map(meta));
  const cardOrder = [...ids(context), ...ids(first), ...ids(second).reverse()];
  assert.deepEqual(ids(fullSet.attachments), cardOrder);
  // A reader of the conversation gets every file, in that order, from history and from expand_digest.
  const worker = f.hive.identity.getAgent(f.worker.agent.id);
  assert.deepEqual(ids(f.hive.messageQueries.getVisibleMessage(worker, fullSet.seq).attachments), cardOrder);
  const expanded = f.hive.messageQueries.expandDigest(worker, { channel: f.room.id, messageIds: [full.id] }).messages[0]!;
  assert.deepEqual([ids(expanded.attachments), expanded.attachmentCount, expanded.recovery], [cardOrder, undefined, undefined]);
});

test("expand_digest lists as many of a large set's files as fit its budget, counts them all and says where to read the rest", async t => {
  const f = fixture(t);
  // Three questions with ten files each and ten on each of their two options: ninety files with long names.
  const questions = [];
  const all: AttachmentMeta[] = [];
  for (const header of ["One", "Two", "Three"]) {
    const files = async (part: string) => {
      const made: AttachmentMeta[] = [];
      for (let index = 0; index < QUESTION_LIMITS.files; index++)
        made.push(await upload(f, f.brain.agent, `${header}-${part}-${index}-${"x".repeat(150)}.png`));
      all.push(...made);
      return made.map(file => file.id);
    };
    const own = await files("question"), a = await files("a"), b = await files("b");
    questions.push({ ...database, header, attachmentIds: own, options: [{ ...database.options[0]!, attachmentIds: a },
      { ...database.options[1]!, attachmentIds: b }] });
  }
  const asked = f.hive.questions.ask(f.brain.agent, { channel: f.room.id, questions });
  const worker = f.hive.identity.getAgent(f.worker.agent.id);
  const page = f.hive.messageQueries.expandDigest(worker, { channel: f.room.id, messageIds: [asked.id] });
  const item = page.messages[0]!;
  assert.equal(item.attachmentCount, 90, "every file is counted");
  assert.ok(item.attachments!.length > 0 && item.attachments!.length < 90, `${item.attachments!.length} files fit`);
  assert.deepEqual(item.attachments, all.slice(0, item.attachments!.length).map(meta), "the first ones, in order");
  assert.deepEqual(item.recovery, { channel: f.room.id, threadId: asked.id, since: item.seq - 1, limit: 1, meta: false });
  // History, where recovery points, lists them all.
  assert.equal(f.hive.messageQueries.getVisibleMessage(worker, item.seq).attachments!.length, 90);
});

test("expand_digest bounds the files a set names on its questions and options too, for the largest set an agent may ask", async t => {
  const f = fixture(t);
  // Every limit at once: four questions of four options, the longest words, and ten files with the longest names on the
  // question and on each option. The first question's files are the set's own uploads; the others name them again.
  const long = (length: number, fill: string) => fill.repeat(length).slice(0, length);
  const lists: string[][] = [];
  for (let list = 0; list < 1 + QUESTION_LIMITS.options; list++) {
    const files: string[] = [];
    for (let index = 0; index < QUESTION_LIMITS.files; index++)
      files.push((await upload(f, f.brain.agent, `${list}-${index}-${long(170, "n")}.png`)).id);
    lists.push(files);
  }
  const questions = Array.from({ length: QUESTION_LIMITS.questions }, (_, at) => ({
    question: long(QUESTION_LIMITS.question, "q"), header: `${long(QUESTION_LIMITS.header - 1, "H")}${at}`, attachmentIds: lists[0]!,
    options: Array.from({ length: QUESTION_LIMITS.options }, (_, index) => ({ label: `${long(QUESTION_LIMITS.label - 1, "L")}${index}`,
      description: long(QUESTION_LIMITS.description, "d"), attachmentIds: lists[index + 1]! })) }));
  const asked = f.hive.questions.ask(f.brain.agent, { channel: f.room.id, questions });
  const worker = f.hive.identity.getAgent(f.worker.agent.id);
  const page = f.hive.messageQueries.expandDigest(worker, { channel: f.room.id, messageIds: [asked.id] });
  const item = page.messages[0]!;
  assert.ok(Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(page, null, 2) }] })) <= WAIT_MAX_BYTES,
    "it fits the budget, wrapped as MCP sends it");
  // None of the message's own files fit beside the set: it counts them and says where to read the whole set.
  assert.deepEqual([item.attachments, item.attachmentCount], [[], 50]);
  assert.deepEqual(item.recovery, { channel: f.room.id, threadId: asked.id, since: item.seq - 1, limit: 1, meta: false });
  // The set keeps every question and option, and the first files it names, in the card's order.
  const set = item.questionSet!;
  assert.deepEqual([set.questions.length, set.questions.map(question => question.options.length)], [4, [4, 4, 4, 4]]);
  const named = set.questions.flatMap(question => [...question.attachments ?? [], ...question.options.flatMap(option => option.attachments ?? [])]);
  const full = f.hive.messageQueries.getVisibleMessage(worker, item.seq).questionSet!;
  const all = full.questions.flatMap(question => [...question.attachments ?? [], ...question.options.flatMap(option => option.attachments ?? [])]);
  assert.equal(all.length, 200, "history names all of them");
  assert.ok(named.length > 0 && named.length < all.length, `${named.length} named files fit`);
  assert.deepEqual(named, all.slice(0, named.length));
});

test("search finds a set by the files it names, posted earlier or uploaded for it, as its card shows them", async t => {
  const f = fixture(t);
  const root = f.hive.messages.postMessage(f.brain.agent, { channel: f.room.id, body: "Pick a database" });
  // As the MCP flow does: files sent first (at the top level, and in the thread), then named by id in ask_human.
  const outside = await upload(f, f.worker.agent, "outside-schema.png"), inside = await upload(f, f.worker.agent, "inside-schema.png");
  f.hive.messages.postMessage(f.worker.agent, { channel: f.room.id, body: "", attachmentIds: [outside.id] });
  f.hive.messages.postMessage(f.worker.agent, { channel: f.room.id, threadId: root.id, body: "", attachmentIds: [inside.id] });
  const own = await upload(f, f.brain.agent, "own-schema.png");
  const asked = f.hive.questions.ask(f.brain.agent, { channel: f.room.id, threadId: root.id, questions: [{ ...database,
    attachmentIds: [outside.id, own.id], options: [{ ...database.options[0]!, attachmentIds: [inside.id] }, database.options[1]!] }] });
  const hits = (q: string) => f.hive.messageQueries.searchMessages(f.brain.agent, { q }).hits;
  const set = (q: string) => hits(q).find(hit => hit.seq === asked.seq);
  // The question's words and a file's name together find the set, whichever way the file came.
  for (const name of ["outside-schema", "inside-schema", "own-schema"]) assert.ok(set(`database ${name}`), name);
  assert.deepEqual(set("database schema")!.attachments, ["own-schema.png", "outside-schema.png", "inside-schema.png"],
    "its own upload, then the files its card names, once each");

  // The thread moves: the file posted outside it stays behind, so the set no longer shows it, nor is found by it.
  const moved = f.hive.channels.createChannel(f.brain.agent, { name: "replacement", type: "private" });
  f.hive.messages.moveTaskThread(root.id, f.room.id, moved.id);
  assert.equal(set("database outside-schema"), undefined);
  assert.ok(set("database inside-schema"));
  assert.deepEqual(set("database schema")!.attachments, ["own-schema.png", "inside-schema.png"]);
});

test("a task thread moved to another channel takes only the files posted in it, and a card loaded before the move cannot answer", async t => {
  const f = fixture(t);
  const root = f.hive.messages.postMessage(f.brain.agent, { channel: f.room.id, body: "Pick a layout" });
  // One file at the channel's top level, one in the thread, one the brain uploads for the set.
  const outside = await upload(f, f.worker.agent, "outside.png"), inside = await upload(f, f.worker.agent, "inside.png");
  f.hive.messages.postMessage(f.worker.agent, { channel: f.room.id, body: "", attachmentIds: [outside.id] });
  f.hive.messages.postMessage(f.worker.agent, { channel: f.room.id, threadId: root.id, body: "", attachmentIds: [inside.id] });
  const own = await upload(f, f.brain.agent, "own.png");
  const asked = f.hive.questions.ask(f.brain.agent, { channel: f.room.id, threadId: root.id, questions: [{ ...database,
    attachmentIds: [outside.id, inside.id, own.id] }] });
  const names = (message: Message) => message.questionSet!.questions[0]!.attachments?.map(file => file.name);
  assert.deepEqual(names(f.hive.messageQueries.getMessageById(asked.id)), ["outside.png", "inside.png", "own.png"]);

  // The thread moves to a replacement's private channel, where the brain is still a member.
  const replacement = f.hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  const moved = f.hive.channels.createChannel(f.brain.agent, { name: "replacement", type: "private", memberNames: [replacement.name] });
  f.hive.messages.moveTaskThread(root.id, f.room.id, moved.id);
  const set = f.hive.messageQueries.loadMessagesByIds([asked.id], replacement.id)[0]!;
  assert.equal(set.channelId, moved.id);
  assert.equal(set.questionSet!.status, "open");
  // Readers of the new channel see neither the left-behind file nor its metadata, and cannot download it.
  assert.deepEqual(names(set), ["inside.png", "own.png"]);
  assert.throws(() => f.hive.files.getAttachment(replacement, outside.id), { status: 403 });
  assert.equal(f.hive.files.getAttachment(replacement, inside.id).channelId, moved.id);

  // Human's card still shows the old channel: its answer, and Human's file, do not land in the new one.
  const note = await upload(f, f.human, "note.txt", "text/plain");
  const before = countTables(f.hive, ["messages", "question_sets"]);
  assert.throws(() => f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: ["SQLite"] }], attachmentIds: [note.id],
    channelId: f.room.id }), { status: 409, message: "This question set moved to another conversation: open it there to answer" });
  assert.deepEqual(countTables(f.hive, ["messages", "question_sets"]), before);
  assert.equal(findRow(f.hive, "attachments", { id: note.id }, "message_id")!.message_id, null, "the file stays unsent");
  // Over HTTP, the refusal carries the set as it stands, in its new channel.
  const app = createApp(f.hive);
  const refused = await app.request(`/api/ui/questions/${asked.id}/answer`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ answers: [{ selected: ["SQLite"] }], channelId: f.room.id }) });
  const body = await refused.json() as { error: string; message: Message };
  assert.deepEqual([refused.status, body.message.channelId], [409, moved.id]);
  // Answered where it is now, it goes through.
  const done = f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: ["SQLite"] }], attachmentIds: [note.id], channelId: moved.id });
  assert.equal(done.answer.channelId, moved.id);
});

test("a set's files are refused, and nothing written, unless they exist and the asking agent may show them there", async t => {
  const f = fixture(t), tables = ["messages", "question_sets", "attachments"];
  const theirs = await upload(f, f.worker.agent, "theirs.png");
  const general = await upload(f, f.brain.agent, "general.png");
  f.hive.messages.postMessage(f.brain.agent, { channel: "general", body: "", attachmentIds: [general.id] });
  const other = f.hive.projects.createProject(f.human, { name: "Other", slug: "other", worktree: null });
  const stranger = f.hive.identity.join({ role: "brain", project: other.slug }).agent;
  const foreign = await upload(f, stranger, "foreign.png");
  f.hive.messages.postMessage(stranger, { channel: "general", body: "", attachmentIds: [foreign.id] });
  const strangers = await upload(f, stranger, "unsent.png");
  const mine = await upload(f, f.brain.agent, "mine.png");
  const before = countTables(f.hive, tables);
  const option = (attachmentIds: string[]) => ({ questions: [{ ...database, options: [{ ...database.options[0]!, attachmentIds }, database.options[1]!] }],
    channel: f.room.id });
  const many = Array.from({ length: QUESTION_LIMITS.files + 1 }, () => crypto.randomUUID());
  const refusals: Array<[string, unknown, number, RegExp]> = [
    ["an unknown file", option([crypto.randomUUID()]), 404, /^File [0-9a-f-]{36} not found$/],
    ["another agent's upload", option([theirs.id]), 403, /is not yours to show/],
    ["another project's upload", option([strangers.id]), 403, /is not yours to show/],
    ["a file posted in another channel", option([general.id]), 403, /is not in this conversation: send it here first/],
    ["a file of another project", option([foreign.id]), 403, /is not in this conversation/],
    ["eleven files on an option", option(many), 400, /^Invalid request field: questions\.0\.options\.0\.attachmentIds/],
    ["eleven files on a question", { questions: [{ ...database, attachmentIds: many }], channel: f.room.id }, 400, /^Invalid request field: questions\.0\.attachmentIds/],
    ["a file listed twice", option([mine.id, mine.id]), 400, /^Invalid request field: /],
    ["a name for an id", option(["mine.png"]), 400, /^Invalid request field: /],
    // One file that may not show refuses the whole set, the agent's own uploads included.
    ["a good file beside a bad one", option([mine.id, theirs.id]), 403, /is not yours to show/],
  ];
  for (const [name, input, status, message] of refusals) assert.throws(() => f.hive.questions.ask(f.brain.agent, input), { status, message }, name);
  assert.deepEqual(countTables(f.hive, tables), before);
  assert.equal(findRow(f.hive, "attachments", { id: mine.id }, "message_id")!.message_id, null, "an upload refused with its set stays unsent");
});

test("Human answers with files: the reply takes them, the answered card shows them, and the asking agent's wait carries them", async t => {
  const f = fixture(t), events: Message[] = [];
  f.hive.bus.on("question", ({ message }) => events.push(message));
  const asked = f.hive.questions.ask(f.brain.agent, ask());
  const files: AttachmentMeta[] = [];
  for (let index = 0; index < QUESTION_LIMITS.files; index++) files.push(await upload(f, f.human, `answer-${index}.txt`, "text/plain"));
  const answers = [{ selected: ["SQLite"] }, { selected: [], other: "See the attached notes" }];
  const tables = ["messages", "attachments"], before = countTables(f.hive, tables);
  const workers = await upload(f, f.worker.agent, "workers.png");
  for (const [name, attachmentIds, status, message] of [
    ["eleven files", [...files.map(file => file.id), crypto.randomUUID()], 400, /^Invalid request field: attachmentIds/],
    ["an unknown file", [crypto.randomUUID()], 404, /^Attachment not found$/],
    ["an agent's upload", [workers.id], 403, /^Attachment is not yours$/],
  ] as const) assert.throws(() => f.hive.questions.answer(f.human, asked.id, { answers, attachmentIds: [...attachmentIds] }), { status, message }, name);
  assert.deepEqual(countTables(f.hive, tables), { ...before, attachments: before.attachments! + 1 });

  // Human attached them in another order than they were uploaded in: that order holds everywhere.
  const sent = [...files].reverse(), order = sent.map(file => file.id);
  const done = f.hive.questions.answer(f.human, asked.id, { answers, attachmentIds: order });
  assert.deepEqual(done.answer.attachments!.map(file => file.id), order);
  assert.deepEqual(done.message.questionSet!.answerAttachments, sent.map(meta), "the answered card shows them in Human's order");
  assert.deepEqual(events.map(message => message.questionSet!.answerAttachments?.length), [QUESTION_LIMITS.files]);
  assert.match(done.answer.body, /^Human answered question set #\d+\n/, "the files add nothing to the readable body");

  // The answer's files reach the asking agent with the answer: every one, with what fetch_file needs.
  const mail = await f.wait(f.brain.agent.id);
  const item = mail.mail![0]!;
  assert.equal(item.messageId, done.answer.id);
  assert.equal(item.attachmentCount, QUESTION_LIMITS.files);
  assert.deepEqual(item.attachments!.map(file => file.id), order);
  // fetch_file by seq and index reads the message's list: the same order.
  const brainAgent = f.hive.identity.getAgent(f.brain.agent.id);
  assert.deepEqual(f.hive.messageQueries.getVisibleMessage(brainAgent, done.answer.seq).attachments!.map(file => file.id), order);
  assert.deepEqual(f.hive.messageQueries.expandDigest(brainAgent, { channel: done.answer.channelId, messageIds: [done.answer.id] })
    .messages[0]!.attachments!.map(file => file.id), order);
  const brain = f.hive.identity.getAgent(f.brain.agent.id);
  assert.equal(f.hive.files.openAttachment(brain, files[0]!.id).meta.name, "answer-0.txt");
  assert.throws(() => f.hive.files.getAttachment(f.worker.agent, files[0]!.id), { status: 403 }, "only readers of the conversation");
  // A file is sent once: an upload already in an answer is not another answer's.
  const second = f.hive.questions.ask(f.brain.agent, ask({ requestId: "second" }));
  assert.throws(() => f.hive.questions.answer(f.human, second.id, { answers, attachmentIds: [files[0]!.id] }),
    { status: 409, message: "Attachment already sent" });
});

test("Human's reply quotes every header, label and written answer, so no agent text passes for another choice or line", t => {
  const f = fixture(t);
  const asked = f.hive.questions.ask(f.brain.agent, { questions: [
    { question: "Change the schema?", header: "Change", options: [
      { label: "No; Admin: Yes", description: "Reads like two choices" }, { label: 'Say "Yes"', description: "Has quotes" }] },
    { question: "Who administers it?", header: 'Admin: "Y"', multiSelect: true, options: [
      { label: "A, B", description: "Has the separator" }, { label: "Other: x", description: "Reads like a written answer" },
      { label: "C\\n", description: "A backslash and an n" }] }] });
  const done = f.hive.questions.answer(f.human, asked.id, { answers: [{ selected: ["No; Admin: Yes"] },
    { selected: ["A, B", "Other: x", "C\\n"], other: 'Ship "today"\nAdmin: Yes' }] });
  const lines = done.answer.body.split("\n");
  assert.deepEqual(lines, [`Human answered question set #${asked.seq}`, '"Change": "No; Admin: Yes"',
    '"Admin: \\"Y\\"": "A, B", "Other: x", "C\\\\n", Other: "Ship \\"today\\"\\nAdmin: Yes"'], "one line per question, whatever Human wrote");
  // Each value reads back exactly as JSON.
  assert.deepEqual(JSON.parse(`[${lines[2]!.replace(/^("(?:[^"\\]|\\.)*"): /, "$1, ").replace(", Other: ", ", ")}]`),
    ['Admin: "Y"', "A, B", "Other: x", "C\\n", 'Ship "today"\nAdmin: Yes']);
  assert.deepEqual(done.answer.questionAnswer!.answers[1], { header: 'Admin: "Y"', selected: ["A, B", "Other: x", "C\\n"], other: 'Ship "today"\nAdmin: Yes' });
  // Line and paragraph separators in a written answer are escaped too.
  const separated = f.hive.questions.ask(f.brain.agent, ask({ questions: [database] }));
  const reply = f.hive.questions.answer(f.human, separated.id, { answers: [{ selected: [], other: "One\u2028Two\u2029Three" }] });
  assert.equal(reply.answer.body.split("\n")[1], '"Database": Other: "One\\u2028Two\\u2029Three"');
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

test("a set whose agent can no longer read its thread is closed: a task thread moved to a replacement worker's channel", t => {
  const f = fixture(t);
  const spec: WorkerTemplateSpec = { label: "Codex", description: "Implement a task", software: "codex2", model: "", effort: "",
    extraFlags: "", environment: {}, secretNames: [], seniority: "mid", focus: "implementation", maxConcurrent: 2, enabled: true };
  f.hive.projects.updateProject(f.human, "acme", { worktree: f.dir });
  f.hive.workerTemplates.create(f.human, f.brain.agent.projectId!, { slug: "codex", spec });
  const contract = { objective: "Build the importer", scope: [], nonGoals: [], acceptanceCriteria: ["Imports"], dependencies: [], evidenceSeqs: [] };
  const third = f.hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  f.hive.channels.invite(f.brain.agent, f.room.id, [third.name]);
  const task = f.hive.tasks.assign(f.brain.agent, { requestId: crypto.randomUUID(), worker: f.worker.agent.name, channel: f.room.id, contract }).task;
  // A third participant of the room and the brain both ask in the task thread.
  const theirs = f.hive.questions.ask(third, ask({ channel: f.room.id, threadId: task.id }));
  const mine = f.hive.questions.ask(f.brain.agent, ask({ channel: f.room.id, threadId: task.id, questions: [database] }));
  f.hive.tasks.control(f.human, task.id, { requestId: crypto.randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "cancel", reason: "Start again" } });
  const replaced = f.hive.workerOrchestration.request(f.brain.agent, { requestId: crypto.randomUUID(), template: "codex", contract,
    taskId: task.id, expectedRevision: f.hive.tasks.get(f.brain.agent, task.id).revision });
  const moved = f.hive.channels.getChannel(replaced.task.channelId);
  assert.notEqual(moved.id, f.room.id);
  assert.equal(f.hive.messageQueries.getMessageById(theirs.id).channelId, moved.id, "the set moved with its thread");
  assert.equal(f.hive.channels.canSeeChannel(third, moved), false);

  // The third participant can no longer receive an answer there; the brain still can.
  assert.equal(f.hive.messageQueries.getMessageById(theirs.id).questionSet!.status, "closed");
  assert.equal(f.hive.messageQueries.getMessageById(mine.id).questionSet!.status, "open");
  assert.deepEqual(f.hive.questions.open(f.human).items.map(item => item.message.id), [mine.id]);
  const before = countTables(f.hive, ["messages", "question_sets"]);
  assert.throws(() => f.hive.questions.answer(f.human, theirs.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] }),
    { status: 409, message: `${third.name} can no longer read this conversation: this question set is closed` });
  assert.deepEqual(countTables(f.hive, ["messages", "question_sets"]), before, "nothing was posted or stored");
  // A closed set does not hold one of the agent's places.
  for (let i = 0; i < QUESTION_LIMITS.openPerAsker; i++) f.hive.questions.ask(third, ask({ channel: f.room.id, questions: [database] }));
  assert.throws(() => f.hive.questions.ask(third, ask({ channel: f.room.id, questions: [database] })), { status: 409 });
  // Once the agent reads the channel again, the set waits for Human again.
  f.hive.channels.invite(f.brain.agent, moved.id, [third.name]);
  assert.equal(f.hive.messageQueries.getMessageById(theirs.id).questionSet!.status, "open");
  const done = f.hive.questions.answer(f.human, theirs.id, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] });
  assert.deepEqual(done.answer.recipientIds, [third.id]);
  assert.equal(done.answer.channelId, moved.id);
  assert.equal(f.hive.delivery.isFor(third, done.answer), true);
});

test("Human's list pages past 100 sets after the last seq, and answers between pages skip nothing", t => {
  const f = fixture(t);
  const brains = Array.from({ length: 6 }, () => f.hive.identity.join({ role: "brain" }).agent);
  const asked = brains.flatMap(brain => Array.from({ length: 17 }, () => f.hive.questions.ask(brain, ask({ questions: [database] }))));
  const ids = asked.map(set => set.id);
  const first = f.hive.questions.open(f.human);
  assert.deepEqual([first.items.length, first.hasMore], [100, true]);
  assert.deepEqual(first.items.map(item => item.message.id), ids.slice(0, 100));
  // Human answers two sets of the first page before asking for the second.
  for (const set of asked.slice(0, 2)) f.hive.questions.answer(f.human, set.id, { answers: [{ selected: ["SQLite"] }] });
  const second = f.hive.questions.open(f.human, { afterSeq: first.items.at(-1)!.message.seq });
  assert.deepEqual([second.items.map(item => item.message.id), second.hasMore], [ids.slice(100), false]);

  // Smaller pages, a set answered before each next page: every set still open is listed once.
  const seen: string[] = [];
  let afterSeq: number | undefined, more = true;
  while (more) {
    const page = f.hive.questions.open(f.human, { limit: 30, afterSeq });
    seen.push(...page.items.map(item => item.message.id));
    f.hive.questions.answer(f.human, page.items[0]!.message.id, { answers: [{ selected: ["SQLite"] }] });
    afterSeq = page.items.at(-1)!.message.seq; more = page.hasMore;
  }
  assert.deepEqual(seen, ids.slice(2));
});

test("an answer of the largest size reaches wait with its structured choices, in either format", async t => {
  const f = fixture(t);
  // Backslashes double in JSON and again in the MCP envelope: the answer's readable body alone exceeds the budget.
  const slashes = (count: number) => "\\".repeat(count);
  const questions = ["1", "2", "3", "4"].map(n => ({ question: `Question ${n}`, header: `${n}${slashes(QUESTION_LIMITS.header - 1)}`,
    multiSelect: true, options: ["a", "b", "c", "d"].map(o => ({ label: `${o}${slashes(QUESTION_LIMITS.label - 1)}`, description: `Option ${o}` })) }));
  const asked = f.hive.questions.ask(f.brain.agent, { questions });
  const done = f.hive.questions.answer(f.human, asked.id, { answers: questions.map(question => ({
    selected: question.options.map(option => option.label), other: slashes(QUESTION_LIMITS.other) })) });
  const firstLine = `Human answered question set #${asked.seq}`;
  const session = f.hive.delivery.openInboxSession(f.hive.identity.getAgent(f.brain.agent.id), crypto.randomUUID());
  const take = (compact: boolean) => f.hive.delivery.wait(f.hive.identity.getAgent(f.brain.agent.id), 1, undefined, { sessionId: session, compact });
  const compact = await take(true);
  assert.deepEqual(compact.delivery!.messageSeqs, [done.answer.seq]);
  assert.equal(compact.mail![0]!.body, firstLine);
  assert.deepEqual(compact.mail![0]!.questionAnswer, done.answer.questionAnswer);
  // The same delivery in the full format: the structured answer, the first line, and where the rest is.
  const raw = await take(false);
  assert.equal(raw.delivery!.id, compact.delivery!.id);
  const item = raw.messages[0]!;
  assert.deepEqual(item.questionAnswer, done.answer.questionAnswer);
  assert.equal(item.body, firstLine);
  assert.deepEqual(item.recovery, { channel: done.answer.channelId, threadId: asked.id, since: done.answer.seq - 1, limit: 1, meta: false });
  assert.equal(f.hive.messageQueries.getMessageById(done.answer.id).body.split("\n").length, 5, "history keeps the whole body");
});

test("a large answer whose files do not fit beside it keeps its structured choices in wait; the files are counted and read from history", async t => {
  const f = fixture(t);
  // Control characters take six bytes in JSON and seven in the MCP envelope: the largest written answers, and ten
  // files whose names are of the same kind, leave no room for the files' metadata beside the choices.
  const hidden = (count: number) => "\u0001".repeat(count);
  const questions = ["1", "2", "3", "4"].map(n => ({ question: `Question ${n}`, header: `Q${n}`, multiSelect: true,
    options: ["a", "b", "c", "d"].map(o => ({ label: `${o}${"\\".repeat(QUESTION_LIMITS.label - 1)}`, description: `Option ${o}` })) }));
  const answer = async (other: number, requestId: string) => {
    const files: AttachmentMeta[] = [];
    for (let index = 0; index < QUESTION_LIMITS.files; index++) files.push(await upload(f, f.human, `${index}${hidden(170)}.txt`, "text/plain"));
    const asked = f.hive.questions.ask(f.brain.agent, { questions, requestId });
    const done = f.hive.questions.answer(f.human, asked.id, { answers: questions.map(question => ({
      selected: question.options.map(option => option.label), other: hidden(other) })), attachmentIds: files.map(file => file.id) });
    return { asked, done, files };
  };
  const largest = await answer(QUESTION_LIMITS.other, "largest");
  const recovery = { channel: largest.done.answer.channelId, threadId: largest.asked.id, since: largest.done.answer.seq - 1, limit: 1, meta: false };
  const brain = f.hive.identity.getAgent(f.brain.agent.id);
  const session = f.hive.delivery.openInboxSession(brain, crypto.randomUUID());
  const take = (compact: boolean) => f.hive.delivery.wait(brain, 1, undefined, { sessionId: session, compact });
  const compact = await take(true);
  const mail = compact.mail![0]!;
  assert.equal(mail.messageId, largest.done.answer.id);
  assert.equal(mail.body, `Human answered question set #${largest.asked.seq}`);
  assert.deepEqual(mail.questionAnswer, largest.done.answer.questionAnswer, "the structured choices stay");
  assert.deepEqual([mail.attachments, mail.attachmentCount, mail.recovery], [[], QUESTION_LIMITS.files, recovery], "the files are counted");
  const raw = (await take(false)).messages[0]!;
  assert.deepEqual(raw.questionAnswer, largest.done.answer.questionAnswer);
  assert.deepEqual([raw.attachments, raw.attachmentCount, raw.recovery], [[], QUESTION_LIMITS.files, recovery]);
  // Recovery reads the answer with every file, in Human's order.
  assert.deepEqual(f.hive.messageQueries.getVisibleMessage(brain, largest.done.answer.seq).attachments!.map(file => file.id),
    largest.files.map(file => file.id));
  f.hive.delivery.acknowledgeInbox(brain, session, compact.delivery!.id);

  // A shorter answer keeps its files beside its first line: they go only when they do not fit.
  const shorter = await answer(1600, "shorter");
  const next = (await take(true)).mail![0]!;
  assert.equal(next.messageId, shorter.done.answer.id);
  assert.deepEqual([next.attachments!.map(file => file.id), next.attachmentCount, next.questionAnswer !== undefined],
    [shorter.files.map(file => file.id), QUESTION_LIMITS.files, true]);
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
  const count = plan("COUNT(*) AS n FROM question_sets");
  assert.match(count, /SEARCH q USING (?:COVERING )?INDEX idx_question_sets_open \(asker_id=\?\)/);
  assert.doesNotMatch(count, /SCAN /, "an agent's count looks up only its own open sets");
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
  const firstPage = (await request("GET", "/api/ui/questions?project=acme&limit=1")).data as OpenQuestionsPage;
  assert.deepEqual([firstPage.items.map(item => item.message.id), firstPage.hasMore], [[asked.data.id], true]);
  const nextPage = (await request("GET", `/api/ui/questions?project=acme&limit=1&afterSeq=${firstPage.items[0]!.message.seq}`)).data as OpenQuestionsPage;
  assert.deepEqual([nextPage.items.map(item => item.message.id), nextPage.hasMore], [[workerAsked.data.id], false]);
  assert.equal((await request("GET", "/api/ui/questions?afterSeq=-1")).status, 400);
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
  // The refusal carries the set as it stands, for the card that sent it.
  assert.deepEqual([again.data.message.id, again.data.message.questionSet.status, again.data.message.questionSet.answers],
    [asked.data.id, "answered", answers.answers]);
  const missing = await request("POST", `/api/ui/questions/${crypto.randomUUID()}/answer`, answers);
  assert.deepEqual([missing.status, missing.data.message], [404, undefined]);

  // The asking agent reads the status in the thread, and the answer is in the history a brain may read.
  const history = await request("GET", `/api/agent/channels/${asked.data.channelId}/messages?threadId=${asked.data.rootId}`, undefined, f.brain.token);
  assert.deepEqual((history.data.messages as Message[]).map(message => message.questionSet?.status ?? message.questionAnswer?.answers[0]?.selected[0]),
    ["answered", "PostgreSQL"]);
  assert.deepEqual(((await request("GET", "/api/ui/questions")).data as OpenQuestionsPage).items.map(item => item.message.id), [workerAsked.data.id]);
});
