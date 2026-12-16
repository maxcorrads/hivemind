import { HiveError, HUMAN_ID, type Agent, type Channel, type Message } from "../../shared/types.ts";
import type { ActivityItem, ActivityPage, MentionPage, ReadSnapshot } from "../../shared/read-state.ts";
import type { FeedOptions, ReadState } from "../read-state.ts";
import type { ChannelService } from "./channels.ts";
import type { MessageQueries } from "./message-queries.ts";
import type { AgentDirectory, Core } from "./ports.ts";
import { REACHABLE } from "./questions.ts";

export type ReadServiceDeps = Core & {
  readonly readState: ReadState;
  readonly channels: Pick<ChannelService, "listChannels" | "getChannel" | "canSeeChannel">;
  readonly messageQueries: Pick<MessageQueries, "loadMessagesByIds">;
  readonly identity: AgentDirectory;
};

/** Per-reader state: channel read cursors, explicit message receipts, unread counts and the For you feed. */
export class ReadService {
  constructor(private readonly deps: ReadServiceDeps) {}

  private get db() { return this.deps.storage.db; }

  /**
   * The channels whose unread messages count: the visible ones that are not archived. The sidebar already keeps
   * archived channels out of a project's attention, and walking their unread made up most of every count once
   * finished task channels piled up (docs/unread-navigation.md). Their history and Activity stay as they are.
   */
  private unreadChannels(actor: Agent): Channel[] {
    const archived = new Set((this.db.prepare("SELECT channel_id FROM channel_archives").all() as { channel_id: string }[])
      .map((row) => row.channel_id));
    return this.deps.channels.listChannels(actor).filter((channel) => !archived.has(channel.id));
  }

  /**
   * After Human's read state changed: `read-state` carries the new stamp, so other windows (and the Dock) fetch theirs.
   * Emitted after commit; agents' own reads announce nothing.
   */
  private changed(actor: Agent) {
    if (actor.id === HUMAN_ID) this.deps.bus.emit("read-state", this.deps.readState.stamp());
  }

  markRead(actor: Agent, channelId: string, seq: number) {
    this.db.prepare(
      `INSERT INTO reads (agent_id, channel_id, last_read_seq) VALUES (?, ?, ?)
       ON CONFLICT(agent_id, channel_id) DO UPDATE SET last_read_seq = MAX(last_read_seq, excluded.last_read_seq)`,
    ).run(actor.id, channelId, seq);
    this.changed(actor);
  }

  readsFor(actor: Agent): Record<string, number> {
    const rows = this.db.prepare("SELECT channel_id, last_read_seq FROM reads WHERE agent_id = ?").all(actor.id) as {
      channel_id: string;
      last_read_seq: number;
    }[];
    return Object.fromEntries(rows.map((r) => [r.channel_id, r.last_read_seq]));
  }

  unreadCounts(actor: Agent): Record<string, number> {
    return this.deps.readState.counts(actor.id, this.unreadChannels(actor).map((channel) => channel.id));
  }

  /** Locate the newest unread root or reply (with `forYou`, the newest unread For you one) without changing any receipt. */
  latestUnread(actor: Agent, channelId: string, forYou = false) {
    this.deps.identity.getAgent(actor.id);
    const channel = this.deps.channels.getChannel(channelId, actor.projectId);
    if (!this.deps.channels.canSeeChannel(actor, channel)) throw new HiveError(403, "Cannot read this channel");
    return this.deps.readState.latestUnread(actor.id, channel.id, forYou);
  }

  /**
   * Human mutes or unmutes a channel: it then shows no bold and no dot, only its For you number. Answers with the read
   * state, which a mute changes; `channel-mute` tells the other windows to fetch theirs.
   */
  setMuted(actor: Agent, channelId: string, muted: boolean): ReadSnapshot & { muted: boolean } {
    if (actor.role !== "human") throw new HiveError(403, "Only Human mutes channels");
    if (typeof muted !== "boolean") throw new HiveError(400, "muted must be a boolean");
    const channel = this.deps.channels.getChannel(channelId, actor.projectId);
    if (!this.deps.channels.canSeeChannel(actor, channel)) throw new HiveError(403, "Cannot read this channel");
    if (channel.type === "dm") throw new HiveError(400, "Direct messages cannot be muted");
    this.deps.readState.setMuted(actor.id, channel.id, muted);
    this.deps.bus.emit("channel-mute", { channelId: channel.id, muted });
    this.changed(actor);
    return { ...this.readSnapshot(actor), muted };
  }

