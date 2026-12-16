import { Fragment, useCallback, useMemo, useRef } from "react";
import { X } from "lucide-react";
import type { Agent, Message } from "../src/shared/types.ts";
import { api, type ChannelPayload } from "./api.ts";
import { Composer } from "./Composer.tsx";
import { channelTitle } from "./labels.ts";
import { BackButton } from "./MobileNav.tsx";
import { MessageRow } from "./MessageRow.tsx";
import { streamRows } from "./message-stream.ts";
import { StreamDivider } from "./StreamCards.tsx";
import { TaskCard, TaskChip } from './TaskCard.tsx';
import type { useSend } from "./use-send.ts";
import type { ThreadPane } from "./use-thread-pane.ts";

/** The open side thread: task state, paged replies and the reply composer. */
export function ThreadAside({ channelId, threadId, threadPane, thread, onClose, projectAgents, compose }: {
  channelId: string;
  threadId: string;
  threadPane: ChannelPayload;
  thread: ThreadPane;
  onClose: () => void;
  projectAgents: Agent[];
  compose: ReturnType<typeof useSend>;
}) {
  const { threadStream, onThreadMessage } = thread;
  const touchY = useRef<number | null>(null);
  const scrollbarY = useRef<number | null>(null);
  const onReact = useCallback((m: Message, emoji: string) => {
    void api.react(m.seq, emoji, !m.reactions?.some(reaction => reaction.emoji === emoji && reaction.mine))
      .then((r) => onThreadMessage(r.message));
  }, [onThreadMessage]);
  const { sendThread } = compose;
  const onSend = useCallback((body: string, files: File[]) => sendThread(threadId, body, files), [sendThread, threadId]);
  const rows = useMemo(() => streamRows(threadPane.messages), [threadPane.messages]);
  // The snapshot's count misses live replies and a paged pane misses older ones: show the larger.
  const loadedReplies = threadPane.messages.filter((m) => m.threadId === threadId).length;
  const replyCount = Math.max(threadPane.replyCounts[threadId] ?? 0, loadedReplies);
  const firstReply = rows.findIndex((row) => row.type === "message" && row.message.threadId === threadId);
  return (
    <aside className="thread">
      <header className="desk-h thread-h">
        <BackButton label="Back to channel" onBack={onClose} />
        <div>
          <h1>Thread<span className="sr-only"> · </span><span className="thread-where">{channelTitle(threadPane.channel)}</span></h1>
        </div>
        <div className="thread-tools">
          {threadPane.task && <TaskChip state={threadPane.task.state} />}
          <button type="button" className="icon-btn thread-close" aria-label="Close thread" title="Close thread" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </header>
      {threadPane.historyThrough !== undefined && (
        <button type="button" className="older" onClick={() => thread.refreshThread(channelId, threadId)}>
          {threadPane.deferredLive ? "New replies — refresh thread" : "Refresh thread"}
        </button>
      )}
      <div className="stream" role="log" aria-label="Thread replies" ref={threadStream}
        onWheel={(event) => thread.onThreadScrollIntent(event.deltaY)}
        onTouchStart={(event) => { touchY.current = event.touches[0]?.clientY ?? null; }}
        onTouchMove={(event) => {
          const y = event.touches[0]?.clientY;
          if (y !== undefined && touchY.current !== null && Math.abs(y - touchY.current) > 4) {
            thread.onThreadScrollIntent(y < touchY.current ? 1 : -1);
            touchY.current = y;
          }
        }}
        onTouchEnd={() => { touchY.current = null; }}
        onPointerDown={(event) => {
          // The scrollbar targets the stream itself; clicks on rows/buttons do not imply scrolling.
          if (event.target === event.currentTarget && event.clientX >= event.currentTarget.getBoundingClientRect().right - 24) {
            scrollbarY.current = event.clientY;
            thread.onThreadScrollIntent();
          }
        }}
        onPointerMove={(event) => {
          if (scrollbarY.current !== null && event.buttons && Math.abs(event.clientY - scrollbarY.current) > 3) {
            thread.onThreadScrollIntent(event.clientY > scrollbarY.current ? 1 : -1);
            scrollbarY.current = event.clientY;
          }
        }}
        onPointerUp={() => { scrollbarY.current = null; }}
        onPointerCancel={() => { scrollbarY.current = null; }}
        onKeyDown={(event) => {
          if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key))
            thread.onThreadScrollIntent(["ArrowDown", "PageDown", "End", " "].includes(event.key) ? 1 : -1);
        }}
        onScroll={thread.onThreadScroll}>
        {threadPane.task && <TaskCard task={threadPane.task} />}
        {threadPane.hasOlder && (
          <button type="button" className="older" onClick={() => thread.loadEarlier(threadPane, channelId, threadId)}>
            Load earlier replies
          </button>
        )}
        {rows.map((row, index) => row.type === "date" ? <StreamDivider key={row.key} label={row.label} /> : row.type === "new" ? null : (
          <Fragment key={row.key}>
            {index === firstReply && <RepliesDivider count={replyCount} />}
            <MessageRow m={row.message} grouped={row.grouped && index !== firstReply} replies={0} onReact={onReact}
              taskRoute={row.message.taskEvent && threadPane.task?.id === row.message.taskEvent.taskId
                ? `${threadPane.task.assignerName} → ${threadPane.task.workerName}` : undefined} />
          </Fragment>
        ))}
        {threadPane.hasNewer && (
          <button type="button" className="older" onClick={() => thread.loadNewer(threadPane, channelId, threadId)}>
            Load more replies
          </button>
        )}
        <div />
      </div>
      <Composer
        agents={projectAgents}
        placeholder="Reply in thread…"
        onSend={onSend}
        compact
      />
    </aside>
  );
}

/** "N replies" and a hairline, between the root message and its first reply. */
function RepliesDivider({ count }: { count: number }) {
  const label = `${count} ${count === 1 ? "reply" : "replies"}`;
  return <div className="thread-replies" role="separator" aria-label={label}><span>{label}</span></div>;
}
