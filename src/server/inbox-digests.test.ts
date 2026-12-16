import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hive } from "./hive.ts";
import { createApp } from "./app.ts";
import { waitWireBytes } from "./wait-format.ts";
import { markInboxRead, markLegacyStorage } from "./test-fixtures.ts";
import { WAIT_MAX_BYTES, type Message, type WaitResult } from "../shared/types.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-digests-"));
  const file = path.join(dir, "hive.db");
  // Formatting/expansion tests flush immediately; notifications.test covers the default timer.
  let hive = new Hive(file, { routineBatchMs: 0 });
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const brain = hive.identity.join({ role: "brain" });
  const worker = hive.identity.join({ role: "worker", seniority: "mid" });
  const dm = hive.channels.openDm(brain.agent, worker.agent.name);
  const room = hive.channels.createChannel(brain.agent, { name: "parallel-work", type: "private", memberNames: [worker.agent.name] });
  markInboxRead(hive, brain.agent.id);
  const sessionId = hive.delivery.openInboxSession(brain.agent, crypto.randomUUID());
  const send = (body: string, eventType?: Message["eventType"], threadId?: string, channel = dm.id) =>
    hive.messages.postMessage(worker.agent, { channel, body, eventType, threadId });
  const other = () => send("Other task", "progress", undefined, room.id);
  const wait = () => hive.delivery.wait(brain.agent, 1, undefined, { compact: true, sessionId });
  return { get hive() { return hive; }, dir, file, brain, worker, dm, room, sessionId, send, other, wait,
    reopen() { hive.db.close(); hive = new Hive(file, { routineBatchMs: 0 }); return hive; },
  };
}

function bounded(result: WaitResult) {
  const text = JSON.stringify(result, null, 2);
  assert.ok(Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text }] })) <= WAIT_MAX_BYTES);
  assert.ok(waitWireBytes(result) <= WAIT_MAX_BYTES);
}

/** What the history tool returns for a digest's history object. */
function readHistory(f: ReturnType<typeof fixture>, history: NonNullable<NonNullable<WaitResult["mail"]>[number]["history"]>, since = history.since) {
  return f.hive.messageQueries.listMessages(f.brain.agent, history.channel, { threadId: history.threadId, afterSeq: since, limit: 20 });
}

test("blockers, questions, actions and untyped legacy messages stay full after later progress", async t => {
  const f = fixture(t);
  const important = [undefined, "blocker", "question", "action_required"].map(eventType =>
    f.send("Context ".repeat(30) + "BLOCKED: decision required", eventType as Message["eventType"]));
  for (const root of important) f.send("Thanks", "progress", root.id);
  f.other();
  const result = await f.wait(); bounded(result);
  for (const message of important) {
    const item = result.mail!.find(m => m.seq === message.seq)!;
    assert.equal(item.body, message.body);
    assert.equal(item.eventType, message.eventType);
    assert.equal(item.messageId, message.id);
    assert.equal(item.rootId, message.id);
    assert.equal(item.history, undefined);
  }
  assert.match(result.next, /summarized, not handled/);
});

