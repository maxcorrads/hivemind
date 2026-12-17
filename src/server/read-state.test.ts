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
import { countRows, deleteRows, failWrites, listRows, markLegacyStorage, queryPlan, recordStatements, seedMessageBacklog, seedMessages,
  storedSnapshot, updateRows } from "./test-fixtures.ts";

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
    get hive() { return hive; }, dbPath, human, first, brain, room,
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

/**
 * Records the unread walks on the hive's connection: for each, the seq each channel's walk started at, by channel
 * (`ReadState.walk` binds them last). `take` returns the walks made since it was last called.
 */
function recordWalks(t: TestContext, hive: Hive) {
  const prepare = hive.db.prepare.bind(hive.db);
  let walks: Array<Record<string, number>> = [];
  t.mock.method(hive.db, "prepare", (text: string) => {
    const statement = prepare(text);
    if (!/\) AS walk\b/.test(text)) return statement;
    const all = statement.all.bind(statement);
    Object.defineProperty(statement, "all", { value: (...args: SQLInputValue[]) => {
      walks.push(JSON.parse(String(args.at(-1))) as Record<string, number>);
      return all(...args);
    } });
    return statement;
  });
  return { take: () => { const taken = walks; walks = []; return taken; } };
}

/**
 * Counts the rows the statements prepared on the hive's connection hand out (`all`, `get`, `iterate`) while `run` runs:
 * what reaches JavaScript, however much a statement reads or writes inside SQLite.
 */
function rowsReadOut(t: TestContext, hive: Hive, run: () => void): number {
  const prepare = hive.db.prepare.bind(hive.db);
  let rows = 0;
  const spy = t.mock.method(hive.db, "prepare", (text: string) => {
    const statement = prepare(text);
    const all = statement.all.bind(statement), get = statement.get.bind(statement), iterate = statement.iterate.bind(statement);
    Object.defineProperty(statement, "all", { value: (...args: SQLInputValue[]) => { const out = all(...args); rows += out.length; return out; } });
    Object.defineProperty(statement, "get", { value: (...args: SQLInputValue[]) => { const out = get(...args); rows += out ? 1 : 0; return out; } });
    Object.defineProperty(statement, "iterate", { value: function* (...args: SQLInputValue[]) { for (const out of iterate(...args)) { rows++; yield out; } } });
    return statement;
  });
  try { run(); } finally { spy.mock.restore(); }
  return rows;
}

/**
 * How a read snapshot found its summary, from the walks `take` recorded and the newest seq of the summary it kept:
 * kept as it was, the newer messages added in, or walked whole, each channel from its read floor or from the start.
 */
function walkedHow(walks: Array<Record<string, number>>, seen: number) {
  if (walks.length === 0) return "kept";
  const starts = walks.flatMap((walk) => Object.values(walk));
  if (walks.length === 1 && starts.every((start) => start === seen + 1)) return "added";
  return starts.every((start) => start === 0) ? "whole" : "from floors";
}

/**
 * The Human's read snapshot against a summary walked whole by a ReadState that keeps nothing (the same channels: the
 * visible ones not archived), and that walk against what the channel counts and the Unread tab's pages find through
 * the unread predicate itself.
 */
