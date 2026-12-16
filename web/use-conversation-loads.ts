import { useEffect } from "react";
import type { ChannelPane } from "./use-channel-pane.ts";
import type { HiveSnapshot } from "./use-hive-snapshot.ts";
import type { ThreadPane } from "./use-thread-pane.ts";

/**
 * (Re)loads the selected channel and thread whenever the selection or the
 * connection changes, and acknowledges only the panes React committed for it.
 */
export function useConversationLoads({ selectedChannelId, threadId, missingChannel, searching, hive, channel, thread, setErr, receipts = true }: {
  selectedChannelId: string | null;
  threadId: string | null;
  missingChannel: boolean;
  /** The search desk covers the channel pane: nothing in it counts as read. */
  searching: boolean;
  hive: Pick<HiveSnapshot, "channelReads" | "threadReads" | "reconnectTick">;
  channel: ChannelPane;
  thread: ThreadPane;
  setErr: (error: string) => void;
  /** False while nothing may be acknowledged yet: the start has not settled where it lands. */
  receipts?: boolean;
}) {
  const { channelReads, threadReads, reconnectTick } = hive;
  const { pane, setPane, channelLoad, channelJournal, channelRefreshIntent, loadChannel } = channel;
  const { threadPane, setThreadPane, threadLoad, loadThread } = thread;

  useEffect(() => {
    if (!selectedChannelId || missingChannel) {
      channelLoad.current.cancel();
      channelJournal.current = null;
      channelRefreshIntent.current = null;
      setPane(null);
      return;
    }
    loadChannel(selectedChannelId).catch((e) => { if (e?.name !== "AbortError") setErr(String(e)); });
  }, [selectedChannelId, loadChannel, missingChannel, reconnectTick]);

  useEffect(() => {
    if (!threadId || !selectedChannelId || missingChannel) {
      threadLoad.current.cancel();
      setThreadPane(null);
      return;
    }
    loadThread(selectedChannelId, threadId).catch((e) => { if (e?.name !== "AbortError") setErr(String(e)); });
  }, [threadId, selectedChannelId, missingChannel, loadThread, reconnectTick]);

  // A read receipt is sent only after React committed a pane belonging to the
  // current selection, and once the start has settled where it lands. HTTP GETs
  // and obsolete panes cannot acknowledge content.
  useEffect(() => {
    const valid = receipts && !searching && !missingChannel && selectedChannelId && pane?.channel.id === selectedChannelId && pane.threadId === null;
    channelReads.current?.update(valid ? { channelId: selectedChannelId, threadId: null } : null,
      valid ? pane.messages.filter((m) => m.authorId !== "human").map((m) => m.seq) : []);
  }, [pane, selectedChannelId, missingChannel, searching, reconnectTick, receipts]);
  useEffect(() => {
    const valid = receipts && !missingChannel && selectedChannelId && threadId && threadPane?.channel.id === selectedChannelId && threadPane.threadId === threadId;
    threadReads.current?.update(valid ? { channelId: selectedChannelId, threadId } : null,
      valid ? threadPane.messages.filter((m) => m.authorId !== "human").map((m) => m.seq) : []);
  }, [threadPane, selectedChannelId, threadId, missingChannel, reconnectTick, receipts]);
}
