import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Agent, Channel, Message, MessageEventType } from "../shared/types.ts";
import type { ActivityItem, ActivityPage, ReadSnapshot, ReadStamp, ReadStateEvent } from "../shared/read-state.ts";
import { Hive } from "./hive.ts";
import { ReadState } from "./read-state.ts";
import { createApp } from "./app.ts";
import { startServer } from "./serve.ts";
import { countRows, deleteRows, failWrites, markLegacyStorage, queryPlan, seedMessageBacklog, updateRows } from "./test-fixtures.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-read-state-"));
  const dbPath = path.join(dir, "hive.db");
  let hive = new Hive(dbPath);
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const first = hive.projects.listProjects()[0]!;
  const brain = hive.identity.join({ role: "brain", project: first.slug }).agent;
  const room = hive.channels.getChannel("general", first.id);
  return {
    get hive() { return hive; }, human, first, brain, room,
    post: (body = "@Human question", threadId: string | null = null, actor: Agent = brain, channel = room.id) =>
      hive.messages.postMessage(actor, { channel, body, threadId }),
    reopen: () => { hive.db.close(); hive = new Hive(dbPath); },
    /** Reopens the hive as a database from before read receipts, with the channel read cursors of `reads` (seq by channel). */
    legacy: (reads: Record<string, number> = {}) => {
      hive.db.close();
      const db = new DatabaseSync(dbPath);
      // Remove only this new schema to create an actual pre-feature database.
      for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'ui_read_%'").all()) {
        db.exec(`DROP TRIGGER "${row.name}"`);
      }
      db.exec("DROP TABLE message_reads; DROP TABLE ui_read_revision");
      markLegacyStorage(db);
      const cursor = db.prepare("INSERT INTO reads (agent_id, channel_id, last_read_seq) VALUES ('human', ?, ?)");
      for (const [channel, seq] of Object.entries(reads)) cursor.run(channel, seq);
      db.close();
      hive = new Hive(dbPath);
    },
    receipts: () => countRows(hive, "message_reads"),
  };
}

function assertIds(actual: Message[], expected: Message[]) {
  assert.deepEqual(actual.map((m) => m.id), expected.map((m) => m.id));
}

test('last unread finds ordinary roots and old-thread replies, excluding self and sparse receipts', t => {
  const f = fixture(t), root = f.post('ordinary root'), reply = f.post('ordinary reply', root.id);
  const seen = f.post('already seen'), self = f.post('own latest message', null, f.human);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [seen.seq]);
  const before = f.hive.reads.readSnapshot(f.human), receipts = f.receipts();
  assert.deepEqual(f.hive.reads.latestUnread(f.human, f.room.id), { channelId: f.room.id, seq: reply.seq, threadId: root.id });
  assert.deepEqual(f.hive.reads.readSnapshot(f.human), before); assert.equal(f.receipts(), receipts);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [reply.seq], root.id);
  assert.deepEqual(f.hive.reads.latestUnread(f.human, f.room.id), { channelId: f.room.id, seq: root.seq, threadId: null });
  f.hive.reads.markMessagesRead(f.human, f.room.id, [root.seq]);
  assert.equal(f.hive.reads.latestUnread(f.human, f.room.id), null);
  assert.ok(self.seq > seen.seq);
});

test('last unread does not miss older unread messages behind many already-seen rows', t => {
  const f = fixture(t), target = f.post('target');
  const seen = Array.from({ length: 240 }, () => f.post('seen later'));
  for (let i = 0; i < seen.length; i += 200) f.hive.reads.markMessagesRead(f.human, f.room.id, seen.slice(i, i + 200).map(m => m.seq));
  assert.equal(f.hive.reads.latestUnread(f.human, f.room.id)?.seq, target.seq);
  const deleted = f.post('removed'); deleteRows(f.hive, 'messages', { id: deleted.id });
  assert.equal(f.hive.reads.latestUnread(f.human, f.room.id)?.seq, target.seq);
});

test('last unread HTTP lookup is read-only and channel/actor scoped', async t => {
  const f = fixture(t), app = createApp(f.hive);
  const dm = f.hive.channels.openDm(f.human, f.brain.name), target = f.post('DM target', null, f.brain, dm.id);
  const before = f.hive.reads.readSnapshot(f.human);
  const response = await app.request(`/api/ui/channels/${encodeURIComponent(dm.id)}/last-unread`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { target: { channelId: dm.id, threadId: null, seq: target.seq } });
  assert.deepEqual(f.hive.reads.readSnapshot(f.human), before);
  assert.equal((await app.request('/api/ui/channels/no-such-channel/last-unread')).status, 404);
  const worker = f.hive.identity.join({ role: 'worker', seniority: 'mid', project: f.first.slug }).agent;
  const hidden = f.hive.channels.getChannel('brains', f.first.id);
  assert.throws(() => f.hive.reads.latestUnread(worker, hidden.id), /Cannot read this channel/);
});

test("project/unread filtering precedes LIMIT even behind 1,100 ineligible recent rows", (t) => {
  const f = fixture(t);
  const other = f.hive.projects.createProject(f.human, { name: "Other", slug: "other" });
  const otherBrain = f.hive.identity.join({ role: "brain", project: other.slug }).agent;
  const otherRoom = f.hive.channels.getChannel("general", other.id);
  const wanted = Array.from({ length: 65 }, (_, n) => f.post(`@Human wanted ${n}`));
  for (let n = 0; n < 550; n++) f.post(`@Human other ${n}`, null, otherBrain, otherRoom.id);
  const alreadyRead: Message[] = [];
  for (let n = 0; n < 550; n++) alreadyRead.push(f.post(`@Human already read ${n}`));
  for (let n = 0; n < alreadyRead.length; n += 200) {
    f.hive.reads.markMessagesRead(f.human, f.room.id, alreadyRead.slice(n, n + 200).map((m) => m.seq));
  }
  const found: Message[] = [];
  let before: number | undefined;
  for (let i = 0; i < 4; i++) {
    const page = f.hive.reads.mentionInbox(f.human, 30, before, f.first.id);
    found.push(...page.messages);
    if (!page.hasMore) break;
    before = page.messages.at(-1)!.seq;
  }
  assertIds(found, [...wanted].reverse());
  assert.equal(new Set(found.map((m) => m.seq)).size, wanted.length);
  assert.equal(f.hive.reads.readSnapshot(f.human).mentionCounts[f.first.slug], 65);
  assert.equal(f.hive.reads.readSnapshot(f.human).mentionCounts.other, 550);
  assert.equal(f.hive.reads.mentionInbox(f.human, 30, wanted[0]!.seq, f.first.id).hasMore, false);
});

test("mention identity is exact and author/self messages never count as unread", (t) => {
  const f = fixture(t);
  const ordinary = f.post("ordinary");
  const similar = f.post("ordinary");
  updateRows(f.hive, "messages", { mentions: '["human-extra"]' }, { id: similar.id });
  const own = f.post("@Human self", null, f.human);
  const mention = f.post();
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [mention]);
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.room.id], 3);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [ordinary.seq, similar.seq, own.seq, mention.seq]);
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.room.id], 0);
});

