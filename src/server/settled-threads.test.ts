import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { MessageEventType } from "../shared/types.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";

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
    const seqs = (hive.db.prepare("SELECT seq, id FROM messages WHERE id = ? OR thread_id = ?").all(threadId, threadId) as
      { seq: number; id: string }[]).filter((row) => !keep.some((m) => m.id === row.id)).map((row) => row.seq);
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
  assert.equal(f.hive.reads.firstUnreadSeq(f.human, f.channel.id), f.hive.messageQueries.loadMessagesByIds([task.id], f.human.id)[0]!.seq);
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
  const job = f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title: "Human request", originMessageId: origin.id });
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
