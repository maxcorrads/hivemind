import { useState } from "react";
import { AtSign, CheckCheck, ListChecks, MessageSquare, MessagesSquare } from "lucide-react";
import type { ActivityItem, ActivityReason } from "../src/shared/read-state.ts";
import type { Agent, Channel, Message } from "../src/shared/types.ts";
import { ACTIVITY_FILTERS, REASON_LABELS, type ActivityFilter } from "./activity.ts";
import { dayLabel, formatTime } from "./message-stream.ts";
import { Msg } from "./Msg.tsx";
import type { InboxBox } from "./selection.ts";
import { trackUi } from "./ui-usage.ts";

const REASON_ICON: Record<ActivityReason, typeof AtSign> = {
  direct: MessageSquare, mention: AtSign, thread: MessagesSquare, task: ListChecks, update: MessagesSquare,
};

/** What an open question set asks, in one line: "Forge asks for authorization", "Atlas asks you 2 questions". */
export function questionAsk(m: Message): string {
  const set = m.questionSet!;
  if (set.authorization) return `${m.authorName} asks for authorization`;
  return `${m.authorName} asks you ${set.questions.length === 1 ? "a question" : `${set.questions.length} questions`}`;
}

/** Today's entries show the time, older ones the day ("Yesterday", a date). */
function when(at: number) {
  return new Date(at).toDateString() === new Date().toDateString() ? formatTime(at) : dayLabel(at);
}

