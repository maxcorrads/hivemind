import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ReadSnapshot } from "./read-state.ts";
import { createReadCatchUp, createReadFence, createReceiptQueue, createReadRefresh, createRequestGate, readFields, type ReadScope } from "./read-client.ts";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
function scheduler() {
  const tasks = new Set<() => void>();
  return {
    tasks,
    defer: (run: () => void) => { tasks.add(run); return () => { tasks.delete(run); }; },
    flush: () => { const current = [...tasks]; tasks.clear(); for (const run of current) run(); },
  };
}
const stamp = (readRevision = 1, readSeq = 10, readInstance = "server") => ({ readInstance, readRevision, readSeq });

test("read fence rejects older receipts/snapshots and responses captured before a live reply", () => {
  const fence = createReadFence();
  const ticket = fence.ticket();
  assert.equal(fence.accept(stamp(), ticket), true);
  assert.equal(fence.accept(stamp(2), ticket), true);
  assert.equal(fence.accept(stamp(1), ticket), false);
  fence.observe(11);
  assert.equal(fence.accept(stamp(3, 10), ticket), false);
  assert.equal(fence.accept(stamp(3, 11), ticket), true);
  assert.equal(fence.matches(stamp(2, 11), ticket), false);
  assert.equal(fence.matches(stamp(4, 11), ticket), true);
});

test("reconnect/deletion reset permits a new instance but rejects even a newer old-generation response", () => {
  const fence = createReadFence();
  const first = fence.ticket();
  fence.accept(stamp(40, 100), first);
  fence.reset();
  const next = fence.ticket();
  assert.equal(fence.current(first), false);
  assert.equal(fence.current(next), true);
  assert.equal(fence.accept(stamp(90, 900), first), false);
  assert.equal(fence.accept(stamp(1, 5, "restarted"), next), true);
  assert.equal(fence.accept(stamp(90, 900, "server"), next), false);
  fence.observe(2);
  assert.equal(fence.matches(stamp(1, 4, "restarted"), next), false);
});

test("a read-state event is behind only when the server moved past the accepted read state (#461)", () => {
  const fence = createReadFence();
  assert.equal(fence.behind(stamp(1)), true, "nothing accepted yet");
  assert.equal(fence.accept(stamp(3), fence.ticket()), true);
  assert.equal(fence.behind(stamp(3)), false, "this window's own change");
  assert.equal(fence.behind(stamp(2)), false);
  assert.equal(fence.behind(stamp(4)), true, "another window read something");
  assert.equal(fence.behind(stamp(3, 10, "restarted")), true, "a restarted server");
});

test("read-state projection cannot overwrite roster, selection or messages in a global snapshot", () => {
  const snapshot = { ...stamp(), unread: { a: 2 }, mentions: [], mentionsHasMore: false, mentionCounts: { project: 1 }, agents: ["old"] };
  const fields = readFields(snapshot as ReadSnapshot);
  assert.equal("agents" in fields, false);
  assert.equal(fields.unread.a, 2);
  assert.deepEqual(Object.keys(fields).sort(), ["readInstance", "readRevision", "readSeq", "unread", "forYou", "mutedChannelIds", "mentions",
    "mentionsHasMore", "mentionCounts", "questionUnread"].sort());
  assert.deepEqual(fields.questionUnread, {}, "a read state without it says none, never keeping an older count");
});

test("request ownership guards A-to-B-to-A navigation and ignores an aborted old response", () => {
  const gate = createRequestGate();
  const a = gate.begin();
  const b = gate.begin();
  const anotherA = gate.begin();
  assert.equal(a.valid(), false);
  assert.equal(b.valid(), false);
  assert.equal(anotherA.valid(), true);
  assert.equal(a.signal.aborted, true);
  gate.cancel();
  gate.cancel();
  assert.equal(anotherA.valid(), false);
});

test("10,000 render updates coalesce into one exact receipt with no invisible sequence gaps", async (t) => {
  const clock = scheduler();
  const sent: number[][] = [];
  const queue = createReceiptQueue(async (_scope, seqs) => { sent.push(seqs); }, clock.defer, (error) => assert.fail(String(error)));
  t.after(queue.dispose);
  for (let n = 0; n < 10_000; n++) queue.update({ channelId: "A", threadId: null }, [10, 30, 10]);
  assert.equal(clock.tasks.size, 1);
  clock.flush();
  await setImmediate();
  assert.deepEqual(sent, [[10, 30]]);
  queue.update({ channelId: "A", threadId: null }, [10, 30]);
  assert.equal(clock.tasks.size, 0);
});

