import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "../src/shared/types.ts";
import type { ChannelPayload } from "./api.ts";
import { beginThreadLoad, receiveThreadMessage, receiveThreadSnapshot, receiveThreadUpdate } from "./thread-state.ts";

const message = (seq: number, fields: Partial<Message> = {}): Message => ({ id: `m${seq}`, seq, channelId: "channel",
  threadId: seq === 1 ? null : "m1", authorId: "atlas", authorName: "Atlas", authorRole: "brain", body: `Reply ${seq}`,
  kind: "chat", control: null, mentions: [], createdAt: seq, ...fields });
const answered = (seq: number) => message(seq, { questionSet: { askerId: "atlas", status: "answered", questions: [],
  answers: [], answeredAt: 1, answerMessageId: "a" } });
/** The newest page of a thread longer than one page: replies 101 to 180, with older ones still to load. */
const page = (): ChannelPayload => ({ channel: { id: "channel" } as ChannelPayload["channel"], threadId: "m1",
  messages: Array.from({ length: 80 }, (_, index) => message(101 + index)), hasOlder: true, cursors: { before: 101 },
  threads: [], replyCounts: {} });
const seqs = (messages: Message[] | undefined) => messages?.map(item => item.seq) ?? [];

test("an update to a message outside the loaded page leaves the page and its edge for Load earlier as they were", () => {
  const view = receiveThreadSnapshot(beginThreadLoad(null, "channel", "m1", 1), "m1", page(), 1)!;
  // A question set asked long ago is answered in another window.
  const updated = receiveThreadUpdate(view, answered(5));
  assert.equal(updated, view, "nothing changes");
  assert.equal(updated.pane!.messages[0]!.seq, 101, "Load earlier still asks for what lies before 101");
  assert.deepEqual(updated.pane!.cursors, { before: 101 });
  // The new-message path, by contrast, inserts: it is for messages that are new to the thread.
  assert.equal(receiveThreadMessage(view, answered(5)).pane!.messages[0]!.seq, 5);
});

test("an update replaces a loaded message in place", () => {
  const view = receiveThreadSnapshot(beginThreadLoad(null, "channel", "m1", 1), "m1", page(), 1)!;
  const updated = receiveThreadUpdate(view, answered(150));
  assert.deepEqual(seqs(updated.pane!.messages), seqs(view.pane!.messages));
  assert.equal(updated.pane!.messages.find(item => item.seq === 150)!.questionSet!.status, "answered");
  assert.equal(receiveThreadUpdate(view, { ...answered(150), channelId: "other" }), view, "another channel's message is ignored");
  assert.equal(receiveThreadUpdate(view, { ...answered(150), threadId: "other-root" }), view, "another thread's message is ignored");
});

test("an update during a load applies to the page it returns and adds nothing to it", () => {
  const loaded = receiveThreadSnapshot(beginThreadLoad(null, "channel", "m1", 1), "m1", page(), 1)!;
  let view = beginThreadLoad(loaded, "channel", "m1", 2, true);
  view = receiveThreadUpdate(view, answered(5));
  view = receiveThreadUpdate(view, answered(170));
  view = receiveThreadUpdate(view, { ...answered(170), body: "Fresher still" });
  assert.deepEqual(seqs(view.pendingLoad!.liveMessages), [], "updates never enter the journal of new messages");
  const done = receiveThreadSnapshot(view, "m1", page(), 2)!;
  assert.deepEqual(seqs(done.pane!.messages), seqs(page().messages));
  assert.equal(done.pane!.messages.find(item => item.seq === 170)!.body, "Fresher still");
  assert.equal(done.pane!.messages[0]!.seq, 101);
});

test("before the first page, an update reaches only messages that already arrived live", () => {
  let view = beginThreadLoad(null, "channel", "m1", 1);
  view = { ...view, pendingLoad: undefined };
  view = receiveThreadMessage(view, message(190));
  const updated = receiveThreadUpdate(view, answered(190));
  assert.equal(updated.pendingMessages[0]!.questionSet!.status, "answered");
  assert.equal(receiveThreadUpdate(view, answered(5)), view);
});