function assertFullWalk(hive: Hive, human: Agent, label: string, snapshot = hive.reads.readSnapshot(human)) {
  const archived = new Set(hive.archives.archivedChannelIds(hive.channels.listChannels(human)));
  const ids = hive.channels.listChannels(human).map((channel) => channel.id).filter((id) => !archived.has(id));
  const fresh = new ReadState(hive.db).unreadSummary(human.id, ids);
  assert.deepEqual({ unread: snapshot.unread, forYou: snapshot.forYou, ids: snapshot.mentions.map((m) => m.id), hasMore: snapshot.mentionsHasMore },
    { unread: fresh.unread, forYou: fresh.forYou, ids: fresh.ids, hasMore: fresh.hasMore }, `${label}: the kept summary is the full walk`);
  const all: Message[] = [];
  for (let before: number | undefined, more = true; more;) {
    const next = hive.reads.mentionInbox(human, 200, before);
    all.push(...next.messages); more = next.hasMore; before = next.messages.at(-1)?.seq;
  }
  const perChannel: Record<string, number> = {};
  for (const message of all) perChannel[message.channelId] = (perChannel[message.channelId] ?? 0) + 1;
  assert.deepEqual(fresh.forYou, perChannel, `${label}: For you is the Unread tab`);
  assert.deepEqual(fresh.ids, all.slice(0, 30).map((m) => m.id), `${label}: the newest page is the Unread tab's first`);
  assert.equal(fresh.hasMore, all.length > 30, `${label}: the Unread tab's edge`);
  assert.deepEqual(fresh.unread, hive.reads.unreadCounts(human), `${label}: the channel counts`);
  return snapshot;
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
  const walks = calls.filter((call) => /\) AS walk\b/.test(call.sql));
  assert.equal(walks.length, 1, "one walk counts every channel and finds the newest For you rows");
  const plan = (call: { sql: string; args: SQLInputValue[] }) => queryPlan(f.hive, call.sql, call.args);
  const walk = plan(walks[0]!);
  // Each channel from its own start (its read floor, #538) up to the newest seq it saw, in one aggregate per channel:
  // nothing to sort.
  assert.match(walk, /SEARCH m USING COVERING INDEX idx_messages_unread_cover \(channel_id=\? AND seq>\? AND seq<\?\)/);
  assert.doesNotMatch(walk, /SCAN m\b/);
  assert.doesNotMatch(walk, /USE TEMP B-TREE/);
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

