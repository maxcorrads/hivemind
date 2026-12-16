import type { ReadSnapshot, ReadStamp } from "./read-state.ts";

export function readFields(snapshot: ReadSnapshot): ReadSnapshot {
  const { readInstance, readRevision, readSeq, unread, forYou, mutedChannelIds, mentions, mentionsHasMore, mentionCounts, questionUnread } = snapshot;
  return { readInstance, readRevision, readSeq, unread, forYou, mutedChannelIds, mentions, mentionsHasMore, mentionCounts,
    questionUnread: questionUnread ?? {} };
}

/** Order only read-state responses, not general conversation/roster snapshots. */
export function createReadFence() {
  let epoch = 0;
  let instance: string | null = null;
  let revision = -1;
  let seq = 0;
  const matches = (stamp: ReadStamp, ticket: number) => ticket === epoch &&
    (!instance || instance === stamp.readInstance) && stamp.readRevision >= revision && stamp.readSeq >= seq;
  return {
    ticket: () => epoch,
    current: (ticket: number) => ticket === epoch,
    /** A `read-state` event says the server moved past what this window accepted: fetch the read state again. */
    behind: (stamp: Pick<ReadStamp, "readInstance" | "readRevision">) =>
      !instance || instance !== stamp.readInstance || stamp.readRevision > revision,
    observe: (value: number) => { seq = Math.max(seq, value); },
    matches,
    accept: (stamp: ReadStamp, ticket: number) => {
      if (!matches(stamp, ticket)) return false;
      instance = stamp.readInstance;
      revision = stamp.readRevision;
      seq = stamp.readSeq;
      return true;
    },
    reset: () => { epoch++; instance = null; revision = -1; seq = 0; },
  };
}

export type ReadScope = { channelId: string; threadId: string | null };
type Defer = (run: () => void) => () => void;
/** Runs `run` after about `delayMs` (never sooner than the caller's own minimum); returns a cancel. */
type Timer = (run: () => void, delayMs: number) => () => void;
/** The most seqs one receipt request carries (the server's limit). */
const RECEIPT_BATCH = 200;

/** What a receipt queue does for the marks it joined (`createUnreadMarks`). */
type MarkMember = {
  /** Its receipts in flight for `channelId`, the channel's own and its threads'. */
  flying: (channelId: string) => Promise<unknown>[];
  /** Sends at once what it owes of `channelId` older than `before` (rows waiting out the gap), so it is in flight. */
  flush: (channelId: string, before: number) => void;
  /** A mark was added, answered or lifted: acknowledge what is no longer held, forget what is. */
  changed: () => void;
};
/** A channel's mark: from its first row through the newest message when the server applied it, and the marks still asked. */
type Mark = { from: number; through: number; asked: number[] };

/**
 * The Human's "Mark unread", shared by a window's receipt queues (the channel pane's and the open thread's). A mark
 * covers its channel's top-level rows from `fromSeq` through the newest message when the server applied it. While it
 * holds, no receipt acknowledges them, wherever they show again (a jump, older history, back to live, a reconnect, a
 * thread). It lifts when the Human reads past it: the channel pane opens fresh (after it showed another channel, a
 * search or a DM's Terminal tab), or it shows a row newer than the mark (new activity).
 */
