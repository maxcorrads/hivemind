import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, Thread } from "../src/shared/types.ts";
import type { ChannelPayload } from "./api.ts";
import { LIVE_MESSAGE_WINDOW } from "../src/shared/realtime.ts";
import { holdLivePane } from "./pane-window.ts";
import { beginChannelJournal, recordChannelMessage, recordChannelThread, applyChannelMessage, reconcileChannelSnapshot } from "./channel-state.ts";

const message = (seq: number, threadId: string | null = null): Message => ({
  id: `m${seq}`, seq, channelId: "c", threadId, authorId: "a", authorName: "Agent", authorRole: "brain",
  body: `Message ${seq}`, kind: "chat", control: null, mentions: [], createdAt: seq,
});
const pane = (messages = [message(1)], snapshotSeq = 1): ChannelPayload => ({
  channel: { id: "c" } as ChannelPayload["channel"], messages, threadId: null,
  threads: [], replyCounts: {}, snapshotSeq, hasOlder: false, hasNewer: false, cursors: { before: 1, after: snapshotSeq },
});
const thread = (id: string, status: Thread["status"] = "blocked"): Thread => ({ id, channelId: "c", status });

test("the New messages divider stays where it was when the channel opened, across refreshes of that channel", () => {
  const opened = reconcileChannelSnapshot(null, { ...pane([message(1), message(2)], 2), firstUnreadSeq: 2 }, beginChannelJournal("c"))!;
  assert.equal(opened.firstUnreadSeq, 2);
  // Receipts made the refreshed page read; the divider must not vanish under the Human's eyes.
  const refreshed = reconcileChannelSnapshot(opened, { ...pane([message(1), message(2)], 2), firstUnreadSeq: null }, beginChannelJournal("c"))!;
  assert.equal(refreshed.firstUnreadSeq, 2);
  const other = { ...pane([message(1)], 1), channel: { id: "d" } as ChannelPayload["channel"], firstUnreadSeq: 1 };
  assert.equal(reconcileChannelSnapshot(opened, other, beginChannelJournal("d"))!.firstUnreadSeq, 1);
});

test("settled task roots stay muted across older pages and leave with their roots (#461)", () => {
  const opened = reconcileChannelSnapshot(null, { ...pane([message(5), message(6)], 6), settledThreadIds: ["m5"] }, beginChannelJournal("c"))!;
  assert.deepEqual(opened.settledThreadIds, ["m5"]);
  const older = reconcileChannelSnapshot(opened, { ...pane([message(3), message(4)], 6), settledThreadIds: ["m3"] },
    beginChannelJournal("c"), true)!;
  assert.deepEqual(older.settledThreadIds, ["m5", "m3"]);
  const fresh = reconcileChannelSnapshot(older, { ...pane([message(6), message(7)], 7), settledThreadIds: ["m6"] }, beginChannelJournal("c"))!;
  assert.deepEqual(fresh.settledThreadIds, ["m6"], "a live refresh takes the server's page as it is");
  assert.equal("settledThreadIds" in reconcileChannelSnapshot(null, pane(), beginChannelJournal("c"))!, false,
    "an older server's page stays as it was");
});

test('an unread jump retains its target before trimming a full live arrival window', () => {
  const journal = beginChannelJournal('c');
  for (let seq = 2; seq <= LIVE_MESSAGE_WINDOW + 1; seq++) recordChannelMessage(journal, message(seq));
  const next = reconcileChannelSnapshot(null, pane([message(1)]), journal, false, true, 1)!;
  assert.deepEqual(next.messages.map(m => m.seq), [1]);
  assert.equal(next.historyThrough, 1); assert.equal(next.deferredLive, true);
});

test('only automatic held-page refreshes preserve the committed unread target identity', () => {
  const target = { channelId: 'c', threadId: null, seq: 2 };
  const current = { ...holdLivePane(pane([message(1), message(2)], 2)), unreadTarget: target };
  const refreshed = reconcileChannelSnapshot(current, pane([message(3)], 3), beginChannelJournal('c'))!;
  assert.equal(refreshed.unreadTarget, target);
  assert.deepEqual(refreshed.messages.map(m => m.seq), [1, 2]);
  assert.equal(reconcileChannelSnapshot(refreshed, pane([message(4)], 4), beginChannelJournal('c'))!.unreadTarget, target);
  assert.equal(reconcileChannelSnapshot(refreshed, pane([message(0)]), beginChannelJournal('c'), true)!.unreadTarget, undefined);
  const live = reconcileChannelSnapshot(refreshed, pane([message(3)], 3), beginChannelJournal('c'), false, true)!;
  assert.equal(live.unreadTarget, undefined);
  assert.deepEqual(live.messages.map(m => m.seq), [3]);
  assert.equal(reconcileChannelSnapshot(live, pane([message(4)], 4), beginChannelJournal('c'))!.unreadTarget, undefined);
});