test("hidden channels and other projects cannot consume a visible actor's mention page", (t) => {
  const f = fixture(t);
  const worker = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.first.slug }).agent;
  const visible = f.post(`@${worker.name} visible`);
  const secret = f.hive.channels.getChannel("brains", f.first.id);
  const other = f.hive.projects.createProject(f.human, { name: "Other", slug: "other" });
  const otherRoom = f.hive.channels.getChannel("general", other.id);
  for (let n = 0; n < 40; n++) {
    const hidden = f.post("hidden", null, f.brain, secret.id);
    updateRows(f.hive, "messages", { mentions: JSON.stringify([worker.id]) }, { id: hidden.id });
    const foreign = f.post("foreign", null, f.human, otherRoom.id);
    updateRows(f.hive, "messages", { mentions: JSON.stringify([worker.id]) }, { id: foreign.id });
  }
  assertIds(f.hive.reads.mentionInbox(worker, 1).messages, [visible]);
  assert.equal(f.hive.reads.mentionInbox(worker, 1).hasMore, false);
  assert.deepEqual(f.hive.reads.mentionInbox(worker, 30, undefined, other.id).messages, []);
  assert.equal(f.hive.reads.unreadCounts(worker)[secret.id], undefined);
  assert.throws(() => f.hive.reads.markMessagesRead(worker, secret.id, [visible.seq]), /Cannot read/);
  assert.throws(() => f.hive.reads.markMessagesRead(worker, otherRoom.id, [visible.seq]));
});

test("channel receipts leave unopened thread replies unread and thread receipts are independent", (t) => {
  const f = fixture(t);
  const root = f.post();
  const reply = f.post("@Human in thread", root.id);
  const otherRoot = f.post();
  const otherReply = f.post("@Human other thread", otherRoot.id);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [root.seq, otherRoot.seq]);
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [otherReply, reply]);
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.room.id], 2);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [root.seq, reply.seq], root.id);
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [otherReply]);
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.room.id], 1);
  const later = f.post("@Human later", root.id);
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [later, otherReply]);
  f.reopen();
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [later, otherReply]);
});

test("receipts acknowledge exact rendered rows, not hidden gaps or a later arriving reply", (t) => {
  const f = fixture(t);
  const root = f.post();
  const hidden = f.post("@Human older", root.id);
  const displayed = f.post("@Human displayed", root.id);
  const later = f.post("@Human arrives after snapshot", root.id);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [displayed.seq], root.id);
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [later, hidden, root]);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [root.seq, hidden.seq], root.id);
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [later]);
});

test("a legacy channel read cursor becomes receipts in a real old-schema upgrade, and stays read after a restart", (t) => {
  const f = fixture(t);
  const root = f.post();
  const reply = f.post("@Human legacy read reply", root.id);
  const unread = f.post("@Human past the cursor");
  f.legacy({ [f.room.id]: reply.seq });
  assert.equal(f.hive.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'reads'").get(), undefined, "the cursor table is gone");
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [unread]);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [unread.seq]);
  assert.deepEqual(f.hive.reads.mentionInbox(f.human).messages, []);
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.room.id], 0);
  const later = f.post("@Human new reply", root.id);
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [later]);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [later.seq], root.id);
  const version = f.hive.reads.readSnapshot(f.human);
  f.reopen();
  const after = f.hive.reads.readSnapshot(f.human);
  assert.equal(after.readRevision, version.readRevision);
  assert.notEqual(after.readInstance, version.readInstance);
  assert.deepEqual(after.mentions, []);
});

test("replayed and out-of-order receipts are idempotent", (t) => {
  const f = fixture(t);
  const first = f.post();
  const second = f.post();
  f.hive.reads.markMessagesRead(f.human, f.room.id, [second.seq, second.seq]);
  const version = f.hive.reads.readSnapshot(f.human);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [second.seq]);
  assert.equal(f.hive.reads.readSnapshot(f.human).readRevision, version.readRevision);
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [first]);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [first.seq]);
  assert.deepEqual(f.hive.reads.mentionInbox(f.human).messages, []);
});

test("invalid/mixed-scope receipts fail atomically and do not change the read revision", (t) => {
  const f = fixture(t);
  const root = f.post();
  const reply = f.post("@Human reply", root.id);
  const other = f.post();
  const prior = f.hive.reads.readSnapshot(f.human);
  const invalid: unknown[] = [[], [0], [-1], [1.5], [NaN], [Infinity], "1", null, Array(201).fill(root.seq), [root.seq, 999999]];
  for (const seqs of invalid) assert.throws(() => f.hive.reads.markMessagesRead(f.human, f.room.id, seqs as number[]));
  assert.throws(() => f.hive.reads.markMessagesRead(f.human, f.room.id, [root.seq, reply.seq]));
  assert.throws(() => f.hive.reads.markMessagesRead(f.human, f.room.id, [reply.seq, other.seq], root.id));
  assert.throws(() => f.hive.reads.markMessagesRead(f.human, f.room.id, [reply.seq], reply.id));
  assert.throws(() => f.hive.reads.markMessagesRead(f.human, f.room.id, [root.seq], 4 as unknown as string));
  assert.equal(f.receipts(), 0);
  assert.equal(f.hive.reads.readSnapshot(f.human).readRevision, prior.readRevision);
  // An actual mid-transaction SQLite fault rolls back both receipt and revision.
  failWrites(f.hive, "message_reads", { when: `NEW.message_id = '${other.id}'`, message: "injected read failure", persistent: true });
  assert.throws(() => f.hive.reads.markMessagesRead(f.human, f.room.id, [root.seq, other.seq]), /injected read failure/);
  assert.equal(f.receipts(), 0);
  assert.equal(f.hive.reads.readSnapshot(f.human).readRevision, prior.readRevision);
});

test("mark-all-mentions handles over 400 rows and leaves ordinary/project-external messages unread", (t) => {
  const f = fixture(t);
  const ordinary = f.post("ordinary");
  for (let n = 0; n < 450; n++) f.post("@Human question", n % 2 ? ordinary.id : null);
  const other = f.hive.projects.createProject(f.human, { name: "Other", slug: "other" });
  const otherBrain = f.hive.identity.join({ role: "brain", project: other.slug }).agent;
  const otherRoom = f.hive.channels.getChannel("general", other.id);
  const foreign = f.post("@Human other", null, otherBrain, otherRoom.id);
  f.hive.reads.markMentionsSeen(f.human, f.first.id);
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [foreign]);
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.room.id], 1);
  assert.equal(f.hive.reads.readSnapshot(f.human).mentionCounts[f.first.slug], 0);
  const rev = f.hive.reads.readSnapshot(f.human).readRevision;
  f.hive.reads.markMentionsSeen(f.human, f.first.id);
  assert.equal(f.hive.reads.readSnapshot(f.human).readRevision, rev);
  f.hive.reads.markMentionsSeen(f.human);
  assert.equal(f.hive.reads.mentionInbox(f.human).messages.length, 0);
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.room.id], 1);
});

