import type { StoredTaskEnvelope } from './tasks.ts';
import type { AgentActivity } from './agent-activity.ts';
import type { PermissionProfile } from './permission-profiles.ts';
import type { QuestionAnswerView, QuestionSetView } from './questions.ts';
import type { PullRequestEvent } from './pull-requests.ts';
import type { AuthorizationRequest } from './authorization.ts';

export const PROTOCOL_VERSION = 3;
export const DEFAULT_PORT = 7420;
/** The agent-only listener's port (docs/remote-hosts.md#agent-listener), when one is enabled. */
export const DEFAULT_AGENT_PORT = 7422;
export const HUMAN_ID = "human";
export const HUMAN_NAME = "Human";
/** Server-side wait sleep. Long so agents do not burn a model turn every minute. */
export const DEFAULT_WAIT_MS = 1_500_000;
/** MCP wait HTTP poll. Short so localhost fetch does not die mid-sleep. */
export const MCP_WAIT_POLL_MS = 20_000;
/**
 * Maximum message body length in UTF-16 code units, for every sender (Human UI,
 * agents via MCP/HTTP/CLI and task events). Dependent byte caps
 * derive from it: a JSON-escaped body is at most 6 bytes per unit (\uXXXX), so
 * JSON ingress caps must exceed BODY_MAX * 6 plus metadata headroom.
 */
export const BODY_MAX = 20_000;
export const WAIT_MAIL_CAP = 8;
export const WAIT_SCAN_MAX = 256;
export const WAIT_MAX_BYTES = 64 * 1024;
export const WAIT_URGENT_RESERVE = 2;
export const PRESENCE_IDLE_MS = 10 * 60 * 1000;
export const MCP_HEARTBEAT_MS = 150_000;
export const FILE_MAX_BYTES = 512 * 1024 * 1024;
export const IMAGE_PREVIEW_MAX_BYTES = 1_500_000;
/** The most files one ordinary message carries (a send, its schema, MCP and the send journal); a question set has its own. */
export const FILES_PER_MESSAGE = 4;
export const DELIVERY_INSTRUCTIONS = "When wait returns delivery.id, call ack_delivery with that exact ID before acting. It confirms receipt, not acceptance or completion of a task. On redelivery, check existing work before repeating side effects. Never acknowledge mail you did not receive.";
/** Returned with every wait result, so it stays a short pointer to the standing orders. */
export const WAIT_NEXT = "Call ack_delivery with delivery.id before acting. A digest is summarized, not handled: read it with history using its history object. Reply with channelId as channel and rootId as threadId. Then call wait again and output no text; keep awaiting any running host cell instead of ending the turn, even with an empty final response. Follow standing orders for explicit stops and interruptions.";

export const REACTION_EMOJIS = ["👍", "👎", "👀", "🚩", "✅", "❓"] as const;
export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];
/** Extras: accepted like the core set, but carrying no protocol meaning. The composer's emoji picker offers both sets. */
export const EXTRA_REACTION_EMOJIS = ["🎉", "❤️", "😂", "🙏", "🔥", "🚀", "👏", "🙌", "💡", "🐛", "⏳", "😅"] as const;
export function isReactionEmoji(emoji: string): boolean {
  return (REACTION_EMOJIS as readonly string[]).includes(emoji) || (EXTRA_REACTION_EMOJIS as readonly string[]).includes(emoji);
}

export type Role = "human" | "brain" | "worker";
export type Seniority = "junior" | "mid" | "senior";
export type ChannelType = "public" | "brains" | "private" | "dm";
export type MessageKind = "chat" | "system" | "control";
/** Sender-declared routing semantics, not authority or task lifecycle state. */
export const MESSAGE_EVENT_TYPES = ["progress", "blocker", "question", "action_required", "assignment", "decision", "acknowledgement"] as const;
export type MessageEventType = typeof MESSAGE_EVENT_TYPES[number];
/** Where a message came from, as message provenance records it: Hivemind itself (Human UI, agents). Telegram and
 * project bots were removed, and their migrations rewrote the provenance of their messages to "hive". */
