import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { HiveError } from "../shared/types.ts";
import { Storage } from "./storage.ts";
import { ATTENTION_EVENT_TYPES, type ActivityReason, type ReadStamp } from "../shared/read-state.ts";

export type FeedOptions = {
  projectId?: string;
  /** Only unread For you rows (default for `feed`); false also returns read ones and thread updates (Activity). */
  unreadOnly?: boolean;
  /** Only these reasons; empty or omitted means every reason. */
  reasons?: readonly ActivityReason[];
  beforeSeq?: number;
  limit?: number;
  /** Classify this single message (realtime Activity). */
  messageId?: string;
};
type FeedRow = { id: string; channel_id: string; reason: ActivityReason; read: number };

/** A SQL fragment and its positional parameters, in order. */
type Fragment = { sql: string; params: SQLInputValue[] };
const isFragment = (value: unknown): value is Fragment => typeof value === "object" && value !== null && "sql" in value && "params" in value;
/** A fragment from a template: an interpolated fragment is inlined with its parameters, any other value is one `?`. */
function sql(strings: TemplateStringsArray, ...values: Array<Fragment | SQLInputValue>): Fragment {
  let text = strings[0]!;
  const params: SQLInputValue[] = [];
  values.forEach((value, i) => {
    if (isFragment(value)) { text += value.sql; params.push(...value.params); } else { text += "?"; params.push(value); }
    text += strings[i + 1]!;
  });
  return { sql: text, params };
}
const raw = (text: string): Fragment => ({ sql: text, params: [] });
const inList = (values: readonly SQLInputValue[]): Fragment => ({ sql: values.map(() => "?").join(",") || "NULL", params: [...values] });
/**
 * The channels as one JSON parameter, for `IN (...)`: however many channels a reader sees, a statement binds them once
 * and never reaches SQLite's 32,766 parameters (a `?` each did, a few channels sooner in the statements that bind more).
 */
const channelSet = (channelIds: readonly string[]) => sql`SELECT value FROM json_each(${JSON.stringify(channelIds)})`;
const quoted = (values: readonly string[]): Fragment => ({ sql: values.map((value) => `'${value}'`).join(","), params: [] });
const ATTENTION = quoted(ATTENTION_EVENT_TYPES);
/** Task states after which nothing more is asked of anyone, and the job states that close a job. */
const FINISHED_TASK = quoted(["accepted_complete", "rejected", "cancelled"]);
const ENDED_JOB = quoted(["done", "cancelled"]);

/** `m` names (mentions) or addresses (recipients) the reader. An empty list (most messages) is never parsed. */
const names = (actorId: string) => sql`((m.mentions != '[]' AND EXISTS (SELECT 1 FROM json_each(m.mentions) WHERE value = ${actorId}))
  OR (m.recipients != '[]' AND EXISTS (SELECT 1 FROM json_each(m.recipients) WHERE value = ${actorId})))`;
/** `m` asks something: a question, blocker, decision or action_required. Untyped messages (NULL) do not: never NULL. */
const asks = sql`COALESCE(m.event_type IN (${ATTENTION}), 0)`;

/**
 * The thread rooted at `root` is a settled task thread: its task ended (accepted, rejected or cancelled) and so did
 * its job, if it has one. `idx_task_records_settled` answers it without reading the task's snapshot.
 */
const settledTask = (root: string) => sql`EXISTS (SELECT 1 FROM task_records t INDEXED BY idx_task_records_settled
  WHERE t.id = ${raw(root)} AND json_extract(t.snapshot, '$.state') IN (${FINISHED_TASK})
    AND (t.job_id IS NULL OR EXISTS (SELECT 1 FROM jobs j WHERE j.id = t.job_id AND j.state IN (${ENDED_JOB}))))`;

/**
 * The single unread predicate, over `m` with the reader's receipt `seen` and the channel's archive `a` joined (see
 * `scope`): someone else's message without a receipt (read cursors went in #475), in a channel that is not
 * archived, and not in a settled task thread. There only a message that names the reader, or one that asks something
 * and is not the task's own lifecycle event (its result, review or cancellation), still counts. The channel counts
 * (bold and dot), For you, the Unread tab, "Mark all read", Activity's read flags, the jump to the latest unread and
 * the "New messages" divider all use it. Never NULL, so it and its negation always disagree.
 */