test("digests separate roots and authors and include sequence bounds, root references and the history that reads them", async t => {
  const f = fixture(t);
  const roots = [f.send("Task A progress", "progress"), f.send("Task B progress", "progress")];
  const expected = roots.map(root => [root, f.send("Update", "progress", root.id), f.send("Thanks", "progress", root.id)]);
  const secondWorker = f.hive.identity.join({ role: "worker", seniority: "mid" });
  f.hive.channels.invite(f.brain.agent, f.room.id, [secondWorker.agent.name]);
  const roomRoot = f.send("Room update", "progress", undefined, f.room.id);
  const otherAuthor = f.hive.messages.postMessage(secondWorker.agent, { channel: f.room.id, threadId: roomRoot.id, body: "Different author", eventType: "progress" });
  const result = await f.wait(); bounded(result);
  for (const messages of expected) {
    const digest = result.mail!.find(m => m.rootId === messages[0].id)!;
    assert.equal(digest.count, 3);
    assert.equal(digest.firstSeq, messages[0].seq);
    assert.equal(digest.lastSeq, messages.at(-1)!.seq);
    assert.equal(digest.messageId, messages.at(-1)!.id);
    assert.equal(digest.attachmentCount, 0);
    assert.deepEqual(digest.history, { channel: f.dm.id, threadId: messages[0].id, since: messages[0].seq - 1 });
    assert.deepEqual(readHistory(f, digest.history!).messages.map(m => m.id), messages.map(m => m.id));
  }
  const roomEntries = result.mail!.filter(m => m.rootId === roomRoot.id);
  assert.equal(roomEntries.length, 2);
  assert.ok(roomEntries.some(m => m.messageId === otherAuthor.id && m.count === 1));
});

test("a first-message compact result can start a reply without a history scan", async t => {
  const f = fixture(t);
  const root = f.send("Can you clarify?", "question");
  const result = await f.wait(); bounded(result);
  const item = result.mail![0];
  const reply = f.hive.messages.postMessage(f.brain.agent, { channel: item.channelId, threadId: item.rootId, body: "Here is the clarification" });
  assert.equal(item.messageId, root.id);
  assert.equal(reply.threadId, root.id);
  const control = f.hive.messages.postMessage(f.brain.agent, { channel: f.dm.id, kind: "control",
    body: "CONTROL identity_changed: call whoami with orders=true now." });
  const workerSession = f.hive.delivery.openInboxSession(f.worker.agent, crypto.randomUUID());
  const workerMail = await f.hive.delivery.wait(f.worker.agent, 1, undefined, { compact: true, sessionId: workerSession });
  const compactControl = workerMail.control.find(m => m.seq === control.seq)!;
  assert.ok("messageId" in compactControl);
  assert.equal(compactControl.messageId, control.id);
  assert.equal(compactControl.channelId, control.channelId);
  // The body says what the notice asks; no control action is implied since clear_context was removed (#473).
  assert.equal("action" in compactControl, false);
});

test("a digest's history pages through its thread from the first digested message, after ACK and restart, acknowledging nothing", async t => {
  const f = fixture(t);
  const root = f.send("Step zero", "progress");
  const expected = [root], thread = [root];
  for (let i = 1; i < 35; i++) {
    thread.push(f.hive.messages.postMessage(f.brain.agent, { channel: f.dm.id, threadId: root.id, body: "Interleaved instruction" }));
    const step = f.send(`Step ${i}`, "progress", root.id);
    expected.push(step); thread.push(step);
  }
  f.other();
  const batch = await f.wait(); bounded(batch);
  const digest = batch.mail!.find(m => m.rootId === root.id)!;
  assert.equal(digest.count, expected.length);
  assert.deepEqual(digest.history, { channel: f.dm.id, threadId: root.id, since: root.seq - 1 });
  const pending = f.hive.inbox.status(f.brain.agent.id);
  const first = readHistory(f, digest.history!);
  assert.equal(first.hasNewer, true);
  assert.equal(first.messages.length, 20);
  assert.deepEqual(f.hive.inbox.status(f.brain.agent.id), pending, "Reading history must not ACK");
  f.hive.delivery.acknowledgeInbox(f.brain.agent, f.sessionId, batch.delivery!.id);
  const acked = f.hive.inbox.status(f.brain.agent.id);
  const later = f.send("Later update", "progress", root.id);
  f.reopen();
  const seen = [...first.messages];
  let page = first;
  while (page.hasNewer) {
    page = readHistory(f, digest.history!, page.cursors.after);
    seen.push(...page.messages);
  }
  // The whole thread, in order: every digested message, the brain's own replies between them and what came later.
  assert.deepEqual(seen.map(m => m.id), [...thread, later].map(m => m.id));
  assert.deepEqual(seen.filter(m => expected.some(e => e.id === m.id)).map(m => m.id), expected.map(m => m.id));
  assert.deepEqual(f.hive.inbox.status(f.brain.agent.id), acked);
});

