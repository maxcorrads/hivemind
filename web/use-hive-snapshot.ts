import { useCallback, useEffect, useRef, useState } from "react";
import { currentNeedsYou, type NeedsYouSummary } from "../src/shared/needs-you.ts";
import type { ReadSnapshot, ReadStateEvent } from "../src/shared/read-state.ts";
import type { AgentWork } from "../src/shared/tasks.ts";
import type { Channel } from "../src/shared/types.ts";
import type { UiUsagePolicy } from "../src/shared/ui-usage.ts";
import { createReadCatchUp, createReadFence, createReadRefresh, createReceiptQueue, createRequestGate, createUnreadMarks, readFields,
  type UnreadMarks } from "../src/shared/read-client.ts";
import { api, type Snapshot } from "./api.ts";
import { upsertChannel } from "./labels.ts";

/**
 * The least time between two read-state refetches. Every message asks for the read state again, and with a long
 * unread backlog one answer costs the server hundreds of milliseconds of synchronous SQLite: while agents post
 * several messages a second, an unpaced refetch loop kept the one server thread busy and every agent call waited.
 */
const READ_REFRESH_GAP_MS = 2000;
/**
 * The least time between two read receipts of one pane once it caught up. Each receipt answers with the whole read
 * state, so a burst of messages into the open channel or thread costs one receipt per gap instead of one per message;
 * leaving the pane sends what it still owes at once.
 */
const RECEIPT_GAP_MS = 5000;
/**
 * The longest a `read-state` event waits for this window's receipts in flight, whose answers usually carry it: a
 * receipt that does not answer must not hold back what another window changed.
 */
const READ_CATCH_UP_MS = 3000;

/**
 * The hive snapshot plus the read-state fence, refresh and receipt queues that
 * keep its unread counts consistent with what the Human has actually seen.
 */