test("the kept unread summary adds only new rows while the read revision stays and matches a full walk after every change (#479, #538)", (t) => {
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
  const walks = recordWalks(t, f.hive);
  let seen = 0;
  /** The snapshot against a full walk; returns how it found its summary. */
  const check = (label: string) => {
    const snapshot = f.hive.reads.readSnapshot(human);
    const how = walkedHow(walks.take(), seen);
    assertFullWalk(f.hive, human, label, snapshot);
    walks.take();
    seen = snapshot.readSeq;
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
  // A receipt moves the read revision, and the kept summary with it (#538).
  f.hive.reads.markMessagesRead(human, f.room.id, [root.seq]);
  assert.equal(check("a receipt"), "kept");
  f.post("@Human after the receipt");
  assert.equal(check("after the receipt"), "added");
  const task = f.hive.tasks.assign(f.brain, { requestId: randomUUID(), channel: work.id, worker: worker.name, contract }).task;
  f.hive.messages.postMessage(worker, { channel: work.id, body: "which value?", threadId: task.id, eventType: "question" });
  f.hive.messages.postMessage(worker, { channel: work.id, body: "working", threadId: task.id, eventType: "progress" });
  check("a task thread");
  // A message moved to another channel may bring an unread one below that channel's floor: the floors go.
  f.hive.tasks.rehomeForReplacement(f.brain, task.id, spare.id);
  assert.equal(check("the task thread moved"), "whole");
  event(task.id, { type: "accept" });
  event(task.id, { type: "result", result: { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
  event(task.id, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] }, f.brain);
  assert.equal(check("the task settled"), "from floors");
  f.hive.archives.setArchived(human, work.id, true);
  check("archived");
  f.post("@Human while archived");
  f.hive.archives.setArchived(human, work.id, false);
  assert.equal(check("unarchived"), "from floors");
  f.hive.reads.markUnreadFrom(human, f.room.id, root.seq);
  assert.equal(check("marked unread"), "kept");
  // The receipts Mark unread took away dropped the floors: the next walk starts every channel from the beginning.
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
  assert.equal(check("Human joined the DM"), "from floors");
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
  walks.take();
  f.post("@Human after the rollback");
  assert.equal(check("after a rollback"), "added");
});

test("a read, Mark all read, Mark unread and a mute move the kept summary along instead of walking again (#538)", (t) => {
  const f = fixture(t);
  const human = f.human;
  const side = f.hive.channels.createChannel(f.brain, { name: "side-room", type: "public" });
  const other = f.hive.projects.createProject(human, { name: "Other", slug: "other" });
  const otherBrain = f.hive.identity.join({ role: "brain", project: other.slug }).agent;
  const otherRoom = f.hive.channels.getChannel("general", other.id);
  const dm = f.hive.channels.openDm(human, f.brain.name);
  const root = f.post("Human's root", null, human);
  // More For you rows than one page, in several channels and both projects, among chatter, so a read takes some of
  // the newest page out and older ones come up.
  const mentions: Message[] = [], chatter: Message[] = [], direct: Message[] = [];
  for (let n = 0; n < 14; n++) {
    mentions.push(f.post(`@Human ${n}`));
    chatter.push(f.post(`chatter ${n}`, null, f.brain, side.id));
    direct.push(f.post(`direct ${n}`, null, f.brain, dm.id));
    f.post(`@Human other ${n}`, null, otherBrain, otherRoom.id);
  }
  const question = f.hive.messages.postMessage(f.brain, { channel: f.room.id, body: "Which one?", threadId: root.id, eventType: "question" });
  f.post("progress only", root.id);
  const walks = recordWalks(t, f.hive);
  let seen = 0;
  const check = (label: string) => {
    const snapshot = f.hive.reads.readSnapshot(human);
    const how = walkedHow(walks.take(), seen);
    assertFullWalk(f.hive, human, label, snapshot);
    walks.take();
    seen = snapshot.readSeq;
    return how;
  };
  assert.equal(check("first"), "whole");
  const reads: Array<[string, () => void]> = [
    ["the newest For you roots", () => f.hive.reads.markMessagesRead(human, f.room.id, mentions.slice(-5).map((m) => m.seq))],
    ["a question in Human's thread", () => f.hive.reads.markMessagesRead(human, f.room.id, [question.seq], root.id)],
    ["rows already read", () => f.hive.reads.markMessagesRead(human, f.room.id, mentions.slice(-3).map((m) => m.seq))],
    ["chatter that is not For you", () => f.hive.reads.markMessagesRead(human, side.id, chatter.slice(0, 9).map((m) => m.seq))],
    ["a direct message", () => f.hive.reads.markMessagesRead(human, dm.id, [direct[13]!.seq])],
    ["an agent's own read", () => f.hive.reads.markMessagesRead(f.brain, dm.id, direct.slice(0, 4).map((m) => m.seq))],
    ["Mark unread", () => f.hive.reads.markUnreadFrom(human, f.room.id, mentions[11]!.seq)],
    ["a mute", () => f.hive.reads.setMuted(human, side.id, true)],
    ["an unmute", () => f.hive.reads.setMuted(human, side.id, false)],
    ["Mark all read in one project", () => f.hive.reads.markMentionsSeen(human, other.id)],
    ["Mark all read", () => f.hive.reads.markMentionsSeen(human)],
  ];
  for (const [label, read] of reads) {
    const revision = f.hive.reads.readSnapshot(human).readRevision;
    walks.take();
    read();
    assert.equal(check(label), "kept", label);
    if (label !== "rows already read") assert.ok(f.hive.reads.readSnapshot(human).readRevision > revision, `${label} moves the read revision`);
  }
  // A read the kept summary has not seen the message of: the message is added in already read.
  const unseen = f.post("@Human not seen yet");
  f.hive.reads.markMessagesRead(human, f.room.id, [unseen.seq]);
  assert.equal(check("a read of a message not seen yet"), "added");
  // A read that rolls back leaves the kept summary as it was.
  const pending = f.post("@Human read and rolled back");
  assert.equal(check("before the rollback"), "added");
  assert.throws(() => f.hive.storage.transaction(() => {
    f.hive.reads.markMessagesRead(human, f.room.id, [pending.seq]);
    throw new Error("roll back");
  }), /roll back/);
  assert.equal(check("after the rollback"), "kept");
  assert.equal(f.hive.reads.readSnapshot(human).forYou?.[f.room.id], 1);
});

test("a receipt and Mark unread read only their own messages' state, by id, and Mark all read none (#538)", (t) => {
  const f = fixture(t);
  const messages = Array.from({ length: 30 }, (_, n) => f.post(`@Human ${n}`));
  f.hive.reads.readSnapshot(f.human);
  const statements = recordStatements(f.hive, () => {
    f.hive.reads.markMessagesRead(f.human, f.room.id, messages.slice(-5).map((m) => m.seq));
    f.hive.reads.markUnreadFrom(f.human, f.room.id, messages[20]!.seq);
    f.hive.reads.markMentionsSeen(f.human);
  });
  const states = statements.filter((sql) => /AS state\b/.test(sql));
  assert.equal(states.length, 2, "the read and Mark unread each read their messages' state once");
  for (const sql of states) {
    const plan = queryPlan(f.hive, sql);
    assert.match(plan, /SEARCH m USING INDEX sqlite_autoindex_messages_1 \(id=\?\)/);
    assert.doesNotMatch(plan, /SCAN m\b/);
  }
  // Mark unread finds the receipts it takes out from the channel's messages on, by index, and stops past its limit.
  const lookup = statements.filter((sql) => /CROSS JOIN message_reads/.test(sql));
  assert.equal(lookup.length, 1);
  const plan = queryPlan(f.hive, lookup[0]!);
  assert.match(plan, /^SEARCH m USING COVERING INDEX idx_messages_unread_cover \(channel_id=\? AND seq>\?\)$/m);
  assert.match(plan, /SEARCH r USING COVERING INDEX sqlite_autoindex_message_reads_1 \(agent_id=\? AND message_id=\?\)/);
  assert.match(lookup[0]!, /\bLIMIT \?/);
  assert.equal(statements.filter((sql) => /\) AS walk\b/.test(sql)).length, 0, "none of them walks");
});

test("the kept summary does not expire: an hour on, it still adds only what arrived (#538)", (t) => {
  const f = fixture(t);
  for (let n = 0; n < 10; n++) f.post(`@Human ${n}`);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const walks = recordWalks(t, f.hive);
  const first = f.hive.reads.readSnapshot(f.human);
  assert.equal(walkedHow(walks.take(), 0), "whole");
  now += 60 * 60_000;
  assert.equal(f.hive.reads.readSnapshot(f.human).forYou?.[f.room.id], 10);
  assert.equal(walkedHow(walks.take(), first.readSeq), "kept");
  f.post("@Human an hour later");
  now += 60 * 60_000;
  const later = assertFullWalk(f.hive, f.human, "an hour later");
  assert.equal(walkedHow(walks.take().slice(0, 1), first.readSeq), "added");
  assert.equal(later.forYou?.[f.room.id], 11);
});

test("each walk after the first starts every channel at its read floor, until a receipt goes or a message moves (#538)", (t) => {
  const f = fixture(t);
  const human = f.human;
  const worker = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.first.slug }).agent;
  const work = f.hive.channels.createChannel(f.brain, { name: "work-room", type: "private", memberNames: [worker.name] });
  const spare = f.hive.channels.createChannel(f.brain, { name: "spare-room", type: "private", memberNames: [worker.name] });
  const side = f.hive.channels.createChannel(f.brain, { name: "side-room", type: "public" });
  const quiet = f.hive.channels.createChannel(f.brain, { name: "quiet-room", type: "public" });
  const contract = { objective: "Report the fixture value", scope: ["fixture only"], nonGoals: [], acceptanceCriteria: ["Reported"],
    dependencies: [], evidenceSeqs: [] };
  const event = (id: string, action: unknown, actor: Agent = worker) => f.hive.tasks.event(actor, id, { requestId: randomUUID(),
    expectedRevision: f.hive.tasks.get(actor, id).revision, action });
  // The room: chatter Human read, Human's own message, then unread mentions.
  const read = Array.from({ length: 10 }, (_, n) => f.post(`chatter ${n}`));
  f.hive.reads.markMessagesRead(human, f.room.id, read.map((m) => m.seq));
  f.post("Human's own", null, human);
  const mention = f.post("@Human first unread");
  f.post("@Human second unread");
  // The work room: a settled task thread, no receipt and counted nowhere, below chatter Human read.
  const task = f.hive.tasks.assign(f.brain, { requestId: randomUUID(), channel: work.id, worker: worker.name, contract }).task;
  event(task.id, { type: "accept" });
  event(task.id, { type: "result", result: { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
  event(task.id, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] }, f.brain);
  const later = Array.from({ length: 5 }, (_, n) => f.post(`work chatter ${n}`, null, f.brain, work.id));
  f.hive.reads.markMessagesRead(human, work.id, later.map((m) => m.seq));
  // The side room is unread from its first message on; the quiet room has nothing but its creation notice.
  const sideFirst = f.post("side 0", null, f.brain, side.id);
  f.post("side 1", null, f.brain, side.id);
  const walks = recordWalks(t, f.hive);
  const first = assertFullWalk(f.hive, human, "first");
  const [whole] = walks.take();
  assert.ok(Object.values(whole!).every((start) => start === 0), "the first walk reads every channel from its start");
  // The task's lifecycle messages are unread for Human, though a settled thread counts nowhere: the floor stays there.
  const workFloor = Math.min(...listRows(f.hive, "messages", { where: { channel_id: work.id } })
    .filter((row) => row.author_id !== human.id).map((row) => Number(row.seq)));
  assert.equal(workFloor, f.hive.messageQueries.loadMessagesByIds([task.id])[0]!.seq);
  const floors = { [f.room.id]: mention.seq, [work.id]: workFloor, [side.id]: sideFirst.seq, [quiet.id]: first.readSeq + 1 };
  // A settlement moves the read revision: the next walk is whole, each channel from its floor.
  const next = f.hive.tasks.assign(f.brain, { requestId: randomUUID(), channel: spare.id, worker: worker.name, contract }).task;
  f.hive.tasks.control(human, next.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(human, next.id).revision,
    action: { type: "cancel", reason: "Not needed" } });
  const settled = assertFullWalk(f.hive, human, "a settlement");
  const [fromFloors] = walks.take();
  assert.deepEqual(Object.fromEntries(Object.keys(floors).map((id) => [id, fromFloors![id]])), floors);
  // The task's thread counts again once it is no longer settled: the walk from the floor finds it.
  const snapshot = storedSnapshot<{ state: string }>(f.hive, "task_records", task.id);
  updateRows(f.hive, "task_records", { snapshot: JSON.stringify({ ...snapshot, state: "accepted" }) }, { id: task.id });
  const reopened = assertFullWalk(f.hive, human, "the task reopened");
  assert.ok(reopened.unread[work.id]! > settled.unread[work.id]!, "the thread is unread again");
  assert.equal(walkedHow(walks.take().slice(0, 1), settled.readSeq), "from floors");
  // A receipt that goes drops every floor: the next whole walk reads every channel from its start again.
  f.hive.reads.markUnreadFrom(human, f.room.id, read[4]!.seq);
  assertFullWalk(f.hive, human, "marked unread");
  assert.equal(walks.take().length, 1, "Mark unread needs no walk: only the full walk ran");
  f.hive.archives.setArchived(human, side.id, true);
  assertFullWalk(f.hive, human, "archived after Mark unread");
  assert.ok(Object.values(walks.take()[0]!).every((start) => start === 0));
  f.hive.archives.setArchived(human, side.id, false);
  assertFullWalk(f.hive, human, "unarchived");
  assert.equal(walkedHow(walks.take().slice(0, 1), 0), "from floors");
  // So does a message that moves to another channel.
  f.hive.tasks.rehomeForReplacement(f.brain, task.id, spare.id);
  assertFullWalk(f.hive, human, "the thread moved");
  assert.ok(Object.values(walks.take()[0]!).every((start) => start === 0));
});