test("attachment-bearing progress stays full and history returns metadata without file contents", async t => {
  const f = fixture(t);
  const file = await f.hive.files.createFileFromBytes(f.worker.agent, { name: "evidence.txt", mime: "text/plain", bytes: new TextEncoder().encode("private fixture file bytes") });
  const original = f.hive.messages.postMessage(f.worker.agent, { channel: f.dm.id, body: "Evidence", eventType: "progress", attachmentIds: [file.id] });
  f.send("Thanks", "progress", original.id); f.other();
  const batch = await f.wait(); bounded(batch);
  const item = batch.mail!.find(m => m.seq === original.seq)!;
  assert.equal(item.body, "Evidence"); assert.equal(item.attachmentCount, 1);
  assert.equal(item.attachments![0].id, file.id);
  const read = f.hive.messageQueries.listMessages(f.brain.agent, f.dm.id, { threadId: original.id });
  assert.equal(read.messages[0].attachments![0].id, file.id);
  assert.equal(JSON.stringify(read).includes("private fixture file bytes"), false);
});

test("HTTP send validates event types; the removed expansion route is gone", async t => {
  const f = fixture(t); const app = createApp(f.hive);
  const post = (url: string, body: unknown, token = f.worker.token) => app.request(url, { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const url = `/api/agent/channels/${f.dm.id}/messages`;
  for (const eventType of ["progress", "blocker", "question", "action_required"]) {
    const response = await post(url, { body: "Payload", eventType }); assert.equal(response.status, 200);
    const sent = await response.json() as { id: string; seq: number };
    assert.equal(f.hive.messageQueries.getVisibleMessage(f.brain.agent, sent.seq).eventType, eventType);
    assert.equal((await post("/api/agent/messages/expand", { channel: f.dm.id, messageIds: [sent.id] }, f.brain.token)).status, 404);
  }
  for (const eventType of ["execute", "control", null, 123, {}])
    assert.equal((await post(url, { body: "Invalid", eventType })).status, 400);
});

test("digests of Unicode/control-character bodies fit the existing byte budget and history reads their originals", async t => {
  const f = fixture(t);
  const originals: Message[] = [];
  const root = f.send("Root", "progress");
  for (let i = 0; i < 15; i++) originals.push(f.send("prefix\0" + "\u0001😀界\\\"".repeat(500), "progress", root.id));
  f.other();
  let received = 0;
  while (received < originals.length + 2) {
    const batch = await f.wait(); bounded(batch);
    for (const item of batch.mail ?? []) if (item.history) {
      const read = readHistory(f, item.history).messages;
      assert.equal(read[0]!.seq, item.firstSeq);
      for (const message of read) assert.equal(message.body, f.hive.messageQueries.getVisibleMessage(f.brain.agent, message.seq).body);
    }
    received += batch.delivery!.messageSeqs.length;
    f.hive.delivery.acknowledgeInbox(f.brain.agent, f.sessionId, batch.delivery!.id);
  }
});

test("a digest's saved history finds its task thread after a worker replacement moved it to a new channel", async t => {
  const f = fixture(t), app = createApp(f.hive);
  const human = f.hive.identity.getAgent("human");
  const spec: WorkerTemplateSpec = { label: "Codex", description: "Implement a task", software: "codex2", model: "", effort: "",
    extraFlags: "", environment: {}, secretNames: [], seniority: "mid", focus: "implementation", maxConcurrent: 2, enabled: true };
  f.hive.projects.updateProject(human, f.brain.agent.project!, { worktree: f.dir });
  f.hive.workerTemplates.create(human, f.brain.agent.projectId!, { slug: "codex", spec });
  const contract = { objective: "Build the importer", scope: [], nonGoals: [], acceptanceCriteria: ["Imports"], dependencies: [], evidenceSeqs: [] };
  // A third member of the room does not follow the task to its new channel.
  const bystander = f.hive.identity.join({ role: "worker", seniority: "mid" });
  f.hive.channels.invite(f.brain.agent, f.room.id, [bystander.agent.name]);
  const task = f.hive.tasks.assign(f.brain.agent, { requestId: crypto.randomUUID(), worker: f.worker.agent.name, channel: f.room.id, contract }).task;
  markInboxRead(f.hive, f.brain.agent.id);
  const steps = [1, 2, 3].map(i => f.send(`Step ${i}`, "progress", task.id, f.room.id));
  f.send("Other task", "progress");
  const batch = await f.wait(); bounded(batch);
  const digest = batch.mail!.find(m => m.rootId === task.id)!;
  assert.equal(digest.count, steps.length);
  const saved = digest.history!;
  assert.deepEqual(saved, { channel: f.room.id, threadId: task.id, since: steps[0]!.seq - 1 });
  f.hive.delivery.acknowledgeInbox(f.brain.agent, f.sessionId, batch.delivery!.id);

  f.hive.tasks.control(human, task.id, { requestId: crypto.randomUUID(), expectedRevision: f.hive.tasks.get(human, task.id).revision,
    action: { type: "cancel", reason: "Start again" } });
  const replaced = f.hive.workerOrchestration.request(f.brain.agent, { requestId: crypto.randomUUID(), template: "codex", contract,
    taskId: task.id, expectedRevision: f.hive.tasks.get(f.brain.agent, task.id).revision });
  const moved = replaced.task.channelId;
  assert.notEqual(moved, f.room.id);

  const history = (token: string, channel: string) => app.request(`/api/agent/channels/${channel}/messages?` +
    new URLSearchParams({ threadId: saved.threadId, afterSeq: String(saved.since), limit: "20" }), { headers: { authorization: `Bearer ${token}` } });
  // The saved arguments no longer read an empty page: they name the thread's current channel.
  const stale = await history(f.brain.token, saved.channel);
  assert.equal(stale.status, 409);
  const redirect = await stale.json() as { error: string; channelId: string; threadId: string };
  assert.deepEqual([redirect.channelId, redirect.threadId], [moved, task.id]);
  assert.match(redirect.error, new RegExp(`moved to channel ${moved}`));
  // Recovery: the same arguments with that channel read every digested original.
  const recovered = await history(f.brain.token, redirect.channelId);
  assert.equal(recovered.status, 200);
  const page = await recovered.json() as { messages: Message[] };
  assert.deepEqual(page.messages.filter(m => steps.some(s => s.id === m.id)).map(m => m.id), steps.map(m => m.id));
  // An agent that cannot read the new channel learns nothing about it.
  const outside = await history(bystander.token, saved.channel);
  assert.equal(outside.status, 200);
  const empty = await outside.json() as { messages: Message[]; hasNewer: boolean };
  assert.deepEqual([empty.messages, empty.hasNewer], [[], false]);
  assert.equal(JSON.stringify(empty).includes(moved), false);
});

test("an existing schema migrates without classifying legacy messages or breaking receipt replay", async t => {
  const f = fixture(t);
  const message = f.send("Unclassified blocker after upgrade"); f.other();
  const batch = await f.wait();
  // Schema-level assertion; the unread cover index carries the column, so it goes first (the migrations rebuild it).
  f.hive.db.exec("DROP INDEX idx_messages_unread_cover; ALTER TABLE messages DROP COLUMN event_type");
  markLegacyStorage(f.hive); f.reopen();
  const replay = await f.wait();
  assert.equal(replay.delivery!.id, batch.delivery!.id);
  assert.equal(replay.mail!.find(m => m.seq === message.seq)!.body, message.body);
  assert.equal(replay.mail!.find(m => m.seq === message.seq)!.eventType, undefined);
});