test("project/message/agent deletion cleans receipts while other projects retain their state", (t) => {
  const f = fixture(t);
  const root = f.post();
  f.hive.reads.markMessagesRead(f.human, f.room.id, [root.seq]);
  const other = f.hive.projects.createProject(f.human, { name: "Other", slug: "other" });
  const b = f.hive.identity.join({ role: "brain", project: other.slug }).agent;
  const room = f.hive.channels.getChannel("general", other.id);
  const read = f.post("@Human read", null, b, room.id);
  const unread = f.post("@Human unread", null, b, room.id);
  f.hive.reads.markMessagesRead(f.human, room.id, [read.seq]);
  f.hive.identity.setOffline(f.brain.id);
  const before = f.hive.reads.readSnapshot(f.human);
  f.hive.projects.deleteProject(f.human, f.first.slug);
  assert.equal(f.receipts(), 1);
  assertIds(f.hive.reads.mentionInbox(f.human).messages, [unread]);
  assert.ok(f.hive.reads.readSnapshot(f.human).readRevision > before.readRevision);
  assert.equal(f.hive.reads.readSnapshot(f.human).readSeq, before.readSeq);
  deleteRows(f.hive, "messages", { id: read.id });
  assert.equal(f.receipts(), 0);
  f.hive.reads.markMessagesRead(b, room.id, [unread.seq]);
  deleteRows(f.hive, "agents", { id: b.id });
  assert.equal(f.receipts(), 0);
  assert.equal(f.hive.db.prepare("PRAGMA foreign_key_check").all().length, 0); // schema-level assertion
});

test("mention cursors and numeric limits have deterministic inclusive/exclusive boundaries", (t) => {
  const f = fixture(t);
  const rows = [f.post(), f.post(), f.post()];
  assertIds(f.hive.reads.mentionInbox(f.human, 1.9).messages, [rows[2]!]);
  assertIds(f.hive.reads.mentionInbox(f.human, 0).messages, [rows[2]!]);
  assertIds(f.hive.reads.mentionInbox(f.human, Infinity).messages, [...rows].reverse());
  assertIds(f.hive.reads.mentionInbox(f.human, 200, rows[2]!.seq).messages, [rows[1]!, rows[0]!]);
  for (const before of [0, -1, 1.1, NaN, Infinity]) assert.throws(() => f.hive.reads.mentionInbox(f.human, 30, before));
});

test("real HTTP GETs are read-only; exact receipt POSTs converge with a later reconnect snapshot", async (t) => {
  const f = fixture(t);
  const app = createApp(f.hive);
  const root = f.post();
  const reply = f.post("@Human reply", root.id);
  const get = async <T = ReadSnapshot>(url: string): Promise<T> => {
    const response = await app.request(url);
    assert.equal(response.status, 200);
    return response.json() as Promise<T>;
  };
  const post = async (body: unknown) => app.request("/api/ui/read", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const before = await get("/api/ui/snapshot");
  const channel = await get<{ threadId: string | null; messages: Message[] }>(`/api/ui/channels/${f.room.id}/messages`);
  assert.equal(channel.threadId, null);
  assert.equal(channel.messages.some((m: Message) => m.id === reply.id), false);
  await get(`/api/ui/channels/${f.room.id}/messages?threadId=${root.id}`);
  assert.deepEqual((await get("/api/ui/snapshot")).unread, before.unread);
  const receipt = await post({ channelId: f.room.id, messageSeqs: [root.seq] });
  assert.equal(receipt.status, 200);
  assert.equal((await receipt.json() as ReadSnapshot).unread[f.room.id], 1);
  const invalid = await post({ channelId: f.room.id, threadId: 123, messageSeqs: [reply.seq] });
  assert.equal(invalid.status, 400);
  const readReply = await post({ channelId: f.room.id, threadId: root.id, messageSeqs: [reply.seq] });
  assert.equal(readReply.status, 200);
  const next = f.post("@Human arrives afterwards", root.id);
  assertIds((await get("/api/ui/read-state")).mentions, [next]);
  assertIds((await get("/api/ui/snapshot")).mentions, [next]);
  const oldResponseReplay = await post({ channelId: f.room.id, threadId: root.id, messageSeqs: [reply.seq] });
  assert.equal(oldResponseReplay.status, 200);
  assertIds((await oldResponseReplay.json() as ReadSnapshot).mentions, [next]);
});

test("forward thread pages keep unrequested replies unread and expose a usable continuation cursor", (t) => {
  const f = fixture(t);
  const root = f.post();
  for (let i = 0; i < 100; i++) f.post(`@Human reply ${i}`, root.id);
  const page = f.hive.messageQueries.listMessages(f.human, f.room.id, { threadId: root.id });
  assert.equal(page.messages.length, 80);
  assert.equal(page.messages[0]!.id, root.id);
  assert.equal(page.hasNewer, true);
  f.hive.reads.markMessagesRead(f.human, f.room.id, page.messages.map((m) => m.seq), root.id);
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.room.id], 21);
  const rest = f.hive.messageQueries.listMessages(f.human, f.room.id, { threadId: root.id, afterSeq: page.cursors.after });
  assert.equal(rest.messages.length, 21);
  assert.equal(rest.hasNewer, false);
  f.hive.reads.markMessagesRead(f.human, f.room.id, rest.messages.map((m) => m.seq), root.id);
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.room.id], 0);
});

const entries = (items: ActivityItem[]) => items.map((item) => [item.message.id, item.reason, item.read]);

test("the Unread tab lists exactly what the sidebar counts: DM badges and the For you badge", (t) => {
  const f = fixture(t);
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  const direct = [f.post("plain DM", null, f.brain, dm.id), f.post("another plain DM", null, f.brain, dm.id)];
  f.post("my own DM", null, f.human, dm.id);
  const mention = f.post();
  f.post("ordinary chatter");
  const unread = () => f.hive.reads.activity(f.human, { projectId: f.first.id, unreadOnly: true });
  const directOnly = () => f.hive.reads.activity(f.human, { projectId: f.first.id, unreadOnly: true, reasons: ["direct"] });
  assert.deepEqual(entries(unread().items), [[mention.id, "mention", false], [direct[1]!.id, "direct", false], [direct[0]!.id, "direct", false]]);
  let snapshot = f.hive.reads.readSnapshot(f.human);
  assert.equal(snapshot.mentionCounts[f.first.slug], unread().items.length);
  assert.equal(snapshot.unread[dm.id], directOnly().items.length);
  assertIds(snapshot.mentions, [mention, direct[1]!, direct[0]!]);

  f.hive.reads.markMessagesRead(f.human, dm.id, [direct[0]!.seq]);
  snapshot = f.hive.reads.readSnapshot(f.human);
  assert.equal(snapshot.unread[dm.id], 1);
  assert.equal(directOnly().items.length, 1);
  assert.equal(snapshot.mentionCounts[f.first.slug], 2);

  // Activity keeps read entries, with their read state from the server.
  assert.deepEqual(entries(f.hive.reads.activity(f.human, { projectId: f.first.id, unreadOnly: false }).items),
    [[mention.id, "mention", false], [direct[1]!.id, "direct", false], [direct[0]!.id, "direct", true]]);
  f.hive.reads.markMentionsSeen(f.human, f.first.id);
  snapshot = f.hive.reads.readSnapshot(f.human);
  assert.equal(snapshot.mentionCounts[f.first.slug], 0);
  assert.equal(snapshot.unread[dm.id], 0);
  assert.deepEqual(unread().items, []);
  assert.ok(f.hive.reads.activity(f.human, { projectId: f.first.id, unreadOnly: false }).items.every((item) => item.read));
});