test("Mark all read and Mark unread of a long backlog read none of it out, and the kept summary stays a full walk (#538)", (t) => {
  const f = fixture(t);
  const human = f.human;
  const dm = f.hive.channels.openDm(human, f.brain.name);
  // Direct messages, every one For you: far more than Mark unread reads the states of. Mentions in the room besides.
  const backlog = 2_000;
  seedMessageBacklog(f.hive, { channelId: dm.id, authorId: f.brain.id, count: backlog, idPrefix: "backlog-" });
  const mentions = Array.from({ length: 5 }, (_, n) => f.post(`@Human ${n}`));
  const seqOf = (id: string) => Number(listRows(f.hive, "messages", { where: { id } })[0]!.seq);
  const walks = recordWalks(t, f.hive);
  const check = (label: string) => {
    const snapshot = f.hive.reads.readSnapshot(human);
    const taken = walks.take();
    assertFullWalk(f.hive, human, label, snapshot);
    walks.take();
    return { snapshot, walks: taken };
  };
  assert.equal(check("first").snapshot.forYou?.[dm.id], backlog);
  // Mark all read writes every receipt in one statement, and the kept summary drops the channels' For you rows.
  const allRead = rowsReadOut(t, f.hive, () => f.hive.reads.markMentionsSeen(human));
  assert.ok(allRead < 50, `Mark all read read out ${allRead} rows`);
  assert.equal(countRows(f.hive, "message_reads", { agent_id: human.id }), backlog + mentions.length);
  assert.deepEqual(check("all read").walks, [], "Mark all read needs no walk");
  // Mark unread of more than 200 messages deletes their receipts in one statement: only its channel walks again, from
  // its start, since the receipts that went dropped the floors.
  for (const [label, from] of [["from the start", "backlog-1"], ["from the middle", "backlog-1500"]] as const) {
    const unread = rowsReadOut(t, f.hive, () => f.hive.reads.markUnreadFrom(human, dm.id, seqOf(from)));
    assert.ok(unread < 250, `Mark unread ${label} read out ${unread} rows`);
    const marked = check(`marked unread ${label}`);
    assert.deepEqual(marked.walks, [{ [dm.id]: 0 }], `Mark unread ${label}: its channel walks again`);
    const fromThere = listRows(f.hive, "messages", { where: { channel_id: dm.id } }).filter((row) => Number(row.seq) >= seqOf(from));
    assert.equal(marked.snapshot.forYou?.[dm.id], fromThere.length);
    assert.equal(marked.snapshot.forYou?.[f.room.id], undefined);
    // From then on the kept summary adds only what arrives.
    f.post("@Human later", null, f.brain, dm.id);
    assert.equal(walkedHow(check(`after Mark unread ${label}`).walks, marked.snapshot.readSeq), "added");
    f.hive.reads.markMentionsSeen(human);
    assert.deepEqual(check(`all read again ${label}`).walks, []);
  }
});

