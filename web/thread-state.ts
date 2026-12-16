import type { Message, Thread } from '../src/shared/types.ts';
import type { TaskSnapshot } from '../src/shared/tasks.ts';
import { ApiError, type ChannelPayload, type UnreadTarget } from './api.ts';
import type { Sel } from './selection.ts';
import { retainNewest } from '../src/shared/realtime.ts';
import { boundLivePane } from './pane-window.ts';
import { mergeConfirmations } from './message-confirmations.ts';

/** Only the selected thread is retained; live events can precede its first HTTP response. */
export type ThreadView = {
  channelId: string;
  threadId: string;
  pane: ChannelPayload | null;
  pendingMessages: Message[];
  pendingTask?: TaskSnapshot;
  historyTruncated?: boolean;
  // Navigation intent outlives a single GET (replacement, reconnect or failure).
  returnToLive?: boolean;
  /** Owner of a pending unread jump, retained on failure until superseded. */
  unreadJump?: UnreadTarget;
  confirmations?: Message[];
  pendingLoad?: {
    id: number; liveMessages: Message[]; liveThread?: Thread; truncated?: boolean;
    /** Fresher states of messages (a reaction, an answered question set) for the page this load returns, never new rows. */
    liveUpdates?: Message[];
  };
};

export function selectThread(view: ThreadView | null, channelId: string, threadId: string): ThreadView {
  return view?.channelId === channelId && view.threadId === threadId ? view :
    { channelId, threadId, pane: null, pendingMessages: [] };
}

export function beginThreadLoad(
  view: ThreadView | null, channelId: string, threadId: string, requestId: number,
  returnToLive = false, confirmations: Message[] = [], unreadJump?: UnreadTarget,
): ThreadView {
  let current = selectThread(view, channelId, threadId);
  for (const message of confirmations) current = receiveThreadConfirmation(current, message);
  return { ...current, unreadJump, returnToLive: returnToLive || current.returnToLive,
    pendingLoad: { id: requestId, liveMessages: [] } };
}

/** Explicit history navigation cancels automatic return-to-live, not retained ACKs. */
export function cancelThreadLoad(view: ThreadView | null, unreadJump?: UnreadTarget): ThreadView | null {
  // A queued cleanup may run after a newer jump, send or explicit live load.
  if (unreadJump && view?.unreadJump !== unreadJump) return view;
  return view ? { ...view, unreadJump: undefined, pendingLoad: undefined, returnToLive: undefined } : view;
}

export function failThreadLoad(view: ThreadView | null, requestId: number): ThreadView | null {
  return view?.pendingLoad?.id === requestId ? { ...view, pendingLoad: undefined } : view;
}

export function reconcileTask(current: TaskSnapshot | undefined, incoming: TaskSnapshot | undefined): TaskSnapshot | undefined {
  if (!current) return incoming;
  if (!incoming) return current;
  if (current.id !== incoming.id || current.channelId !== incoming.channelId) return incoming;
  const latest = incoming.revision >= current.revision ? incoming : current;
  // ACK does not increment revision. Keep it only for the same dispatch; a revised
  // contract/reassignment must still reset receipt, even if its state looks earlier.
  if (current.dispatchSeq !== incoming.dispatchSeq || current.workerId !== incoming.workerId) return latest;
  const receivedAt = latest.receivedAt ?? current.receivedAt ?? incoming.receivedAt;
  return receivedAt === latest.receivedAt ? latest : {
    ...latest, receivedAt, state: latest.state === 'sent' ? 'delivered' : latest.state,
  };
}

function belongs(view: ThreadView, message: Message): boolean {
  return message.channelId === view.channelId && (message.id === view.threadId || message.threadId === view.threadId);
}