test("receipts are serial and capped at 200 while preserving every rendered row", async (t) => {
  const clock = scheduler();
  const calls: Array<{ scope: ReadScope; seqs: number[]; signal: AbortSignal; done: ReturnType<typeof deferred> }> = [];
  const queue = createReceiptQueue((scope, seqs, signal) => {
    const done = deferred(); calls.push({ scope, seqs, signal, done }); return done.promise;
  }, clock.defer, (error) => assert.fail(String(error)));
  t.after(queue.dispose);
  queue.update({ channelId: "A", threadId: "root" }, Array.from({ length: 405 }, (_, n) => n + 1));
  clock.flush(); await setImmediate();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.seqs.length, 200);
  for (let n = 0; n < 200; n++) queue.update({ channelId: "A", threadId: "root" }, Array.from({ length: 406 }, (_, i) => i + 1));
  assert.equal(clock.tasks.size, 0);
  for (let i = 0; i < 3; i++) {
    calls[i]!.done.resolve(); await setImmediate(); clock.flush(); await setImmediate();
  }
  assert.deepEqual(calls.map((c) => c.seqs.length), [200, 200, 6]);
  assert.equal(new Set(calls.flatMap((c) => c.seqs)).size, 406);
  assert.equal(clock.tasks.size, 0);
});

test("changing channel/thread sends what the old pane owed, lets its receipt finish and fences late completions (#479)", async (t) => {
  const clock = scheduler();
  const calls: Array<{ scope: ReadScope; seqs: number[]; signal: AbortSignal; done: ReturnType<typeof deferred> }> = [];
  const errors: unknown[] = [];
  const queue = createReceiptQueue((scope, seqs, signal) => {
    const done = deferred(); calls.push({ scope, seqs, signal, done }); return done.promise;
  }, clock.defer, (error) => errors.push(error));
  t.after(queue.dispose);
  queue.update({ channelId: "A", threadId: null }, [1]);
  const lateTimer = [...clock.tasks][0]!;
  queue.update({ channelId: "B", threadId: "thread" }, [20]);
  assert.deepEqual(calls.map(({ scope, seqs }) => [scope.channelId, seqs]), [["A", [1]]], "A's rendered row goes at once");
  lateTimer();
  assert.equal(clock.tasks.size, 1);
  clock.flush(); await setImmediate();
  assert.deepEqual(calls[1]!.scope, { channelId: "B", threadId: "thread" });
  queue.update({ channelId: "A", threadId: null }, [1]);
  assert.equal(calls[1]!.signal.aborted, false, "B's receipt in flight finishes: its rows were seen");
  assert.equal(calls.length, 2, "nothing B rendered is sent twice");
  calls[1]!.done.reject(new Error("late"));
  clock.flush(); await setImmediate();
  assert.equal(calls.length, 3);
  assert.deepEqual(errors, [], "a left pane's late failure is not this pane's error");
  calls[2]!.done.resolve(); await setImmediate();
  assert.equal(clock.tasks.size, 0);
});

test("a pane's rows go at once, live arrivals wait out the gap, and a backlog continues at once (#479)", async (t) => {
  let now = 1_000;
  const timers: Array<{ run: () => void; delay: number }> = [];
  const sent: number[][] = [];
  const queue = createReceiptQueue(async (_scope, seqs) => { sent.push(seqs); }, (run, delay) => {
    const timer = { run, delay }; timers.push(timer); return () => { timers.splice(timers.indexOf(timer), 1); };
  }, (error) => assert.fail(String(error)), { gapMs: 5_000, now: () => now });
  t.after(queue.dispose);
  const fire = async () => { timers.shift()!.run(); await setImmediate(); await setImmediate(); };
  const scope = { channelId: "A", threadId: null };
  const rows = Array.from({ length: 450 }, (_, n) => n + 1);
  queue.update(scope, rows);
  assert.deepEqual(timers.map((timer) => timer.delay), [0], "a new pane is acknowledged at once");
  await fire(); await fire(); await fire();
  assert.deepEqual(sent.map((seqs) => seqs.length), [200, 200, 50], "its backlog does not wait for the gap");
  now += 1_000;
  for (const seq of [451, 452, 453]) { rows.push(seq); queue.update(scope, rows); }
  assert.deepEqual(timers.map((timer) => timer.delay), [4_000], "three live rows wait for one receipt after the gap");
  now += 4_000; await fire();
  assert.deepEqual(sent.at(-1), [451, 452, 453]);
  now += 60_000; rows.push(454); queue.update(scope, rows);
  assert.deepEqual(timers.map((timer) => timer.delay), [0], "after a quiet spell the next row goes at once");
});