export type MessageSource = "hive";

export type Project = {
  id: string;
  slug: string;
  name: string;
  worktree: string | null;
  createdAt: number;
  /**
   * How far a brain may widen a worker's permission profile without asking Human
   * (docs/worker-templates.md#permissions). The server always sends it; `read-only`, the default, widens nothing.
   */
  maxPermissionProfile?: PermissionProfile;
};

export type Agent = {
  id: string;
  name: string;
  role: Role;
  seniority: Seniority | null;
  focus: string | null;
  online: boolean;
  lastSeenAt: number;
  createdAt: number;
  projectId: string | null;
  project: string | null;
  /** Human identity edit revision; present on persisted agents. */
  identityRevision?: number;
  /** Set once Human removed the agent: a tombstone that keeps its history but can no longer act (#215). */
  removedAt?: number;
  /** Task-bound worker history remains after its session is closed. */
  archivedAt?: number;
  /** Brain roster projection; task counts come from structured task records. */
  origin?: { type: "fixed" } | { type: "template"; templateId: string };
  openTasks?: number;
  activity?: AgentActivity;
  /**
   * The Hivemind tmux session (`hm-…`) the agent's MCP client reported on its latest join, when it runs in one.
   * A display label with no capability: the server never runs, opens or kills anything by it (docs/terminal-broker.md).
   */
  terminalSession?: string;
  /** A reserved worker whose launch has not joined yet; it gives up at `until` (Unix ms). */
  pending?: { until: number; brainId?: string };
  /** The worker template it was launched from. */
  templateId?: string;
};

/** A reserved worker waits this long for its launch to claim it. */
export const RESERVATION_MS = 30 * 60 * 1000;
/** JSON bytes and calls the agent API returned to one brain/worker since `since` (server start), per route pattern. */
export type AgentTrafficView = {
  since: number;
  bytes: number;
  calls: number;
  routes: Record<string, { bytes: number; calls: number }>;
};

/** How history names a removed agent. Removed names stay reserved, so the label is unambiguous. */
export const REMOVED_SUFFIX = " (removed)";
export const ARCHIVED_SUFFIX = " (archived)";

export function agentLabel(agent: { name: string; removedAt?: number | null; archivedAt?: number | null }): string {
  return agent.removedAt != null ? agent.name + REMOVED_SUFFIX :
    agent.archivedAt != null ? agent.name + ARCHIVED_SUFFIX : agent.name;
}

export type Channel = {
  id: string;
  name: string;
  type: ChannelType;
  topic: string | null;
  createdBy: string;
  createdAt: number;
  memberIds: string[];
  projectId: string;
  project: string;
};

export type AttachmentMeta = {
  id: string;
  name: string;
  mime: string;
  bytes: number;
};

export type ReactionCount = {
  emoji: string;
  count: number;
  mine?: boolean;
};

export type SearchHit = {
  seq: number;
  channelId: string;
  channelName: string;
  channelType: Channel["type"];
  threadId: string | null;
  authorName: string;
  authorRole: Role;
  body: string;
  createdAt: number;
  kind: MessageKind;
  attachments: string[];
  reactions: string[];
};