test("late channel snapshots preserve pending roots, reactions, status and exactly counted replies", () => {
  const snapshot = { ...pane([message(1)], 2), replyCounts: { m1: 1 }, threads: [thread("m1", "open")] };
  const journal = beginChannelJournal("c");
  const reaction = { ...message(1), body: "newer reaction payload" };
  recordChannelMessage(journal, message(3));
  recordChannelMessage(journal, message(4, "m1"));
  recordChannelMessage(journal, message(4, "m1"));
  recordChannelMessage(journal, reaction, false);
  recordChannelThread(journal, thread("m1"));
  // Late HTTP send acknowledgement must not overwrite a received reaction.
  recordChannelMessage(journal, message(1));
  const next = reconcileChannelSnapshot(null, snapshot, journal)!;
  assert.deepEqual(next.messages, [reaction, message(3)]);
  assert.equal(next.threads[0]?.status, "blocked");
  assert.equal(next.replyCounts.m1, 2);
  assert.equal(applyChannelMessage(next, message(4, "m1")), next);
  assert.equal(applyChannelMessage(next, message(2, "m1")), next);
  const after = applyChannelMessage(next, message(5, "m1"))!;
  assert.equal(after.replyCounts.m1, 3);
  assert.equal(applyChannelMessage(after, message(5, "m1")), after);
});

test("a server fence includes replies absent from the root page and prevents snapshot double counting", () => {
  const snapshot = { ...pane([message(1)], 99), replyCounts: { m1: 7 } };
  const journal = beginChannelJournal("c");
  recordChannelMessage(journal, message(90, "m1"));
  const next = reconcileChannelSnapshot(null, snapshot, journal)!;
  assert.equal(next.replyCounts.m1, 7);
  assert.equal(applyChannelMessage(next, message(95, "m1")), next);
  assert.equal(applyChannelMessage(next, message(100, "m1"))!.replyCounts.m1, 8);
});

test("message delivery is idempotent, reactions cannot resurrect old roots and unrelated panes stay unchanged", () => {
  const original = pane();
  assert.equal(applyChannelMessage(null, message(2)), null);
  assert.equal(applyChannelMessage(original, { ...message(2), channelId: "other" }), original);
  const threadPane = { ...original, threadId: "m1" };
  assert.equal(applyChannelMessage(threadPane, message(2)), threadPane);
  assert.equal(applyChannelMessage(original, message(2, "absent")), original);
  assert.equal(applyChannelMessage(original, message(2, "m1"), false), original);
  assert.equal(applyChannelMessage(original, message(2), false), original);
  const reaction = { ...message(1), body: "updated" };
  const updated = applyChannelMessage(original, reaction, false)!;
  assert.equal(updated.messages[0], reaction);
  assert.equal(applyChannelMessage(updated, message(1)), updated);
  assert.deepEqual(applyChannelMessage(updated, message(3))!.messages, [reaction, message(3)]);
});

test("held history preserves the seq 40 anchor and backwards cursor while deferring new live rows", () => {
  const original = holdLivePane(pane(Array.from({ length: 600 }, (_, i) => message(i + 1)), 600));
  const anchor = original.messages[39];
  const journal = beginChannelJournal("c");
  recordChannelMessage(journal, message(602));
  const next = reconcileChannelSnapshot(original, { ...pane([message(601)], 601), hasOlder: true }, journal)!;
  assert.equal(next.messages.length, 600);
  assert.equal(next.messages[39], anchor);
  assert.equal(next.historyThrough, 600);
  assert.equal(next.deferredLive, true);
  assert.deepEqual(next.cursors, original.cursors);
  const older = reconcileChannelSnapshot(next, { ...pane([message(0)], 602), cursors: { before: 0 }, hasOlder: false }, beginChannelJournal("c"), true)!;
  assert.equal(older.messages.length, 601);
  assert.equal(older.messages[40], anchor);
  assert.equal(older.cursors?.before, 0);
  assert.equal(older.hasOlder, false);
});

