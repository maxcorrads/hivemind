import { countsForYou, type ActivityItem, type ActivityReason } from "../src/shared/read-state.ts";
import type { Message } from "../src/shared/types.ts";

/** The For you type filters and the server reasons each one shows (empty: every reason). */
export const ACTIVITY_FILTERS = [
  { value: "all", label: "Everything", reasons: [] },
  { value: "direct", label: "Direct messages", reasons: ["direct"] },
  { value: "mention", label: "Mentions", reasons: ["mention"] },
  // Unread lists only the replies that ask for you; Activity also the thread's other updates.
  { value: "thread", label: "Thread replies", reasons: ["thread", "update"] },
  { value: "review", label: "Tasks", reasons: ["task"] },
] as const satisfies ReadonlyArray<{ value: string; label: string; reasons: readonly ActivityReason[] }>;
export type ActivityFilter = typeof ACTIVITY_FILTERS[number]["value"];

export function filterReasons(filter: ActivityFilter): readonly ActivityReason[] {
  return ACTIVITY_FILTERS.find(item => item.value === filter)?.reasons ?? [];
}

export const REASON_LABELS: Record<ActivityReason, string> = {
  direct: "Direct message", mention: "Mention", thread: "Thread reply", task: "Task", update: "Thread update",
};

/** What a loaded For you list shows: one project, one box, one filter. */
export type ActivityView = { project: string; unreadOnly: boolean; reasons: readonly ActivityReason[] };

function newestFirst(items: ActivityItem[]) {
  return items.sort((a, b) => b.message.seq - a.message.seq);
}

/** Loaded entries updated with a fresher newest page: same ids take its read state, new ids are added. */
export function mergeActivity(loaded: ActivityItem[], fresh: ActivityItem[]): ActivityItem[] {
  const byId = new Map(loaded.map(item => [item.message.id, item]));
  for (const item of fresh) byId.set(item.message.id, item);
  return newestFirst([...byId.values()]);
}

/**
 * Whether "Mark all read" in `project` marked `item`, as the server does: a For you entry of that project outside an
 * archived channel. Thread updates (not For you) and archived channels' entries keep their read state.
 */
export function markedByMarkAllRead(item: ActivityItem, project: string, archived: ReadonlySet<string>) {
  return item.project === project && countsForYou(item.reason) && !archived.has(item.message.channelId);
}

/** Adds a realtime entry when the view shows it; the same list otherwise. Unread shows only what counts as For you. */
export function receiveActivity(items: ActivityItem[], view: ActivityView, item: ActivityItem): ActivityItem[] {
  if (item.project !== view.project || (view.unreadOnly && (item.read || !countsForYou(item.reason)))) return items;
  if (view.reasons.length && !view.reasons.includes(item.reason)) return items;
  if (items.some(existing => existing.message.id === item.message.id)) return items;
  return newestFirst([item, ...items]);
}

/**
 * A loaded list that live entries do not grow past `keep` (what the view loaded: its first page and every Load
 * older): the oldest entries fall off the end, and Load older brings them back from there. Under sustained traffic
 * an open For you would otherwise grow by every entry until the next read change.
 */
export function boundActivity<T extends { items: ActivityItem[]; hasMore: boolean; keep: number }>(page: T): T {
  return page.items.length > page.keep ? { ...page, items: page.items.slice(0, page.keep), hasMore: true } : page;
}

/**
 * A fresher state of a message (a question set answered in another window, a reaction) in every loaded page that
 * holds it; the same list when none does. It never adds an entry: what For you lists is the server's to decide. An
 * answered set is read too: the server marks it read for Human with the answer, and a page older than the newest one,
 * which is all a read change reloads, would otherwise keep it unread.
 */
export function updateActivity(items: ActivityItem[], message: Message): ActivityItem[] {
  if (!items.some(item => item.message.id === message.id)) return items;
  const answered = message.questionSet?.status === "answered";
  return items.map(item => item.message.id === message.id ? { ...item, message, ...(answered ? { read: true } : {}) } : item);
}