test("thread replies are For you once the reader took part; DMs between agents are not", (t) => {
  const f = fixture(t);
  const worker = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.first.slug }).agent;
  const between = f.hive.channels.openDm(f.brain, worker.name);
  f.post("agents talking", null, f.brain, between.id);
  const ask = (body: string, threadId: string) => f.hive.messages.postMessage(f.brain, { channel: f.room.id, body, threadId, eventType: "question" });
  const root = f.post("ordinary root");
  ask("before the Human replied", root.id);
  f.post("the Human replies", root.id, f.human);
  const after = ask("after the Human replied", root.id);
  const humanRoot = f.post("the Human starts a thread", null, f.human);
  const reply = ask("reply to the Human", humanRoot.id);
  const all = f.hive.reads.activity(f.human, { projectId: f.first.id, unreadOnly: false });
  assert.deepEqual(entries(all.items), [[reply.id, "thread", false], [after.id, "thread", false]]);
  assert.equal(f.hive.reads.readSnapshot(f.human).mentionCounts[f.first.slug], 2);
});

test("in a thread the Human took part in only questions, blockers, decisions and action_required are For you (#461)", (t) => {
  const f = fixture(t);
  const root = f.post("ordinary root");
  f.post("the Human replies", root.id, f.human);
  const reply = (eventType?: MessageEventType, body = `a ${eventType ?? "chat"} reply`) =>
    f.hive.messages.postMessage(f.brain, { channel: f.room.id, body, threadId: root.id, eventType });
  const updates = [reply(), reply("progress"), reply("acknowledgement"), reply("assignment")];
  const asks = (["question", "blocker", "decision", "action_required"] as const).map((type) => reply(type));
  const named = reply("progress", "@Human progress that names you");
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  const direct = f.hive.messages.postMessage(f.brain, { channel: dm.id, body: "progress in a DM", eventType: "progress" });
  const forYou = [direct, named, ...[...asks].reverse()];
  const unread = () => f.hive.reads.activity(f.human, { projectId: f.first.id, unreadOnly: true });
  assert.deepEqual(entries(unread().items), [[direct.id, "direct", false], [named.id, "mention", false],
    ...[...asks].reverse().map((m) => [m.id, "thread", false])]);
  let snapshot = f.hive.reads.readSnapshot(f.human);
  assertIds(snapshot.mentions, forYou);
  assert.equal(snapshot.mentionCounts[f.first.slug], forYou.length);
  assert.deepEqual(snapshot.forYou, { [f.room.id]: 5, [dm.id]: 1 }, "the number beside each channel");
  assert.equal(snapshot.unread[f.room.id], 1 + updates.length + asks.length + 1, "every unread message still makes the channel bold");
  // Activity lists the other replies as updates, which no count includes.
  const all = f.hive.reads.activity(f.human, { projectId: f.first.id, unreadOnly: false });
  assert.deepEqual(entries(all.items).filter(([, reason]) => reason === "update"),
    [...updates].reverse().map((m) => [m.id, "update", false]));
  assert.deepEqual(f.hive.reads.activity(f.human, { projectId: f.first.id, unreadOnly: true, reasons: ["update"] }).items, []);
  // Mark all read marks what For you counts and leaves the updates unread in the channel.
  f.hive.reads.markMentionsSeen(f.human, f.first.id);
  snapshot = f.hive.reads.readSnapshot(f.human);
  assert.equal(snapshot.mentionCounts[f.first.slug], 0);
  assert.deepEqual(snapshot.forYou, {});
  assert.equal(snapshot.unread[f.room.id], 1 + updates.length);
  assert.equal(snapshot.unread[dm.id], 0);
});

test("the For you number jumps to the newest unread For you message, the dot to the newest unread one", async (t) => {
  const f = fixture(t), app = createApp(f.hive);
  const mention = f.post();
  const chatter = f.post("ordinary chatter");
  const jump = async (query = "") => (await (await app.request(`/api/ui/channels/${f.room.id}/last-unread${query}`)).json() as
    { target: { seq: number } | null }).target?.seq;
  assert.equal(await jump(), chatter.seq);
  assert.equal(await jump("?forYou=1"), mention.seq);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [mention.seq]);
  assert.equal(await jump("?forYou=1"), undefined);
});

test("Human mutes a channel: kept across restarts, in the read state, announced, and the counts stay", async (t) => {
  const f = fixture(t), app = createApp(f.hive);
  const events: { channelId: string; muted: boolean }[] = [];
  f.hive.bus.on("channel-mute", (event) => events.push(event));
  f.post("ordinary chatter");
  f.post();
  const before = f.hive.reads.readSnapshot(f.human);
  assert.deepEqual(before.mutedChannelIds, []);
  const mute = async (method: "POST" | "DELETE", id = f.room.id) => app.request(`/api/ui/channels/${encodeURIComponent(id)}/mute`, { method });
  const muted = await mute("POST");
  assert.equal(muted.status, 200);
  const body = await muted.json() as ReadSnapshot & { muted: boolean };
  assert.equal(body.muted, true);
  assert.deepEqual(body.mutedChannelIds, [f.room.id]);
  assert.ok(body.readRevision > before.readRevision, "a mute moves the read revision, so an older read state cannot undo it");
  assert.deepEqual([body.unread[f.room.id], body.forYou?.[f.room.id], body.mentionCounts[f.first.slug]], [2, 1, 1],
    "muting hides the bold and the dot, not what is For you");
  assert.equal((await mute("POST")).status, 200, "muting twice is idempotent");
  f.reopen();
  assert.deepEqual(f.hive.reads.readSnapshot(f.human).mutedChannelIds, [f.room.id]);
  const reopened = createApp(f.hive);
  assert.equal((await reopened.request(`/api/ui/channels/${f.room.id}/mute`, { method: "DELETE" })).status, 200);
  assert.deepEqual(f.hive.reads.readSnapshot(f.human).mutedChannelIds, []);
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  assert.equal((await reopened.request(`/api/ui/channels/${dm.id}/mute`, { method: "POST" })).status, 400);
  assert.equal((await reopened.request("/api/ui/channels/no-such-channel/mute", { method: "POST" })).status, 404);
  assert.throws(() => f.hive.reads.setMuted(f.brain, f.room.id, true), /Only Human/);
  assert.deepEqual(events, [{ channelId: f.room.id, muted: true }, { channelId: f.room.id, muted: true }]);
});