test("a message another writer moves to another channel moves the read revision: the kept summary walks again (#538)", (t) => {
  const f = fixture(t);
  const side = f.hive.channels.createChannel(f.brain, { name: "side-room", type: "public" });
  const mention = f.post("@Human moved later");
  const kept = assertFullWalk(f.hive, f.human, "kept");
  assert.equal(kept.forYou?.[f.room.id], 1);
  // Not MessageService.moveTaskThread: a plain UPDATE, as another connection or a later writer would make it.
  updateRows(f.hive, "messages", { channel_id: side.id }, { id: mention.id });
  const moved = assertFullWalk(f.hive, f.human, "moved");
  assert.ok(moved.readRevision > kept.readRevision, "the move moves the read revision");
  assert.equal(moved.forYou?.[f.room.id], undefined);
  assert.equal(moved.forYou?.[side.id], 1);
  // Read where it is now, it leaves both channels.
  f.hive.reads.markMessagesRead(f.human, side.id, [mention.seq]);
  const read = assertFullWalk(f.hive, f.human, "read in its new channel");
  assert.equal(read.forYou?.[side.id], undefined);
  assert.equal(read.unread[side.id], moved.unread[side.id]! - 1);
  assert.equal(read.unread[f.room.id], moved.unread[f.room.id]);
});