test("older rows the pane now shows (a jump) go at once, even while live rows wait out the gap (#479)", async (t) => {
  let now = 1_000;
  const timers: Array<{ run: () => void; delay: number }> = [];
  const sent: number[][] = [];
  const queue = createReceiptQueue(async (_scope, seqs) => { sent.push(seqs); }, (run, delay) => {
    const timer = { run, delay }; timers.push(timer); return () => { timers.splice(timers.indexOf(timer), 1); };
  }, (error) => assert.fail(String(error)), { gapMs: 5_000, now: () => now });
  t.after(queue.dispose);
  const fire = async () => { timers.shift()!.run(); await setImmediate(); await setImmediate(); };
  const scope = { channelId: "A", threadId: null };
  queue.update(scope, [500, 501]);
  await fire();
  now += 1_000;
  queue.update(scope, [500, 501, 502]);
  assert.deepEqual(timers.map((timer) => timer.delay), [4_000]);
  queue.update(scope, [300, 301, 502]);
  assert.deepEqual(timers.map((timer) => timer.delay), [0], "the waiting timer gives way");
  await fire();
  assert.deepEqual(sent, [[500, 501], [300, 301, 502]]);
});

test("a pane that no longer shows a row it owes (older history, a jump) sends it at once (#479)", async (t) => {
  let now = 1_000;
  const timers: Array<{ run: () => void; delay: number }> = [];
  const sent: number[][] = [];
  const queue = createReceiptQueue(async (_scope, seqs) => { sent.push(seqs); }, (run, delay) => {
    const timer = { run, delay }; timers.push(timer); return () => { timers.splice(timers.indexOf(timer), 1); };
  }, (error) => assert.fail(String(error)), { gapMs: 5_000, now: () => now });
  t.after(queue.dispose);
  const fire = async () => { timers.shift()!.run(); await setImmediate(); await setImmediate(); };
  const scope = { channelId: "A", threadId: null };
  queue.update(scope, [500, 501]);
  await fire();
  now += 1_000;
  queue.update(scope, [500, 501, 502]);
  assert.deepEqual(timers.map((timer) => timer.delay), [4_000], "the live row waits for the gap");
  queue.update(scope, [300, 301]);
  assert.deepEqual(sent, [[500, 501], [502]], "the row the replaced page showed goes at once");
  await fire();
  assert.deepEqual(sent, [[500, 501], [502], [300, 301]]);
  assert.equal(timers.length, 0);
});

test("Mark unread wins over the receipts the pane still owes or has in flight, in either order (#479)", async (t) => {
  let now = 1_000;
  const timers: Array<{ run: () => void; delay: number }> = [];
  const calls: Array<{ seqs: number[]; done: ReturnType<typeof deferred> }> = [];
  const queue = createReceiptQueue((_scope, seqs) => {
    const done = deferred(); calls.push({ seqs, done }); return done.promise;
  }, (run, delay) => {
    const timer = { run, delay }; timers.push(timer); return () => { timers.splice(timers.indexOf(timer), 1); };
  }, () => undefined, { gapMs: 5_000, now: () => now });
  t.after(queue.dispose);
  const fire = async () => { timers.shift()!.run(); await setImmediate(); await setImmediate(); };
  const settle = async () => { await setImmediate(); await setImmediate(); };
  const scope = { channelId: "A", threadId: null };
  queue.update(scope, [500, 501]);
  await fire();
  calls[0]!.done.resolve(); await settle();
  // A live row waits for the gap when the Human marks it unread: it is not acknowledged after all.
  now += 1_000;
  queue.update(scope, [500, 501, 502]);
  assert.equal(timers.length, 1);
  let marked = false;
  void queue.markUnread(scope, 501).then(() => { marked = true; });
  await settle();
  assert.equal(marked, true, "nothing in flight: the mark goes at once");
  assert.equal(timers.length, 0, "nothing is left to acknowledge");
  queue.update(scope, [500, 501, 502]);
  queue.update(scope, [300, 301]);
  queue.leave();
  assert.deepEqual(calls.map((call) => call.seqs), [[500, 501], [300, 301]], "neither replacing the page nor leaving it sends 501 or 502");
  calls[1]!.done.resolve(); await settle();
  // A receipt in flight when the Human marks its rows unread: the mark waits for it, and a failure does not resend them.
  now += 60_000;
  queue.update(scope, [500, 501, 502, 503]);
  await fire();
  assert.deepEqual(calls.at(-1)!.seqs, [500, 501, 502, 503]);
  marked = false;
  const mark = queue.markUnread(scope, 502).then(() => { marked = true; });
  await settle();
  assert.equal(marked, false, "the mark waits for the receipt in flight");
  calls.at(-1)!.done.reject(new Error("offline"));
  await mark;
  queue.update(scope, [500, 501, 502, 503, 504]);
  await fire();
  assert.deepEqual(calls.at(-1)!.seqs, [500, 501, 504], "the rows before the mark and a new one, not the rows marked unread");
  // A left pane's receipt in flight holds the mark too.
  calls.at(-1)!.done.resolve(); await settle();
  now += 60_000;
  queue.update(scope, [500, 501, 502, 503, 504, 505]);
  queue.update({ channelId: "B", threadId: null }, [1]);
  assert.deepEqual(calls.at(-1)!.seqs, [505], "leaving A sends its live row, still not the rows marked unread");
  marked = false;
  const later = queue.markUnread(scope, 505).then(() => { marked = true; });
  await settle();
  assert.equal(marked, false);
  calls.at(-1)!.done.resolve();
  await later;
  assert.equal(marked, true);
});