test("Activity pages newest first through read and unread entries, per project and type", (t) => {
  const f = fixture(t);
  const other = f.hive.projects.createProject(f.human, { name: "Other", slug: "other" });
  const otherBrain = f.hive.identity.join({ role: "brain", project: other.slug }).agent;
  const otherRoom = f.hive.channels.getChannel("general", other.id);
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  const wanted: Message[] = [];
  for (let n = 0; n < 45; n++) {
    wanted.push(f.post(`@Human ${n}`));
    wanted.push(f.post(`direct ${n}`, null, f.brain, dm.id));
    f.post("noise");
    f.post(`@Human elsewhere ${n}`, null, otherBrain, otherRoom.id);
  }
  f.hive.reads.markMessagesRead(f.human, dm.id, wanted.filter((m) => m.channelId === dm.id).slice(0, 30).map((m) => m.seq));
  const found: ActivityItem[] = [];
  let before: number | undefined;
  for (let i = 0; i < 10; i++) {
    const page = f.hive.reads.activity(f.human, { projectId: f.first.id, unreadOnly: false, beforeSeq: before, limit: 25 });
    found.push(...page.items);
    if (!page.hasMore) break;
    before = page.items.at(-1)!.message.seq;
  }
  assertIds(found.map((item) => item.message), [...wanted].reverse());
  assert.ok(found.every((item) => item.project === f.first.slug));
  assert.equal(found.filter((item) => item.read).length, 30);
  const directs = f.hive.reads.activity(f.human, { projectId: f.first.id, unreadOnly: false, reasons: ["direct"], limit: 200 });
  assert.equal(directs.items.length, 45);
  assert.ok(directs.items.every((item) => item.reason === "direct"));
  assert.throws(() => f.hive.reads.activity(f.human, { beforeSeq: 0 }), /beforeSeq/);
});

test("the running server publishes every committed For you message on the bus as activity", async (t) => {
  const f = fixture(t);
  const server = startServer({ hive: f.hive, port: 0 });
  t.after(() => server.shutdown());
  await server.ready;
  const published: ActivityItem[] = [];
  f.hive.bus.on("activity", (item) => published.push(item));
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  f.post("ordinary chatter");
  const mention = f.post();
  f.post("my own words", null, f.human);
  const direct = f.post("plain DM", null, f.brain, dm.id);
  assert.deepEqual(entries(published), [[mention.id, "mention", false], [direct.id, "direct", false]]);
  assert.deepEqual(published.map((item) => item.project), [f.first.slug, f.first.slug]);
});

test("GET /api/ui/activity serves Unread and Activity and rejects unknown types", async (t) => {
  const f = fixture(t);
  const app = createApp(f.hive);
  const mention = f.post();
  f.hive.reads.markMessagesRead(f.human, f.room.id, [mention.seq]);
  const later = f.post("@Human later");
  const get = async (query: string) => {
    const response = await app.request(`/api/ui/activity?project=${f.first.slug}${query}`);
    return { status: response.status, body: await response.json() as ActivityPage };
  };
  assert.deepEqual(entries((await get("&unread=1")).body.items), [[later.id, "mention", false]]);
  assert.deepEqual(entries((await get("")).body.items), [[later.id, "mention", false], [mention.id, "mention", true]]);
  assert.deepEqual((await get("&reason=direct,thread")).body.items, []);
  assert.equal((await get("&reason=gossip")).status, 400);
  assert.equal((await get("&beforeSeq=0")).status, 400);
});

test("the channel page reports its first unread root, and mark-unread reopens roots from a message on (#221)", async (t) => {
  const f = fixture(t);
  const app = createApp(f.hive);
  const page = async () => (await app.request(`/api/ui/channels/${f.room.id}/messages`)).json() as
    Promise<{ firstUnreadSeq: number | null; messages: Message[] }>;
  const unread = (body: unknown) => app.request("/api/ui/unread", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  f.hive.messages.postMessage(f.human, { channel: f.room.id, body: "Human's own message is never unread" });
  const first = f.post("first");
  const reply = f.post("a reply", first.id);
  const second = f.post("second");
  const third = f.post("third");
  assert.equal((await page()).firstUnreadSeq, first.seq);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [first.seq, second.seq, third.seq]);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [reply.seq], first.id);
  assert.equal((await page()).firstUnreadSeq, null);
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.room.id], 0);

  const response = await unread({ channelId: f.room.id, fromSeq: second.seq });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as ReadSnapshot).unread[f.room.id], 2);
  assert.equal((await page()).firstUnreadSeq, second.seq);

  // Replies keep their read state: only roots from the message on reopen.
  f.hive.reads.markMessagesRead(f.human, f.room.id, [second.seq, third.seq]);
  const lateReply = f.post("late reply", first.id);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [lateReply.seq], first.id);
  f.hive.reads.markUnreadFrom(f.human, f.room.id, first.seq);
  assert.equal(f.hive.reads.unreadCounts(f.human)[f.room.id], 3);

  assert.equal((await unread({ channelId: f.room.id, fromSeq: reply.seq })).status, 400, "replies are not roots");
  assert.equal((await unread({ channelId: f.room.id, fromSeq: 0 })).status, 400);
  assert.equal((await unread({ channelId: f.room.id })).status, 400);
  const thread = await (await app.request(`/api/ui/channels/${f.room.id}/messages?threadId=${first.id}`)).json() as Record<string, unknown>;
  assert.equal("firstUnreadSeq" in thread, false, "a thread page has no channel divider");
});

test("an archived channel leaves the unread counts and For you, and comes back when it is unarchived", t => {
  const f = fixture(t);
  const side = f.hive.channels.createChannel(f.brain, { name: "side-task", type: "public" });
  const mention = f.post("@Human done here", null, f.brain, side.id);
  const before = f.hive.reads.readSnapshot(f.human);
  assert.equal(before.unread[side.id], 1);
  assert.ok(before.mentions.some((m) => m.id === mention.id));
  f.hive.archives.setArchived(f.human, side.id, true);
  const archived = f.hive.reads.readSnapshot(f.human);
  assert.equal(archived.unread[side.id] ?? 0, 0, "the sidebar keeps archived channels out of attention; so do the counts");
  assert.ok(!archived.mentions.some((m) => m.id === mention.id));
  assert.equal(archived.mentionCounts[f.first.slug], before.mentionCounts[f.first.slug]! - 1);
  assert.equal(f.hive.reads.unreadCounts(f.human)[side.id] ?? 0, 0);
  assert.ok(!f.hive.reads.mentionInbox(f.human).messages.some((m) => m.id === mention.id));
  assert.ok(f.hive.reads.activity(f.human, { unreadOnly: false }).items.some((item) => item.message.id === mention.id),
    "Activity's every-entry view still lists it");
  f.hive.reads.markMentionsSeen(f.human);
  f.hive.archives.setArchived(f.human, side.id, false);
  const back = f.hive.reads.readSnapshot(f.human);
  assert.ok((back.unread[side.id] ?? 0) >= 1, "Mark all read left the archived channel's mail as it was");
  assert.ok(back.mentions.some((m) => m.id === mention.id));
});

test("archiving moves the read revision; an archived channel has no jump, no divider and only read Activity entries (#461)", (t) => {
  const f = fixture(t);
  const side = f.hive.channels.createChannel(f.brain, { name: "side-room", type: "public" });
  const mention = f.post("@Human look here", null, f.brain, side.id);
  const before = f.hive.reads.readSnapshot(f.human);
  assert.equal(f.hive.reads.latestUnread(f.human, side.id)?.seq, mention.seq);
  f.hive.archives.setArchived(f.human, side.id, true);
  const archived = f.hive.reads.readSnapshot(f.human);
  assert.ok(archived.readRevision > before.readRevision, "the counts change without a message, so the revision moves");
  assert.equal(f.hive.reads.latestUnread(f.human, side.id), null);
  assert.equal(f.hive.reads.latestUnread(f.human, side.id, true), null);
  assert.equal(f.hive.reads.firstUnreadSeq(f.human, side.id), null);
  const entry = f.hive.reads.activity(f.human, { unreadOnly: false }).items.find((item) => item.message.id === mention.id);
  assert.equal(entry?.read, true, "Activity lists it, but nothing in an archived channel counts as unread");
  assert.equal(f.hive.reads.activityItem(f.human, mention)?.read, true, "so the Unread tab never receives it live");
  f.hive.archives.setArchived(f.human, side.id, false);
  const back = f.hive.reads.readSnapshot(f.human);
  assert.ok(back.readRevision > archived.readRevision);
  assert.equal(f.hive.reads.latestUnread(f.human, side.id)?.seq, mention.seq);
});