export function createUnreadMarks() {
  const marks = new Map<string, Mark>();
  const members = new Set<MarkMember>();
  const changed = () => { for (const member of members) member.changed(); };
  const lift = (channelId: string) => { if (marks.delete(channelId)) changed(); };
  return {
    /** A receipt queue joins; the function returned leaves. */
    join: (member: MarkMember) => { members.add(member); return () => { members.delete(member); }; },
    /** True while a mark of `channelId` covers its top-level row `seq`; until the server answered, every row from the mark on. */
    holds: (channelId: string, seq: number) => {
      const mark = marks.get(channelId);
      return !!mark && seq >= Math.min(mark.from, ...mark.asked) && (mark.asked.length > 0 || seq <= mark.through);
    },
    /** The channel pane shows `seqs`: a row newer than the mark is new activity, and the Human reads past the mark. */
    shown: (channelId: string, seqs: readonly number[]) => {
      const mark = marks.get(channelId);
      if (mark && !mark.asked.length && seqs.some((seq) => seq > mark.through)) lift(channelId);
    },
    /** The channel pane opens fresh: the Human reads past its mark. */
    lift,
    /**
     * The server marked `channelId` unread from `fromSeq` (a `read-state` event, maybe of another window), when
     * `through` was its newest message: the rows are held like this window's own mark.
     */
    hold: (channelId: string, fromSeq: number, through: number) => {
      const mark = marks.get(channelId);
      if (mark) { mark.from = Math.min(mark.from, fromSeq); mark.through = Math.max(mark.through, through); }
      else marks.set(channelId, { from: fromSeq, through, asked: [] });
      changed();
    },
    /**
     * Marks `channelId`'s rows from `fromSeq` on unread with `apply`, the request (it answers with the read state). The
     * rows are held at once, and `apply` waits for every receipt of the channel in flight (also a thread's), so the mark
     * lands after them and wins. The rows before it that the panes showed and still owe go first, so the answer's first
     * unread row is the one marked. A mark the server refused holds nothing.
     */
    mark: async <T extends { readSeq: number }>(channelId: string, fromSeq: number, apply: () => Promise<T>): Promise<T> => {
      let mark = marks.get(channelId);
      if (!mark) marks.set(channelId, mark = { from: Infinity, through: -Infinity, asked: [] });
      const current = mark;
      current.asked.push(fromSeq);
      changed();
      for (const member of members) member.flush(channelId, fromSeq);
      const settle = (readSeq?: number) => {
        if (marks.get(channelId) !== current) return;
        current.asked.splice(current.asked.indexOf(fromSeq), 1);
        if (readSeq !== undefined) { current.from = Math.min(current.from, fromSeq); current.through = Math.max(current.through, readSeq); }
        else if (!current.asked.length && current.from === Infinity) marks.delete(channelId);
        changed();
      };
      try {
        await Promise.all([...members].flatMap((member) => member.flying(channelId)).map((flight) => flight.catch(() => undefined)));
        const answer = await apply();
        settle(answer.readSeq);
        return answer;
      } catch (error) {
        settle();
        throw error;
      }
    },
  };
}
export type UnreadMarks = ReturnType<typeof createUnreadMarks>;

/**
 * One request and one replaceable pending window per rendered pane. A pane's rows are acknowledged at once; after
 * that, rows that arrive live (newer than any it acknowledged) wait until `gapMs` passed since the receipt that caught
 * up, so a burst of messages into the open pane costs one receipt (each answers with the whole read state) per gap
 * instead of one per message. Older rows the pane now shows (a jump, older history) go at once.
 * Rows a pane rendered and did not acknowledge yet were seen: leaving the pane (`leave`, or an update for another
 * pane) sends them at once, and so does an update of the same pane that no longer shows them (older history, a jump,
 * back to live); a receipt in flight finishes. Rows `marks` holds (Mark unread) are never acknowledged while it holds.
 * `reset` (a reconnect) drops what is owed and in flight; the pane it resumes is the same pane.
 * A receipt that fails without being aborted calls `onFailure`: its answer (the read state) never came, and no
 * `read-state` event may say what changed, so the window asks for the read state again.
 * A live row the window counts on the pane to show (`expect`) asks for no read state: its receipt answers with it. If
 * the pane is left before it showed the row (navigation, a closed thread), `onMissed` asks for the read state instead.
 */
