import { Check, CircleDot, Link, MessageSquareText, MessagesSquare } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import type { Message } from "../src/shared/types.ts";
import { Attachments } from "./Attachments.tsx";
import { Avatar } from "./Avatar.tsx";
import { Markdown } from "./markdown.tsx";
import { PullRequestNotice } from "./PullRequestNotice.tsx";
import { formatTime } from "./message-stream.ts";
import { QuestionAnswerCard, QuestionCard } from "./QuestionCard.tsx";
import { hashFor } from "./selection.ts";
import { TaskEventCard } from "./StreamCards.tsx";
import { trackUi } from "./ui-usage.ts";

const LONG_PRESS_MS = 450;
/** Whole KB below 1 MiB, as before; MB above, since attachments go up to 512 MB. */
/** A link that reopens the message: its thread (or the thread it starts) in its channel. */
export function messageLink(m: Pick<Message, "id" | "channelId" | "threadId">): string {
  return `${location.origin}${location.pathname}#${hashFor({ kind: "channel", id: m.channelId, thread: m.threadId ?? m.id })}`;
}

/**
 * One message row. `grouped` hides the header of a follow-up from the same author (time on hover);
 * system messages render as a centered line (a watched pull request's report with its icon and link), task events as
 * compact cards, a question set as the card Human answers
 * and its answer as a summary of the choices. `threadOpen` highlights the reply
 * summary while that thread is open beside the stream. Reactions (added by agents) show read-only.
 * Memoized: a row re-renders only when its message, counts or (stable) handlers change, so keep props
 * primitive or stable (see MessageRow).
 */
export const Msg = memo(function Msg({
  m,
  replies,
  grouped = false,
  threadOpen = false,
  taskRoute,
  settled = false,
  onThread,
  actions = false,
  onMarkUnread,
}: {
  m: Message;
  replies: number;
  grouped?: boolean;
  threadOpen?: boolean;
  /** "Assigner → Worker" for a task event, resolved by the caller. */
  taskRoute?: string;
  /** The root of a settled task thread (its task and job ended): drawn muted, it no longer counts as unread. */
  settled?: boolean;
  onThread?: (anchor: HTMLElement) => void;
  /** Shows the toolbar of a chat message (reply in thread, copy link, mark unread) on hover, focus or long press. */
  actions?: boolean;
  onMarkUnread?: (m: Message) => void;
}) {
  const row = useRef<HTMLElement>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const press = useRef<number | null>(null);
  const time = formatTime(m.createdAt);
  const stamp = new Date(m.createdAt);

  // Touch has no hover: a long press opens the toolbar until the next touch elsewhere.
  useEffect(() => {
    if (!toolsOpen) return;
    const close = (event: PointerEvent) => {
      if (!row.current?.contains(event.target as Node)) setToolsOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [toolsOpen]);
  useEffect(() => () => { if (press.current !== null) window.clearTimeout(press.current); }, []);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (m.kind === "system") {
    return (
      <article className="msg sys kind-system" tabIndex={-1} data-message-seq={m.seq}>
        <p>
          {m.pullRequest ? <PullRequestNotice event={m.pullRequest} body={m.body} /> : <span>{m.body}</span>}
          <time dateTime={stamp.toISOString()} title={stamp.toLocaleString()}>{time}</time>
        </p>
      </article>
    );
  }

  const placed = (m.reactions ?? []).filter((r) => r.count > 0);
  const open = onThread ? () => row.current && onThread(row.current) : undefined;
  const done = () => setToolsOpen(false);
  const cancelPress = () => { if (press.current !== null) { window.clearTimeout(press.current); press.current = null; } };
  const tools = m.kind === "chat" && actions;
  const showHeader = !grouped;
  return (
    <article
      ref={row}
      data-message-seq={m.seq}
      className={`msg role-${m.authorRole} kind-${m.kind} ${grouped ? "grouped" : ""} ${toolsOpen ? "tools-open" : ""} ${settled ? "settled" : ""}`}
      // Focusable so a tap on touch screens reveals the toolbar (:focus-within), as hover does with a mouse. A row with
      // actions is also a tab stop: Tab reaches it, which shows its toolbar, and the next Tab enters the toolbar.
      tabIndex={tools ? 0 : -1}
      onPointerDown={tools ? (event) => {
        if (event.pointerType !== "touch") return;
        cancelPress();
        press.current = window.setTimeout(() => { press.current = null; setToolsOpen(true); }, LONG_PRESS_MS);
      } : undefined}
      onPointerUp={tools ? cancelPress : undefined}
      onPointerCancel={tools ? cancelPress : undefined}
      onContextMenu={tools ? (event) => { if (toolsOpen) event.preventDefault(); } : undefined}
    >
      {showHeader ? <Avatar name={m.authorName} role={m.authorRole} /> : (
        <time className="gutter-time" dateTime={stamp.toISOString()} title={stamp.toLocaleString()}>{time}</time>
      )}
      <div>
        {showHeader && (
          <div className="msg-h">
            <strong>{m.authorName}</strong>
            <span className="role">{m.authorRole}</span>
            <time dateTime={stamp.toISOString()} title={stamp.toLocaleString()}>{time}</time>
          </div>
        )}
        {m.questionSet ? <QuestionCard m={m} />
          : m.questionAnswer ? <QuestionAnswerCard answer={m.questionAnswer} files={m.attachments} />
          : m.taskEvent ? <TaskEventCard envelope={m.taskEvent} route={taskRoute} body={m.body} onOpen={open} />
          : m.body && <Markdown body={m.body} />}
        {/* A question set and its answer show their files on their cards (docs/questions.md#files). */}
        {!m.questionSet && !m.questionAnswer && (m.attachments?.length ?? 0) > 0 && <Attachments items={m.attachments!} />}
        {m.kind === "chat" && placed.length > 0 && (
          <div className="reacts">
            {placed.map((hit) => (
              <span key={hit.emoji} className="react">
                {hit.emoji}
                <em>{hit.count}</em>
              </span>
            ))}
          </div>
        )}
        {onThread && m.kind === "chat" && replies > 0 && (
          <button type="button" className={threadOpen ? "replies open" : "replies"} onClick={(event) => onThread(event.currentTarget)}>
            <MessagesSquare size={14} aria-hidden="true" />
            {`${replies} ${replies === 1 ? "reply" : "replies"}`}
          </button>
        )}
        {tools && (
          <div className="msg-tools" role="toolbar" aria-label="Message actions">
            {onThread && (
              <button type="button" className="tool-btn" aria-label="Reply in thread" title="Reply in thread"
                onClick={() => { done(); open?.(); }}><MessageSquareText size={16} aria-hidden="true" /></button>
            )}
            <button type="button" className="tool-btn" aria-label="Copy link" title={copied ? "Copied" : "Copy link"}
              onClick={() => {
                done();
                trackUi("action.message.copy-link");
                void navigator.clipboard?.writeText(messageLink(m)).then(() => setCopied(true), () => undefined);
              }}>{copied ? <Check size={16} aria-hidden="true" /> : <Link size={16} aria-hidden="true" />}</button>
            {onMarkUnread && (
              <button type="button" className="tool-btn" aria-label="Mark unread" title="Mark unread from here"
                onClick={() => { done(); onMarkUnread(m); }}><CircleDot size={16} aria-hidden="true" /></button>
            )}
          </div>
        )}
      </div>
    </article>
  );
});
