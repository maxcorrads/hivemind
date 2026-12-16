import { useEffect, useRef } from "react";
import type { NeedsYouFinishedThread } from "../src/shared/needs-you.ts";
import { api, ApiError } from "./api.ts";
import type { ThreadPane } from "./use-thread-pane.ts";

/**
 * A finished job leaves Needs you once Human has opened its thread (docs/needs-you.md#finished-jobs), by any route:
 * Open thread on its card, a result link, Tasks, a link or the address. Like a read receipt, the finish is marked seen
 * only once React has committed that thread's pane for the current selection, never on the way there: a thread that
 * fails to load, or a channel that is not there, marks nothing.
 *
 * Only the finishes listed when the thread was opened are marked, each at its own revision (409: it ran again or
 * finished again since, so what Human saw is no longer listed). One that arrives while the thread stays open waits for
 * the next time Human opens it: the app may stay on a thread nobody is looking at. A mark that fails is reported and
 * tried again on the next update of the open thread (a message, a reconnect, a new summary).
 */
export function useFinishedJobsSeen({ finished, selectedChannelId, threadId, missingChannel, thread, reconnectTick, setErr }: {
  /** The summary's finished threads; undefined until a snapshot brought them. */
  finished: NeedsYouFinishedThread[] | undefined;
  selectedChannelId: string | null;
  threadId: string | null;
  missingChannel: boolean;
  thread: Pick<ThreadPane, "threadPane">;
  reconnectTick: number;
  setErr: (error: string) => void;
}) {
  const { threadPane } = thread;
  /** The thread shown now, and the finishes to mark for it: null until the summary is known. */
  const opened = useRef<{ key: string; due: NeedsYouFinishedThread[] | null; sending: Set<NeedsYouFinishedThread> } | null>(null);
  useEffect(() => {
    const shown = !missingChannel && selectedChannelId && threadId && threadPane?.channel.id === selectedChannelId &&
      threadPane.threadId === threadId;
    const key = shown ? JSON.stringify([selectedChannelId, threadId]) : null;
    if (opened.current?.key !== key) opened.current = key ? { key, due: null, sending: new Set() } : null;
    const open = opened.current;
    if (!open) return;
    // Opened before any snapshot brought the summary: what it lists when it comes is what was there when it opened.
    if (!open.due) {
      if (!finished) return;
      open.due = finished.filter(entry => entry.channelId === selectedChannelId && entry.threadId === threadId);
    }
    for (const finish of open.due) {
      if (open.sending.has(finish)) continue;
      open.sending.add(finish);
      const done = () => { open.due = (open.due ?? []).filter(entry => entry !== finish); };
      api.seeJob(finish.jobId, finish.finishedRevision).then(done, (error: unknown) => {
        if (error instanceof ApiError && (error.status === 404 || error.status === 409)) return done();
        open.sending.delete(finish);
        setErr(`A finished job could not be marked seen: ${String((error as Error)?.message ?? error)}`);
      });
    }
  }, [threadPane, selectedChannelId, threadId, missingChannel, finished, reconnectTick, setErr]);
}