test("only events belonging to one active request are journaled, with bounded overflow rather than silent loss", () => {
  const journal = beginChannelJournal("c");
  recordChannelMessage(null, message(1)); recordChannelThread(null, thread("m1"));
  recordChannelMessage(journal, { ...message(1), channelId: "other" });
  recordChannelThread(journal, { ...thread("m1"), channelId: "other" });
  assert.equal(journal.messages.size, 0); assert.equal(journal.threads.size, 0);
  for (let i = 1; i <= 10_000; i++) {
    recordChannelMessage(journal, message(i)); recordChannelThread(journal, thread(`m${i}`));
  }
  assert.equal(journal.messages.size, LIVE_MESSAGE_WINDOW);
  assert.equal(journal.threads.size, LIVE_MESSAGE_WINDOW);
  assert.equal(journal.overflow, true);
  assert.throws(() => reconcileChannelSnapshot(pane(), pane(), journal), /live event window/);
  const next = beginChannelJournal("c");
  for (let i = 0; i < 10_000; i++) recordChannelMessage(next, message(1));
  assert.equal(next.messages.size, 1); assert.equal(next.overflow, false);
});

test("refresh prunes invisible root metadata, restores server truth and isolates mismatched snapshots", () => {
  const current = { ...pane([message(1)], 1), replyCounts: { m1: 9 } };
  const journal = beginChannelJournal("c");
  assert.equal(reconcileChannelSnapshot(current, { ...pane(), channel: { id: "other" } as ChannelPayload["channel"] }, journal), current);
  assert.equal(reconcileChannelSnapshot(current, { ...pane(), threadId: "m1" }, journal), current);
  const roots = Array.from({ length: 600 }, (_, i) => message(i + 1));
  recordChannelMessage(journal, message(601, "m600"));
  const next = reconcileChannelSnapshot(current, { ...pane(roots, 600),
    threads: [thread("m1"), thread("m600")], replyCounts: { m1: 9, m600: 2 } }, journal)!;
  assert.equal(next.messages.length, 500);
  assert.deepEqual(next.replyCounts, { m600: 3 });
  assert.deepEqual(next.replySeqs, { m600: 601 });
  assert.deepEqual(next.threads.map(t => t.id), ["m600"]);
  const legacy = { ...pane(), snapshotSeq: undefined, replyCounts: { m1: 3 } };
  recordChannelMessage(journal, message(3, "m1"));
  assert.equal(reconcileChannelSnapshot(current, legacy, journal)!.replyCounts.m1, 9);
});

test("window-scoped aggregates: an older page keeps the counts and statuses of the roots already shown", () => {
  // The server returns thread aggregates only for the roots of the page it serves (#217).
  const newest = { ...pane([message(10), message(11)], 20), replyCounts: { m10: 2 }, threads: [thread("m10", "open")] };
  const current = reconcileChannelSnapshot(null, newest, beginChannelJournal("c"))!;
  const live = applyChannelMessage(current, message(21, "m10"))!;
  assert.equal(live.replyCounts.m10, 3);
  const olderPage = { ...pane([message(5)], 20), replyCounts: { m5: 1 }, threads: [thread("m5", "blocked")], cursors: { before: 5 } };
  const journal = beginChannelJournal("c");
  // A reply seen live while the request was pending is not counted twice for a carried root.
  recordChannelMessage(journal, message(21, "m10"));
  const merged = reconcileChannelSnapshot(live, olderPage, journal, true)!;
  assert.deepEqual(merged.messages.map(m => m.id), ["m5", "m10", "m11"]);
  assert.deepEqual(merged.replyCounts, { m5: 1, m10: 3 });
  assert.deepEqual(merged.threads.map(t => [t.id, t.status]).sort(), [["m10", "open"], ["m5", "blocked"]]);
  // A plain refresh replaces the window and its aggregates with server truth.
  const refreshed = reconcileChannelSnapshot(merged, { ...pane([message(11)], 22), replyCounts: {}, threads: [] }, beginChannelJournal("c"))!;
  assert.deepEqual(refreshed.replyCounts, {});
  assert.deepEqual(refreshed.threads, []);
});