test("a receipt that fails on its own asks for the read state again, also a left pane's; an aborted one does not (#479)", async () => {
  const clock = scheduler();
  const calls: Array<{ seqs: number[]; signal: AbortSignal; done: ReturnType<typeof deferred> }> = [];
  const errors: unknown[] = [];
  let failures = 0;
  const queue = createReceiptQueue((_scope, seqs, signal) => {
    const done = deferred(); calls.push({ seqs, signal, done }); return done.promise;
  }, clock.defer, (error) => errors.push(error), { gapMs: 5_000, onFailure: () => failures++ });
  const settle = async () => { await setImmediate(); await setImmediate(); };
  const A = { channelId: "A", threadId: null };
  queue.update(A, [1, 2]); clock.flush(); await settle();
  calls[0]!.done.reject(new Error("offline")); await settle();
  assert.equal(failures, 1, "the pane's own receipt");
  assert.equal(errors.length, 1);
  // Leaving sends what the pane owes apart from it; its failure was silent.
  queue.update(A, [1, 2, 3]);
  queue.leave();
  assert.deepEqual(calls.at(-1)!.seqs, [1, 2, 3]);
  calls.at(-1)!.done.reject(new Error("offline")); await settle();
  assert.equal(failures, 2, "a left pane's receipt");
  assert.equal(errors.length, 1, "no banner for a pane that is gone");
  // A receipt in flight when its pane is left fails later.
  queue.update(A, [4]); clock.flush(); await settle();
  queue.update({ channelId: "B", threadId: null }, [9]);
  calls.at(-1)!.done.reject(new Error("offline")); await settle();
  assert.equal(failures, 3, "the pane's receipt that outlived it");
  // A reconnect aborts what is in flight: the fresh snapshot brings the read state, nothing more is asked.
  clock.flush(); await settle();
  queue.reset();
  assert.ok(calls.at(-1)!.signal.aborted);
  calls.at(-1)!.done.reject(new DOMException("aborted", "AbortError")); await settle();
  assert.equal(failures, 3);
  queue.dispose();
});

test("leaving a pane sends what it owes; reset and dispose drop it and abort what is in flight (#479)", async () => {
  const clock = scheduler();
  const calls: Array<{ scope: ReadScope; seqs: number[]; signal: AbortSignal; done: ReturnType<typeof deferred> }> = [];
  const queue = createReceiptQueue((scope, seqs, signal) => {
    const done = deferred(); calls.push({ scope, seqs, signal, done }); return done.promise;
  }, clock.defer, (error) => assert.fail(String(error)), { gapMs: 5_000 });
  const scope = { channelId: "A", threadId: null };
  assert.equal(queue.watches(scope), false);
  queue.update(scope, [1, 2]);
  assert.equal(queue.watches(scope), true);
  assert.equal(queue.watches({ channelId: "A", threadId: "root" }), false);
  clock.flush(); await setImmediate();
  queue.update(scope, [1, 2, 3]);
  queue.leave();
  assert.equal(queue.watches(scope), false);
  assert.deepEqual(calls.map((call) => call.seqs), [[1, 2], [3]], "only the row not yet in flight");
  assert.equal(clock.tasks.size, 0);
  queue.leave();
  assert.equal(calls.length, 2, "leaving twice sends nothing more");
  queue.update(scope, [4]);
  queue.reset();
  assert.ok(calls.every((call) => call.signal.aborted), "a reconnect drops the receipts of panes already left");
  assert.equal(calls.length, 2);
  queue.update(scope, [5]); clock.flush(); await setImmediate();
  queue.update({ channelId: "B", threadId: null }, [9]);
  assert.equal(calls[2]!.signal.aborted, false, "A's receipt in flight goes on after leaving A");
  queue.dispose();
  assert.equal(calls.length, 3, "B's row was not due yet");
  assert.ok(calls.every((call) => call.signal.aborted));
  assert.equal(clock.tasks.size, 0);
  assert.equal(queue.watches({ channelId: "B", threadId: null }), false);
});