test("an unread summary outside a transaction reads one snapshot: a message another connection commits during it is added once (#538)", (t) => {
  const f = fixture(t);
  const other = new DatabaseSync(f.dbPath);
  t.after(() => other.close());
  const ids = [f.room.id];
  const state = new ReadState(f.hive.db);
  f.post("@Human 1");
  assert.equal(state.unreadSummary(f.human.id, ids).forYou[f.room.id], 1);
  f.post("@Human 2");
  // The other connection commits a third message once the summary read the newest seq, just before its walk.
  const prepare = f.hive.db.prepare.bind(f.hive.db);
  let interleaved = false;
  const spy = t.mock.method(f.hive.db, "prepare", (text: string) => {
    const statement = prepare(text);
    if (!/\) AS walk\b/.test(text)) return statement;
    const all = statement.all.bind(statement);
    Object.defineProperty(statement, "all", { value: (...args: SQLInputValue[]) => {
      if (!interleaved) seedMessages(other, [{ channelId: f.room.id, authorId: f.brain.id, body: "@Human 3", mentions: [f.human.id] }]);
      interleaved = true;
      return all(...args);
    } });
    return statement;
  });
  assert.equal(state.unreadSummary(f.human.id, ids).forYou[f.room.id], 2, "the walk reads the snapshot its newest seq came from");
  spy.mock.restore();
  assert.ok(interleaved, "the other connection committed during the walk");
  const later = state.unreadSummary(f.human.id, ids);
  assert.equal(later.forYou[f.room.id], 3, "the next summary adds the third message once");
  assert.deepEqual(later, new ReadState(f.hive.db).unreadSummary(f.human.id, ids));
  f.hive.reads.markMentionsSeen(f.human);
  assert.deepEqual(state.unreadSummary(f.human.id, ids).forYou, {}, "Mark all read leaves no phantom");
});

