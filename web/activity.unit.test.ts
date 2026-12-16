import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActivityItem, ActivityReason } from "../src/shared/read-state.ts";
import type { Message } from "../src/shared/types.ts";
import { filterReasons, markedByMarkAllRead, mergeActivity, receiveActivity, updateActivity } from "./activity.ts";

const item = (id: string, seq: number, fields: { reason?: ActivityReason; read?: boolean; project?: string } = {}): ActivityItem => ({
  message: { id, seq, channelId: "general", threadId: null } as Message,
  project: fields.project ?? "acme", reason: fields.reason ?? "mention", read: fields.read ?? false,
});
const ids = (items: ActivityItem[]) => items.map(entry => entry.message.id);

test("a realtime entry is added newest first only where the view shows it", () => {
  const loaded = [item("b", 5), item("a", 2)];
  const activity = { project: "acme", unreadOnly: false, reasons: [] };
  assert.deepEqual(ids(receiveActivity(loaded, activity, item("c", 9))), ["c", "b", "a"]);
  assert.deepEqual(ids(receiveActivity(loaded, activity, item("mid", 3))), ["b", "mid", "a"]);
  assert.equal(receiveActivity(loaded, activity, item("b", 5)), loaded, "a duplicate is ignored");
  assert.equal(receiveActivity(loaded, activity, item("x", 9, { project: "other" })), loaded);
  assert.equal(receiveActivity(loaded, { ...activity, unreadOnly: true }, item("x", 9, { read: true })), loaded,
    "Unread never shows a read entry");
  assert.deepEqual(ids(receiveActivity(loaded, activity, item("own", 9, { read: true, reason: "thread" }))), ["own", "b", "a"]);
  const review = { ...activity, reasons: filterReasons("review") };
  assert.equal(receiveActivity(loaded, review, item("x", 9, { reason: "direct" })), loaded);
  assert.deepEqual(ids(receiveActivity(loaded, review, item("t", 9, { reason: "task" }))), ["t", "b", "a"]);
  // A thread update (progress, chat in a thread you took part in) is listed by Activity, never by Unread (#461).
  assert.deepEqual(ids(receiveActivity(loaded, activity, item("u", 9, { reason: "update" }))), ["u", "b", "a"]);
  assert.equal(receiveActivity(loaded, { ...activity, unreadOnly: true }, item("u", 9, { reason: "update" })), loaded);
  const threads = { ...activity, reasons: filterReasons("thread") };
  assert.deepEqual(ids(receiveActivity(loaded, threads, item("u", 9, { reason: "update" }))), ["u", "b", "a"]);
});

test("Mark all read marks what the server marks: this project's For you entries outside archived channels (#461)", () => {
  const archived = new Set(["old"]);
  const marked = (fields: Parameters<typeof item>[2], channelId = "general") =>
    markedByMarkAllRead({ ...item("x", 1, fields), message: { ...item("x", 1).message, channelId } }, "acme", archived);
  assert.equal(marked({ reason: "mention" }), true);
  assert.equal(marked({ reason: "thread" }), true);
  assert.equal(marked({ reason: "update" }), false, "a thread update stays unread");
  assert.equal(marked({ reason: "mention" }, "old"), false, "an archived channel's entry keeps its state");
  assert.equal(marked({ reason: "direct", project: "other" }), false);
});

test("merging the newest page keeps older loaded pages and takes fresher read state", () => {
  const loaded = [item("c", 7), item("b", 5), item("a", 2)];
  const merged = mergeActivity(loaded, [item("d", 9), item("c", 7, { read: true })]);
  assert.deepEqual(ids(merged), ["d", "c", "b", "a"]);
  assert.equal(merged.find(entry => entry.message.id === "c")?.read, true);
  assert.deepEqual(filterReasons("all"), []);
  assert.deepEqual(filterReasons("direct"), ["direct"]);
});

test("a fresher state of a message reaches every loaded page that holds it, and adds no entry", () => {
  // Three pages loaded: the question set's entry sits on the oldest.
  const loaded = [item("c", 90), item("b", 50), item("q", 3)];
  const answered = { ...loaded[2]!.message, questionSet: { askerId: "atlas", status: "answered" as const, questions: [] } };
  const updated = updateActivity(loaded, answered);
  assert.deepEqual(ids(updated), ["c", "b", "q"]);
  assert.equal(updated[2]!.message.questionSet!.status, "answered");
  // The server marked the set read for Human with its answer; only the newest page is loaded again on a read change.
  assert.deepEqual([updated[2]!.read, updated[2]!.reason], [true, loaded[2]!.reason], "answered, the entry is read, with its reason");
  assert.equal(updated[0], loaded[0], "other entries are untouched");
  // Any other fresher state (a reaction) keeps the entry's read state.
  const reacted = updateActivity(loaded, { ...loaded[1]!.message, reactions: [] });
  assert.equal(reacted[1]!.read, loaded[1]!.read);
  assert.equal(updateActivity(loaded, { ...answered, id: "elsewhere" }), loaded, "a message no page holds adds nothing");
});