test("read errors are surfaced once, no timer retry loop, and a new render can retry", async (t) => {
  const clock = scheduler();
  const errors: unknown[] = [];
  let attempts = 0;
  const queue = createReceiptQueue(async () => { attempts++; if (attempts === 1) throw new Error("response lost"); }, clock.defer, (error) => errors.push(error));
  t.after(queue.dispose);
  queue.update({ channelId: "A", threadId: null }, [1]); clock.flush(); await setImmediate();
  assert.equal(attempts, 1);
  assert.equal(errors.length, 1);
  assert.equal(clock.tasks.size, 0);
  queue.update({ channelId: "A", threadId: null }, [1]); clock.flush(); await setImmediate();
  assert.equal(attempts, 2);
  assert.equal(clock.tasks.size, 0);
});

test("reset/dispose cancel timers and already-queued promises before sending unseen content", async () => {
  const clock = scheduler();
  let sent = 0;
  const queue = createReceiptQueue(async () => { sent++; }, clock.defer, (error) => assert.fail(String(error)));
  queue.update({ channelId: "A", threadId: null }, [1]);
  clock.flush();
  queue.reset();
  await setImmediate();
  assert.equal(sent, 0);
  queue.update({ channelId: "A", threadId: "new" }, [5]);
  const late = [...clock.tasks][0]!;
  queue.dispose(); queue.dispose(); late();
  queue.update({ channelId: "B", threadId: null }, [10]);
  await setImmediate();
  assert.equal(sent, 0);
  assert.equal(clock.tasks.size, 0);
});

test("a window's own receipt answers its read-state event; a newer change or a failed receipt still asks again (#479)", async () => {
  let accepted = 1;
  let requests = 0;
  const catchUp = createReadCatchUp((next) => next.readRevision > accepted, () => { requests++; });
  const own = deferred();
  const first = catchUp.track(own.promise.then(() => { accepted = 2; }));
  catchUp.event(stamp(2));
  assert.equal(requests, 0, "the receipt's own event waits for its answer");
  own.resolve(); await first;
  assert.equal(requests, 0, "the answer carried that read state");
  const slower = deferred();
  const second = catchUp.track(slower.promise.then(() => { accepted = 3; }));
  catchUp.event(stamp(4));
  slower.resolve(); await second;
  assert.equal(requests, 1, "another window changed it again meanwhile");
  catchUp.event(stamp(3));
  assert.equal(requests, 1, "nothing in flight and nothing newer");
  const failing = deferred();
  const third = catchUp.track(failing.promise);
  catchUp.event(stamp(5));
  failing.reject(new Error("offline"));
  await assert.rejects(third);
  assert.equal(requests, 2);
});

test("read refresh coalesces bursts and keeps only one active and one trailing request", async (t) => {
  const clock = scheduler();
  const calls: ReturnType<typeof deferred>[] = [];
  const refresh = createReadRefresh(async () => { const done = deferred(); calls.push(done); await done.promise; }, clock.defer, (error) => assert.fail(String(error)));
  t.after(refresh.dispose);
  for (let i = 0; i < 10_000; i++) refresh.request();
  assert.equal(clock.tasks.size, 1);
  clock.flush(); await setImmediate();
  for (let i = 0; i < 10_000; i++) refresh.request();
  assert.equal(calls.length, 1);
  assert.equal(clock.tasks.size, 0);
  calls[0]!.resolve(); await setImmediate();
  assert.equal(clock.tasks.size, 1);
  clock.flush(); await setImmediate();
  assert.equal(calls.length, 2);
  calls[1]!.resolve(); await setImmediate();
  assert.equal(clock.tasks.size, 0);
});

test("refresh failure/cleanup does not leak timers or update after disposal", async () => {
  const clock = scheduler();
  let attempts = 0;
  const errors: unknown[] = [];
  const refresh = createReadRefresh(async () => { attempts++; throw new Error("offline"); }, clock.defer, (error) => errors.push(error));
  refresh.request(); clock.flush(); await setImmediate();
  assert.equal(attempts, 1);
  assert.equal(errors.length, 1);
  assert.equal(clock.tasks.size, 0);
  refresh.request(); const late = [...clock.tasks][0]!;
  refresh.dispose(); late(); refresh.request(); await setImmediate();
  assert.equal(attempts, 1);
  assert.equal(clock.tasks.size, 0);
});