export function createReceiptQueue(
  send: (scope: ReadScope, seqs: number[], signal: AbortSignal) => Promise<void>,
  defer: Timer,
  onError: (error: unknown) => void,
  { gapMs = 0, now = Date.now, onFailure, onMissed, marks }: {
    gapMs?: number; now?: () => number; onFailure?: () => void; onMissed?: () => void; marks?: UnreadMarks;
  } = {},
) {
  let scope: ReadScope | null = null;
  let key = "";
  let generation = 0;
  let pending: number[] = [];
  /** The pane's rows that need no receipt: acknowledged, and not marked unread since. */
  const seen = new Set<number>();
  /** The pane's top-level rows, the ones Mark unread covers. */
  let roots = new Set<number>();
  /** Live rows counted on to show in the pane (`expect`) that it has not shown yet. */
  const expected = new Set<number>();
  /** The pane was left before it showed every row counted on: the read state is asked for again. */
  const missed = () => { if (expected.size && !stopped) onMissed?.(); expected.clear(); };
  let active: AbortController | null = null;
  let sending: number[] = [];
  let cancel: (() => void) | null = null;
  let stopped = false;
  /** When the last receipt that left nothing behind was sent; the next one waits out `gapMs` from there. */
  let caughtUp = -Infinity;
  /** The newest row this pane acknowledged or has in flight, and whether the pending timer waits out the gap. */
  let highest = -Infinity, paced = false;
  /** Receipts sent apart from the pane (a left pane's, rows it stopped showing): they finish on their own; `reset` and `dispose` abort them. */
  const leftBehind = new Set<AbortController>();
  /** Every receipt in flight, the pane's own and those sent apart, with its channel, until it settles. */
  const flights = new Map<AbortController, { channelId: string; done: Promise<unknown> }>();
  const keyOf = (target: ReadScope | null) => target ? JSON.stringify([target.channelId, target.threadId]) : "";
  /** A row of the pane that a Mark unread holds: no receipt may acknowledge it. */
  const held = (seq: number) => !!marks && !!scope && roots.has(seq) && marks.holds(scope.channelId, seq);
  const unsent = () => pending.filter((seq) => !seen.has(seq) && !held(seq));
  const fly = (controller: AbortController, selected: ReadScope, done: Promise<unknown>) => {
    flights.set(controller, { channelId: selected.channelId, done });
    done.catch(() => undefined).finally(() => flights.delete(controller));
  };
  /** A receipt that failed on its own (offline, refused), not one this queue aborted. */
  const failed = (controller: AbortController) => { if (!stopped && !controller.signal.aborted) onFailure?.(); };
  const clear = (abort: boolean) => {
    generation++;
    cancel?.(); cancel = null;
    if (active && abort) active.abort();
    else if (active) leftBehind.add(active);
    active = null; sending = [];
    seen.clear(); pending = []; roots = new Set();
    caughtUp = -Infinity; highest = -Infinity; paced = false;
  };
  const reset = () => {
    expected.clear();
    clear(true);
    for (const controller of leftBehind) controller.abort();
    leftBehind.clear();
  };
  /** Sends `rows` of `selected` at once, apart from the pane: a failure leaves them unread, which the counts then show. */
  const sendApart = (selected: ReadScope, rows: number[]) => {
    for (let at = 0; at < rows.length; at += RECEIPT_BATCH) {
      const controller = new AbortController();
      leftBehind.add(controller);
      const done = send(selected, rows.slice(at, at + RECEIPT_BATCH), controller.signal);
      fly(controller, selected, done);
      done.catch(() => failed(controller)).finally(() => leftBehind.delete(controller));
    }
  };
  /** The rows the pane rendered and did not acknowledge (nor has in flight). */
  const owed = () => {
    const inFlight = new Set(sending);
    return unsent().filter((seq) => !inFlight.has(seq));
  };
  /** Sends the rows the pane rendered and did not acknowledge (nor has in flight), then clears it. */
  const leave = () => {
    missed();
    const selected = scope, rows = stopped || !selected ? [] : owed();
    clear(false);
    if (selected) sendApart(selected, rows);
  };
  const schedule = () => {
    if (stopped || active || !scope) return;
    const waiting = unsent();
    if (!waiting.length) return;
    const wait = waiting.every((seq) => seq > highest) ? Math.max(0, caughtUp + gapMs - now()) : 0;
    // A timer waiting out the gap gives way to rows that need no wait.
    if (cancel) { if (!paced || wait > 0) return; cancel(); cancel = null; }
    paced = wait > 0;
    const version = generation;
    cancel = defer(() => {
      if (stopped || version !== generation || !scope) return;
      cancel = null; paced = false;
      const rows = unsent();
      const batch = rows.slice(0, RECEIPT_BATCH);
      if (!batch.length) return;
      // A longer backlog (a pane's first rows) goes on at once; the receipt that catches up starts the gap.
      if (rows.length <= RECEIPT_BATCH) caughtUp = now();
      highest = Math.max(highest, ...batch);
      const controller = new AbortController();
      const selected = scope;
      active = controller; sending = batch;
      const done = Promise.resolve().then(() => {
        if (controller.signal.aborted) return;
        return send(selected, batch, controller.signal);
      });
      fly(controller, selected, done);
      done.then(() => {
        leftBehind.delete(controller);
        if (stopped || controller.signal.aborted || version !== generation) return;
        // A row marked unread meanwhile is not acknowledged any more: the mark landed after this receipt.
        for (const seq of batch) if (pending.includes(seq) && !held(seq)) seen.add(seq);
        active = null; sending = [];
        schedule();
      }).catch((error: unknown) => {
        leftBehind.delete(controller);
        // Also when the pane was left meanwhile: its rows stay unread, and the read state shown may not say so.
        failed(controller);
        if (stopped || controller.signal.aborted || version !== generation) return;
        active = null; sending = [];
        onError(error); // A new visible update/reconnect retries; no infinite error loop.
      });
    }, wait);
  };
  /** The marks changed (`createUnreadMarks`): a row they hold is not acknowledged any more, one they freed is due. */
  const remark = () => {
    if (stopped) return;
    if (scope?.threadId === null) marks?.shown(scope.channelId, pending);
    for (const seq of seen) if (held(seq)) seen.delete(seq);
    if (cancel && !unsent().length) { cancel(); cancel = null; paced = false; }
    schedule();
  };
  const leaveMarks = marks?.join({
    flying: (channelId) => [...flights].filter(([controller, flight]) => !controller.signal.aborted && flight.channelId === channelId)
      .map(([, flight]) => flight.done),
    flush: (channelId, before) => {
      if (stopped || !scope || scope.channelId !== channelId) return;
      const rows = owed().filter((seq) => seq < before);
      for (const seq of rows) seen.add(seq);
      sendApart(scope, rows);
    },
    changed: remark,
  });
  return {
    /**
     * The pane `next` shows `seqs`. `top` are the rows among them that are top-level messages, the ones Mark unread
     * covers: by default all of a channel pane's, none of a thread pane's (pass its root).
     */
    update: (next: ReadScope | null, seqs: number[], top: number[] = next?.threadId === null ? seqs : []) => {
      if (stopped) return;
      const nextKey = keyOf(next);
      if (nextKey !== key) {
        leave(); key = nextKey;
        // The channel pane opens fresh: the Human reads past its mark.
        if (next?.threadId === null) marks?.lift(next.channelId);
      } else if (next && scope) {
        // The same pane shows other rows now (older history, a jump, back to live): the ones it no longer shows were seen.
        const shown = new Set(seqs);
        sendApart(scope, owed().filter((seq) => !shown.has(seq)));
      }
      scope = next;
      pending = next ? [...new Set(seqs)] : [];
      for (const seq of pending) expected.delete(seq);
      roots = new Set(next ? top : []);
      const retained = new Set(pending);
      for (const seq of seen) if (!retained.has(seq)) seen.delete(seq);
      remark();
    },
    /** True while the queue acknowledges what `target` renders. */
    watches: (target: ReadScope) => !stopped && scope?.channelId === target.channelId && scope.threadId === target.threadId,
    /** A live row of the pane it `watches`, which it is about to show: acknowledged once shown, or missed (`onMissed`). */
    expect: (target: ReadScope, seq: number) => {
      if (!stopped && scope?.channelId === target.channelId && scope.threadId === target.threadId && !pending.includes(seq)) expected.add(seq);
    },
    leave: () => { leave(); key = ""; scope = null; },
    /** A reconnect: drops what is owed and in flight. The next update of the same pane resumes it; it does not open it fresh. */
    reset: () => { reset(); scope = null; },
    dispose: () => { stopped = true; leaveMarks?.(); reset(); scope = null; },
  };
}