  /** Explicit receipts for the rendered channel/thread page, not a global cursor. */
  markMessagesRead(actor: Agent, channelId: string, seqs: number[], threadId: string | null = null) {
    this.deps.identity.getAgent(actor.id);
    const channel = this.deps.channels.getChannel(channelId, actor.projectId);
    if (!this.deps.channels.canSeeChannel(actor, channel)) throw new HiveError(403, "Cannot read this channel");
    if (threadId !== null && (typeof threadId !== "string" || !threadId)) throw new HiveError(400, "Invalid thread ID");
    if (threadId !== null) {
      const root = this.db.prepare("SELECT channel_id, thread_id FROM messages WHERE id = ?").get(threadId) as
        { channel_id: string; thread_id: string | null } | undefined;
      if (!root || root.channel_id !== channel.id || root.thread_id !== null) throw new HiveError(400, "Thread must be a root in the selected channel");
    }
    this.deps.readState.markMessages(actor.id, channel.id, seqs, threadId);
    this.changed(actor);
  }

  /** Oldest unread root message of the channel, for the UI's "New messages" divider; null when all are read. */
  firstUnreadSeq(actor: Agent, channelId: string): number | null {
    return this.deps.readState.firstUnreadRoot(actor.id, channelId);
  }

  /** The roots among `rootIds` whose task thread is settled: the channel shows them muted. */
  settledThreads(rootIds: readonly string[]): string[] {
    return this.deps.readState.settledThreads(rootIds);
  }

  /**
   * "Mark unread from here": root messages from `fromSeq` on become unread again. Thread replies keep
   * their read state, so a lowered channel cursor is backed by explicit receipts for replies it covered.
   */
  markUnreadFrom(actor: Agent, channelId: string, fromSeq: number) {
    const channel = this.deps.channels.getChannel(channelId, actor.projectId);
    if (!this.deps.channels.canSeeChannel(actor, channel)) throw new HiveError(403, "Cannot read this channel");
    const root = this.db.prepare("SELECT thread_id FROM messages WHERE channel_id = ? AND seq = ?").get(channel.id, fromSeq) as
      { thread_id: string | null } | undefined;
    if (!root || root.thread_id !== null) throw new HiveError(400, "Mark unread needs a root message of this channel");
    this.deps.readState.atomic(() => {
      const cursor = (this.db.prepare("SELECT last_read_seq FROM reads WHERE agent_id = ? AND channel_id = ?")
        .get(actor.id, channel.id) as { last_read_seq: number } | undefined)?.last_read_seq ?? 0;
      if (cursor >= fromSeq) {
        this.db.prepare(`INSERT OR IGNORE INTO message_reads (agent_id, message_id)
          SELECT ?, id FROM messages WHERE channel_id = ? AND thread_id IS NOT NULL AND seq >= ? AND seq <= ?`)
          .run(actor.id, channel.id, fromSeq, cursor);
        this.db.prepare("UPDATE reads SET last_read_seq = ? WHERE agent_id = ? AND channel_id = ?").run(fromSeq - 1, actor.id, channel.id);
      }
      this.db.prepare(`DELETE FROM message_reads WHERE agent_id = ? AND message_id IN
        (SELECT id FROM messages WHERE channel_id = ? AND thread_id IS NULL AND seq >= ?)`).run(actor.id, channel.id, fromSeq);
    });
    this.changed(actor);
  }

  markMentionsSeen(actor: Agent, projectId?: string) {
    this.deps.readState.markMentions(actor.id, this.unreadChannels(actor).map((channel) => channel.id), projectId);
    this.changed(actor);
  }