export function Inbox({ box, items, unread, filter, loading = false, failed = false, hasMore, channels, agents, onBox, onFilter, onOpen,
  onOlder, onMarkSeen, onMarkMessage, onNeedsYou }: {
  box: InboxBox;
  /** The first page of this view has not arrived yet. */
  loading?: boolean;
  /** The first page of this view could not be loaded (the error banner offers a retry). */
  failed?: boolean;
  items: ActivityItem[];
  /** Unread For you entries in this project: the sidebar badge. */
  unread: number;
  filter: ActivityFilter;
  hasMore: boolean;
  channels: Channel[];
  agents: Agent[];
  onBox: (box: InboxBox) => void;
  onFilter: (filter: ActivityFilter) => void;
  onOpen: (item: ActivityItem) => void;
  onOlder: () => void;
  onMarkSeen: () => void;
  onMarkMessage: (item: ActivityItem) => Promise<void>;
  /** Opens Needs you, where an open question set is answered (its full card stays in its thread too). */
  onNeedsYou: () => void;
}) {
  const [expanded, setExpanded] = useState<string[]>([]);
  const [marking, setMarking] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  return <>
    <header className="desk-h inbox-header">
      <div className="inbox-title">
        <div>
          <h1>For you</h1>
          <p>{box === "all"
            ? "Direct messages, mentions, replies in your threads and tasks for you — read and unread, on every device."
            : "Unread direct messages, mentions, replies in your threads and tasks for you."}</p>
        </div>
        {unread > 0 && <button type="button" className="btn" onClick={onMarkSeen}><CheckCheck size={14} aria-hidden="true" />Mark all read</button>}
      </div>
      <div className="inbox-bar">
        <div className="seg inbox-tabs" role="group" aria-label="Read status">
          <button type="button" className={box === "unread" ? "on" : ""} aria-pressed={box === "unread"} onClick={() => onBox("unread")}>
            Unread{unread > 0 && <em className="inbox-count">{unread}</em>}
          </button>
          <button type="button" className={box === "all" ? "on" : ""} aria-pressed={box === "all"} onClick={() => onBox("all")}>Activity</button>
        </div>
        <i className="inbox-bar-rule" aria-hidden="true" />
        <div className="inbox-filters" role="group" aria-label="Activity type">
          {ACTIVITY_FILTERS.map(({ value, label }) =>
            <button key={value} type="button" className={`filter-chip ${filter === value ? "on" : ""}`} aria-pressed={filter === value}
              onClick={() => { trackUi(`action.for-you.filter.${value}`); onFilter(value); }}>{label}</button>)}
        </div>
      </div>
    </header>
    <div className="stream inbox-stream">
      {error && <p className="inbox-error" role="alert">{error}</p>}
      {loading ? <div className="loading" role="status">{box === "all" ? "Loading activity…" : "Loading unread messages…"}</div>
        : failed && items.length === 0 ? <div className="empty">{box === "all" ? "Activity could not be loaded." : "Unread messages could not be loaded."}</div>
        : items.length === 0 && <div className="empty">{filter !== "all" ? "Nothing of this type." : box === "all" ? "No activity yet." : "You're all caught up."}</div>}
      {items.map(item => {
        const m = item.message;
        const ch = channels.find(c => c.id === m.channelId);
        const isExpanded = expanded.includes(m.id);
        const Icon = REASON_ICON[item.reason];
        const stamp = new Date(m.createdAt);
        const markRead = !item.read && <button type="button" className="text-btn" disabled={marking.includes(m.id)} onClick={() => {
          trackUi("action.for-you.mark-read"); setMarking(ids => [...ids, m.id]); setError(null);
          onMarkMessage(item).catch(err => setError(String(err.message || err))).finally(() => setMarking(ids => ids.filter(id => id !== m.id)));
        }}>{marking.includes(m.id) ? "Marking…" : "Mark read"}</button>;
        // An open question set is answered in Needs you (or in its thread): here it is one line. An authorization request
        // the rules leave to a brain is not in Needs you until it escalates: the line names that brain and opens the
        // thread, where Human may still decide it first.
        const deciding = m.questionSet?.approver && !m.questionSet.approver.escalated ? m.questionSet.approver : undefined;
        if (m.questionSet?.status === "open") return <article key={m.id}
          className={`inbox-item inbox-card inbox-ask ${item.read ? "read" : "unread"}`} aria-label={questionAsk(m)}>
          <i className="inbox-dot" aria-hidden="true" />
          <p className="inbox-ask-line">
            <strong>{questionAsk(m)}</strong>
            {/* A DM is the asking agent's own: its name says where. */}
            {ch?.type !== "dm" && <span className="inbox-ask-where"> in {ch ? `#${ch.name}` : "a conversation"}</span>}
            {" · "}{deciding
              ? <><span className="inbox-ask-where">Waiting for <bdi>{deciding.name}</bdi></span>{" · "}
                <button type="button" className="text-btn inbox-open" onClick={() => onOpen(item)}>Open thread</button></>
              : <button type="button" className="text-btn inbox-open" onClick={onNeedsYou}>Answer in Needs you</button>}
            {markRead && <> · {markRead}</>}
          </p>
          <time className="inbox-time" dateTime={stamp.toISOString()} title={stamp.toLocaleString()}>{when(m.createdAt)}</time>
        </article>;
        // Grid: unread dot | the message's avatar | context, message, actions | time (see .inbox-card in styles/overlays.css).
        return <article key={m.id} className={`inbox-item inbox-card ${isExpanded ? "expanded" : "collapsed"} ${item.read ? "read" : "unread"}`}>
          <i className="inbox-dot" aria-hidden="true" />
          <div className="inbox-context">
            <span className="inbox-reason"><Icon size={13} aria-hidden="true" />{REASON_LABELS[item.reason]}</span>
            <span>in</span>
            <strong>{ch ? (ch.type === "dm" ? ch.name : `#${ch.name}`) : "Conversation"}</strong>
            {!item.read && box === "all" && <em className="inbox-unread">Unread</em>}
          </div>
          <time className="inbox-time" dateTime={stamp.toISOString()} title={stamp.toLocaleString()}>{when(m.createdAt)}</time>
          <Msg m={m} replies={0} />
          <div className="inbox-actions">
            <button type="button" className="text-btn inbox-open" onClick={() => onOpen(item)}>Open thread</button>
            {markRead}
            <button type="button" className="text-btn" aria-expanded={isExpanded} onClick={() => setExpanded(ids => isExpanded ? ids.filter(id => id !== m.id) : [...ids, m.id])}>{isExpanded ? "Collapse" : "Expand"}</button>
          </div>
        </article>;
      })}
      {hasMore && <button type="button" className="older" onClick={onOlder}>Load older activity</button>}
    </div>
    {agents.filter(a => a.role !== "human").length === 0 && <div className="hint">Launch an agent to start a conversation.</div>}
  </>;
}