test("Human's read changes are announced with their stamp, after commit; agents' own reads are not", (t) => {
  const f = fixture(t);
  const events: ReadStateEvent[] = [];
  f.hive.bus.on("read-state", (stamp) => events.push(stamp));
  const root = f.post("a root"), mention = f.post();
  f.hive.reads.markMessagesRead(f.human, f.room.id, [root.seq]);
  f.hive.reads.markUnreadFrom(f.human, f.room.id, root.seq);
  f.hive.reads.markMessagesRead(f.human, f.room.id, [mention.seq]);
  f.hive.reads.markMentionsSeen(f.human, f.first.id);
  f.hive.reads.setMuted(f.human, f.room.id, true);
  const now = f.hive.reads.readSnapshot(f.human);
  assert.deepEqual(events.at(-1), { readInstance: now.readInstance, readRevision: now.readRevision, readSeq: now.readSeq });
  assert.deepEqual(events[1]!.unreadFrom, { channelId: f.room.id, fromSeq: root.seq }, "Mark unread names what it marked");
  f.hive.reads.markMessagesRead(f.brain, f.room.id, [root.seq]);
  f.hive.reads.markMessagesRead(f.brain, f.room.id, [mention.seq]);
  assert.equal(events.length, 5);
  for (let i = 1; i < events.length; i++) assert.ok(events[i]!.readRevision >= events[i - 1]!.readRevision);
});

test("the read snapshot's single walk matches the Unread tab: counts, newest page and its edge (#479)", (t) => {
  const f = fixture(t);
  const side = f.hive.channels.createChannel(f.brain, { name: "side-room", type: "public" });
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  const quiet = f.hive.channels.createChannel(f.brain, { name: "quiet-room", type: "public" });
  const root = f.post("a root by Human", null, f.human);
  // Interleaved For you rows in three channels, chatter, a question in Human's thread and a reply that is only an update.
  for (let n = 0; n < 24; n++) {
    f.post(`@Human general ${n}`);
    f.post(`@Human side ${n}`, null, f.brain, side.id);
    f.post(`direct ${n}`, null, f.brain, dm.id);
    f.post(`chatter ${n}`, null, f.brain, side.id);
  }
  f.hive.messages.postMessage(f.brain, { channel: f.room.id, body: "Which one?", threadId: root.id, eventType: "question" });
  f.post("progress only", root.id);
  f.hive.reads.markMessagesRead(f.human, side.id, f.hive.reads.mentionInbox(f.human, 5).messages
    .filter((m) => m.channelId === side.id).map((m) => m.seq));
  const check = () => {
    const snapshot = f.hive.reads.readSnapshot(f.human);
    const page = f.hive.reads.mentionInbox(f.human);
    assertIds(snapshot.mentions, page.messages);
    assert.equal(snapshot.mentionsHasMore, page.hasMore);
    // Every unread For you row, through the feed's own SQL, counted per channel.
    const all: Message[] = [];
    for (let before: number | undefined, more = true; more;) {
      const next = f.hive.reads.mentionInbox(f.human, 200, before);
      all.push(...next.messages); more = next.hasMore; before = next.messages.at(-1)?.seq;
    }
    const perChannel: Record<string, number> = {};
    for (const message of all) perChannel[message.channelId] = (perChannel[message.channelId] ?? 0) + 1;
    assert.deepEqual(snapshot.forYou, perChannel);
    assert.deepEqual(snapshot.unread, f.hive.reads.unreadCounts(f.human));
    assert.equal(snapshot.unread[quiet.id], 0, "a channel with nothing unread is listed with zero");
    assert.equal(snapshot.mentionCounts[f.first.slug], all.length);
    return snapshot;
  };
  const before = check();
  assert.equal(before.mentions.length, 30);
  assert.equal(before.mentionsHasMore, true);
  f.hive.reads.markMentionsSeen(f.human, f.first.id);
  const after = check();
  assert.deepEqual(after.mentions, []);
  assert.equal(after.mentionsHasMore, false);
  assert.deepEqual(after.forYou, {});
});

test("the read snapshot walks each channel's unread rows by index and lists channels once (#479)", (t) => {
  const f = fixture(t);
  for (let n = 0; n < 40; n++) f.post(`@Human ${n}`);
  const prepare = f.hive.db.prepare.bind(f.hive.db);
  const calls: Array<{ sql: string; args: SQLInputValue[] }> = [];
  const spy = t.mock.method(f.hive.db, "prepare", (text: string) => {
    const statement = prepare(text);
    const all = statement.all.bind(statement), get = statement.get.bind(statement);
    Object.defineProperty(statement, "all", { value: (...args: SQLInputValue[]) => { calls.push({ sql: text, args }); return all(...args); } });
    Object.defineProperty(statement, "get", { value: (...args: SQLInputValue[]) => { calls.push({ sql: text, args }); return get(...args); } });
    return statement;
  });
  const snapshot = f.hive.reads.readSnapshot(f.human);
  spy.mock.restore();
  assert.equal(snapshot.mentions.length, 30);
  assert.equal(calls.filter((call) => /FROM channels c\s+LEFT JOIN projects p/.test(call.sql)).length, 1, "listChannels runs once");
  const walks = calls.filter((call) => /group_concat/.test(call.sql));
  assert.equal(walks.length, 1, "one walk counts every channel and finds the newest For you rows");
  const plan = (call: { sql: string; args: SQLInputValue[] }) => queryPlan(f.hive, call.sql, call.args);
  const walk = plan(walks[0]!);
  assert.match(walk, /SEARCH m USING COVERING INDEX idx_messages_unread_cover \(channel_id=\?\)/);
  assert.doesNotMatch(walk, /SCAN m\b/);
  const newest = calls.find((call) => /SELECT id FROM messages WHERE seq IN/.test(call.sql));
  assert.ok(newest);
  assert.match(plan(newest), /SEARCH messages USING INTEGER PRIMARY KEY/);
});