  mentionInbox(actor: Agent, limit = 30, beforeSeq?: number, projectId?: string): MentionPage {
    return this.deps.readState.snapshot(() => {
      const page = this.deps.readState.page(actor.id, this.unreadChannels(actor).map((channel) => channel.id), limit, beforeSeq, projectId);
      return { messages: this.deps.messageQueries.loadMessagesByIds(page.ids, actor.id), hasMore: page.hasMore, ...this.deps.readState.stamp() };
    });
  }

  /** One newest-first page of For you: every entry, or only unread ones (`unreadOnly`). */
  activity(actor: Agent, options: Omit<FeedOptions, "messageId"> = {}): ActivityPage {
    return this.deps.readState.snapshot(() => {
      const channels = this.deps.channels.listChannels(actor);
      // Only unread entries (the default) follow the Unread tab; every entry also lists archived channels.
      const scope = options.unreadOnly === false ? channels : this.unreadChannels(actor);
      const page = this.deps.readState.feed(actor.id, scope.map((channel) => channel.id), options);
      return { items: this.items(actor, channels, page.rows), hasMore: page.hasMore, ...this.deps.readState.stamp() };
    });
  }

  /** The For you entry for one committed message, or null when it is not For you. */
  activityItem(actor: Agent, message: Pick<Message, "id" | "channelId">): ActivityItem | null {
    const channel = this.deps.channels.getChannel(message.channelId);
    if (!this.deps.channels.canSeeChannel(actor, channel)) return null;
    const page = this.deps.readState.feed(actor.id, [channel.id], { messageId: message.id, unreadOnly: false, limit: 1 });
    return this.items(actor, [channel], page.rows)[0] ?? null;
  }

  /** Publishes `activity` when a committed message is in the Human's For you feed (a `message` listener). */
  publishActivity(message: Message) {
    let item: ActivityItem | null;
    // Listeners run after the sender's commit: a projection failure must never fail the send.
    try { item = this.activityItem(this.deps.identity.getAgent(HUMAN_ID), message); } catch { return; }
    if (item) this.deps.bus.emit("activity", item);
  }

  private items(actor: Agent, channels: Channel[], rows: ReturnType<ReadState["feed"]>["rows"]): ActivityItem[] {
    const projects = new Map(channels.map((channel) => [channel.id, channel.project]));
    const messages = new Map(this.deps.messageQueries.loadMessagesByIds(rows.map((row) => row.id), actor.id).map((m) => [m.id, m]));
    return rows.flatMap((row) => {
      const message = messages.get(row.id);
      return message ? [{ message, project: projects.get(row.channelId) ?? "", reason: row.reason, read: row.read }] : [];
    });
  }

  /**
   * Counts, the newest For you page and the muted channels in one consistent read. One walk over the unread rows
   * counts both the unread and the For you messages of every channel; the page then only looks in the channels that
   * have For you messages, and each project's For you badge is the sum of its channels' numbers.
   */
  readSnapshot(actor: Agent): ReadSnapshot {
    return this.deps.readState.snapshot(() => {
      const channels = this.deps.channels.listChannels(actor);
      const scope = this.unreadChannels(actor);
      const { unread, forYou } = this.deps.readState.tally(actor.id, scope.map((channel) => channel.id));
      const withForYou = scope.filter((channel) => forYou[channel.id]).map((channel) => channel.id);
      const page = this.deps.readState.page(actor.id, withForYou);
      const mentionCounts: Record<string, number> = Object.fromEntries(channels.map((channel) => [channel.project, 0]));
      for (const channel of scope) mentionCounts[channel.project] = (mentionCounts[channel.project] ?? 0) + (forYou[channel.id] ?? 0);
      // An unread For you question set is in a channel that has For you messages, so only those are asked.
      const open = actor.role === "human" && withForYou.length ? this.deps.readState.openQuestionCounts(actor.id, withForYou, REACHABLE) : {};
      return {
        ...this.deps.readState.stamp(),
        unread,
        forYou,
        mutedChannelIds: this.deps.readState.mutedChannelIds(actor.id, channels.map((channel) => channel.id)),
        mentions: this.deps.messageQueries.loadMessagesByIds(page.ids, actor.id),
        mentionsHasMore: page.hasMore,
        mentionCounts,
        questionUnread: Object.fromEntries(channels.map((channel) => [channel.project, open[channel.projectId] ?? 0])),
      };
    });
  }
}