const unread = (actorId: string) => sql`m.author_id != ${actorId}
  AND seen.message_id IS NULL AND a.channel_id IS NULL
  AND (NOT ${settledTask("COALESCE(m.thread_id, m.id)")} OR ${names(actorId)}
    OR (${asks} AND NOT EXISTS (SELECT 1 FROM task_events te WHERE te.message_id = m.id)))`;

/**
 * The visible channels' messages with their archive state and the reader's receipts. Channels first, so each
 * channel's messages are read through `idx_messages_unread_cover`, which carries every column the predicates ask;
 * from seq `after` on only, when it is given.
 */
const scope = (actorId: string, channelIds: readonly string[], after?: number) => sql`FROM channels c
  LEFT JOIN channel_archives a ON a.channel_id = c.id
  JOIN messages m ON m.channel_id = c.id${after === undefined ? raw("") : sql` AND m.seq > ${after}`}
  LEFT JOIN message_reads seen ON seen.agent_id = ${actorId} AND seen.message_id = m.id
  WHERE c.id IN (${channelSet(channelIds)})`;

/**
 * The same rows as `scope`, read newest first from the messages themselves (CROSS JOIN keeps them the outer loop, the
 * unary `+` keeps the channel index out) and only above seq `floor`: a page found among the latest messages stops at
 * its last row instead of reading every channel's whole history.
 */
const recentScope = (actorId: string, channelIds: readonly string[], floor: number) => sql`FROM messages m CROSS JOIN channels c
  LEFT JOIN channel_archives a ON a.channel_id = c.id
  LEFT JOIN message_reads seen ON seen.agent_id = ${actorId} AND seen.message_id = m.id
  WHERE m.seq > ${floor} AND +m.channel_id IN (${channelSet(channelIds)}) AND c.id = m.channel_id`;

/**
 * Activity's every-entry page reads the latest `window` messages first when its channels have at least `history`
 * messages (see `feed`); a window of 0 never does.
 */
export type RecentWindow = { window: number; history: number };
const RECENT: RecentWindow = { window: 20_000, history: 1_000 };

/** Per-channel unread and For you counts, the newest For you seqs (newest first) and how many For you rows there are. */
type Summary = { unread: Record<string, number>; forYou: Record<string, number>; newest: number[]; total: number };
/** `walk` of later rows added to a summary of the earlier ones (the same channels and limit). */
function addSummary(earlier: Summary, later: Summary, limit: number): Summary {
  const unread = { ...earlier.unread }, forYou = { ...earlier.forYou };
  for (const [id, n] of Object.entries(later.unread)) unread[id] = (unread[id] ?? 0) + n;
  for (const [id, n] of Object.entries(later.forYou)) forYou[id] = (forYou[id] ?? 0) + n;
  return { unread, forYou, newest: [...later.newest, ...earlier.newest].sort((a, b) => b - a).slice(0, limit),
    total: earlier.total + later.total };
}
/** Adds `seq` to `newest` (newest first, at most `limit` long) when it is among the `limit` newest seen so far. */
function keepNewest(newest: number[], seq: number, limit: number) {
  if (newest.length >= limit && seq <= newest[newest.length - 1]!) return;
  let at = newest.length;
  while (at > 0 && newest[at - 1]! < seq) at--;
  newest.splice(at, 0, seq);
  if (newest.length > limit) newest.pop();
}
/** The longest a kept summary only takes new rows in before it is walked whole again (see `unreadSummary`). */
const SUMMARY_MAX_AGE_MS = 60_000;

/** Read state is explicit seen-message receipts (`message_reads`): a message is read once its receipt exists. */
export class ReadState {
  private readonly instance = randomUUID();
  /** The last `unreadSummary`: its arguments, the read revision and newest seq it saw, and when it was walked whole. */
  private summary: { key: string; revision: number; seq: number; at: number; summary: Summary } | null = null;
  constructor(private readonly db: DatabaseSync, private readonly recent: RecentWindow = RECENT) {}

  /** Writes read receipts atomically (IMMEDIATE when outermost). */
  atomic<T>(run: () => T): T {
    return Storage.for(this.db).transaction(run);
  }

