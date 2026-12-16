import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type { createRequestGate } from "../src/shared/read-client.ts";
import type { ActivityItem, ReadStateEvent } from "../src/shared/read-state.ts";
import type { AgentWork, TaskSnapshot } from '../src/shared/tasks.ts';
import type { NeedsYouSummary } from "../src/shared/needs-you.ts";
import type { UiUsagePolicy } from "../src/shared/ui-usage.ts";
import { HUMAN_ID, type Agent, type Channel, type InboxStatus, type Message } from "../src/shared/types.ts";
import { connectWs, type Snapshot } from "./api.ts";
import { applyChannelMessage, recordChannelMessage } from "./channel-state.ts";
import { createThrottle, createUpdateBatch } from "./coalesce.ts";
import { upsertById } from "./labels.ts";
import { holdLivePane, isReadingHistory } from "./pane-window.ts";
import { parseHash, type Sel } from "./selection.ts";
import { selectThread, receiveThreadTask } from './thread-state.ts';
import type { ChannelPane } from "./use-channel-pane.ts";
import type { HiveSnapshot } from "./use-hive-snapshot.ts";
import type { Selection } from "./use-selection.ts";
import type { ThreadPane } from "./use-thread-pane.ts";

/** Roster/queue updates are applied at most once per this window. */
const SNAP_BATCH_MS = 50;
/** Refetch ticks (channel tasks, accounts) run at most once per this window. */
const TICK_MS = 250;
/** Without a `hello` by then (a socket that cannot connect), the hive resyncs anyway (snapshot, open panes) while the socket retries. */
const FIRST_SNAPSHOT_FALLBACK_MS = 5000;

/**
 * Dispatches every WebSocket event into the snapshot, panes, read state and
 * view ticks. Each `hello` (the first connection, a reconnect) or `project`
 * event drops every in-flight read and loads the snapshot from scratch. Bursts
 * of roster events and refetch ticks are coalesced (leading and trailing edge).
 */