/**
 * `read-state` events against this window's own read changes. The server announces a change before it answers the
 * request that made it, so a window usually hears of its own receipt first. While such a request is in flight the
 * event waits for that answer, which carries the read state; only a state still newer than the one accepted by then
 * asks for the read state again (`request`). With `defer`, an event waits at most `waitMs`: a receipt that does not
 * answer (a stalled request) does not hold another window's change back.
 */
export function createReadCatchUp(behind: (stamp: ReadStamp) => boolean, request: () => void,
  { defer, waitMs = 0 }: { defer?: Timer; waitMs?: number } = {}) {
  let inFlight = 0;
  let awaited: ReadStamp | null = null;
  let cancel: (() => void) | null = null;
  const settle = () => {
    cancel?.(); cancel = null;
    const stamp = awaited;
    awaited = null;
    if (stamp && behind(stamp)) request();
  };
  return {
    event: (stamp: ReadStamp) => {
      if (!inFlight) { if (behind(stamp)) request(); return; }
      awaited = stamp;
      if (defer && !cancel) cancel = defer(() => { cancel = null; settle(); }, waitMs);
    },
    /** Runs a read change of this window (a receipt) whose answer is the read state; events wait for it. */
    track: <T>(write: Promise<T>): Promise<T> => {
      inFlight++;
      return write.finally(() => {
        if (--inFlight || !awaited) return;
        settle();
      });
    },
  };
}

/** Burst-coalesced read-only refresh, with a single trailing request if dirty. */
export function createReadRefresh(
  fetch: (signal: AbortSignal) => Promise<void>,
  defer: Defer,
  onError: (error: unknown) => void,
) {
  let stopped = false;
  let dirty = false;
  let cancel: (() => void) | null = null;
  let active: AbortController | null = null;
  const request = () => {
    if (stopped) return;
    dirty = true;
    if (active || cancel) return;
    cancel = defer(() => {
      cancel = null;
      if (stopped) return;
      dirty = false;
      const controller = new AbortController();
      active = controller;
      Promise.resolve().then(() => { if (!stopped && !controller.signal.aborted) return fetch(controller.signal); }).catch((error: unknown) => {
        if (!stopped && !controller.signal.aborted) onError(error);
      }).finally(() => {
        active = null;
        if (!stopped && dirty) request();
      });
    });
  };
  return {
    request,
    dispose: () => { stopped = true; cancel?.(); active?.abort(); cancel = null; dirty = false; },
  };
}

/** Capture navigation/request ownership before awaiting an HTTP response. */
export function createRequestGate() {
  let generation = 0;
  let controller: AbortController | null = null;
  const cancel = () => { generation++; controller?.abort(); controller = null; };
  return {
    cancel,
    begin: () => {
      cancel();
      const current = generation;
      controller = new AbortController();
      const signal = controller.signal;
      return { signal, valid: () => !signal.aborted && current === generation };
    },
  };
}
