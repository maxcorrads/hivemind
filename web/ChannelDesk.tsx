import { Archive, ArchiveRestore, Hash, Lock, UserPlus } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import type { AgentWork } from "../src/shared/tasks.ts";
import type { Agent, Channel, Message } from "../src/shared/types.ts";
import { useNow } from "./AccountUsage.tsx";
import { agentRuntime } from "./agent-runtime.ts";
import { dmPeerStatus } from "./nav-model.ts";
import { api, type UnreadTarget } from "./api.ts";
import { Avatar } from "./Avatar.tsx";
import { Composer } from "./Composer.tsx";
import { channelTitle, memberNames } from "./labels.ts";
import { BackButton } from "./MobileNav.tsx";
import { MessageRow } from "./MessageRow.tsx";
import { streamRows } from "./message-stream.ts";
import { StreamDivider } from "./StreamCards.tsx";
import { holdLivePane, isReadingHistory } from "./pane-window.ts";
import { BrainJobs } from "./JobStatus.tsx";
import { Popover } from "./Popover.tsx";
import type { Sel } from "./selection.ts";
import { TerminalPanel } from "./TerminalView.tsx";
import type { ChannelPane } from "./use-channel-pane.ts";
import { useChannelWork } from "./use-channel-work.ts";
import { useTerminalState } from "./use-terminal.ts";
import { trackUi } from "./ui-usage.ts";
import type { useSend } from "./use-send.ts";
import type { ThreadOpenAnchor } from "./use-thread-scroll-anchor.ts";

const NO_MESSAGES: Message[] = [];
/** The most roots one settled-threads request may ask about (the server refuses more). */
const SETTLED_BATCH = 500;

export type ChannelTab = "messages" | "terminal";

/**
 * The selected channel: header with its members, the message stream and composer, and for a DM with a running session
 * the tabs Messages · Terminal. A channel's tasks are in its project's Tasks view, filtered to the channel.
 */