export function useRealtime({ selection, hive, channel, thread, inboxLoad, changeSelection, reopenDm, onActivity,
  onMessageUpdate, onLiveEvent, setErr }: {
  selection: Pick<Selection, "selRef" | "threadIdRef" | "viewingThread">;
  hive: HiveSnapshot;
  channel: ChannelPane;
  thread: ThreadPane;
  inboxLoad: MutableRefObject<ReturnType<typeof createRequestGate>>;
  changeSelection: (next: Sel) => void;
  reopenDm: (channelId: string) => void;
  onActivity: (item: ActivityItem) => void;
  /** A message again in a fresher state (an answered question set, a reaction), for views outside the panes (For you). */
  onMessageUpdate?: (message: Message) => void;
  /** Sees every live event first (badges, notifications); it must not change the snapshot or panes. */
  onLiveEvent?: (event: { type: string; payload: unknown }) => void;
  setErr: (error: string) => void;
}) {
  const { selRef, threadIdRef, viewingThread } = selection;
  const { setSnap, readFence, readRefresh, channelReads, threadReads, snapshotLoad, archivedLoad,
    setReconnectTick, refreshSnap, refreshArchivedChannels, setArchivedChannel, receiveAgentWork, receiveNeedsYou,
    receiveUiUsage, receiveReadState } = hive;
  const { paneRef, setPane, channelStream, channelLoad, channelJournal, loadChannel } = channel;
  const { setThreadView, setThreadPane, threadLoad, loadThread, onThreadMessage, onThreadUpdate, showsLive: threadShowsLive } = thread;
  const [live, setLive] = useState(false);
  const [channelTick, setChannelTick] = useState(0);
  const [accountsTick, setAccountsTick] = useState(0);
  /** Bumps when a task or job changed anywhere: the open channel asks again which of its roots are settled. */
  const [settledTick, setSettledTick] = useState(0);
  const tap = useRef(onLiveEvent);
  tap.current = onLiveEvent;
  const updated = useRef(onMessageUpdate);
  updated.current = onMessageUpdate;

  const resetReadConnection = useCallback(() => {
    readFence.current.reset();
    channelLoad.current.cancel();
    channelJournal.current = null;
    threadLoad.current.cancel();
    inboxLoad.current.cancel();
    channelReads.current?.reset();
    threadReads.current?.reset();
    setReconnectTick((value) => value + 1);
    refreshSnap().catch((error) => { if (error?.name !== "AbortError") setErr(String(error)); });
  }, [refreshSnap]);

  useEffect(() => {
    // No snapshot here: the socket's first `hello` loads it (and every pane), once per connection.
    let greeted = false;
    // It resyncs like a hello: the panes loaded at mount may have missed what the silent socket did not deliver.
    const fallback = window.setTimeout(() => { if (!greeted) resetReadConnection(); }, FIRST_SNAPSHOT_FALLBACK_MS);
    const snapUpdates = createUpdateBatch<Snapshot | null>(setSnap, SNAP_BATCH_MS);
    const channelTicks = createThrottle(() => setChannelTick(t => t + 1), TICK_MS);
    const settledTicks = createThrottle(() => setSettledTick(t => t + 1), TICK_MS);
    const accountTicks = createThrottle(() => setAccountsTick(t => t + 1), TICK_MS);
    const off = connectWs((ev) => {
      tap.current?.(ev);
      if (ev.type === "hello") {
        greeted = true;
        // The fresh snapshot supersedes queued roster updates from before the reconnect.
        snapUpdates.cancel();
        resetReadConnection();
        channelTicks.request();
        // An open Accounts sheet may have missed `accounts` events while disconnected.
        accountTicks.request();
        return;
      }
      if (ev.type === "accounts") {
        // The Accounts sheet refetches its list on its tick; the event carries no account data.
        accountTicks.request();
        return;
      }
      if (ev.type === "message") {
        const msg = ev.payload as Message;
        // A root the open channel shows live, or a reply the open thread shows live, is acknowledged by that pane's
        // receipt, which answers with the read state, and Human's own messages change no count: a read state from
        // before either still holds. Any other message (one held back while reading history, a reply to a thread that
        // is not open) makes older read states stale and asks for the read state again. So does a live one whose pane
        // is left before it showed it (the queue's `expect`).
        const pane = paneRef.current;
        const shownLive = msg.threadId === null
          ? pane?.channel.id === msg.channelId && pane.historyThrough === undefined
            && Boolean(channelReads.current?.watches({ channelId: msg.channelId, threadId: null })) && !isReadingHistory(channelStream.current)
          : threadShowsLive(msg.channelId, msg.threadId)
            && Boolean(threadReads.current?.watches({ channelId: msg.channelId, threadId: msg.threadId }));
        recordChannelMessage(channelJournal.current, msg);
        setPane((p) => applyChannelMessage(p && isReadingHistory(channelStream.current) ? holdLivePane(p) : p, msg));
        onThreadMessage(msg);
        if (msg.authorId !== HUMAN_ID && shownLive)
          (msg.threadId === null ? channelReads : threadReads).current?.expect({ channelId: msg.channelId, threadId: msg.threadId }, msg.seq);
        else if (msg.authorId !== HUMAN_ID) {
          readFence.current.observe(msg.seq);
          readRefresh.current?.request();
        }
        reopenDm(msg.channelId);
        return;
      }
      if (ev.type === "activity") {
        onActivity(ev.payload as ActivityItem);
        return;
      }
      // An answered question set arrives like a reaction: its message again, now with the answer. Every view that
      // holds the message takes the new state in place; none adds it, so no loaded page grows past its edge.
      if (ev.type === "reaction" || ev.type === "question") {
        const payload = ev.payload as { message?: Message };
        if (payload.message) {
          recordChannelMessage(channelJournal.current, payload.message, false);
          setPane((p) => applyChannelMessage(p, payload.message!, false));
          onThreadUpdate(payload.message);
          updated.current?.(payload.message);
        }
        return;
      }
      if (ev.type === "agent") {
        const agent = ev.payload as Agent;
        snapUpdates.push((s) => (s ? { ...s, agents: upsertById(s.agents, agent) } : s));
        return;
      }
      if (ev.type === "needs-you") {
        receiveNeedsYou(ev.payload as NeedsYouSummary);
        return;
      }
      if (ev.type === "ui-usage") {
        receiveUiUsage(ev.payload as UiUsagePolicy);
        return;
      }
      if (ev.type === "agent-work") {
        const payload = ev.payload as { agentWork: Record<string, AgentWork> };
        receiveAgentWork(payload.agentWork);
        return;
      }
      if (ev.type === "channel") {
        hive.receiveChannelEvent(ev.payload as Channel);
        return;
      }
      if (ev.type === "queued") {
        const q = ev.payload as { agentId: string; n: number; inbox?: InboxStatus };
        snapUpdates.push((current) => {
          if (!current) return current;
          const previous = current.inbox?.[q.agentId];
          const inbox: InboxStatus = q.inbox ?? {
            awaitingReceipt: previous?.awaitingReceipt ?? 0,
            acknowledgedMessages: previous?.acknowledgedMessages ?? 0,
            lastAcknowledgedAt: previous?.lastAcknowledgedAt ?? null,
            queued: { atLeast: q.n, exact: true },
          };
          return {
            ...current,
            queued: { ...current.queued, [q.agentId]: q.n },
            inbox: { ...current.inbox, [q.agentId]: inbox },
          };
        });
        return;
      }
      if (ev.type === 'read-state') {
        // A window read, marked unread or muted: catch up unless this window has (or is receiving) that state.
        receiveReadState(ev.payload as ReadStateEvent);
        return;
      }
      // A task or job that ends or reopens settles or unsettles task threads, here or in sibling channels, without a
      // new message: the counts and the open channel's muted roots are fetched again.
      if (ev.type === 'task' || ev.type === 'job') {
        readRefresh.current?.request();
        settledTicks.request();
      }
      if (ev.type === 'task') {
        const task = ev.payload as TaskSnapshot;
        if (selRef.current.kind === 'channel' && selRef.current.id === task.channelId) channelTicks.request();
        if (viewingThread(task.channelId, task.id)) {
          setThreadView(view => receiveThreadTask(selectThread(view, task.channelId, task.id), task));
          loadThread(task.channelId, task.id).catch(() => undefined);
        }
        return;
      }
      // A mute in another window changes the read state.
      if (ev.type === 'channel-mute') {
        readRefresh.current?.request();
        return;
      }
      if (ev.type === 'channel-archive') {
        // An archived channel's messages stop counting (and count again when it is unarchived).
        readRefresh.current?.request();
        const payload = ev.payload as { channelId: string; archived?: boolean };
        // Archive/unarchive also changes navigation for channels that are not currently selected.
        // The event carries the new state; refetch only without it (or before the first snapshot).
        if (typeof payload.archived !== "boolean" || !setArchivedChannel(payload.channelId, payload.archived))
          refreshArchivedChannels().catch(error => { if (error?.name !== "AbortError") setErr(String(error.message || error)); });
        if (selRef.current.kind === 'channel' && selRef.current.id === payload.channelId) {
          channelTicks.request();
          if (threadIdRef.current) loadThread(payload.channelId, threadIdRef.current).catch(() => undefined);
        }
        return;
      }
      if (ev.type === "project") {
        snapUpdates.cancel();
        resetReadConnection();
        return;
      }
    }, setLive);
    const onHash = () => changeSelection(parseHash());
    window.addEventListener("hashchange", onHash);
    return () => {
      off();
      window.clearTimeout(fallback);
      snapUpdates.cancel();
      channelTicks.cancel();
      settledTicks.cancel();
      accountTicks.cancel();
      channelLoad.current.cancel();
      channelJournal.current = null;
      threadLoad.current.cancel();
      snapshotLoad.current.cancel();
      archivedLoad.current.cancel();
      inboxLoad.current.cancel();
      window.removeEventListener("hashchange", onHash);
    };
  }, [loadChannel, refreshSnap, refreshArchivedChannels, setArchivedChannel, resetReadConnection, changeSelection, onThreadMessage, onThreadUpdate,
    threadShowsLive, viewingThread, loadThread, setThreadPane]);

  return { live, channelTick, accountsTick, settledTick };
}
