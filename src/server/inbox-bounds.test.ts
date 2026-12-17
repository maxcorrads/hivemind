import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hive } from "./hive.ts";
import { INBOX_BATCH_MAX } from "./inbox-delivery.ts";
import { ADDRESSED_SCAN_MAX, InboxReader } from "./inbox-reader.ts";
import { waitWireBytes } from "./wait-format.ts";
import { waitUntilMail } from "../mcp/wait-loop.ts";
import { countRows, executedStatements, failWrites, inboxCursor, markInboxRead, markLegacyStorage, queryPlan, seedAgedInboxReceipts, seedChannels,
  seedMessageBacklog, seedMessages, updateRows } from "./test-fixtures.ts";
import { BODY_MAX, WAIT_MAIL_CAP, WAIT_MAX_BYTES, WAIT_SCAN_MAX, WAIT_NEXT, type QueueEstimate, type WaitResult } from "../shared/types.ts";

function fixture(t: TestContext, role: "brain" | "worker" = "brain") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-bounds-"));
  const file = path.join(dir, "hive.db");
  // Byte/scan-limit tests are independent of the routine batching timer.
  const hive = new Hive(file, { routineBatchMs: 0 });
  t.after(() => { try { hive.db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  const reader = hive.identity.join(role === "brain" ? { role } : { role, seniority: "mid" });
  const writer = hive.identity.join({ role: "brain" });
  const dm = hive.channels.openDm(writer.agent, reader.agent.name);
  markInboxRead(hive, reader.agent.id);
  const sessionId = hive.delivery.openInboxSession(reader.agent, crypto.randomUUID());
  const bulk = (n: number, body = "ordinary", channel = dm.id, kind = "chat", mentions: string[] = []) => {
    return seedMessages(hive, Array.from({ length: n }, () => ({ channelId: channel, authorId: writer.agent.id, body,
      kind, control: null, mentions })));
  };
  const wait = (compact = true) => hive.delivery.wait(reader.agent, 1, undefined, { sessionId, compact });
  const ack = (result: WaitResult) => hive.delivery.acknowledgeInbox(reader.agent, sessionId, result.delivery!.id);
  return { dir, file, hive, reader, writer, dm, sessionId, bulk, wait, ack };
}

function bounded(result: WaitResult, messageCap = INBOX_BATCH_MAX) {
  assert.ok(result.page!.scannedRows <= WAIT_SCAN_MAX);
  assert.ok(result.page!.hydratedMessages <= messageCap + 3);
  assert.ok((result.delivery?.messageSeqs.length ?? 0) <= messageCap);
  assert.ok(waitWireBytes(result) <= WAIT_MAX_BYTES);
  // Independently serialize the real MCP/CLI shapes, including escaping and UTF-8.
  const mcp = { content: [{ type: "text", text: JSON.stringify({ instruction: WAIT_NEXT, ...result }, null, 2) }] };
  assert.ok(Buffer.byteLength(JSON.stringify(mcp)) <= WAIT_MAX_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify({ ...result, sessionId: crypto.randomUUID() }, null, 2)) <= WAIT_MAX_BYTES);
}

// Grow only the retained acknowledged ledger, not the active message backlog.
function agedReceipts(f: ReturnType<typeof fixture>, size = 10_000) {
  seedAgedInboxReceipts(f.hive, f.reader.agent.id, f.sessionId, size);
  assert.equal(f.hive.inbox.status(f.reader.agent.id).acknowledgedMessages, size);
  f.hive.db.function("json_array_length", () => { throw new Error("unexpected historical aggregation"); });
  return size;
}

/** Count actual header rows returned by SQLite, independently of page telemetry. */
function observeScans(hive: Hive) {
  const prepare = hive.db.prepare;
  const rows: number[] = [];
  hive.db.prepare = function (sql: string) {
    const statement = prepare.call(this, sql);
    if (sql.includes("WITH scanned AS MATERIALIZED")) {
      const all = statement.all.bind(statement);
      statement.all = ((...params: any[]) => {
        const result = all(...params);
        rows.push(result.length);
        return result;
      }) as typeof statement.all;
    }
    return statement;
  };
  return { rows, restore: () => { hive.db.prepare = prepare; } };
}

for (const role of ["brain", "worker"] as const) test(`${role} compact mail preserves channel identity across label clipping and replay`, async t => {
  const f = fixture(t, role);
  const channels = [199, 200, 201, 210, 1_000].map(length => {
    const ch = f.hive.channels.createChannel(f.writer.agent, { name: `legacy-${length}`, type: "private", memberNames: [f.reader.agent.name] });
    // Admission now rejects oversized NEW names; existing persisted names must
    // still be represented/recoverable without losing canonical channel IDs.
    updateRows(f.hive, "channels", { name: "a".repeat(length) }, { id: ch.id });
    return f.hive.channels.getChannel(ch.id);
  });
  markInboxRead(f.hive, f.reader.agent.id);
  for (const channel of channels) {
    const sent = f.hive.messages.postMessage(f.writer.agent, { channel: channel.id, body: "Reply in this channel." });
    const compact = await f.wait(); bounded(compact, role === "worker" ? WAIT_MAIL_CAP : INBOX_BATCH_MAX);
    const item = compact.mail![0];
    assert.equal(item.channelId, channel.id);
    assert.equal(item.ch, `#${channel.name.slice(0, 200)}${channel.name.length > 200 ? "…" : ""}`);
    assert.equal(item.body, sent.body);
    const raw = await f.wait(false); bounded(raw);
    assert.equal(raw.delivery!.id, compact.delivery!.id);
    assert.equal(raw.messages[0].channelId, item.channelId);
    const replay = await f.wait(); bounded(replay);
    assert.equal(replay.delivery!.id, compact.delivery!.id);
    assert.deepEqual(replay.mail, compact.mail);
    const history = f.hive.messageQueries.listMessages(f.reader.agent, item.channelId).messages;
    assert.ok(history.some(message => message.seq === sent.seq));
    f.ack(replay);
    const reply = f.hive.messages.postMessage(f.reader.agent, { channel: item.channelId, body: "Received." });
    assert.equal(reply.channelId, channel.id);
  }
});

test("compact digests retain distinct channel IDs when abbreviated labels coincide", async t => {
  const f = fixture(t);
  const worker = f.hive.identity.join({ role: "worker", seniority: "mid" });
  const prefix = "a".repeat(200);
  const channels = [prefix, `${prefix}-one`, `${prefix}-two`].map((name, index) => {
    const ch = f.hive.channels.createChannel(f.writer.agent, { name: `legacy-digest-${index}`, type: "private", memberNames: [f.reader.agent.name, worker.agent.name] });
    updateRows(f.hive, "channels", { name }, { id: ch.id });
    return f.hive.channels.getChannel(ch.id);
  });
  markInboxRead(f.hive, f.reader.agent.id);
  const expected = new Map<string, number[]>();
  for (const channel of channels) {
    const root = f.hive.messages.postMessage(worker.agent, { channel: channel.id, body: "Report 0", eventType: "progress" });
    const reply = f.hive.messages.postMessage(worker.agent, { channel: channel.id, threadId: root.id, body: "Report 1", eventType: "progress" });
    expected.set(channel.id, [root.seq, reply.seq]);
  }
  const compact = await f.wait(); bounded(compact);
  assert.equal(compact.mail!.length, channels.length);
  for (const [index, item] of compact.mail!.entries()) {
    assert.equal(item.channelId, channels[index].id);
    assert.equal(item.count, 2);
    assert.equal(item.excerpt, "Report 1");
    assert.equal(item.body, undefined);
    assert.equal(item.ch, `#${prefix}${index === 0 ? "" : "…"}`);
    const history = f.hive.messageQueries.listMessages(f.reader.agent, item.channelId, { threadId: item.rootId }).messages;
    assert.ok(expected.get(item.channelId)!.every(seq => history.some(message => message.seq === seq)));
  }
  const raw = await f.wait(false); bounded(raw);
  assert.equal(raw.delivery!.id, compact.delivery!.id);
  assert.deepEqual(new Set(raw.messages.map(message => message.channelId)), new Set(expected.keys()));
  f.ack(raw);
});

test("NUL-containing text survives raw delivery, compact replay and ACK unchanged", async t => {
  const f = fixture(t);
  const bodies = ["before\0important instruction", "\0leading", "trailing\0", "\0",
    "界\0😀".repeat(1000)];
  for (const body of bodies) {
    const sent = f.hive.messages.postMessage(f.writer.agent, { channel: f.dm.id, body });
    const raw = await f.wait(false); bounded(raw);
    assert.equal(raw.messages[0].body, body);
    assert.equal(raw.messages[0].recovery, undefined);
    const compact = await f.wait(); bounded(compact);
    assert.equal(compact.delivery!.id, raw.delivery!.id);
    assert.equal(compact.mail![0].body, body);
    assert.equal(compact.mail![0].recovery, undefined);
    assert.equal(f.hive.messageQueries.getVisibleMessage(f.reader.agent, sent.seq).body, body);
    f.ack(compact);
  }
  assert.equal((await f.wait()).idle, true);
});

test("byte-bounded control reads preserve NUL and recover Unicode safely at either clipping boundary", async t => {
  const f = fixture(t);
  const originals = ["prefix\0" + "x".repeat(BODY_MAX * 4),
    "\0x" + "界".repeat(BODY_MAX * 2), // byte ceiling falls inside a UTF-8 code point
    "x".repeat(BODY_MAX - 1) + "😀tail"]; // character ceiling falls inside a surrogate pair
  for (const original of originals) {
    const seq = f.bulk(1, original, f.dm.id, "control")[0];
    const result = await f.wait(); bounded(result);
    const item = result.control[0];
    const expected = original.slice(0, BODY_MAX).replace(/[\uD800-\uDBFF]$/, "");
    assert.equal(item.body, expected);
    assert.ok(item.recovery);
    assert.equal(f.hive.messageQueries.getVisibleMessage(f.reader.agent, seq).body, original);
    f.ack(result);
  }
});

test("initial scan and timeout scan share one budget and report their actual combined work", async t => {
  const f = fixture(t);
  const general = f.hive.channels.getChannel("general", f.reader.agent.projectId);
  f.bulk(123, "initial public noise", general.id);
  const observed = observeScans(f.hive); t.after(observed.restore);
  const pending = f.hive.delivery.wait(f.reader.agent, 10, undefined, { sessionId: f.sessionId, compact: true });
  f.bulk(WAIT_SCAN_MAX, "new public noise", general.id);
  const target = f.bulk(1, "mail beyond the request budget");
  const page = await pending; bounded(page);
  assert.deepEqual(observed.rows, [123, WAIT_SCAN_MAX - 123]);
  assert.equal(page.page!.scannedRows, observed.rows.reduce((a, b) => a + b, 0));
  assert.equal(page.idle, true);
  assert.equal(page.page!.continuation, true);
  assert.equal(page.page!.remaining.exact, false);
  observed.restore();
  const next = await f.wait(); bounded(next);
  assert.deepEqual(next.delivery!.messageSeqs, target);
  f.ack(next);
});

test("a fully spent initial scan returns without reserving another scan after sleep", async t => {
  const f = fixture(t);
  const general = f.hive.channels.getChannel("general", f.reader.agent.projectId);
  f.bulk(WAIT_SCAN_MAX, "initial public noise", general.id);
  const observed = observeScans(f.hive); t.after(observed.restore);
  const pending = f.hive.delivery.wait(f.reader.agent, 10, undefined, { sessionId: f.sessionId, compact: true });
  const target = f.bulk(1, "mail for the next request");
  const page = await pending; bounded(page);
  assert.deepEqual(observed.rows, [WAIT_SCAN_MAX]);
  assert.equal(page.page!.scannedRows, WAIT_SCAN_MAX);
  assert.equal(page.idle, true);
  observed.restore();
  const next = await f.wait(); bounded(next);
  assert.deepEqual(next.delivery!.messageSeqs, target);
  f.ack(next);
});

test("a receipt offered during sleep is retained if it cannot fit the residual scan budget", async t => {
  const f = fixture(t);
  const general = f.hive.channels.getChannel("general", f.reader.agent.projectId);
  f.bulk(WAIT_SCAN_MAX - 1, "initial noise", general.id);
  const observed = observeScans(f.hive); t.after(observed.restore);
  const waiting = f.hive.delivery.wait(f.reader.agent, 10, undefined, { sessionId: f.sessionId, compact: true });
  const seqs = f.bulk(2, "concurrently offered mail");
  const receipt = f.hive.inbox.offer(f.reader.agent.id, f.sessionId, seqs, seqs.at(-1)!);
  const page = await waiting; bounded(page);
  assert.equal(page.idle, true);
  assert.equal(page.page!.continuation, true);
  assert.deepEqual(observed.rows, [WAIT_SCAN_MAX - 1]);
  assert.equal(page.page!.scannedRows, WAIT_SCAN_MAX - 1);
  assert.equal(f.hive.inbox.pending(f.reader.agent.id)!.id, receipt.id);
  observed.restore();
  const next = await f.wait(); bounded(next);
  assert.equal(next.delivery!.id, receipt.id);
  assert.deepEqual(next.delivery!.messageSeqs, seqs);
  f.ack(next);
});

test("1103 full-size messages in one DM page without skipped mail in raw and compact formats", async t => {
  const f = fixture(t);
  const body = 'é\\\n"'.repeat(1000);
  const expected = f.bulk(1103, body);
  const received: number[] = [];
  let pages = 0;
  while (received.length < expected.length) {
    assert.ok(++pages < 1104);
    const result = await f.wait(pages % 2 === 0); bounded(result);
    assert.ok(result.delivery);
    if (pages === 1) {
      assert.equal(result.page!.remaining.exact, false);
      assert.equal(result.page!.scannedRows, WAIT_SCAN_MAX);
      const replay = await f.wait(false); bounded(replay);
      assert.equal(replay.delivery!.id, result.delivery.id);
      assert.deepEqual(replay.delivery!.messageSeqs, result.delivery.messageSeqs);
    }
    for (const item of [...result.messages, ...result.mentions, ...(result.mail ?? [])]) assert.equal(item.body, body);
    received.push(...result.delivery.messageSeqs);
    f.ack(result);
  }
  assert.deepEqual(received, expected);
  assert.ok(pages > 10, "Byte cap must apply within a single admitted conversation");
  const end = await f.wait(); bounded(end);
  assert.equal(end.idle, true);
  assert.deepEqual(end.page!.remaining, { atLeast: 0, exact: true });
});

test("reserved mentions and control cannot skip ordinary mail; sparse receipts survive restart", async t => {
  const f = fixture(t, "worker");
  const historical = agedReceipts(f);
  const normal = f.bulk(20);
  const urgent = [...f.bulk(1, "look here", f.dm.id, "chat", [f.reader.agent.id]),
    ...f.bulk(1, "clear context", f.dm.id, "control")];
  const first = await f.wait(); bounded(first, WAIT_MAIL_CAP);
  assert.equal(first.delivery!.messageSeqs.length, WAIT_MAIL_CAP);
  assert.ok(first.delivery!.messageSeqs.includes(normal[0]));
  for (const seq of urgent) assert.ok(first.delivery!.messageSeqs.includes(seq));
  const replay = await f.wait(false); bounded(replay, WAIT_MAIL_CAP);
  assert.deepEqual(replay.delivery!.messageSeqs, first.delivery!.messageSeqs);
  const cursor = () => inboxCursor(f.hive, f.reader.agent.id);
  const before = cursor();
  const allowCounter = failWrites(f.hive, "inbox_receipt_totals", { on: "update", message: "injected sparse counter failure" });
  assert.throws(() => f.ack(first), /injected sparse counter failure/);
  assert.equal(cursor(), before);
  assert.equal(f.hive.inbox.pending(f.reader.agent.id)!.id, first.delivery!.id);
  assert.equal(countRows(f.hive, "inbox_early_receipts"), 0);
  assert.equal(f.hive.inbox.status(f.reader.agent.id).acknowledgedMessages, historical);
  allowCounter();
  f.ack(first);
  assert.equal(f.ack(first).duplicate, true);
  assert.equal(f.hive.inbox.status(f.reader.agent.id).acknowledgedMessages, historical + WAIT_MAIL_CAP);
  assert.equal(countRows(f.hive, "inbox_early_receipts"), 2);
  f.hive.db.close();
  const restarted = new Hive(f.file); t.after(() => restarted.db.close());
  restarted.db.function("json_array_length", () => { throw new Error("unexpected restart aggregation"); });
  assert.equal(restarted.inbox.status(f.reader.agent.id).acknowledgedMessages, historical + WAIT_MAIL_CAP);
  const sessionId = restarted.delivery.openInboxSession(f.reader.agent, crypto.randomUUID());
  const seen = [...first.delivery!.messageSeqs];
  while (seen.length < normal.length + urgent.length) {
    const next = await restarted.delivery.wait(f.reader.agent, 1, undefined, { sessionId, compact: true });
    bounded(next, WAIT_MAIL_CAP); assert.ok(next.delivery);
    seen.push(...next.delivery.messageSeqs);
    restarted.delivery.acknowledgeInbox(f.reader.agent, sessionId, next.delivery.id);
  }
  assert.deepEqual(seen.sort((a, b) => a - b), [...normal, ...urgent]);
  assert.equal(countRows(restarted, "inbox_early_receipts"), 0);
  assert.equal(restarted.delivery.inboxStatuses()[f.reader.agent.id].acknowledgedMessages, historical + normal.length + urgent.length);
});

test("public noise uses bounded empty continuations; the MCP loop only returns actual mail", async t => {
  const f = fixture(t);
  const general = f.hive.channels.getChannel("general", f.reader.agent.projectId);
  f.bulk(1200, "public chatter", general.id);
  const target = f.bulk(1, "addressed after noise");
  assert.deepEqual(f.hive.delivery.inboxStatuses()[f.reader.agent.id].queued, { atLeast: 0, exact: false });
  const started = Date.now(); let calls = 0;
  const result = await waitUntilMail(async () => {
    calls++;
    const page = await f.hive.delivery.wait(f.reader.agent, 60_000, undefined, { sessionId: f.sessionId, compact: true });
    bounded(page);
    if (page.idle) {
      assert.equal(page.page!.continuation, true);
      assert.equal(page.page!.remaining.exact, false);
      assert.equal(page.delivery, undefined);
    }
    return page;
  });
  assert.equal(calls, 5);
  assert.ok(Date.now() - started < 5000, "No long-poll sleep between progress pages");
  assert.deepEqual(result.delivery!.messageSeqs, target);
  f.ack(result);
  assert.deepEqual(f.hive.delivery.inboxStatuses()[f.reader.agent.id].queued, { atLeast: 0, exact: true });
});

test("the queue estimate reads only the reader's channels: others' chatter never fills its window", t => {
  const f = fixture(t);
  const queued = () => f.hive.delivery.inboxStatuses()[f.reader.agent.id].queued;
  const statements: string[] = [];
  const prepare = f.hive.db.prepare;
  f.hive.db.prepare = function (sql: string) { statements.push(sql); return prepare.call(this, sql); };
  t.after(() => { f.hive.db.prepare = prepare; });
  // More than a window of chatter in a channel the reader is not in, then mail for it.
  const elsewhere = f.hive.channels.createChannel(f.writer.agent, { name: "elsewhere", type: "private", memberNames: [] });
  f.bulk(WAIT_SCAN_MAX + 44, "not the reader's", elsewhere.id);
  f.bulk(3, "addressed after others' chatter");
  assert.deepEqual(queued(), { atLeast: 3, exact: true }, "counted to the end: no row of its channels is left");
  assert.equal(f.hive.delivery.queuedCount(f.reader.agent.id), 3);
  // A window of the reader's own channel's chatter (a public channel stays quiet) still bounds the first window.
  const quiet = f.hive.channels.createChannel(f.writer.agent, { name: "quiet", type: "public", memberNames: [f.reader.agent.name] });
  f.bulk(WAIT_SCAN_MAX, "public chatter", quiet.id);
  f.bulk(2, "addressed after the reader's own chatter");
  assert.deepEqual(queued(), { atLeast: 3, exact: false });
  assert.equal(f.hive.delivery.queuedCount(f.reader.agent.id), 5, "the activity's count reads past the first window");
  // The estimate finds the reader's channels' messages through an index, never by reading every message.
  const source = statements.find(sql => sql.includes("channel_id IN (SELECT channel_id FROM channel_members WHERE agent_id = ?)"))!;
  const plan = queryPlan(f.hive, source, [0, f.reader.agent.id, WAIT_SCAN_MAX,
    f.reader.agent.projectId ?? "", f.reader.agent.role, ...Array(4).fill(f.reader.agent.id)]);
  assert.match(plan, /SEARCH messages USING COVERING INDEX idx_messages_unread_cover \(channel_id=\? AND seq>\?\)/);
  assert.match(plan, /SEARCH messages USING INTEGER PRIMARY KEY \(rowid=\?\)/);
  assert.doesNotMatch(plan, /SCAN messages/);
});

test("#540: the estimates of many agents read together are each agent's own estimate, in a few statements", async t => {
  const f = fixture(t);
  const { hive } = f, writer = f.writer.agent;
  const project = writer.project!;
  const brain = hive.identity.join({ role: "brain", project }).agent;
  const [pending, mentioned, some, more, many, blind, idle] = Array.from({ length: 7 },
    () => hive.identity.join({ role: "worker", seniority: "mid", project }).agent);
  markInboxRead(hive);
  const dm = (agent: { name: string }) => hive.channels.openDm(writer, agent.name).id;
  const bulk = (channelId: string, count: number, mentions: string[] = []) =>
    seedMessages(hive, Array.from({ length: count }, () => ({ channelId, authorId: writer.id, body: "mail", mentions })));
  // A delivery under way is left out of the count; the agent's own message is mail for the other side only.
  bulk(dm(pending), 4);
  const offered = await hive.delivery.wait(pending, 1, undefined, { sessionId: hive.delivery.openInboxSession(pending, crypto.randomUUID()) });
  assert.equal(offered.delivery?.messageSeqs.length, 4);
  bulk(dm(pending), 2);
  seedMessages(hive, [{ channelId: dm(pending), authorId: pending.id, body: "mine" }]);
  // Public chatter is no mail; a mention in it is.
  const lobby = hive.channels.createChannel(writer, { name: "lobby", type: "public", memberNames: [mentioned.name, blind.name] }).id;
  bulk(lobby, 30);
  bulk(lobby, 2, [mentioned.id]);
  // Under a window each, more than one statement's headers together.
  bulk(dm(some), 150);
  bulk(dm(more), 200);
  // More than a window: read on its own, cut at maxRows short of the newest message.
  bulk(dm(many), WAIT_SCAN_MAX + 100);
  // #brains is mail for a brain, not for a worker that is in it anyway.
  const [brains] = seedChannels(hive, [{ name: "brains-room", projectId: writer.projectId!, createdBy: writer.id, type: "brains",
    members: [writer.id, brain.id, blind.id] }]);
  bulk(brains!, 5);
  const agents = [writer, brain, pending, mentioned, some, more, many, blind, idle].map(agent => hive.identity.getAgent(agent.id));
  const reader = new InboxReader(hive.db, hive.inbox, hive.notifications, 0);
  const each = (agent: typeof many, maxRows: number) => reader.estimate(agent, maxRows).atLeast;
  const expected = (maxRows: number): [string, QueueEstimate][] => [[pending.id, { atLeast: 2, exact: true }],
    [mentioned.id, { atLeast: 2, exact: true }], [some.id, { atLeast: 150, exact: true }], [more.id, { atLeast: 200, exact: true }],
    [many.id, maxRows === ADDRESSED_SCAN_MAX ? { atLeast: WAIT_SCAN_MAX + 100, exact: true } : { atLeast: each(many, maxRows), exact: false }],
    [blind.id, { atLeast: 0, exact: true }], [brain.id, { atLeast: 5, exact: true }], [idle.id, { atLeast: 0, exact: true }]];
  for (const maxRows of [WAIT_SCAN_MAX, WAIT_SCAN_MAX + 50, ADDRESSED_SCAN_MAX]) {
    const alone = new Map(agents.map(agent => [agent.id, reader.estimate(agent, maxRows)]));
    let together = new Map<string, QueueEstimate>();
    const executed = executedStatements(hive, () => { together = reader.estimates(agents, maxRows); });
    assert.deepEqual(together, alone, `the same estimates (maxRows ${maxRows})`);
    for (const [id, estimate] of expected(maxRows)) assert.deepEqual(together.get(id), estimate, `maxRows ${maxRows}`);
    // One inbox read; the writer's and `many`'s headers on their own; the six others' together, in statements of at most
    // maxRows headers (150 and 200 never share one of 256 or 306, but all fit in one of 8192); the newest seq once, for
    // the reads cut at maxRows.
    const kinds = executed.map(sql => sql.includes("WITH actors") ? "together" : sql.includes("WITH scanned") ? "alone"
      : sql.includes("MAX(seq)") ? "newest" : "inboxes");
    assert.deepEqual(kinds.filter(kind => kind !== "alone" && kind !== "together"), maxRows === ADDRESSED_SCAN_MAX ? ["inboxes"] : ["inboxes", "newest"]);
    assert.equal(kinds.filter(kind => kind === "alone").length, 2);
    const batches = kinds.filter(kind => kind === "together").length;
    assert.ok(maxRows === ADDRESSED_SCAN_MAX ? batches === 1 : batches >= 2 && batches < 6, `${batches} statements`);
  }
  assert.deepEqual(reader.estimates([], ADDRESSED_SCAN_MAX), new Map());
});

test("#540: estimates read together stop where a window and maxRows end, and leave early receipts out, by counts of their own", async t => {
  const f = fixture(t, "worker");
  const { hive } = f, writer = f.writer.agent;
  // Early receipts: the urgent tail of the reader's first delivery, acknowledged before the mail ahead of it.
  const normal = f.bulk(20);
  f.bulk(1, "look here", f.dm.id, "chat", [f.reader.agent.id]);
  f.bulk(1, "clear context", f.dm.id, "control");
  const first = await f.wait();
  assert.equal(first.delivery!.messageSeqs.length, WAIT_MAIL_CAP);
  f.ack(first);
  assert.equal(countRows(hive, "inbox_early_receipts"), 2);
  const [under, full, over, flood, newest] = Array.from({ length: 5 },
    () => hive.identity.join({ role: "worker", seniority: "mid", project: writer.project! }).agent);
  for (const agent of [under, full, over, flood, newest]) markInboxRead(hive, agent!.id);
  const backlog = (agent: { name: string }, count: number) => seedMessageBacklog(hive,
    { channelId: hive.channels.openDm(writer, agent.name).id, authorId: writer.id, count, idPrefix: `${agent.name}-` });
  backlog(under!, WAIT_SCAN_MAX - 1);
  backlog(full!, WAIT_SCAN_MAX);
  backlog(over!, WAIT_SCAN_MAX + 1);
  backlog(flood!, ADDRESSED_SCAN_MAX + 1);
  // Last: the newest message of the hive ends this one's window.
  backlog(newest!, WAIT_SCAN_MAX);
  const agents = [f.reader.agent, under!, full!, over!, flood!, newest!].map(agent => hive.identity.getAgent(agent.id));
  const reader = new InboxReader(hive.db, hive.inbox, hive.notifications, 0);
  const remaining = normal.length - (WAIT_MAIL_CAP - 2);
  assert.deepEqual(reader.estimates(agents, WAIT_SCAN_MAX), new Map([
    [f.reader.agent.id, { atLeast: remaining, exact: true }],
    [under!.id, { atLeast: WAIT_SCAN_MAX - 1, exact: true }],
    // A full window that ends short of the newest message only bounds the count, whatever lies beyond it.
    [full!.id, { atLeast: WAIT_SCAN_MAX, exact: false }],
    [over!.id, { atLeast: WAIT_SCAN_MAX, exact: false }],
    [flood!.id, { atLeast: WAIT_SCAN_MAX, exact: false }],
    [newest!.id, { atLeast: WAIT_SCAN_MAX, exact: true }],
  ]));
  assert.deepEqual(reader.estimates(agents, ADDRESSED_SCAN_MAX), new Map([
    [f.reader.agent.id, { atLeast: remaining, exact: true }],
    [under!.id, { atLeast: WAIT_SCAN_MAX - 1, exact: true }],
    [full!.id, { atLeast: WAIT_SCAN_MAX, exact: true }],
    [over!.id, { atLeast: WAIT_SCAN_MAX + 1, exact: true }],
    [flood!.id, { atLeast: ADDRESSED_SCAN_MAX, exact: false }],
    [newest!.id, { atLeast: WAIT_SCAN_MAX, exact: true }],
  ]));
});

test("queue lower bound excludes pending and early-confirmed messages", async t => {
  const f = fixture(t, "worker");
  f.bulk(300);
  const first = await f.wait(); bounded(first, WAIT_MAIL_CAP);
  assert.deepEqual(first.page!.remaining, { atLeast: WAIT_SCAN_MAX - WAIT_MAIL_CAP, exact: false });
  assert.deepEqual(f.hive.delivery.inboxStatuses()[f.reader.agent.id].queued, first.page!.remaining);
  f.ack(first);
  assert.deepEqual(f.hive.delivery.inboxStatuses()[f.reader.agent.id].queued, { atLeast: WAIT_SCAN_MAX, exact: false });
});

test("legacy oversize pending batch is atomically split; its old ACK cannot discard the tail", async t => {
  const f = fixture(t);
  const historical = agedReceipts(f);
  const all = f.bulk(100, "界".repeat(BODY_MAX));
  const old = f.hive.inbox.offer(f.reader.agent.id, f.sessionId, all, all.at(-1)!);
  // Recreate the exact v3 schema/index, then exercise startup migration.
  // schema-level assertion
  f.hive.db.exec(`DROP TABLE inbox_receipt_totals;
    DROP INDEX inbox_one_pending;
    ALTER TABLE inbox_deliveries DROP COLUMN superseded_by;
    CREATE UNIQUE INDEX inbox_one_pending ON inbox_deliveries(agent_id) WHERE acknowledged_at IS NULL;`);
  markLegacyStorage(f.hive);
  f.hive.db.close();
  const upgraded = new Hive(f.file); t.after(() => upgraded.db.close());
  upgraded.db.function("json_array_length", () => { throw new Error("unexpected split aggregation"); });
  assert.equal(upgraded.inbox.status(f.reader.agent.id).acknowledgedMessages, historical);
  const seen: number[] = [];
  while (seen.length < all.length) {
    const result = await upgraded.delivery.wait(f.reader.agent, 1, undefined, { sessionId: f.sessionId }); bounded(result);
    assert.ok(result.delivery); assert.notEqual(result.delivery.id, old.id);
    assert.throws(() => upgraded.delivery.acknowledgeInbox(f.reader.agent, f.sessionId, old.id), /Delivery was split/);
    assert.equal(upgraded.inbox.status(f.reader.agent.id).acknowledgedMessages, historical + seen.length);
    seen.push(...result.delivery.messageSeqs);
    upgraded.delivery.acknowledgeInbox(f.reader.agent, f.sessionId, result.delivery.id);
    assert.equal(upgraded.delivery.acknowledgeInbox(f.reader.agent, f.sessionId, result.delivery.id).duplicate, true);
  }
  assert.deepEqual(seen, all);
  assert.equal(upgraded.inbox.status(f.reader.agent.id).acknowledgedMessages, historical + all.length);
});

test("control bodies, UTF-8 and JSON escapes obey byte caps; truncated originals remain recoverable", async t => {
  const f = fixture(t);
  const original = "\\\u0001界".repeat(BODY_MAX);
  const seq = f.bulk(1, original, f.dm.id, "control")[0];
  const result = await f.wait(); bounded(result);
  const control = result.control[0];
  assert.equal(control.seq, seq);
  assert.ok(control.body.length <= BODY_MAX);
  assert.equal(control.recovery!.channel, f.dm.id);
  assert.equal(control.recovery!.since, seq - 1);
  f.bulk(3, "later unrelated mail");
  const history = f.hive.messageQueries.listMessages(f.reader.agent, control.recovery!.channel,
    { threadId: control.recovery!.threadId, afterSeq: control.recovery!.since, limit: control.recovery!.limit });
  assert.equal(history.messages[0].body, original);
  f.ack(result);
});

test("oversize single-message metadata returns an explicit history stub, not a stuck queue", async t => {
  const f = fixture(t, "worker");
  const contract = { objective: "Check", scope: [], nonGoals: [], acceptanceCriteria: ["Known value"], evidenceSeqs: [] };
  const { task } = f.hive.tasks.assign(f.writer.agent, { requestId: "oversize", worker: f.reader.agent.name, contract });
  // An envelope another/older writer left beyond the read bound: wait never materializes it.
  updateRows(f.hive, "task_events", { envelope: JSON.stringify({ note: "x".repeat(100_000) }) }, { task_id: task.id });
  const result = await f.wait(); bounded(result);
  const stub = result.mail!.find(item => item.recovery)!;
  assert.match(stub.body!, /exceeds the wait budget/);
  f.ack(result);
  assert.equal((await f.wait()).idle, true);
});

test("many channel memberships do not create a SQL-variable list and all classes obey the conversation cap", async t => {
  const f = fixture(t);
  const channels = seedChannels(f.hive, Array.from({ length: 1100 }, (_, i) => ({
    name: `fixture-${i}`, createdBy: f.writer.agent.id, projectId: f.reader.agent.projectId!, members: [f.reader.agent.id] })));
  const expected = channels.slice(0, 12).flatMap(id => f.bulk(1, "urgent", id, "chat", [f.reader.agent.id]));
  const first = await f.wait(false); bounded(first);
  assert.equal(first.delivery!.messageSeqs.length, WAIT_MAIL_CAP);
  assert.equal(new Set([...first.messages, ...first.mentions].map(m => m.channelId)).size, WAIT_MAIL_CAP);
  f.ack(first);
  const rest = await f.wait(false); bounded(rest); f.ack(rest);
  assert.deepEqual([...first.delivery!.messageSeqs, ...rest.delivery!.messageSeqs], expected);
});

test("a flood made entirely of mentions/control still paginates by bytes", async t => {
  const f = fixture(t);
  const body = "\u0001".repeat(BODY_MAX);
  const expected = [...f.bulk(20, body, f.dm.id, "control"),
    ...f.bulk(20, body, f.dm.id, "chat", [f.reader.agent.id])];
  const received: number[] = [];
  while (received.length < expected.length) {
    const page = await f.wait(); bounded(page);
    assert.ok(page.delivery);
    assert.ok(page.delivery.messageSeqs.length < expected.length);
    received.push(...page.delivery.messageSeqs);
    f.ack(page);
  }
  assert.deepEqual(received, expected);
});

test("thread reply fallback recovers the exact original, even with newer replies", async t => {
  const f = fixture(t);
  const root = f.hive.messages.postMessage(f.writer.agent, { channel: f.dm.id, body: "root" });
  const reply = f.hive.messages.postMessage(f.writer.agent, { channel: f.dm.id, threadId: root.id, body: "reply" });
  const original = "😀".repeat(BODY_MAX);
  updateRows(f.hive, "messages", { body: original, kind: "control" }, { seq: reply.seq });
  f.hive.messages.postMessage(f.writer.agent, { channel: f.dm.id, threadId: root.id, body: "later reply" });
  const page = await f.wait(); bounded(page);
  const item = page.control.find(m => m.seq === reply.seq)!;
  const recovery = item.recovery!; assert.ok(recovery);
  const recovered = f.hive.messageQueries.listMessages(f.reader.agent, recovery.channel,
    { threadId: recovery.threadId, afterSeq: recovery.since, limit: recovery.limit });
  assert.equal(recovered.messages[0].seq, reply.seq);
  assert.equal(recovered.messages[0].body, original);
});