  /** One consistent read snapshot (DEFERRED when outermost: takes no write lock). */
  snapshot<T>(run: () => T): T {
    return Storage.for(this.db).transaction(run, { immediate: false });
  }

  stamp(): ReadStamp {
    return {
      readInstance: this.instance,
      readRevision: Number(this.db.prepare("SELECT revision FROM ui_read_revision WHERE singleton = 1").get()!.revision),
      // AUTOINCREMENT's high-water mark does not move backwards on deletion.
      readSeq: Number(this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'messages'").get()?.seq ?? 0),
    };
  }

  private all<T>(query: Fragment): T[] {
    return this.db.prepare(query.sql).all(...query.params) as T[];
  }

  /**
   * Why `m` (in channel `c`) is For you, as a SQL expression that is NULL when it is
   * not. The unread badges, the Unread tab, "Mark all read" and the Activity feed all
   * use this one definition, so they cannot disagree. The reader's own messages are
   * never For you. In a thread the reader took part in (started it or replied before),
   * only a question, blocker, decision or action_required is For you (`thread`); with
   * `updates`, Activity also lists the thread's other replies as `update`, which no
   * count includes. Participation is probed once per reply. A system notice (a pull request report, by Human) is
   * nobody's part in a thread.
   */
  private reason(actorId: string, updates = false) {
    const followed = sql`(EXISTS (SELECT 1 FROM messages p WHERE p.id = m.thread_id AND p.author_id = ${actorId} AND p.kind != 'system')
      OR EXISTS (SELECT 1 FROM messages p WHERE p.thread_id = m.thread_id AND p.author_id = ${actorId} AND p.seq < m.seq
        AND p.kind != 'system'))`;
    return sql`CASE
      WHEN m.author_id = ${actorId} THEN NULL
      WHEN m.recipients != '[]' AND EXISTS (SELECT 1 FROM json_each(m.recipients) WHERE value = ${actorId})
        AND EXISTS (SELECT 1 FROM task_events te WHERE te.message_id = m.id) THEN 'task'
      WHEN c.type = 'dm' AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = m.channel_id AND cm.agent_id = ${actorId}) THEN 'direct'
      WHEN ${names(actorId)} THEN 'mention'
      ${updates
        ? sql`WHEN m.thread_id IS NOT NULL AND ${followed} THEN CASE WHEN ${asks} THEN 'thread' ELSE 'update' END`
        : sql`WHEN m.thread_id IS NOT NULL AND ${asks} AND ${followed} THEN 'thread'`}
    END`;
  }

  /** For you rows of the visible channels; `unreadOnly` applies the same unread predicate as `unreadSummary`. */
  private forYou(actorId: string, channelIds: string[], options: FeedOptions & { floor?: number }) {
    const unreadOnly = options.unreadOnly !== false;
    const filters: Fragment[] = [];
    if (unreadOnly) filters.push(unread(actorId));
    if (options.projectId !== undefined) filters.push(sql`c.project_id = ${options.projectId}`);
    if (options.beforeSeq !== undefined) filters.push(sql`m.seq < ${options.beforeSeq}`);
    if (options.messageId !== undefined) filters.push(sql`m.id = ${options.messageId}`);
    const where = filters.reduce((all, filter) => sql`${all} AND ${filter}`, raw(""));
    const reasons = options.reasons?.length ? sql` AND reason IN (${inList(options.reasons)})` : raw("");
    return sql`SELECT * FROM (SELECT m.id, m.seq, m.channel_id, m.thread_id, c.project_id, ${this.reason(actorId, !unreadOnly)} AS reason
      ${options.floor === undefined ? scope(actorId, channelIds) : recentScope(actorId, channelIds, options.floor)} ${where}) WHERE reason IS NOT NULL${reasons}`;
  }

  /**
   * One newest-first page of For you (only unread rows unless `unreadOnly` is false). The read flag is the unread
   * predicate's negation, worked out for the page's rows only.
   *
   * Activity's every-entry page (no type filter) of channels with a long history and recent messages first reads
   * only the latest `recent.window` messages, newest first: when they hold the whole page and one more row, every older
   * row comes after it, so the page is the same; otherwise it reads every channel as the other pages do. In a busy
   * project that page no longer walks thousands of channels' whole history; a window that falls short costs one more
   * pass over it.
   */
  feed(actorId: string, channelIds: string[], options: FeedOptions = {}) {
    const beforeSeq = options.beforeSeq, limit = options.limit ?? 30;
    if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1)) {
      throw new HiveError(400, "beforeSeq must be a positive safe integer");
    }
    const cap = Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.trunc(limit))) : 30;
    if (this.recent.window > 0 && options.unreadOnly === false && !options.reasons?.length && options.messageId === undefined) {
      const top = beforeSeq ?? this.stamp().readSeq + 1, floor = top - this.recent.window;
      // Worth it only when the channels have a page's worth of messages in the window (most quiet projects have none
      // there) and a long history to skip (a short one is read faster channel by channel). Both counts stop early.
      const count = (above: number, most: number) => sql`(SELECT COUNT(*) FROM (SELECT 1 FROM messages INDEXED BY idx_messages_unread_cover
        WHERE channel_id IN (${channelSet(channelIds)}) AND seq > ${above} AND seq < ${top} LIMIT ${most}))`;
      const { recent, history } = this.all<{ recent: number; history: number }>(sql`SELECT ${count(floor, cap + 1)} AS recent,
        ${count(0, this.recent.history)} AS history`)[0]!;
      if (recent > cap && history >= this.recent.history) {
        const rows = this.pageRows(actorId, channelIds, { ...options, floor }, cap);
        if (rows.length > cap || floor <= 0) return this.rows(rows, cap);
      }
    }
    return this.rows(this.pageRows(actorId, channelIds, options, cap), cap);
  }

  private rows(rows: FeedRow[], cap: number) {
    return {
      rows: rows.slice(0, cap).map((row) => ({ id: row.id, channelId: row.channel_id, reason: row.reason, read: Boolean(row.read) })),
      hasMore: rows.length > cap,
    };
  }

  /** Up to `cap + 1` For you rows, newest first, with their read flag; above `floor` only when it is given. */
  private pageRows(actorId: string, channelIds: string[], options: FeedOptions & { floor?: number }, cap: number) {
    return this.all<FeedRow>(sql`SELECT f.id, f.channel_id, f.reason, NOT (${unread(actorId)}) AS read
      FROM (${this.forYou(actorId, channelIds, options)} ORDER BY seq DESC LIMIT ${cap + 1}) f
        JOIN messages m ON m.id = f.id JOIN channels c ON c.id = m.channel_id
        LEFT JOIN channel_archives a ON a.channel_id = c.id
        LEFT JOIN message_reads seen ON seen.agent_id = ${actorId} AND seen.message_id = m.id
      ORDER BY f.seq DESC`);
  }

  page(actorId: string, channelIds: string[], limit = 30, beforeSeq?: number, projectId?: string) {
    const page = this.feed(actorId, channelIds, { limit, beforeSeq, projectId });
    return { ids: page.rows.map((row) => row.id), hasMore: page.hasMore };
  }

  /** The newest unread message of a channel, or with `forYou` its newest unread For you message. */
  latestUnread(actorId: string, channelId: string, forYou = false) {
    const query = forYou
      ? sql`SELECT seq, thread_id FROM (${this.forYou(actorId, [channelId], {})}) ORDER BY seq DESC LIMIT 1`
      : sql`SELECT m.seq, m.thread_id ${scope(actorId, [channelId])} AND ${unread(actorId)} ORDER BY m.seq DESC LIMIT 1`;
    const row = this.all<{ seq: number; thread_id: string | null }>(query)[0];
    if (!row) return null;
    // A reply posted under a reply before ids were normalised to their root: open the root's thread.
    const parent = row.thread_id ? this.all<{ thread_id: string | null }>(sql`SELECT thread_id FROM messages WHERE id = ${row.thread_id}`)[0] : undefined;
    return { channelId, seq: row.seq, threadId: parent?.thread_id ?? row.thread_id };
  }

  /** Oldest unread root of the channel, for the "New messages" divider; null when none is. */
  firstUnreadRoot(actorId: string, channelId: string): number | null {
    return this.all<{ seq: number | null }>(sql`SELECT MIN(m.seq) AS seq ${scope(actorId, [channelId])}
      AND m.thread_id IS NULL AND ${unread(actorId)}`)[0]?.seq ?? null;
  }

  /**
   * Unread messages and unread For you messages per channel, and the newest unread For you messages, in one walk over
   * the unread rows: the channels' bold and dot, the numbers beside them (whose sum per project is the For you badge)
   * and the first page of the Unread tab (`page` with the same channels: newest first, `limit` of them). Every channel
   * id is in `unread`; `forYou` holds only the channels that have some.
   *
   * The last summary is kept with the read revision and the newest seq it saw. While the revision stays (no receipt,
   * cursor, archive, mute or settlement changed what was read) an older row keeps its state, so a later call walks
   * only the messages that arrived since and adds them in; any other change, or `SUMMARY_MAX_AGE_MS`, walks it all
   * again. Whatever changes an existing message's unread or For you state without a new message must move the
   * read revision (see the `ui_read_*` triggers, `MessageService.moveTaskThread` and `ChannelService.addMember`).
   */
  unreadSummary(actorId: string, channelIds: string[], limit = 30) {
    const key = JSON.stringify([actorId, limit, channelIds]);
    const { readRevision: revision, readSeq: seq } = this.stamp();
    const kept = this.summary, now = Date.now();
    const next = kept && kept.key === key && kept.revision === revision && seq >= kept.seq && now - kept.at < SUMMARY_MAX_AGE_MS
      ? { ...kept, seq, summary: seq === kept.seq ? kept.summary : addSummary(kept.summary, this.walk(actorId, channelIds, limit, kept.seq), limit) }
      : { key, revision, seq, at: now, summary: this.walk(actorId, channelIds, limit) };
    // Kept only once committed: inside a transaction that rolls back, the rows it saw never existed.
    Storage.for(this.db).afterCommit(() => { this.summary = next; });
    const summary = next.summary;
    const ids = summary.newest.length
      ? this.all<{ id: string }>(sql`SELECT id FROM messages WHERE seq IN (${inList(summary.newest)}) ORDER BY seq DESC`).map((row) => row.id) : [];
    return { unread: { ...summary.unread }, forYou: { ...summary.forYou }, ids, hasMore: summary.total > limit };
  }

  /** The unread rows' summary (above seq `after` only, when given): per-channel counts and the newest For you seqs. */
  private walk(actorId: string, channelIds: string[], limit: number, after?: number): Summary {
    // group_concat skips NULL, so each channel lists the seqs of its For you rows; the reason is written once, since
    // SQLite would evaluate a second copy of it (a COUNT beside the list) again for every unread row.
    const rows = this.all<{ id: string; unread: number; forYou: string | null }>(sql`SELECT c.id AS id, COUNT(*) AS unread,
        group_concat(CASE WHEN ${this.reason(actorId)} IS NOT NULL THEN m.seq END) AS forYou
      ${scope(actorId, channelIds, after)} AND ${unread(actorId)} GROUP BY c.id`);
    const unreadCounts: Record<string, number> = Object.fromEntries(channelIds.map((id) => [id, 0]));
    const forYou: Record<string, number> = {};
    // Only the newest `limit` seqs are kept, one at a time: a backlog of any size is never spread into a call's
    // arguments (a long one overflows the stack) nor kept whole to be sorted.
    const newest: number[] = [];
    let total = 0;
    for (const row of rows) {
      unreadCounts[row.id] = row.unread;
      if (row.forYou === null) continue;
      const channelSeqs = row.forYou.split(",");
      forYou[row.id] = channelSeqs.length;
      total += channelSeqs.length;
      for (const seq of channelSeqs) keepNewest(newest, Number(seq), limit);
    }
    return { unread: unreadCounts, forYou, newest, total };
  }

  counts(actorId: string, channelIds: string[]) {
    const rows = this.all<{ id: string; n: number }>(sql`SELECT m.channel_id AS id, COUNT(*) AS n
      ${scope(actorId, channelIds)} AND ${unread(actorId)} GROUP BY c.id`);
    return { ...Object.fromEntries(channelIds.map((id) => [id, 0])), ...Object.fromEntries(rows.map((r) => [r.id, r.n])) };
  }

  /**
   * Of the unread For you rows per project id, the question sets Needs you holds: Needs you counts each of them already,
   * so a badge that adds both counts them once. `waiting` is the question service's SQL for a set that waits for Human
   * and that an answer can still reach (not a request still with the brain the rules leave it to), over the set `q`, its
   * message `m`, its channel `c` and the asking agent `a` (here the subquery's agent, since the unread predicate's `a`
   * is the channel's archive). It starts from the open sets, which are few, and never walks the unread backlog.
   */
  openQuestionCounts(actorId: string, channelIds: string[], waiting: string) {
    const rows = this.all<{ id: string; n: number }>(sql`SELECT c.project_id AS id, COUNT(*) AS n FROM question_sets q
        CROSS JOIN messages m ON m.id = q.message_id JOIN channels c ON c.id = m.channel_id
        LEFT JOIN channel_archives a ON a.channel_id = c.id
        LEFT JOIN message_reads seen ON seen.agent_id = ${actorId} AND seen.message_id = m.id
      WHERE q.answered_at IS NULL AND c.id IN (${channelSet(channelIds)})
        AND EXISTS (SELECT 1 FROM agents a WHERE a.id = q.asker_id AND ${raw(waiting)})
        AND ${unread(actorId)} AND (${this.reason(actorId)}) IS NOT NULL
      GROUP BY c.project_id`);
    return Object.fromEntries(rows.map((r) => [r.id, Number(r.n)]));
  }

  /** Marks every unread For you row read (the Unread tab's "Mark all read"). */
  markMentions(actorId: string, channelIds: string[], projectId?: string) {
    const q = this.forYou(actorId, channelIds, { unreadOnly: true, projectId });
    this.db.prepare(`INSERT OR IGNORE INTO message_reads (agent_id, message_id) SELECT ?, id FROM (${q.sql})`)
      .run(actorId, ...q.params);
  }

  /** The roots among `rootIds` whose task thread is settled, so the channel can show them muted. */
  settledThreads(rootIds: readonly string[]): string[] {
    if (!rootIds.length) return [];
    return this.all<{ id: string }>(sql`SELECT root.value AS id FROM json_each(${JSON.stringify([...new Set(rootIds)])}) root
      WHERE ${settledTask("root.value")}`).map((row) => row.id);
  }

  /** The reader's muted channels among `channelIds`. */
  mutedChannelIds(actorId: string, channelIds: readonly string[]): string[] {
    const visible = new Set(channelIds);
    return this.all<{ channel_id: string }>(sql`SELECT channel_id FROM channel_mutes WHERE agent_id = ${actorId} ORDER BY channel_id`)
      .map((row) => row.channel_id).filter((id) => visible.has(id));
  }

  /** Mutes or unmutes a channel for the reader; a change moves the read revision (see the migration's triggers). */
  setMuted(actorId: string, channelId: string, muted: boolean) {
    if (muted) this.db.prepare("INSERT OR IGNORE INTO channel_mutes (agent_id, channel_id, muted_at) VALUES (?, ?, ?)").run(actorId, channelId, Date.now());
    else this.db.prepare("DELETE FROM channel_mutes WHERE agent_id = ? AND channel_id = ?").run(actorId, channelId);
  }

  markMessages(actorId: string, channelId: string, seqs: number[], threadId: string | null) {
    if (!Array.isArray(seqs) || seqs.length < 1 || seqs.length > 200 ||
      seqs.some((seq) => !Number.isSafeInteger(seq) || seq < 1)) {
      throw new HiveError(400, "messageSeqs must contain 1 to 200 positive safe integers");
    }
    const unique = [...new Set(seqs)];
    this.atomic(() => {
      const rows = this.db.prepare(`SELECT id, thread_id FROM messages WHERE channel_id = ?
        AND seq IN (${unique.map(() => "?").join(",")})`).all(channelId, ...unique) as { id: string; thread_id: string | null }[];
      if (rows.length !== unique.length || rows.some((row) =>
        threadId ? row.id !== threadId && row.thread_id !== threadId : row.thread_id !== null)) {
        throw new HiveError(400, "Messages must belong to the selected channel/thread");
      }
      const insert = this.db.prepare("INSERT OR IGNORE INTO message_reads (agent_id, message_id) VALUES (?, ?)");
      for (const row of rows) insert.run(actorId, row.id);
    });
  }
}
