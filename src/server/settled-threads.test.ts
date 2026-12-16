import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { MessageEventType } from "../shared/types.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { listRows, readValue, rerunMigration, updateRows } from "./test-fixtures.ts";

// A task thread whose task ended (and whose job, if any, is done) is settled: it no longer counts as unread
// anywhere, except what names Human or asks a question, a blocker, a decision or action_required (#461).
function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-settled-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const project = hive.projects.listProjects()[0]!;
  const brain = hive.identity.join({ role: "brain", project: project.slug }).agent;
  const worker = hive.identity.join({ role: "worker", seniority: "mid", project: project.slug }).agent;
  const channel = hive.channels.createChannel(brain, { name: "settle-room", type: "private", memberNames: [worker.name] });
  const contract = { objective: "Report the fixture value", scope: ["fixture only"], nonGoals: [], acceptanceCriteria: ["Reported"],
    dependencies: [], evidenceSeqs: [] };
  const assign = () => hive.tasks.assign(brain, { requestId: randomUUID(), channel: channel.id, worker: worker.name, contract }).task;
  const event = (id: string, action: unknown, actor = worker) => hive.tasks.event(actor, id, { requestId: randomUUID(),
    expectedRevision: hive.tasks.get(actor, id).revision, action });
  const finish = (id: string) => {
    event(id, { type: "accept" });
    event(id, { type: "result", result: { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
    event(id, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] }, brain);
  };
  /** The replies the tests count: progress, chat, a question, and a brain's reply that names Human. */
  const replies = (threadId: string) => {
    const say = (body: string, eventType?: MessageEventType) =>
      hive.messages.postMessage(worker, { channel: channel.id, body, threadId, eventType });
    return { progress: say("working on it", "progress"), chat: say("a thought"), question: say("which value?", "question"),
      named: hive.messages.postMessage(brain, { channel: channel.id, body: "@Human have a look", threadId }) };
  };
  /** Marks read every message of the thread except `keep`: the task's own events stay out of the counts below. */
  const readAllBut = (threadId: string, keep: { id: string }[]) => {
    const thread = [...listRows(hive, "messages", { where: { id: threadId }, columns: ["seq", "id"] }),
      ...listRows(hive, "messages", { where: { thread_id: threadId }, columns: ["seq", "id"] })] as { seq: number; id: string }[];
    const seqs = thread.filter((row) => !keep.some((m) => m.id === row.id)).map((row) => row.seq);
    if (seqs.length) hive.reads.markMessagesRead(human, channel.id, seqs, threadId);
  };
  return { hive, human, project, brain, worker, channel, assign, event, finish, replies, readAllBut };
}

test("a settled task thread no longer counts as unread, except what names Human or asks something", async (t) => {
  const f = fixture(t);
  const open = f.assign(), done = f.assign();
  const live = f.replies(open.id), settled = f.replies(done.id);
  f.finish(done.id);
  f.readAllBut(open.id, Object.values(live));
  f.readAllBut(done.id, Object.values(settled));
  const snapshot = f.hive.reads.readSnapshot(f.human);
  assert.equal(snapshot.unread[f.channel.id], 4 + 2, "the open thread's four replies, the settled thread's question and mention");
  assert.equal(snapshot.forYou?.[f.channel.id], 2, "both mentions of Human are For you");
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.channel.id], 6);
  assert.deepEqual(f.hive.reads.activity(f.human, { projectId: f.project.id }).items.map((item) => item.message.id),
    [settled.named.id, live.named.id]);
  // The jump skips the settled thread's progress and chat.
  f.hive.reads.markMessagesRead(f.human, f.channel.id, [settled.named.seq, settled.question.seq], done.id);
  assert.equal(f.hive.reads.latestUnread(f.human, f.channel.id)?.seq, live.named.seq);
  f.hive.reads.markMessagesRead(f.human, f.channel.id, Object.values(live).map((m) => m.seq), open.id);
  assert.equal(f.hive.reads.latestUnread(f.human, f.channel.id), null);
  assert.equal(f.hive.reads.readSnapshot(f.human).unread[f.channel.id], 0);
  // Activity still lists the settled thread's mention, now read.
  const activity = f.hive.reads.activity(f.human, { projectId: f.project.id, unreadOnly: false }).items;
  assert.ok(activity.some((item) => item.message.id === settled.named.id && item.read));
  // The channel page names the settled roots it shows, so they can be drawn muted.
  const page = await (await createApp(f.hive).request(`/api/ui/channels/${f.channel.id}/messages`)).json() as { settledThreadIds: string[] };
  assert.deepEqual(page.settledThreadIds, [done.id]);
});

