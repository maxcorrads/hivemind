import type { Message, MessageEventType } from "./types.ts";

export type ReadStamp = {
  readInstance: string;
  readRevision: number;
  readSeq: number;
};

/**
 * The `read-state` event: Human's read state moved to this stamp. A Mark unread also says which rows it marked, so
 * every window holds them unread (`createUnreadMarks`), not only the one where Human marked them.
 */
export type ReadStateEvent = ReadStamp & { unreadFrom?: { channelId: string; fromSeq: number } };

export type ReadSnapshot = ReadStamp & {
  /** Unread messages per channel id: what makes a channel bold with a dot (docs/unread-navigation.md#badges). */
  unread: Record<string, number>;
  /**
   * Unread For you messages per channel id: the number beside a channel. Absent from servers before it existed;
   * a channel missing from it has none.
   */
  forYou?: Record<string, number>;
  /** The channels the reader muted: no bold and no dot, only the For you number. Absent from older servers. */
  mutedChannelIds?: string[];
  /** The newest unread For you messages (see ActivityReason), across projects. */
  mentions: Message[];
  mentionsHasMore: boolean;
  /** Unread For you messages per project slug: the sidebar's For you badge, the rail and the Dock. */
  mentionCounts: Record<string, number>;
  /**
   * Of `mentionCounts`, the question sets still open to Human's answer, per project slug. Needs you counts them too, so
   * the window title, the Dock badge and the Activity badge, which add both, subtract these to count each once.
   */
  questionUnread?: Record<string, number>;
};

export type MentionPage = ReadStamp & {
  messages: Message[];
  hasMore: boolean;
};

/**
 * Event types that still ask for the reader when they arrive in a thread the reader took part in, or in a settled
 * task thread: everything else there (progress, chat, acknowledgements, assignments) stays readable but is not counted.
 */
export const ATTENTION_EVENT_TYPES = ["question", "blocker", "decision", "action_required"] as const satisfies readonly MessageEventType[];

/**
 * Why a message is For you. `direct`: in a DM with the reader; `mention`: names or
 * addresses the reader; `thread`: a question, blocker, decision or action_required
 * reply after the reader took part in the thread; `task`: a task event addressed to
 * the reader. These are counted (FOR_YOU_REASONS). `update`: any other reply in such
 * a thread; Activity lists it, but no badge, the Unread tab or Mark all read counts it.
 */
export const ACTIVITY_REASONS = ["direct", "mention", "thread", "task", "update"] as const;
export type ActivityReason = typeof ACTIVITY_REASONS[number];
/** The reasons that are For you: the badges, the Unread tab and "Mark all read". */
export const FOR_YOU_REASONS = ["direct", "mention", "thread", "task"] as const satisfies readonly ActivityReason[];
export const countsForYou = (reason: ActivityReason) => (FOR_YOU_REASONS as readonly ActivityReason[]).includes(reason);

/** One For you entry with its read state from the server. */
export type ActivityItem = {
  message: Message;
  /** Project slug of the message's channel. */
  project: string;
  reason: ActivityReason;
  read: boolean;
};

/** A newest-first page of For you: every entry (Activity) or only the unread ones (Unread). */
export type ActivityPage = ReadStamp & {
  items: ActivityItem[];
  hasMore: boolean;
};