export function ChannelDesk({ channelId, activeChannel, archived = false, agents, projectAgents, agentWork = {}, channel, threadPaneId, stickBottom,
  threadOpenAnchor, unreadTarget, go, onReopenThread, channelTick, settledTick = 0, onInvite, compose, draftInsert, onDraftInserted, onMarkUnread, setErr,
  onBack, needsYouRevision, reconnectTick, onMessagesShown }: {
  channelId: string;
  /** A new explicit badge navigation reveals Messages without remounting its draft. */
  unreadTarget?: UnreadTarget | null;
  activeChannel: Channel | undefined;
  /** Archived channels leave the main sidebar list; history and posting stay available. */
  archived?: boolean;
  agents: Agent[];
  /** Who the composer offers for @mentions: Human and the agents of this project. */
  projectAgents: Agent[];
  /** What each agent works on: a DM's header says its peer's. */
  agentWork?: Record<string, AgentWork>;
  channel: ChannelPane;
  threadPaneId: string | null | undefined;
  stickBottom: MutableRefObject<boolean>;
  threadOpenAnchor: MutableRefObject<ThreadOpenAnchor | null>;
  go: (next: Sel) => void;
  onReopenThread?: (channelId: string, threadId: string) => void;
  /** Bumps when this channel's tasks may have changed; a DM's open-task count reloads. */
  channelTick: number;
  /** Bumps when any task or job changed: the shown roots are asked again whether they are settled. */
  settledTick?: number;
  onInvite: () => void;
  compose: ReturnType<typeof useSend>;
  draftInsert?: { token: string; text: string } | null;
  onDraftInserted?: (token: string) => void;
  /**
   * Marks root messages from `seq` on unread for the Human and refreshes the read state. Resolves with where the
   * server puts the "New messages" divider now (undefined from a server that does not say).
   */
  onMarkUnread: (channelId: string, seq: number) => Promise<number | null | undefined>;
  setErr: (error: string) => void;
  /** Phones only: leaves the full-screen channel for the list it was opened from. */
  onBack: () => void;
  /** Needs you's revision, which moves with every job's status: a brain's DM reloads the summary of its open jobs. */
  needsYouRevision?: string;
  /** Moves when the live connection comes back: a brain's DM reloads that summary too. */
  reconnectTick?: number;
  /** Whether this channel's messages are on screen (not behind the Terminal tab): only then are they read. */
  onMessagesShown?: (channelId: string, shown: boolean) => void;
}) {
  const { pane, setPane, channelStream, loadChannel } = channel;
  const loaded = pane?.channel.id === channelId;
  const settled = useMemo(() => new Set(pane?.settledThreadIds ?? []), [pane?.settledThreadIds]);
  // A task or job changed (here or in a sibling channel): ask again which of the shown roots are settled.
  const shownRoots = loaded ? pane.messages.map((message) => message.id) : null;
  const shownKey = shownRoots?.join(",");
  useEffect(() => {
    if (!settledTick || !shownRoots?.length) return;
    // Every shown root, a held history pane's too, in batches the server takes; all answers land at once.
    const controller = new AbortController(), asked = new Set(shownRoots);
    const batches = Array.from({ length: Math.ceil(shownRoots.length / SETTLED_BATCH) },
      (_, i) => shownRoots.slice(i * SETTLED_BATCH, (i + 1) * SETTLED_BATCH));
    Promise.all(batches.map((roots) => api.settledThreads(roots, controller.signal))).then((answers) => {
      if (controller.signal.aborted) return;
      const settledThreadIds = answers.flatMap((answer) => answer.settledThreadIds);
      setPane((current) => current?.channel.id === channelId ? { ...current,
        settledThreadIds: [...(current.settledThreadIds ?? []).filter((id) => !asked.has(id)), ...settledThreadIds] } : current);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [settledTick, channelId, shownKey]);
  const firstUnreadSeq = loaded ? pane.firstUnreadSeq ?? null : null;
  const messages = loaded ? pane.messages : NO_MESSAGES;
  const rows = useMemo(() => streamRows(messages, { firstUnreadSeq }), [messages, firstUnreadSeq]);
  const agentNames = useMemo(() => Object.fromEntries(agents.map((agent) => [agent.id, agent.name])), [agents]);
  const markUnreadRef = useRef(onMarkUnread);
  markUnreadRef.current = onMarkUnread;
  const reopenThreadRef = useRef(onReopenThread);
  reopenThreadRef.current = onReopenThread;
  const divider = useRef(firstUnreadSeq);
  divider.current = firstUnreadSeq;
  /** The latest Mark unread: only its answer places the divider, as a later one supersedes an earlier one. */
  const marking = useRef(0);
  // Stable across renders so memoized rows keep their props. The divider moves here at once, then to where the server
  // puts it (a settled task's root does not count as unread), or back to where it was when the server refused.
  const markUnread = useCallback((m: Message) => {
    const mark = ++marking.current, before = divider.current;
    const place = (seq: number | null) =>
      setPane((current) => current?.channel.id === m.channelId ? { ...current, firstUnreadSeq: seq } : current);
    place(m.seq);
    markUnreadRef.current(m.channelId, m.seq).then((first) => { if (mark === marking.current && first !== undefined) place(first); })
      .catch((error) => {
        if (mark === marking.current) place(before);
        setErr(String(error));
      });
  }, [setPane, setErr]);
  const onThread = useCallback((m: Message, button: HTMLElement) => {
    const stream = channelStream.current;
    if (stream && threadPaneId !== m.id) {
      threadOpenAnchor.current = {
        channelId, threadId: m.id, button, bottom: button.getBoundingClientRect().bottom,
        atBottom: stream.scrollHeight - stream.clientHeight - stream.scrollTop <= 48,
      };
    }
    go({ kind: "channel", id: channelId, thread: m.id });
    if (threadPaneId === m.id) reopenThreadRef.current?.(channelId, m.id);
  }, [channelStream, threadOpenAnchor, threadPaneId, channelId, go]);
  const sendChannel = compose.sendChannel;
  // A tab belongs to the channel it was picked in: another channel opens on Messages.
  const [picked, setPicked] = useState<{ channelId: string; tab: ChannelTab; unreadTarget?: UnreadTarget | null }>({ channelId, tab: "messages" });
  const shared = Boolean(activeChannel && ["private", "public"].includes(activeChannel.type));
  const dm = activeChannel?.type === "dm";
  const [archiving, setArchiving] = useState(false);
  const toggleArchived = () => {
    setArchiving(true);
    api.setChannelArchived(channelId, !archived).catch((error) => setErr(String(error))).finally(() => setArchiving(false));
  };
  const newUnreadJump = unreadTarget?.channelId === channelId && unreadTarget !== picked.unreadTarget;
  const requested = picked.channelId === channelId && !newUnreadJump ? picked.tab : "messages";
  // The selector retains the broker's last complete list while reconnecting; no missing list is treated as an ended session.
  const terminals = useTerminalState();
  const dmPeer = dm && activeChannel ? dmPeerOf(activeChannel, agents) : undefined;
  const peerRuntime = agentRuntime(dmPeer, { agents }, terminals);
  const terminalSession = peerRuntime.sessionState === "running" || peerRuntime.sessionState === "reconnecting"
    ? peerRuntime.sessionName : null;
  const tab = requested === "terminal" && !terminalSession ? "messages" : requested;
  const work = useChannelWork(dm ? activeChannel : undefined, channelTick);
  const messagesShownRef = useRef(onMessagesShown);
  messagesShownRef.current = onMessagesShown;
  const messagesShown = tab === "messages";
  useEffect(() => {
    messagesShownRef.current?.(channelId, messagesShown);
    // Leaving the channel leaves nothing hidden behind.
    return () => messagesShownRef.current?.(channelId, true);
  }, [channelId, messagesShown]);
  // The hidden stream loses its scroll position; coming back to a live pane lands on its newest message.
  useLayoutEffect(() => {
    const stream = channelStream.current;
    if (tab === "messages" && stream && pane?.historyThrough === undefined) stream.scrollTop = stream.scrollHeight;
  }, [tab]);
  // The jump pill comes with room under the stream's end (.stream:has(+ .jump-dock)). A live pane held where its end
  // shows (a text selection holds it at the bottom) moves down into that room, so the end of the last card, a question
  // set's hint under its Submit, comes clear of the pill. A pane scrolled up into history stays where it is.
  const held = loaded && pane.historyThrough !== undefined;
  const liveChannel = useRef<string | null>(null);
  useLayoutEffect(() => {
    const wasLive = liveChannel.current === channelId;
    liveChannel.current = loaded && !held ? channelId : null;
    const stream = channelStream.current;
    const end = stream?.lastElementChild;
    if (!held || !wasLive || !stream || !end || pane?.unreadTarget) return;
    if (end.getBoundingClientRect().top <= stream.getBoundingClientRect().bottom) stream.scrollTop = stream.scrollHeight;
  }, [held, loaded, channelId]);
  const openTasks = work.tasks?.open ?? 0;
  // Only a DM with a running session has views to switch between; any other channel shows its messages alone.
  const tabs: Array<{ id: ChannelTab; label: string }> | null = terminalSession
    ? [{ id: "messages", label: "Messages" }, { id: "terminal", label: "Terminal" }] : null;
  return (
    <>
      <header className={dm ? "desk-h channel-h dm-h" : "desk-h channel-h"}>
        <BackButton label="Back" onBack={onBack} />
        {dm && activeChannel ? <DmTitle channel={activeChannel} agents={agents} agentWork={agentWork} openTasks={openTasks}
          onTasks={() => go({ kind: "tasks", project: activeChannel.project, channel: activeChannel.id })} /> : (
          <div className="channel-h-title">
            <h1>
              {activeChannel?.type === "private" ? <Lock size={15} aria-hidden="true" /> : <Hash size={16} aria-hidden="true" />}
              {/* The glyph stands in for the "#" that stays in the heading's text and name (see .h-sigil). */}
              {activeChannel ? <><span className="h-sigil">#</span>{activeChannel.name}</> : channelId}
            </h1>
            {activeChannel?.topic && <p>{activeChannel.topic}</p>}
          </div>
        )}
        {tabs && (
          <div className="seg channel-tabs" role="tablist" aria-label="Channel views">
            {tabs.map((item) => (
              <button key={item.id} type="button" role="tab" id={`channel-tab-${item.id}`} aria-selected={tab === item.id}
                aria-controls={tab === item.id ? `channel-panel-${item.id}` : undefined} onClick={() => {
                  if (item.id !== "messages" && tab !== item.id) trackUi(`screen.channel.${item.id}`);
                  setPicked({ channelId, tab: item.id, unreadTarget });
                }}>
                {item.label}
              </button>
            ))}
          </div>
        )}
        {!dm && (
          <div className="channel-h-tools">
            {activeChannel && <MemberStack channel={activeChannel} agents={agents} />}
            {shared && (
              <button type="button" className="btn" title="Invite" onClick={onInvite}>
                <UserPlus size={14} aria-hidden="true" />
                <span className="btn-label">Invite</span>
              </button>
            )}
            {shared && (
              <button type="button" className="btn" title={archived ? "Unarchive" : "Archive"} disabled={archiving} onClick={toggleArchived}>
                {archived ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />}
                <span className="btn-label">{archived ? "Unarchive" : "Archive"}</span>
              </button>
            )}
          </div>
        )}
      </header>
      {tab === "terminal" && terminalSession ? (
        <div className="channel-panel terminal-panel" role="tabpanel" id="channel-panel-terminal" aria-labelledby="channel-tab-terminal">
          <TerminalPanel session={terminalSession} />
        </div>
      ) : null}
      {/* Messages stays mounted while another tab shows, so the composer keeps its draft and the stream its place. */}
      <div className="channel-messages" id="channel-panel-messages" hidden={tab !== "messages"}
        {...(tabs ? { role: "tabpanel", "aria-labelledby": "channel-tab-messages" } : {})}>
      {dmPeer?.role === "brain" && <BrainJobs key={dmPeer.id} brainId={dmPeer.id} revision={needsYouRevision} reconnect={reconnectTick}
        visible={tab === "messages"} stream={channelStream}
        onOpenThread={(id, thread) => go({ kind: "channel", id, thread: thread ?? undefined })} />}
      <div className="stream" role="log" aria-label="Messages" ref={channelStream} onScroll={() => {
        if (isReadingHistory(channelStream.current)) setPane((current) => current ? holdLivePane(current) : current);
      }}>
        {pane?.hasOlder && (
          <button
            type="button"
            className="older"
            onClick={() => {
              const oldest = pane.messages[0]?.seq;
              if (!oldest) return;
              stickBottom.current = false;
              setPane((current) => current ? holdLivePane(current) : current);
              loadChannel(channelId, oldest).catch((error) => {
                if (error?.name !== "AbortError") setErr(String(error));
              });
            }}
          >
            Load older
          </button>
        )}
        {!loaded && <div className="loading" role="status">Loading messages…</div>}
        {loaded && pane.messages.length === 0 && !pane.hasOlder && <div className="empty">No messages yet.</div>}
        {rows.map((row) => row.type === "date" ? <StreamDivider key={row.key} label={row.label} />
          : row.type === "new" ? <StreamDivider key={row.key} label="New messages" unread /> : (
          <MessageRow
            key={row.key}
            m={row.message}
            grouped={row.grouped}
            threadOpen={threadPaneId === row.message.id}
            replies={pane?.replyCounts[row.message.id] ?? 0}
            taskRoute={row.message.taskEvent &&
              `${agentNames[row.message.taskEvent.assignerId] ?? "Brain"} → ${agentNames[row.message.taskEvent.workerId] ?? "worker"}`}
            settled={settled.has(row.message.id)}
            onThread={onThread}
            actions
            onMarkUnread={markUnread}
          />
        ))}
        <div />
      </div>
      {pane?.channel.id === channelId && pane.historyThrough !== undefined && (
        <div className="jump-dock">
          <button type="button" className="jump-pill" onClick={() => {
            loadChannel(channelId, undefined, []).catch((error) => { if (error?.name !== "AbortError") setErr(String(error)); });
          }}>
            {pane.deferredLive ? "New messages — jump to recent" : "Jump to recent"}
          </button>
        </div>
      )}
      <Composer
        agents={projectAgents}
        draftInsert={draftInsert}
        onDraftInserted={onDraftInserted}
        placeholder={
          activeChannel
            ? `Message ${channelTitle(activeChannel)}`
            : "Write…"
        }
        onSend={sendChannel}
      />
      </div>
    </>
  );
}

/**
 * A DM's title: the other side's avatar with presence, the name, its role and a status line. A DM between two
 * agents shows both. The heading keeps the channel name, which is how the DM is listed. The status line's "active 4m
 * ago" is redrawn as time passes, also while the DM is quiet. The open-task count, of any DM (task DMs are between a
 * brain and a worker), opens the project's Tasks view filtered to the DM.
 */
function DmTitle({ channel, agents, agentWork, openTasks, onTasks }: {
  channel: Channel; agents: Agent[]; agentWork: Record<string, AgentWork>; openTasks: number; onTasks: () => void;
}) {
  const peers = dmPeers(channel, agents);
  const peer = peers.length === 1 ? peers[0] : undefined;
  // Redraws every half minute; the line is computed at the current time, so a fresher event never reads as future.
  useNow();
  const status = peer && dmPeerStatus(peer, agentWork[peer.id]);
  return (
    <div className="channel-h-title dm-title">
      {peers.length > 0 && (
        <span className="dm-avatars" aria-hidden="true">
          {peers.slice(0, 2).map((agent) => <Avatar key={agent.id} name={agent.name} role={agent.role} online={agent.online} size={peers.length > 1 ? "sm" : undefined} />)}
        </span>
      )}
      <h1>{channel.name}</h1>
      {peer && <span className="role-pill">{peer.role}</span>}
      {status && <p>{status}</p>}
      {/* Outside the status line, which gives way first and hides on a phone. */}
      {openTasks > 0 && (
        <button type="button" className="dm-tasks" onClick={onTasks}>{openTasks} open {openTasks === 1 ? "task" : "tasks"}</button>
      )}
    </div>
  );
}

/** A DM's other side: every member but the Human (both agents in a DM between two). */
function dmPeers(channel: Channel, agents: Agent[]) {
  const members = channel.memberIds.flatMap((id) => agents.filter((agent) => agent.id === id));
  return members.some((agent) => agent.id === "human") ? members.filter((agent) => agent.id !== "human") : members;
}

/** The one agent a DM with the Human is with; none for a DM between two agents. */
function dmPeerOf(channel: Channel, agents: Agent[]) {
  const peers = dmPeers(channel, agents);
  return channel.memberIds.includes("human") && peers.length === 1 ? peers[0] : undefined;
}

/** The first few member avatars and the count; the popover lists everyone with role and presence. */
export function MemberStack({ channel, agents }: { channel: Channel; agents: Agent[] }) {
  const members = channel.memberIds.flatMap((id) => agents.filter((agent) => agent.id === id));
  const label = `${members.length} ${members.length === 1 ? "member" : "members"}: ${memberNames(channel, agents)}`;
  return (
    <Popover className="member-stack" label={label} summary={<>
      <span className="member-avatars" aria-hidden="true">
        {members.slice(0, 4).map((agent) => <Avatar key={agent.id} name={agent.name} role={agent.role} online={agent.online} small />)}
      </span>
      <span className="member-count">{members.length}</span>
    </>}>
      <ul className="member-list" aria-label="Members">
        {members.map((agent) => (
          <li key={agent.id}>
            <Avatar name={agent.name} role={agent.role} online={agent.online} small />
            <span>{agent.name}</span>
            <small>{agent.role}{agent.online ? " · online" : ""}</small>
          </li>
        ))}
        {members.length === 0 && <li>No members</li>}
      </ul>
    </Popover>
  );
}