test("a settled task root leaves the New messages divider and the channel's bold; a cancelled task settles too", (t) => {
  const f = fixture(t);
  const task = f.assign();
  f.readAllBut(task.id, [{ id: task.id }]);
  assert.equal(f.hive.reads.firstUnreadSeq(f.human, f.channel.id), f.hive.messageQueries.loadMessagesByIds([task.id])[0]!.seq);
  f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "cancel", reason: "Not needed" } });
  assert.equal(f.hive.tasks.get(f.human, task.id).state, "cancelled");
  f.readAllBut(task.id, [{ id: task.id }]);
  assert.equal(f.hive.reads.firstUnreadSeq(f.human, f.channel.id), null);
  assert.equal(f.hive.reads.readSnapshot(f.human).unread[f.channel.id], 0);
  assert.deepEqual(f.hive.reads.settledThreads([task.id, "not-a-task"]), [task.id]);
});

test("a finished task in a job settles only once its job is done", (t) => {
  const f = fixture(t);
  const dm = f.hive.channels.openDm(f.brain, f.human.name);
  const origin = f.hive.messages.postMessage(f.human, { channel: dm.id, body: "Build my request" });
  const job = f.hive.jobs.resolve(f.brain, { title: "Human request", originMessageId: origin.id }, randomUUID());
  const first = f.assign(), second = f.assign();
  f.hive.jobs.attach(f.brain, first.id, job.id);
  f.hive.jobs.attach(f.brain, second.id, job.id);
  const progress = f.hive.messages.postMessage(f.worker, { channel: f.channel.id, body: "working", threadId: first.id, eventType: "progress" });
  f.finish(first.id);
  f.readAllBut(first.id, [progress]);
  f.readAllBut(second.id, []);
  assert.deepEqual(f.hive.reads.settledThreads([first.id, second.id]), [], "the job still has work");
  assert.equal(f.hive.reads.readSnapshot(f.human).unread[f.channel.id], 1);
  f.finish(second.id);
  f.readAllBut(second.id, []);
  assert.equal(f.hive.jobs.get(f.human, job.id).state, "done");
  assert.deepEqual(f.hive.reads.settledThreads([first.id, second.id]).sort(), [first.id, second.id].sort());
  assert.equal(f.hive.reads.readSnapshot(f.human).unread[f.channel.id], 0);
});

test("an untouched finished task counts nothing once settled: its own result and review are not asked of anyone", (t) => {
  const f = fixture(t);
  const task = f.assign();
  f.hive.messages.postMessage(f.worker, { channel: f.channel.id, body: "working on it", threadId: task.id, eventType: "progress" });
  f.event(task.id, { type: "accept" });
  f.event(task.id, { type: "result", result: { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
  const before = f.hive.reads.readSnapshot(f.human);
  assert.equal(before.unread[f.channel.id], 4, "assignment, progress, acceptance and result are unread while the task runs");
  f.event(task.id, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] }, f.brain);
  const after = f.hive.reads.readSnapshot(f.human);
  assert.equal(after.unread[f.channel.id], 0, "the result (action_required) and review (decision) settle with the task");
  assert.ok(after.readRevision > before.readRevision, "settling moves the read revision");
  assert.equal(f.hive.reads.latestUnread(f.human, f.channel.id), null);
  assert.equal(f.hive.reads.firstUnreadSeq(f.human, f.channel.id), null);
});

test("once Human took part, a settled task keeps an agent's question For you, but not its review or its chat (#461)", (t) => {
  const f = fixture(t);
  const task = f.assign();
  f.hive.messages.postMessage(f.human, { channel: f.channel.id, body: "Following this one", threadId: task.id });
  f.event(task.id, { type: "accept" });
  const question = f.hive.messages.postMessage(f.worker, { channel: f.channel.id, body: "which value?", threadId: task.id, eventType: "question" });
  const chat = f.hive.messages.postMessage(f.worker, { channel: f.channel.id, body: "a thought", threadId: task.id });
  f.event(task.id, { type: "result", result: { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
  const running = f.hive.reads.readSnapshot(f.human);
  assert.equal(running.forYou?.[f.channel.id], 2, "the question and the result ask for Human while the task runs");
  f.event(task.id, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] }, f.brain);
  const settled = f.hive.reads.readSnapshot(f.human);
  assert.deepEqual([settled.unread[f.channel.id], settled.forYou?.[f.channel.id]], [1, 1], "only the question still counts");
  assert.deepEqual(settled.mentions.map((m) => m.id), [question.id]);
  // Activity agrees with the counts: an untyped reply (event type NULL) in the settled thread is read, not unread.
  const activity = f.hive.reads.activity(f.human, { projectId: f.project.id, unreadOnly: false }).items;
  const entry = (id: string) => activity.find((item) => item.message.id === id);
  assert.deepEqual([entry(chat.id)?.reason, entry(chat.id)?.read], ["update", true]);
  assert.deepEqual([entry(question.id)?.reason, entry(question.id)?.read], ["thread", false]);
  assert.ok(activity.filter((item) => item.message.id !== question.id).every((item) => item.read));
});

test("a cancelled task settles; revised, it counts again, and each change moves the read revision", (t) => {
  const f = fixture(t);
  const task = f.assign();
  f.hive.messages.postMessage(f.worker, { channel: f.channel.id, body: "looking" , threadId: task.id });
  const open = f.hive.reads.readSnapshot(f.human);
  assert.equal(open.unread[f.channel.id], 2);
  // The reject action went in #474: Human cancels the task instead.
  f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "cancel", reason: "Out of scope" } });
  const cancelled = f.hive.reads.readSnapshot(f.human);
  assert.equal(cancelled.unread[f.channel.id], 0, "the cancellation settles with its task");
  f.event(task.id, { type: "revise", reason: "Narrower scope", worker: f.worker.name,
    contract: { objective: "Report one value", scope: ["fixture only"], nonGoals: [], acceptanceCriteria: ["Reported"], dependencies: [], evidenceSeqs: [] } },
  f.brain);
  const reopened = f.hive.reads.readSnapshot(f.human);
  assert.equal(f.hive.tasks.get(f.human, task.id).state, "sent");
  // The root, the worker's reply and the revision: Human's own cancellation is not unread.
  assert.equal(reopened.unread[f.channel.id], 3, "the reopened thread's messages count again");
  assert.ok(cancelled.readRevision > open.readRevision && reopened.readRevision > cancelled.readRevision);
  assert.deepEqual(f.hive.reads.settledThreads([task.id]), []);
});