/** A small deterministic random source (mulberry32), so a failing sequence can be replayed from its seed. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

for (const seed of [538, 1, 2]) test(`differential: through random messages and read changes the read state stays what a full walk finds (#538, seed ${seed})`, (t) => {
  const f = fixture(t);
  const human = f.human;
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const worker = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.first.slug }).agent;
  const channels = [f.room,
    f.hive.channels.createChannel(f.brain, { name: "side-room", type: "public" }),
    f.hive.channels.createChannel(f.brain, { name: "work-room", type: "private", memberNames: [worker.name] }),
    f.hive.channels.openDm(human, f.brain.name)];
  const agentsDm = f.hive.channels.openDm(f.brain, worker.name);
  const contract = { objective: "Report the fixture value", scope: ["fixture only"], nonGoals: [], acceptanceCriteria: ["Reported"],
    dependencies: [], evidenceSeqs: [] };
  const roots: Message[] = [];
  const tasks: string[] = [];
  const messages = (channelId: string, threadId: string | null) => listRows(f.hive, "messages", { where: { channel_id: channelId } })
    .filter((row) => (threadId === null ? row.thread_id === null : row.id === threadId || row.thread_id === threadId));
  const steps: Array<[number, string, () => void]> = [
    [12, "post", () => {
      const channel = pick(channels), author = pick([f.brain, f.brain, worker, human]);
      if ((author === worker && channel.type === "dm") || f.hive.archives.archived(channel.id)) return;
      const thread = roots.length && next() < 0.4 ? pick(roots.filter((root) => root.channelId === channel.id)) ?? null : null;
      // Only a brain or Human mentions Human.
      const body = pick(author === worker ? ["chatter", "progress"] : ["@Human look", "chatter", "progress"]);
      const message = f.hive.messages.postMessage(author, { channel: channel.id, body, threadId: thread?.id ?? null,
        eventType: thread && next() < 0.5 ? pick(["question", "progress", "blocker"] as const) : undefined });
      if (!thread) roots.push(message);
    }],
    [8, "read roots", () => {
      const channel = pick(channels), rows = messages(channel.id, null);
      const seqs = Array.from({ length: 1 + Math.floor(next() * 4) }, () => Number(pick(rows).seq));
      f.hive.reads.markMessagesRead(human, channel.id, seqs);
    }],
    [4, "read a thread", () => {
      const root = pick(roots), rows = messages(root.channelId, root.id);
      f.hive.reads.markMessagesRead(human, root.channelId, Array.from({ length: 1 + Math.floor(next() * 3) }, () => Number(pick(rows).seq)), root.id);
    }],
    [2, "mark unread", () => {
      const channel = pick(channels), rows = messages(channel.id, null);
      if (rows.length) f.hive.reads.markUnreadFrom(human, channel.id, Number(pick(rows).seq));
    }],
    [0.5, "mark all read", () => f.hive.reads.markMentionsSeen(human, next() < 0.5 ? f.first.id : undefined)],
    [1, "mute", () => { const channel = pick(channels.filter((c) => c.type !== "dm")); f.hive.reads.setMuted(human, channel.id, next() < 0.5); }],
    [1, "archive", () => f.hive.archives.setArchived(human, channels[1]!.id, next() < 0.5)],
    [1, "a task", () => {
      const task = f.hive.tasks.assign(f.brain, { requestId: randomUUID(), channel: channels[2]!.id, worker: worker.name, contract }).task;
      tasks.push(task.id);
      f.hive.messages.postMessage(worker, { channel: channels[2]!.id, body: "which?", threadId: task.id, eventType: "question" });
    }],
    [1, "settle a task", () => {
      const id = tasks.shift();
      if (!id) return;
      f.hive.tasks.control(human, id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(human, id).revision,
        action: { type: "cancel", reason: "Not needed" } });
    }],
    [1, "between agents", () => f.post("between agents", null, pick([f.brain, worker]), agentsDm.id)],
  ];
  // More For you rows than a page from the start, so reads take rows out of the newest page and older ones come up.
  for (let n = 0; n < 45; n++) roots.push(f.post(`@Human ${n}`, null, f.brain, channels[n % 4]!.id));
  const weights = steps.reduce((sum, [weight]) => sum + weight, 0);
  const done: string[] = [];
  for (let step = 0; step < 240; step++) {
    let at = next() * weights;
    const [, label, run] = steps.find(([weight]) => (at -= weight) < 0)!;
    run();
    done.push(label);
    if (step % 2 === 0 || label !== "post") assertFullWalk(f.hive, human, `step ${step}: ${done.slice(-4).join(", ")}`);
  }
  for (const label of ["read roots", "read a thread", "mark unread", "mark all read", "mute", "archive", "settle a task"]) {
    assert.ok(done.includes(label), `the sequence includes ${label}`);
  }
});

for (const limit of [0, 2]) test(`differential: Mark unread past its row limit walks its channel again, and the kept summary stays a full walk (#538, limit ${limit})`, (t) => {
  const f = fixture(t);
  const human = f.human;
  const next = random(538 + limit);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const other = f.hive.projects.createProject(human, { name: "Other", slug: "other" });
  const otherBrain = f.hive.identity.join({ role: "brain", project: other.slug }).agent;
  const channels = [f.room, f.hive.channels.createChannel(f.brain, { name: "side-room", type: "public" }),
    f.hive.channels.openDm(human, f.brain.name), f.hive.channels.getChannel("general", other.id)];
  const ids = channels.map((channel) => channel.id);
  // This ReadState reads the states of at most `limit` messages Mark unread made unread again; past that it walks.
  const state = new ReadState(f.hive.db, undefined, limit);
  const roots = (channelId: string) => listRows(f.hive, "messages", { where: { channel_id: channelId, thread_id: null } });
  const receipts = () => countRows(f.hive, "message_reads", { agent_id: human.id });
  let walkedAgain = 0;
  const steps: Array<[number, string, () => void]> = [
    [6, "post", () => {
      const channel = pick(channels), author = channel === channels[3] ? pick([otherBrain, human]) : pick([f.brain, f.brain, human]);
      const thread = next() < 0.3 ? pick(roots(channel.id)) : undefined;
      f.hive.messages.postMessage(author, { channel: channel.id, body: pick(["@Human look", "chatter"]), threadId: thread ? String(thread.id) : null,
        eventType: thread && next() < 0.5 ? "question" : undefined });
    }],
    [4, "read roots", () => {
      const channel = pick(channels), rows = roots(channel.id);
      if (rows.length) state.markMessages(human.id, channel.id, Array.from({ length: 1 + Math.floor(next() * 6) }, () => Number(pick(rows).seq)), null);
    }],
    [2, "mark unread", () => {
      const channel = pick(channels), rows = roots(channel.id);
      if (!rows.length) return;
      const before = receipts();
      state.markUnreadFrom(human.id, channel.id, Number(pick(rows).seq));
      if (before - receipts() > limit) walkedAgain++;
    }],
    [1, "mark all read", () => state.markMentions(human.id, ids, next() < 0.5 ? pick([f.first.id, other.id]) : undefined)],
  ];
  for (let n = 0; n < 12; n++) f.post(`@Human ${n}`, null, n % 2 ? f.brain : otherBrain, channels[n % 2 ? n % 3 : 3]!.id);
  const weights = steps.reduce((sum, [weight]) => sum + weight, 0);
  const done: string[] = [];
  for (let step = 0; step < 150; step++) {
    let at = next() * weights;
    const [, label, run] = steps.find(([weight]) => (at -= weight) < 0)!;
    run();
    done.push(label);
    assert.deepEqual(state.unreadSummary(human.id, ids), new ReadState(f.hive.db).unreadSummary(human.id, ids),
      `step ${step}: ${done.slice(-4).join(", ")}`);
  }
  assert.ok(walkedAgain >= 3, `Mark unread walked its channel again ${walkedAgain} times`);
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