test("Activity's every-entry page read from the latest messages first is the same page, window or not (#479)", (t) => {
  const f = fixture(t);
  const other = f.hive.projects.createProject(f.human, { name: "Other", slug: "other" });
  const otherBrain = f.hive.identity.join({ role: "brain", project: other.slug }).agent;
  const otherRoom = f.hive.channels.getChannel("general", other.id);
  const side = f.hive.channels.createChannel(f.brain, { name: "side-room", type: "public" });
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  const root = f.post("Human's root", null, f.human);
  for (let n = 0; n < 40; n++) {
    f.post(`@Human first ${n}`);
    f.post(`chatter ${n}`, null, f.brain, side.id);
    if (n % 3 === 0) f.post(`direct ${n}`, null, f.brain, dm.id);
    if (n % 4 === 0) f.post(`progress ${n}`, root.id);
    // The other project posts most of the latest messages.
    for (let k = 0; k < 3; k++) f.post(`@Human other ${n}.${k}`, null, otherBrain, otherRoom.id);
  }
  f.hive.archives.setArchived(f.human, side.id, true);
  f.hive.reads.markMessagesRead(f.human, f.room.id, f.hive.reads.mentionInbox(f.human, 10, undefined, f.first.id).messages
    .filter((m) => m.channelId === f.room.id && m.threadId === null).map((m) => m.seq));
  const ids = f.hive.channels.listChannels(f.human).map((channel) => channel.id);
  const pages = (state: ReadState, options: Parameters<ReadState["feed"]>[2]) => {
    const all: unknown[] = [];
    for (let before: number | undefined, more = true, guard = 0; more && guard < 20; guard++) {
      const page = state.feed(f.human.id, ids, { ...options, beforeSeq: before, limit: 7 });
      all.push(page);
      more = page.hasMore;
      before = page.rows.length ? f.hive.messageQueries.loadMessagesByIds([page.rows.at(-1)!.id])[0]!.seq : undefined;
    }
    return all;
  };
  const off = new ReadState(f.hive.db, { window: 0, history: 0 });
  for (const options of [{ unreadOnly: false }, { unreadOnly: false, projectId: f.first.id }, { unreadOnly: false, projectId: other.id }]) {
    const expected = pages(off, options);
    assert.ok(expected.length > 3);
    for (const window of [5, 20, 60, 100_000]) {
      assert.deepEqual(pages(new ReadState(f.hive.db, { window, history: 1 }), options), expected, `window ${window}`);
    }
  }
});

test("the every-entry window reads messages newest first by rowid and counts through the unread cover index (#479)", (t) => {
  const f = fixture(t);
  for (let n = 0; n < 50; n++) f.post(`@Human ${n}`);
  const ids = f.hive.channels.listChannels(f.human).map((channel) => channel.id);
  const prepare = f.hive.db.prepare.bind(f.hive.db);
  const calls: Array<{ sql: string; args: SQLInputValue[] }> = [];
  const spy = t.mock.method(f.hive.db, "prepare", (text: string) => {
    const statement = prepare(text);
    const all = statement.all.bind(statement);
    Object.defineProperty(statement, "all", { value: (...args: SQLInputValue[]) => { calls.push({ sql: text, args }); return all(...args); } });
    return statement;
  });
  const page = new ReadState(f.hive.db, { window: 40, history: 1 }).feed(f.human.id, ids, { unreadOnly: false, limit: 10 });
  spy.mock.restore();
  assert.equal(page.rows.length, 10);
  assert.equal(page.hasMore, true);
  const plan = (call: { sql: string; args: SQLInputValue[] }) => queryPlan(f.hive, call.sql, call.args);
  const windowed = calls.filter((call) => /CROSS JOIN channels c/.test(call.sql));
  assert.equal(windowed.length, 1, "the window held the page: no second pass");
  const read = plan(windowed[0]!);
  assert.match(read, /SEARCH m USING INTEGER PRIMARY KEY \(rowid>\?\)/);
  assert.doesNotMatch(read, /USE TEMP B-TREE FOR ORDER BY/, "newest first straight from the table, so the LIMIT stops the scan");
  const counts = calls.find((call) => /AS history/.test(call.sql));
  assert.ok(counts);
  assert.match(plan(counts), /SEARCH messages USING COVERING INDEX idx_messages_unread_cover \(channel_id=\? AND seq>\? AND seq<\?\)/);
});

test("the kept unread summary adds only new rows while the read revision stays and matches a full walk after every change (#479)", (t) => {
  const f = fixture(t);
  const human = f.human;
  const worker = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.first.slug }).agent;
  const work = f.hive.channels.createChannel(f.brain, { name: "work-room", type: "private", memberNames: [worker.name] });
  const spare = f.hive.channels.createChannel(f.brain, { name: "spare-room", type: "private", memberNames: [worker.name] });
  const dm = f.hive.channels.openDm(human, f.brain.name);
  const contract = { objective: "Report the fixture value", scope: ["fixture only"], nonGoals: [], acceptanceCriteria: ["Reported"],
    dependencies: [], evidenceSeqs: [] };
  const event = (id: string, action: unknown, actor: Agent = worker) => f.hive.tasks.event(actor, id, { requestId: randomUUID(),
    expectedRevision: f.hive.tasks.get(actor, id).revision, action });
  const prepare = f.hive.db.prepare.bind(f.hive.db);
  let walks: string[] = [];
  t.mock.method(f.hive.db, "prepare", (text: string) => { if (/group_concat/.test(text)) walks.push(text); return prepare(text); });
  /** The snapshot against a summary walked whole by a ReadState that keeps nothing; returns how it walked. */
  const check = (label: string) => {
    walks = [];
    const snapshot = f.hive.reads.readSnapshot(human);
    const how = walks.length === 0 ? "kept" : walks.every((text) => /JOIN messages m ON m\.channel_id = c\.id AND m\.seq > \?/.test(text)) ? "added" : "whole";
    const archived = new Set(f.hive.archives.archivedChannelIds(f.hive.channels.listChannels(human)));
    const ids = f.hive.channels.listChannels(human).map((channel) => channel.id).filter((id) => !archived.has(id));
    const fresh = new ReadState(f.hive.db).unreadSummary(human.id, ids);
    assert.deepEqual({ unread: snapshot.unread, forYou: snapshot.forYou, ids: snapshot.mentions.map((m) => m.id), hasMore: snapshot.mentionsHasMore },
      { unread: fresh.unread, forYou: fresh.forYou, ids: fresh.ids, hasMore: fresh.hasMore }, label);
    return how;
  };
  for (let n = 0; n < 20; n++) { f.post(`@Human ${n}`); f.post(`chatter ${n}`, null, f.brain, work.id); f.post(`direct ${n}`, null, f.brain, dm.id); }
  assert.equal(check("first"), "whole");
  assert.equal(check("nothing new"), "kept");
  f.post("@Human one more"); f.post("chatter more", null, f.brain, work.id);
  assert.equal(check("new messages"), "added");
  const root = f.post("Human's question root", null, human);
  f.hive.messages.postMessage(f.brain, { channel: f.room.id, body: "Which one?", threadId: root.id, eventType: "question" });
  f.post("progress only", root.id);
  assert.equal(check("replies in Human's thread"), "added");
  f.hive.reads.markMessagesRead(human, f.room.id, [root.seq]);
  assert.equal(check("a receipt"), "whole");
  f.post("@Human after the receipt");
  assert.equal(check("after the receipt"), "added");
  const task = f.hive.tasks.assign(f.brain, { requestId: randomUUID(), channel: work.id, worker: worker.name, contract }).task;
  f.hive.messages.postMessage(worker, { channel: work.id, body: "which value?", threadId: task.id, eventType: "question" });
  f.hive.messages.postMessage(worker, { channel: work.id, body: "working", threadId: task.id, eventType: "progress" });
  check("a task thread");
  f.hive.tasks.rehomeForReplacement(f.brain, task.id, spare.id);
  assert.equal(check("the task thread moved"), "whole");
  event(task.id, { type: "accept" });
  event(task.id, { type: "result", result: { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
  event(task.id, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] }, f.brain);
  assert.equal(check("the task settled"), "whole");
  f.hive.archives.setArchived(human, work.id, true);
  check("archived");
  f.post("@Human while archived");
  f.hive.archives.setArchived(human, work.id, false);
  assert.equal(check("unarchived"), "whole");
  f.hive.reads.markUnreadFrom(human, f.room.id, root.seq);
  assert.equal(check("marked unread"), "whole");
  const later = f.hive.channels.createChannel(f.brain, { name: "later-room", type: "public" });
  f.post("@Human in a new channel", null, f.brain, later.id);
  assert.equal(check("a new channel"), "whole");
  // A DM between agents: its messages are unread for Human, not For you, until Human joins it by posting there.
  const agentsDm = f.hive.channels.openDm(f.brain, worker.name);
  for (let n = 0; n < 3; n++) f.post(`between agents ${n}`, null, f.brain, agentsDm.id);
  check("a DM between agents");
  assert.equal(f.hive.reads.readSnapshot(human).forYou?.[agentsDm.id], undefined);
  const announced: ReadStamp[] = [];
  const listen = (stamp: ReadStamp) => announced.push(stamp);
  f.hive.bus.on("read-state", listen);
  f.post("Human joins in", null, human, agentsDm.id);
  f.post("Human again", null, human, agentsDm.id);
  f.hive.bus.off("read-state", listen);
  assert.equal(check("Human joined the DM"), "whole");
  assert.equal(f.hive.reads.readSnapshot(human).forYou?.[agentsDm.id], 3, "its earlier messages are direct now");
  assert.equal(announced.length, 1, "the windows hear of the join, once");
  assert.equal(announced[0]!.readRevision, f.hive.reads.readSnapshot(human).readRevision);
  f.post("@Human after joining", null, f.brain, agentsDm.id);
  assert.equal(check("after joining"), "added", "a member's message moves no revision");
  // A summary seen inside a transaction that rolls back is not kept.
  assert.throws(() => f.hive.storage.transaction(() => {
    f.post("@Human rolled back");
    f.hive.reads.readSnapshot(human);
    throw new Error("roll back");
  }), /roll back/);
  f.post("@Human after the rollback");
  assert.equal(check("after a rollback"), "added");
});