test("joining an active job unsettles a finished task at a new read revision, so an older read state cannot win", (t) => {
  const f = fixture(t);
  const finished = f.assign(), other = f.assign();
  f.finish(finished.id);
  f.readAllBut(other.id, []);
  const settled = f.hive.reads.readSnapshot(f.human);
  assert.equal(settled.unread[f.channel.id], 0);
  const dm = f.hive.channels.openDm(f.brain, f.human.name);
  const origin = f.hive.messages.postMessage(f.human, { channel: dm.id, body: "Build my request" });
  const job = f.hive.jobs.resolve(f.brain, { title: "Human request", originMessageId: origin.id }, randomUUID());
  f.hive.jobs.attach(f.brain, other.id, job.id);
  f.hive.jobs.attach(f.brain, finished.id, job.id);
  const joined = f.hive.reads.readSnapshot(f.human);
  assert.ok(joined.unread[f.channel.id]! > 0, "its job still has work: the finished task's thread counts again");
  assert.ok(joined.readRevision > settled.readRevision, "the same counts never come back at the same stamp");
  f.finish(other.id);
  const done = f.hive.reads.readSnapshot(f.human);
  assert.equal(f.hive.jobs.get(f.human, job.id).state, "done");
  assert.ok(done.readRevision > joined.readRevision);
  f.readAllBut(other.id, []);
  assert.equal(f.hive.reads.readSnapshot(f.human).unread[f.channel.id], 0);
});

test("a reply posted under a reply joins its root's thread, so it settles with the task (#461)", (t) => {
  const f = fixture(t);
  const task = f.assign();
  const reply = f.hive.messages.postMessage(f.worker, { channel: f.channel.id, body: "first", threadId: task.id });
  const nested = f.hive.messages.postMessage(f.worker, { channel: f.channel.id, body: "progress under a reply", threadId: reply.id, eventType: "progress" });
  assert.equal(nested.threadId, task.id);
  assert.equal(readValue(f.hive, "messages", "thread_id", { id: nested.id }), task.id);
  f.finish(task.id);
  assert.equal(f.hive.reads.readSnapshot(f.human).unread[f.channel.id], 0);
  assert.throws(() => f.hive.messages.postMessage(f.worker, { channel: f.channel.id, body: "x", threadId: "no-such-message" }), /Thread not in this channel/);
});