export function useHiveSnapshot(setErr: (error: string) => void) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const readFence = useRef(createReadFence());
  const snapshotLoad = useRef(createRequestGate());
  const workEvent = useRef<{ version: number; value: Record<string, AgentWork> | null }>({ version: 0, value: null });
  // The latest `needs-you` event, kept also before any snapshot: one received while a snapshot was fetched outlives it.
  const needsYouEvent = useRef<{ version: number; value: NeedsYouSummary | null }>({ version: 0, value: null });
  // The UI usage counter's setting (docs/ui-usage.md) as last heard from an event or a toggle: a snapshot fetched
  // before it never brings the older setting back.
  const uiUsageEvent = useRef<{ version: number; value: UiUsagePolicy | null }>({ version: 0, value: null });
  // Channels received while a snapshot is on its way (a `channel` event, one the Human just opened or was invited to),
  // in order: a snapshot read before them must not take them away again. Kept only while a snapshot loads.
  const channelEvents = useRef<{ loads: number; received: Channel[] }>({ loads: 0, received: [] });
  // Full and archive-only loads share ordering for this projection, not for the
  // roster/read state. A late archive-only response must never replace the whole hive.
  const archivedLoad = useRef(createRequestGate());
  const archivedRequest = useRef(0);
  const archivedAccepted = useRef(0);
  const latestArchivedChannelIds = useRef<Snapshot['archivedChannelIds']>(undefined);
  const readRefresh = useRef<ReturnType<typeof createReadRefresh> | null>(null);
  const readCatchUp = useRef<ReturnType<typeof createReadCatchUp> | null>(null);
  const channelReads = useRef<ReturnType<typeof createReceiptQueue> | null>(null);
  const threadReads = useRef<ReturnType<typeof createReceiptQueue> | null>(null);
  /** Human's Mark unread, which neither the channel's receipts nor a thread's undo. */
  const unreadMarks = useRef<UnreadMarks | null>(null);
  const [readTick, setReadTick] = useState(0);
  const [reconnectTick, setReconnectTick] = useState(0);
  const readVersion = useRef("");

  const acceptRead = useCallback((next: ReadSnapshot, ticket: number) => {
    if (!readFence.current.accept(next, ticket)) return false;
    setSnap((previous) => previous ? { ...previous, ...readFields(next) } : previous);
    // readTick moves when what was read changed, not on every new message: readSeq follows every message in any
    // project, and For you takes new entries from the realtime `activity` event instead of loading its page again.
    const version = JSON.stringify([ticket, next.readInstance, next.readRevision]);
    if (readVersion.current !== version) {
      readVersion.current = version;
      setReadTick((value) => value + 1);
    }
    return true;
  }, []);

  useEffect(() => {
    const later = (run: () => void, delayMs = 0) => {
      const timer = window.setTimeout(run, Math.max(16, delayMs));
      return () => window.clearTimeout(timer);
    };
    const onError = (error: unknown) => setErr(String(error));
    // The first refetch after a quiet spell still starts at once; the next ones wait out READ_REFRESH_GAP_MS.
    let lastRefresh = -Infinity;
    const paced = (run: () => void) => {
      const timer = window.setTimeout(() => { lastRefresh = Date.now(); run(); }, Math.max(16, lastRefresh + READ_REFRESH_GAP_MS - Date.now()));
      return () => window.clearTimeout(timer);
    };
    const refresh = createReadRefresh(async (signal) => {
      const ticket = readFence.current.ticket();
      const next = await api.readState(signal);
      if (!signal.aborted && !acceptRead(next, ticket) && readFence.current.current(ticket)) refresh.request();
    }, paced, onError);
    const catchUp = createReadCatchUp((stamp) => readFence.current.behind(stamp), () => refresh.request(),
      { defer: later, waitMs: READ_CATCH_UP_MS });
    const marks = createUnreadMarks();
    const makeQueue = () => createReceiptQueue((scope, seqs, signal) => catchUp.track((async () => {
      const ticket = readFence.current.ticket();
      const next = await api.markMessagesSeen(scope.channelId, scope.threadId, seqs, signal);
      if (!signal.aborted && !acceptRead(next, ticket)) refresh.request();
    })()), later, onError, { gapMs: RECEIPT_GAP_MS, onFailure: () => refresh.request(), onMissed: () => refresh.request(), marks });
    readRefresh.current = refresh;
    readCatchUp.current = catchUp;
    channelReads.current = makeQueue();
    threadReads.current = makeQueue();
    unreadMarks.current = marks;
    return () => {
      archivedLoad.current.cancel();
      readFence.current.reset();
      refresh.dispose();
      channelReads.current?.dispose();
      threadReads.current?.dispose();
      readRefresh.current = null;
      readCatchUp.current = null;
      channelReads.current = null;
      threadReads.current = null;
      unreadMarks.current = null;
    };
  }, [acceptRead]);

  const refreshArchivedChannels = useCallback(async () => {
    const load = archivedLoad.current.begin();
    const request = ++archivedRequest.current;
    const ticket = readFence.current.ticket();
    const next = await api.snapshot(load.signal);
    if (!load.valid() || !readFence.current.current(ticket) || request < archivedAccepted.current) return;
    archivedAccepted.current = request;
    latestArchivedChannelIds.current = next.archivedChannelIds;
    setSnap(previous => previous ? { ...previous, archivedChannelIds: next.archivedChannelIds } : previous);
  }, []);

  /**
   * Applies a `channel-archive` event's state without refetching the snapshot. It
   * counts as the newest accepted archive result, so an older in-flight snapshot or
   * archive-only read cannot undo it. Before any snapshot there is nothing to patch.
   */
  const setArchivedChannel = useCallback((channelId: string, archived: boolean) => {
    const current = latestArchivedChannelIds.current;
    if (!current) return false;
    archivedAccepted.current = ++archivedRequest.current;
    archivedLoad.current.cancel();
    const next = archived ? [...new Set([...current, channelId])].sort() : current.filter(id => id !== channelId);
    latestArchivedChannelIds.current = next;
    setSnap(previous => previous ? { ...previous, archivedChannelIds: next } : previous);
    return true;
  }, []);

  /**
   * A channel as the server now has it (a `channel` event, one the Human just opened or was invited to): in the
   * snapshot at once, without loading it again, and in any snapshot on its way that was read before it.
   */
  const receiveChannel = useCallback((channel: Channel) => {
    if (channelEvents.current.loads > 0) channelEvents.current.received.push(channel);
    setSnap(previous => previous ? { ...previous, channels: upsertChannel(previous.channels, channel) } : previous);
  }, []);
  /** How many `channel` events each channel received, so an HTTP answer they overtook does not undo them. */
  const channelEventCounts = useRef(new Map<string, number>());
  /** A `channel` event: the channel as the server has it now. */
  const receiveChannelEvent = useCallback((channel: Channel) => {
    channelEventCounts.current.set(channel.id, (channelEventCounts.current.get(channel.id) ?? 0) + 1);
    receiveChannel(channel);
  }, [receiveChannel]);
  /**
   * Called as a request that answers with `channelId` (an invite) starts; what it returns takes that answer in, unless
   * a `channel` event of the channel came meanwhile. The answer may be older than such an event (another window invited
   * too), and the server sends the request's own change as an event after it.
   */
  const channelAnswer = useCallback((channelId: string) => {
    const since = channelEventCounts.current.get(channelId) ?? 0;
    return (channel: Channel) => { if ((channelEventCounts.current.get(channel.id) ?? 0) === since) receiveChannel(channel); };
  }, [receiveChannel]);

  /**
   * A `read-state` event: some window (maybe this one) changed the read state; catch up unless it is already here. A
   * Mark unread holds its rows here too, so a receipt this window still owes for them does not read them again.
   */
  const receiveReadState = useCallback((event: ReadStateEvent) => {
    if (event.unreadFrom) unreadMarks.current?.hold(event.unreadFrom.channelId, event.unreadFrom.fromSeq, event.readSeq);
    readCatchUp.current?.event(event);
  }, []);

  /** Full replacement also clears an old worker's work after a task is revised onto a new one. */
  const receiveAgentWork = useCallback((agentWork: Record<string, AgentWork>) => {
    workEvent.current = { version: workEvent.current.version + 1, value: agentWork };
    setSnap(previous => previous ? { ...previous, agentWork } : previous);
  }, []);

  /** A `needs-you` event: the sidebar's count now, and a newer one than any snapshot being fetched. */
  const receiveNeedsYou = useCallback((summary: NeedsYouSummary) => {
    needsYouEvent.current = { version: needsYouEvent.current.version + 1, value: summary };
    setSnap(previous => previous ? { ...previous, needsYou: summary } : previous);
  }, []);

  /**
   * The UI usage counter's setting from a `ui-usage` event or the toggle's answer. Within one server, revisions only
   * move on, so one older than what the page holds (an event and an answer crossing) is dropped.
   */
  const receiveUiUsage = useCallback((policy: UiUsagePolicy) => {
    const held = uiUsageEvent.current.value;
    if (held && policy.revision < held.revision) return;
    uiUsageEvent.current = { version: uiUsageEvent.current.version + 1, value: policy };
    setSnap(previous => previous ? { ...previous, uiUsage: policy } : previous);
  }, []);

  const refreshSnap = useCallback(async () => {
    const load = snapshotLoad.current.begin();
    const workVersion = workEvent.current.version;
    const needsYouVersion = needsYouEvent.current.version;
    const uiUsageVersion = uiUsageEvent.current.version;
    const request = ++archivedRequest.current;
    const ticket = readFence.current.ticket();
    const channels = channelEvents.current, channelsSince = channels.received.length;
    channels.loads++;
    let raw: Snapshot, lateChannels: Channel[];
    try { raw = await api.snapshot(load.signal); } finally {
      lateChannels = channels.received.slice(channelsSince);
      if (--channels.loads === 0) channels.received = [];
    }
    const lateNeedsYou = needsYouEvent.current.version > needsYouVersion ? needsYouEvent.current.value : null;
    const lateUiUsage = uiUsageEvent.current.version > uiUsageVersion ? uiUsageEvent.current.value : null;
    const next = { ...raw, agentWork: workEvent.current.version > workVersion
      ? workEvent.current.value ?? {} : raw.agentWork ?? {},
      needsYou: lateNeedsYou ? currentNeedsYou(raw.needsYou, lateNeedsYou) : raw.needsYou,
      uiUsage: lateUiUsage ?? raw.uiUsage,
      channels: lateChannels.reduce((list, channel) => upsertChannel(list, channel), raw.channels) };
    if (!load.valid() || !readFence.current.current(ticket)) return next;
    // A snapshot no event overtook is the server's setting now, also when it is older (a hive restored from a backup).
    if (!lateUiUsage && raw.uiUsage) uiUsageEvent.current = { ...uiUsageEvent.current, value: raw.uiUsage };
    // A pending/failed archive-only request cannot invalidate usable archive metadata.
    // Only a newer successfully accepted result supersedes this response.
    if (request > archivedAccepted.current) {
      archivedAccepted.current = request;
      latestArchivedChannelIds.current = next.archivedChannelIds;
    }
    // Abort an older archive-only request only once this snapshot has been
    // accepted; if this refresh fails, the pending archive-only request still lands.
    if (archivedRequest.current === request) archivedLoad.current.cancel();
    const accepted = acceptRead(next, ticket);
    setSnap((previous) => ({ ...next, archivedChannelIds: latestArchivedChannelIds.current,
      ...(!accepted && previous ? readFields(previous) : {}) }));
    if (!accepted) readRefresh.current?.request();
    return next;
  }, [acceptRead]);

  return {
    snap, setSnap, readFence, snapshotLoad, archivedLoad, readRefresh, channelReads, threadReads, unreadMarks,
    readTick, reconnectTick, setReconnectTick, acceptRead, refreshSnap, refreshArchivedChannels,
    setArchivedChannel, receiveAgentWork, receiveNeedsYou, receiveUiUsage, receiveChannel, receiveChannelEvent, channelAnswer, receiveReadState,
  };
}

export type HiveSnapshot = ReturnType<typeof useHiveSnapshot>;
