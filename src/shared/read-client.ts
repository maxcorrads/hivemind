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

/**
 * One request and one replaceable pending window per rendered pane. A pane's rows are acknowledged at once; after
 * that, rows that arrive live (newer than any it acknowledged) wait until `gapMs` passed since the receipt that caught
 * up, so a burst of messages into the open pane costs one receipt (each answers with the whole read state) per gap
 * instead of one per message. Older rows the pane now shows (a jump, older history) go at once.
 * Rows a pane rendered and did not acknowledge yet were seen: leaving the pane (`leave`, or an update for another
 * pane) sends them at once, and so does an update of the same pane that no longer shows them (older history, a jump,
 * back to live); a receipt in flight finishes. `markUnread` keeps the rows the Human marked unread from being
 * acknowledged after all. `reset` (a reconnect) drops both.
 * A receipt that fails without being aborted calls `onFailure`: its answer (the read state) never came, and no
 * `read-state` event may say what changed, so the window asks for the read state again.
 */
export function createReceiptQueue(
  send: (scope: ReadScope, seqs: number[], signal: AbortSignal) => Promise<void>,
  defer: Timer,
  onError: (error: unknown) => void,
  { gapMs = 0, now = Date.now, onFailure }: { gapMs?: number; now?: () => number; onFailure?: () => void } = {},
) {
  let scope: ReadScope | null = null;
  let key = "";
  let generation = 0;
  let pending: number[] = [];
  /** The pane's rows that need no receipt: acknowledged, or marked unread by the Human since (`markUnread`). */
  const seen = new Set<number>();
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
  /** Every receipt in flight, the pane's own and those sent apart, with its pane's key, until it settles. */
  const flights = new Map<AbortController, { key: string; done: Promise<unknown> }>();
  const keyOf = (target: ReadScope | null) => target ? JSON.stringify([target.channelId, target.threadId]) : "";
  const unsent = () => pending.filter((seq) => !seen.has(seq));
  const fly = (controller: AbortController, selected: ReadScope, done: Promise<unknown>) => {
    flights.set(controller, { key: keyOf(selected), done });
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
    seen.clear(); pending = [];
    caughtUp = -Infinity; highest = -Infinity; paced = false;
  };
  const reset = () => {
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
        for (const seq of batch) if (pending.includes(seq)) seen.add(seq);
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
  return {
    update: (next: ReadScope | null, seqs: number[]) => {
      if (stopped) return;
      const nextKey = keyOf(next);
      if (nextKey !== key) { leave(); key = nextKey; }
      else if (next && scope) {
        // The same pane shows other rows now (older history, a jump, back to live): the ones it no longer shows were seen.
        const shown = new Set(seqs);
        sendApart(scope, owed().filter((seq) => !shown.has(seq)));
      }
      scope = next;
      pending = next ? [...new Set(seqs)] : [];
      const retained = new Set(pending);
      for (const seq of seen) if (!retained.has(seq)) seen.delete(seq);
      schedule();
    },
    /** True while the queue acknowledges what `target` renders. */
    watches: (target: ReadScope) => !stopped && scope?.channelId === target.channelId && scope.threadId === target.threadId,
    /**
     * The Human marks `target`'s rows from `fromSeq` on unread. The rows from there the pane shows need no receipt any
     * more, not even when one in flight fails. The promise settles once every receipt of `target` in flight did, so a
     * mark sent after it lands after them and wins.
     */
    markUnread: (target: ReadScope, fromSeq: number): Promise<void> => {
      const targetKey = keyOf(target);
      if (!stopped && targetKey === key) {
        for (const seq of pending) if (seq >= fromSeq) seen.add(seq);
        if (cancel && !unsent().length) { cancel(); cancel = null; paced = false; }
      }
      const inFlight = [...flights].filter(([controller, flight]) => !controller.signal.aborted && flight.key === targetKey);
      return Promise.all(inFlight.map(([, flight]) => flight.done.catch(() => undefined))).then(() => undefined);
    },
    leave: () => { leave(); key = ""; scope = null; },
    reset: () => { reset(); key = ""; scope = null; },
    dispose: () => { stopped = true; reset(); scope = null; },
  };
}

/**
 * `read-state` events against this window's own read changes. The server announces a change before it answers the
 * request that made it, so a window usually hears of its own receipt first. While such a request is in flight the
 * event waits for that answer, which carries the read state; only a state still newer than the one accepted by then
 * asks for the read state again (`request`).
 */
export function createReadCatchUp(behind: (stamp: ReadStamp) => boolean, request: () => void) {
  let inFlight = 0;
  let awaited: ReadStamp | null = null;
  return {
    event: (stamp: ReadStamp) => {
      if (inFlight) awaited = stamp;
      else if (behind(stamp)) request();
    },
    /** Runs a read change of this window (a receipt) whose answer is the read state; events wait for it. */
    track: <T>(write: Promise<T>): Promise<T> => {
      inFlight++;
      return write.finally(() => {
        if (--inFlight || !awaited) return;
        const stamp = awaited;
        awaited = null;
        if (behind(stamp)) request();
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