test("migration 70 moves replies an older build nested under a reply to their root: they settle there and open there", (t) => {
  const f = fixture(t);
  const task = f.assign();
  const reply = f.hive.messages.postMessage(f.worker, { channel: f.channel.id, body: "first", threadId: task.id });
  const say = (body: string, more: { eventType?: MessageEventType; recipients?: string[] } = {}, author = f.worker) =>
    f.hive.messages.postMessage(author, { channel: f.channel.id, body, threadId: task.id, ...more });
  const progress = say("progress under a reply", { eventType: "progress" }), deeper = say("a thought two levels down");
  const addressed = say("for Human, under a reply", { recipients: [f.human.name] }, f.brain);
  // As an older build stored them: under the reply, and under a reply to it.
  updateRows(f.hive, "messages", { thread_id: reply.id }, { id: progress.id });
  updateRows(f.hive, "messages", { thread_id: reply.id }, { id: addressed.id });
  updateRows(f.hive, "messages", { thread_id: progress.id }, { id: deeper.id });
  f.finish(task.id);
  f.readAllBut(task.id, []);
  const counts = () => { const snapshot = f.hive.reads.readSnapshot(f.human);
    return { unread: snapshot.unread[f.channel.id], forYou: snapshot.forYou?.[f.channel.id] ?? 0 }; };
  const thread = () => f.hive.messageQueries.listMessages(f.human, f.channel.id, { threadId: task.id }).messages.map((m) => m.id);
  assert.deepEqual(counts(), { unread: 3, forYou: 1 }, "before: the nested progress and chat escape the settled task");
  assert.equal(thread().includes(addressed.id), false, "before: the jump's thread does not hold its target");
  const kept = () => ({ messages: listRows(f.hive, "messages", { columns: ["id", "seq", "body"] }), receipts: listRows(f.hive, "message_reads") });
  const before = kept();
  const revision = () => f.hive.reads.readSnapshot(f.human).readRevision;
  const unmoved = revision();

  rerunMigration(f.hive, "flatten_nested_replies");
  assert.equal(revision(), unmoved + 1, "moving the replies moves the read revision, once");
  for (const nested of [progress, deeper, addressed])
    assert.equal(readValue(f.hive, "messages", "thread_id", { id: nested.id }), task.id, "every nested reply is now the root's");
  assert.equal(readValue(f.hive, "messages", "thread_id", { id: reply.id }), task.id);
  assert.deepEqual(kept(), before, "ids, sequence numbers and receipts stay");
  // Ordinary progress settles with the task; the reply addressed to Human still counts, and its jump opens it.
  assert.deepEqual(counts(), { unread: 1, forYou: 1 });
  for (const forYou of [false, true])
    assert.deepEqual(f.hive.reads.latestUnread(f.human, f.channel.id, forYou), { channelId: f.channel.id, seq: addressed.seq, threadId: task.id });
  assert.ok([progress.id, deeper.id, addressed.id].every((id) => thread().includes(id)), "the root's thread holds them all");
  rerunMigration(f.hive, "flatten_nested_replies");
  assert.deepEqual(kept(), before, "running it again changes nothing");
  assert.equal(revision(), unmoved + 1, "not even the read revision");
});

test("mark unread answers where the divider now starts, passing over settled roots; settled roots are asked by id", async (t) => {
  const f = fixture(t), app = createApp(f.hive);
  const task = f.assign();
  f.finish(task.id);
  const root = f.hive.messages.postMessage(f.brain, { channel: f.channel.id, body: "an ordinary root" });
  const taskSeq = readValue(f.hive, "messages", "seq", { id: task.id }) as number;
  // Read cursors went in #475: the receipts of every message up to the root, each under its own thread.
  const byThread = new Map<string | null, number[]>();
  for (const row of listRows(f.hive, "messages", { where: { channel_id: f.channel.id }, columns: ["seq", "thread_id"] })) {
    if (Number(row.seq) > root.seq) continue;
    const threadId = (row.thread_id as string | null) ?? null;
    byThread.set(threadId, [...byThread.get(threadId) ?? [], Number(row.seq)]);
  }
  for (const [threadId, seqs] of byThread) f.hive.reads.markMessagesRead(f.human, f.channel.id, seqs, threadId);
  const post = (path: string, body: unknown) => app.request(`/api/ui/${path}`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const unread = await (await post("unread", { channelId: f.channel.id, fromSeq: taskSeq })).json() as { firstUnreadSeq: number | null };
  assert.equal(unread.firstUnreadSeq, root.seq, "the settled task's root is not where New messages starts");
  const settled = await (await post("settled-threads", { rootIds: [task.id, root.id] })).json() as { settledThreadIds: string[] };
  assert.deepEqual(settled.settledThreadIds, [task.id]);
  assert.equal((await post("settled-threads", { rootIds: "x" })).status, 400);
  assert.equal((await post("settled-threads", { rootIds: Array(501).fill("x") })).status, 400);
});