test("Human joining a DM between agents by posting announces the channel with Human in it, empty or not", (t) => {
  const f = fixture(t);
  const worker = () => f.hive.identity.join({ role: "worker", seniority: "mid", project: f.first.slug }).agent;
  const quiet = f.hive.channels.openDm(f.brain, worker().name), busy = f.hive.channels.openDm(f.brain, worker().name);
  f.post("between agents", null, f.brain, busy.id);
  const events: string[] = [];
  const onChannel = (channel: Channel) => events.push(`channel ${channel.id} ${channel.memberIds.includes(f.human.id) ? "with" : "without"} Human`);
  const onMessage = (message: Message) => events.push(`message ${message.body}`);
  const onRead = () => events.push("read-state");
  f.hive.bus.on("channel", onChannel); f.hive.bus.on("message", onMessage); f.hive.bus.on("read-state", onRead);
  for (const dm of [quiet, busy]) { f.post("Human joins in", null, f.human, dm.id); f.post("Human again", null, f.human, dm.id); }
  f.hive.bus.off("channel", onChannel); f.hive.bus.off("message", onMessage); f.hive.bus.off("read-state", onRead);
  // The windows learn the DM is Human's before the message that joined it; only the one with messages changed the read state.
  assert.deepEqual(events, [`channel ${quiet.id} with Human`, "message Human joins in", "message Human again",
    `channel ${busy.id} with Human`, "message Human joins in", "read-state", "message Human again"]);
  // The agents' later messages, neither mentioning nor addressing Human, are direct: as the announced channel says.
  for (const dm of [quiet, busy]) assert.equal(f.hive.reads.activityItem(f.human, f.post("ordinary", null, f.brain, dm.id))?.reason, "direct");
});

test("every read-state statement binds the channels once: past SQLite's 32,766 parameters in channels alone (#479)", (t) => {
  const f = fixture(t);
  for (let n = 0; n < 40; n++) f.post(`@Human ${n}`);
  // More channels than SQLite takes parameters: a statement binding a `?` per channel fails, and so did the ones that
  // bind one more value (the incremental walk's `after`, the window's `floor`) a few channels before the others.
  const ids = [f.room.id, ...Array.from({ length: 32_800 }, (_, n) => `missing-${n}`)];
  const windowed = new ReadState(f.hive.db, { window: 20_000, history: 1 }).feed(f.human.id, ids, { unreadOnly: false, limit: 10 });
  const whole = new ReadState(f.hive.db, { window: 0, history: 0 }).feed(f.human.id, ids, { unreadOnly: false, limit: 10 });
  assert.equal(windowed.rows.length, 10);
  assert.equal(windowed.hasMore, true);
  assert.deepEqual(windowed, whole);
  const state = new ReadState(f.hive.db);
  assert.equal(state.unreadSummary(f.human.id, ids).unread[f.room.id], 40);
  f.post("@Human one more");
  // The kept summary takes the new message in: the incremental walk.
  assert.equal(state.unreadSummary(f.human.id, ids).unread[f.room.id], 41);
  assert.equal(state.counts(f.human.id, ids)[f.room.id], 41);
  assert.deepEqual(state.openQuestionCounts(f.human.id, ids, "1"), {});
  assert.equal(state.page(f.human.id, ids, 5).ids.length, 5);
});

test("the read snapshot keeps only the newest page of an unread backlog of any size (#479)", (t) => {
  const f = fixture(t);
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  // Direct messages, every one For you: more than a call takes as spread arguments.
  const backlog = 200_000;
  seedMessageBacklog(f.hive, { channelId: dm.id, authorId: f.brain.id, count: backlog, idPrefix: "backlog-" });
  const later = Array.from({ length: 5 }, (_, n) => f.post(`@Human later ${n}`));
  const snapshot = f.hive.reads.readSnapshot(f.human);
  assert.equal(snapshot.forYou?.[dm.id], backlog);
  assert.equal(snapshot.forYou?.[f.room.id], 5);
  assert.equal(snapshot.mentionsHasMore, true);
  assert.deepEqual(snapshot.mentions.map((m) => m.id),
    [...later.reverse().map((m) => m.id), ...Array.from({ length: 25 }, (_, n) => `backlog-${backlog - n}`)]);
});

test("the backlog fixture inserts exactly the messages asked, none for 0, and refuses a count that is not a whole number", (t) => {
  const f = fixture(t);
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  const seed = (count: number) => seedMessageBacklog(f.hive, { channelId: dm.id, authorId: f.brain.id, count, idPrefix: `seed-${count}-` });
  seed(0);
  assert.equal(countRows(f.hive, "messages", { channel_id: dm.id }), 0);
  seed(3);
  assert.equal(countRows(f.hive, "messages", { channel_id: dm.id }), 3);
  for (const count of [-1, 1.5, Number.NaN]) assert.throws(() => seed(count), RangeError);
  assert.equal(countRows(f.hive, "messages", { channel_id: dm.id }), 3);
});