function mergeMessages(earlier: Message[], later: Message[]): Message[] {
  const byId = new Map(earlier.map(message => [message.id, message]));
  for (const message of later) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/** Preserve fresher displayed metadata; ACKs never enter the in-flight live journal. */
export function receiveThreadConfirmation(view: ThreadView, message: Message): ThreadView {
  if (!belongs(view, message)) return view;
  const confirmations = mergeConfirmations(view.confirmations ?? [], [message]);
  if (!view.pane) {
    const pending = retainNewest(mergeMessages([message], view.pendingMessages));
    return { ...view, confirmations, pendingMessages: pending.items,
      historyTruncated: view.historyTruncated || pending.truncated };
  }
  return { ...view, confirmations,
    pane: boundLivePane({ ...view.pane, messages: mergeMessages([message], view.pane.messages) }) };
}

export function receiveThreadMessage(view: ThreadView, message: Message): ThreadView {
  if (!belongs(view, message)) return view;
  const live = view.pendingLoad && retainNewest(mergeMessages(view.pendingLoad.liveMessages, [message]));
  const pendingLoad = view.pendingLoad && live && {
    ...view.pendingLoad, liveMessages: live.items, truncated: view.pendingLoad.truncated || live.truncated,
  };
  if (!view.pane) {
    const pending = retainNewest(mergeMessages(view.pendingMessages, [message]));
    return { ...view, pendingLoad, pendingMessages: pending.items, historyTruncated: view.historyTruncated || pending.truncated };
  }
  return { ...view, pendingLoad, pane: boundLivePane({ ...view.pane, messages: mergeMessages(view.pane.messages, [message]) }) };
}

/** Each loaded message that `updates` holds a fresher state of, in its place; messages that are not loaded stay out. */
function replaceLoaded(messages: Message[], updates: readonly Message[]): Message[] {
  if (!updates.length) return messages;
  const byId = new Map(updates.map(message => [message.id, message]));
  return messages.some(message => byId.has(message.id)) ? messages.map(message => byId.get(message.id) ?? message) : messages;
}

/**
 * A message of the thread again, in a fresher state (a reaction, a question set answered elsewhere). It replaces the
 * loaded copy and is never inserted: an update to a message outside the loaded page must not move the page's edge,
 * or "Load earlier" would skip what lies between. A load in flight applies it to the page it returns.
 */
export function receiveThreadUpdate(view: ThreadView, message: Message): ThreadView {
  if (!belongs(view, message)) return view;
  const pendingLoad = view.pendingLoad && {
    ...view.pendingLoad, liveUpdates: [...(view.pendingLoad.liveUpdates ?? []).filter(item => item.id !== message.id), message],
  };
  const pendingMessages = replaceLoaded(view.pendingMessages, [message]);
  const loaded = view.pane ? replaceLoaded(view.pane.messages, [message]) : null;
  const pane = view.pane && loaded !== view.pane.messages ? { ...view.pane, messages: loaded! } : view.pane;
  if (!pendingLoad && pendingMessages === view.pendingMessages && pane === view.pane) return view;
  return { ...view, pendingLoad, pendingMessages, pane };
}

/** A status event belongs to the selected thread, including while HTTP is pending. */
export function receiveThreadStatus(view: ThreadView, thread: Thread): ThreadView {
  if (view.channelId !== thread.channelId || view.threadId !== thread.id) return view;
  const pendingLoad = view.pendingLoad ? { ...view.pendingLoad, liveThread: thread } : undefined;
  return { ...view, pendingLoad, pane: view.pane ? {
    ...view.pane, threads: [...view.pane.threads.filter(item => item.id !== thread.id), thread],
  } : null };
}

export function receiveThreadTask(view: ThreadView, task: TaskSnapshot): ThreadView {
  if (view.channelId !== task.channelId || view.threadId !== task.id) return view;
  if (!view.pane) return { ...view, pendingTask: reconcileTask(view.pendingTask, task) };
  return { ...view, pane: { ...view.pane, task: reconcileTask(view.pane.task, task) } };
}

export function receiveThreadSnapshot(view: ThreadView | null, threadId: string, data: ChannelPayload, requestId: number, holdThrough?: number): ThreadView | null {
  if (!view || view.channelId !== data.channel.id || view.threadId !== threadId || view.pendingLoad?.id !== requestId) return view;
  const returnToLive = view.returnToLive;
  const currentMessages = returnToLive ? [] : view.pane?.messages ?? view.pendingMessages;
  // HTTP refreshes pre-request metadata (including missed reactions while offline).
  // Only live updates received during THIS request take precedence over its snapshot.
  const messages = replaceLoaded(mergeMessages(
    mergeMessages(mergeMessages(view.confirmations ?? [], currentMessages), data.messages),
    view.pendingLoad.liveMessages,
  ), view.pendingLoad.liveUpdates ?? []);
  const liveThread = view.pendingLoad.liveThread;
  const threads = liveThread ? [...data.threads.filter(thread => thread.id !== liveThread.id), liveThread] : data.threads;
  return {
    ...view, pendingMessages: [], pendingTask: undefined, pendingLoad: undefined,
    historyTruncated: undefined, returnToLive: undefined, unreadJump: undefined, confirmations: undefined,
    pane: boundLivePane({ ...data, threads, historyThrough: holdThrough ?? (returnToLive ? undefined : view.pane?.historyThrough),
      unreadTarget: !returnToLive && view.pane?.historyThrough !== undefined ? view.pane.unreadTarget : undefined,
      deferredLive: holdThrough !== undefined ? Boolean(data.hasNewer) : returnToLive ? undefined : view.pane?.deferredLive,
      messages: messages.filter(message => belongs(view, message)),
      hasOlder: data.hasOlder || (!returnToLive && view.historyTruncated) || view.pendingLoad.truncated,
      task: reconcileTask(view.pane?.task ?? view.pendingTask, data.task) }),
  };
}

/**
 * Where to go when a thread was opened under a channel it does not belong to (#224): the server answers 409 with the
 * owning channel and root. Null for every other failure, and when the answer names the channel already open.
 */
export function threadRedirect(error: unknown, channelId: string): Sel | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const owner = error.body?.channelId, root = error.body?.threadId;
  if (typeof owner !== 'string' || typeof root !== 'string' || owner === channelId) return null;
  return { kind: 'channel', id: owner, thread: root };
}