export type Message = {
  /** Intended identity IDs; not an access grant. Omitted means normal routing. */
  recipientIds?: string[];
  taskEvent?: StoredTaskEnvelope;
  /** A question set for Human (ask_human), with its state and, once answered, the choices. */
  questionSet?: QuestionSetView;
  /** Human's answer to a question set, on the reply that delivers it. */
  questionAnswer?: QuestionAnswerView;
  /** What a watched pull request did, on the system notice that reports it (docs/pull-requests.md). */
  pullRequest?: PullRequestEvent;
  id: string;
  seq: number;
  channelId: string;
  threadId: string | null;
  authorId: string;
  authorName: string;
  authorRole: Role;
  body: string;
  kind: MessageKind;
  /** Null on every message written now. A control message stored before clear_context was removed (#473) may still
   * read "clear_context"; an agent receives it as a notice that needs no action (src/server/retired-notices.ts). */
  control: "clear_context" | null;
  eventType?: MessageEventType;
  mentions: string[];
  createdAt: number;
  attachments?: AttachmentMeta[];
  /**
   * How many files the message has, present when a bounded response (`wait`) lists fewer of them in
   * `attachments`; `recovery` reads the message with all of them from history.
   */
  attachmentCount?: number;
  reactions?: ReactionCount[];
  /** Explicit bounded-wait fallback; full content remains in history. */
  recovery?: { channel: string; threadId: string; since: number; limit: 1; meta: false };
};

export type Identity = {
  id: string;
  name: string;
  role: Role;
  seniority: Seniority | null;
  focus: string | null;
  token: string;
};

export type WaitControlItem = {
  messageId: string;
  rootId: string;
  channelId: string;
  seq: number;
  from: string;
  body: string;
  recovery?: Message["recovery"];
};

export type WaitMailItem = {
  recipientIds?: string[];
  taskEvent?: StoredTaskEnvelope;
  /** The answer to a question set you asked: the chosen labels and any free text, per question. */
  questionAnswer?: QuestionAnswerView;
  /** What a pull request your task watches did: checks finished, a conflict, a review, a merge or a close. */
  pullRequest?: PullRequestEvent;
  /**
   * A worker's authorization request the rules leave to you, the brain that assigned its task: decide it with
   * decide_authorization, passing messageId as questionId (docs/authorization-rules.md). `rule` is the custom rule the
   * worker relies on, when it named one; `contractVersion` the task contract it asked under.
   */
  authorizationRequest?: AuthorizationRequest & { contractVersion?: number };
  messageId: string;
  rootId: string;
  seq: number;
  /** Canonical reference for send/history; ch is display-only. */
  channelId: string;
  /** Bounded display label; an ellipsis marks an abbreviated name. */
  ch: string;
  from: string;
  authorRole: Role;
  kind: MessageKind;
  eventType?: MessageEventType;
  body?: string;
  excerpt?: string;
  count?: number;
  firstSeq?: number;
  lastSeq?: number;
  attachmentCount: number;
  /** A digest's originals: the arguments of history that read them from the first one, in its thread. */
  history?: { channel: string; threadId: string; since: number };
  threadId?: string | null;
  attachments?: AttachmentMeta[];
  recovery?: Message["recovery"];
};

export type WaitYou = Pick<Agent, "name" | "role" | "seniority" | "focus" | "online" | "project">;

export type WaitResult = {
  /** Transport-only routine batching delay, never a reason for a model turn. */
  retryAfterMs?: number;
  delivery?: InboxDelivery;
  idle: boolean;
  next: string;
  you: WaitYou;
  control: Message[] | WaitControlItem[];
  mentions: Message[];
  messages: Message[];
  mail?: WaitMailItem[];
  more?: number;
  page?: InboxPage;
};

export type QueueEstimate = { atLeast: number; exact: boolean };
export type InboxPage = {
  scannedRows: number;
  hydratedMessages: number;
  scanThroughSeq: number;
  acknowledgedThroughSeq: number;
  afterAckThroughSeq: number;
  continuation: boolean;
  remaining: QueueEstimate;
};

export type InboxDelivery = {
  id: string;
  sessionId: string;
  messageSeqs: number[];
  attempt: number;
  offeredAt: number;
  leaseExpiresAt: number;
  redelivered: boolean;
};

export type InboxStatus = {
  awaitingReceipt: number;
  acknowledgedMessages: number;
  lastAcknowledgedAt: number | null;
  queued?: QueueEstimate;
};

export class HiveError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "HiveError";
  }
}
