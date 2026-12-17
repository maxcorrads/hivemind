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

/** Someone else's message without the reader's receipt (read cursors went in #475): the rows an unread walk reads. */
const unreceipted = (actorId: string) => sql`m.author_id != ${actorId} AND seen.message_id IS NULL`;
/**
 * Of those, the ones that count: in a channel that is not archived, and not in a settled task thread. There only a
 * message that names the reader, or one that asks something and is not the task's own lifecycle event (its result,
 * review or cancellation), still counts.
 */
const counting = (actorId: string) => sql`a.channel_id IS NULL
  AND (NOT ${settledTask("COALESCE(m.thread_id, m.id)")} OR ${names(actorId)}
    OR (${asks} AND NOT EXISTS (SELECT 1 FROM task_events te WHERE te.message_id = m.id)))`;

/**
 * The single unread predicate, over `m` with the reader's receipt `seen` and the channel's archive `a` joined (see
 * `scope`): an unreceipted message that counts. The channel counts (bold and dot), For you, the Unread tab, "Mark all
 * read", Activity's read flags, the jump to the latest unread and the "New messages" divider all use it. Never NULL, so
 * it and its negation always disagree.
 */
const unread = (actorId: string) => sql`${unreceipted(actorId)} AND ${counting(actorId)}`;

/**
 * The visible channels' messages with their archive state and the reader's receipts. Channels first, so each
 * channel's messages are read through `idx_messages_unread_cover`, which carries every column the predicates ask.
 */
const scope = (actorId: string, channelIds: readonly string[]) => sql`FROM channels c
  LEFT JOIN channel_archives a ON a.channel_id = c.id
  JOIN messages m ON m.channel_id = c.id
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
/** The most receipts "Mark unread" takes out whose messages' states it reads (`ReadState.markUnreadFrom`). */
const MARK_UNREAD_ROWS = 200;

/**
 * A summary of the unread rows: every channel's unread count and, for each channel that has some, its unread For you
 * seqs, oldest first. All of them, not only the newest page: a receipt that takes rows out of it leaves the next ones
 * at hand (see `unreadSummary`).
 */
type Summary = { unread: Record<string, number>; forYou: ReadonlyMap<string, readonly number[]> };
/** A message's unread state (`ReadState.state`): null when it is not unread, 0 when it is, its seq when it is also For you. */
type State = number | null;
/** A message whose unread state a change of the reader's receipts moved from `before` to `after`. */
type Change = { channel: string; seq: number; before: State; after: State };
const isForYou = (state: State) => state !== null && state > 0;

/**
 * A `walk` taken into the summary of an earlier one (the same channels): a channel of `again` was walked whole, so its
 * walk replaces it; any other was walked past the earlier summary, so every seq of its walk is newer and is added in.
 */
function addSummary(earlier: Summary, later: Summary, again: ReadonlySet<string>): Summary {
  const unread = { ...earlier.unread }, forYou = new Map(earlier.forYou);
  for (const [id, n] of Object.entries(later.unread)) unread[id] = again.has(id) ? n : (unread[id] ?? 0) + n;
  for (const id of again) forYou.delete(id);
  for (const [id, seqs] of later.forYou) forYou.set(id, (forYou.get(id) ?? []).concat(seqs));
  return { unread, forYou };
}

/** The summary once every unread For you row of `channels` has its receipt: they leave For you and the unread counts. */
function withoutForYou(summary: Summary, channels: ReadonlySet<string>): Summary {
  const unread = { ...summary.unread }, forYou = new Map(summary.forYou);
  for (const [id, seqs] of summary.forYou) {
    if (!channels.has(id)) continue;
    unread[id] = (unread[id] ?? 0) - seqs.length;
    forYou.delete(id);
  }
  return { unread, forYou };
}

/**
 * The summary with each change applied: its message counted as unread, and listed For you, as its state after says
 * instead of as its state before. Only the rows the summary walked change it: up to seq `seq`, in `channels`.
 */
function changeSummary(summary: Summary, channels: ReadonlySet<string>, seq: number, changes: readonly Change[]): Summary {
  const unread = { ...summary.unread }, forYou = new Map(summary.forYou);
  const lists = new Map<string, { gone: Set<number>; added: number[] }>();
  for (const change of changes) {
    if (change.seq > seq || !channels.has(change.channel)) continue;
    unread[change.channel] = (unread[change.channel] ?? 0) + Number(change.after !== null) - Number(change.before !== null);
    if (isForYou(change.before) === isForYou(change.after)) continue;
    const list = lists.get(change.channel) ?? { gone: new Set<number>(), added: [] };
    lists.set(change.channel, list);
    if (isForYou(change.before)) list.gone.add(change.seq); else list.added.push(change.seq);
  }
  // Once per channel, however many rows changed: "Mark all read" may take a whole backlog out.
  for (const [id, { gone, added }] of lists) {
    const seqs = (forYou.get(id) ?? []).filter((seq) => !gone.has(seq)).concat(added).sort((a, b) => a - b);
    if (seqs.length) forYou.set(id, seqs); else forYou.delete(id);
  }
  return { unread, forYou };
}

/** Adds `seq` to `newest` (newest first, at most `limit` long) when it is among the `limit` newest seen so far. */
function keepNewest(newest: number[], seq: number, limit: number) {
  if (newest.length >= limit && seq <= newest[newest.length - 1]!) return;
  let at = newest.length;
  while (at > 0 && newest[at - 1]! < seq) at--;
  newest.splice(at, 0, seq);
  if (newest.length > limit) newest.pop();
}

/** The newest `limit` For you seqs of a summary, newest first, and how many For you rows it has. */
function newestPage(forYou: Summary["forYou"], limit: number) {
  const newest: number[] = [];
  let total = 0;
  for (const seqs of forYou.values()) {
    total += seqs.length;
    // Each channel's newest first, one at a time: a backlog of any size is never spread into a call's arguments.
    for (let at = seqs.length - 1; at >= 0; at--) {
      if (newest.length >= limit && seqs[at]! <= newest[newest.length - 1]!) break;
      keepNewest(newest, seqs[at]!, limit);
    }
  }
  return { newest, total };
}

/**
 * The last `unreadSummary`: its reader and channels, and the read revision and newest seq it saw. While the revision
 * stays, a later call adds in only the messages that arrived since; a change of the reader's receipts or mutes moves
 * it along to the revision it wrote (`ReadState.follow`). A channel in `stale` ("Mark unread" made its rows unread
 * again) is walked again whole by the next call instead of being worked out row by row.
 */
type Kept = { key: string; actorId: string; channels: ReadonlySet<string>; revision: number; seq: number; stale: ReadonlySet<string>;
  summary: Summary };
const NONE: ReadonlySet<string> = new Set();
/**
 * One reader's read floors, by channel, as the walks found them: below its floor every message of a channel is the
 * reader's own or has the reader's receipt, so it is neither unread nor For you. Only a receipt that goes or a message
 * that moves to another channel can change that, and both move `ui_read_revision.floor_revision` (migration 79): the
 * floors hold while it stays at `revision`.
 */
type Floors = { actorId: string; revision: number; seqs: ReadonlyMap<string, number> };

/** Read state is explicit seen-message receipts (`message_reads`): a message is read once its receipt exists. */
export class ReadState {
  private readonly instance = randomUUID();
  private kept: Kept | null = null;
  private floors: Floors | null = null;
  constructor(private readonly db: DatabaseSync, private readonly recent: RecentWindow = RECENT,
    private readonly markUnreadRows = MARK_UNREAD_ROWS) {}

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
      readRevision: this.revision(),
      // AUTOINCREMENT's high-water mark does not move backwards on deletion.
      readSeq: Number(this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'messages'").get()?.seq ?? 0),
    };
  }

  private revision(): number {
    return Number(this.db.prepare("SELECT revision FROM ui_read_revision WHERE singleton = 1").get()!.revision);
  }

  /** The read revision, the read floors' revision (see `Floors`) and the newest message seq, in one read. */
  private revisions() {
    const row = this.db.prepare(`SELECT revision, floor_revision AS floors,
      (SELECT seq FROM sqlite_sequence WHERE name = 'messages') AS seq FROM ui_read_revision WHERE singleton = 1`).get()!;
    return { revision: Number(row.revision), floors: Number(row.floors), seq: Number(row.seq ?? 0) };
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
   * The last summary is kept with the read revision and the newest seq it saw (`Kept`). While the revision stays an
   * older row keeps its state, so a later call walks only the messages that arrived since and adds them in. A change of
   * the reader's receipts (a read, "Mark all read", "Mark unread") or mutes moves the kept summary along with the
   * revision instead (`follow`); after "Mark unread" its channel walks again. Any other change (an archive, a
   * settlement, a moved message, a DM joined) or other channels walk again, each channel from its read floor
   * (`Floors`), which skips the history already read. Whatever changes an existing message's unread or For you state
   * without a new message must move the read revision (see the `ui_read_*` triggers and `ChannelService.addMember`);
   * nothing else expires it.
   *
   * The revisions and the walk read one snapshot, the caller's transaction or one opened here: a message committed
   * between them would be walked, yet be newer than the seq kept, and the next call would add it in again.
   */
  unreadSummary(actorId: string, channelIds: string[], limit = 30): { unread: Record<string, number>; forYou: Record<string, number>;
    ids: string[]; hasMore: boolean } {
    const storage = Storage.for(this.db);
    if (!storage.active) return this.snapshot(() => this.unreadSummary(actorId, channelIds, limit));
    const key = JSON.stringify([actorId, channelIds]);
    const now = this.revisions(), last = this.kept;
    const kept = last && last.key === key && last.revision === now.revision && now.seq >= last.seq ? last : null;
    const floors = this.floors?.actorId === actorId && this.floors.revision === now.floors ? this.floors.seqs : new Map<string, number>();
    // Each channel walks again from its floor, or only the stale ones of a kept summary while the others add what arrived.
    const again = kept ? kept.stale : new Set(channelIds), starts = new Map<string, number>();
    for (const id of channelIds) {
      if (again.has(id)) starts.set(id, floors.get(id) ?? 0);
      else if (kept && kept.seq < now.seq) starts.set(id, kept.seq + 1);
    }
    const walked = starts.size ? this.walk(actorId, starts, now.seq) : null;
    const summary = walked ? addSummary(kept?.summary ?? { unread: {}, forYou: new Map() }, walked.summary, again)
      : kept?.summary ?? { unread: {}, forYou: new Map() };
    const next: Kept = kept && !walked ? kept
      : { key, actorId, channels: kept?.channels ?? new Set(channelIds), revision: now.revision, seq: now.seq, stale: NONE, summary };
    if (walked && again.size) {
      // Only a channel walked from its floor (or start) finds its floor: the others were read from the kept seq on.
      const seqs = new Map(floors);
      for (const id of again) if (walked.floors.has(id)) seqs.set(id, walked.floors.get(id)!);
      storage.afterCommit(() => { this.floors = { actorId, revision: now.floors, seqs }; });
    }
    // Kept only once committed: inside a transaction that rolls back, the rows it saw never existed.
    storage.afterCommit(() => { this.kept = next; });
    const { newest, total } = newestPage(next.summary.forYou, limit);
    const ids = newest.length
      ? this.all<{ id: string }>(sql`SELECT id FROM messages WHERE seq IN (${inList(newest)}) ORDER BY seq DESC`).map((row) => row.id) : [];
    const forYou = Object.fromEntries([...next.summary.forYou].map(([id, seqs]) => [id, seqs.length]));
    return { unread: { ...next.summary.unread }, forYou, ids, hasMore: total > limit };
  }

  /**
   * A message's unread state as one value, over `m` and the joins of `scope`, when it is `counted`: null when it is not
   * unread, 0 when it is, and its seq when it is also For you. The walk and a change of receipts both read it.
   */
  private state(actorId: string, counted: Fragment) {
    return sql`CASE WHEN ${counted} THEN CASE WHEN ${this.reason(actorId)} IS NOT NULL THEN m.seq ELSE 0 END END`;
  }

  /**
   * The summary of the unread rows of the channels, each read from its own seq on (`starts`) up to `top` (the newest
   * seq the caller saw), and each channel's read floor (see `Floors`) as this walk finds it: its oldest unreceipted
   * message from its start, or past `top` when it has none. A floor is the start a later walk may take, so the rows
   * below it must be read already.
   */
  private walk(actorId: string, starts: ReadonlyMap<string, number>, top: number): { summary: Summary; floors: Map<string, number> } {
    // One aggregate per channel reads its rows from its start through idx_messages_unread_cover, with no GROUP BY to
    // sort. It gives the channel's floor, then each unread row's state ("0" or a For you seq), or NULL with no
    // unreceipted row. The state is written once: SQLite works out every copy of it again for every row.
    const rows = this.all<{ id: string; walk: string | null }>(sql`SELECT c.id AS id,
        (SELECT MIN(m.seq) || ifnull(',' || group_concat(${this.state(actorId, counting(actorId))}), '')
          FROM messages m LEFT JOIN message_reads seen ON seen.agent_id = ${actorId} AND seen.message_id = m.id
          WHERE m.channel_id = c.id AND m.seq >= f.value AND m.seq <= ${top} AND ${unreceipted(actorId)}) AS walk
      FROM json_each(${JSON.stringify(Object.fromEntries(starts))}) f JOIN channels c ON c.id = f.key
        LEFT JOIN channel_archives a ON a.channel_id = c.id`);
    const unread: Record<string, number> = Object.fromEntries([...starts.keys()].map((id) => [id, 0]));
    const forYou = new Map<string, number[]>(), floors = new Map<string, number>();
    for (const row of rows) {
      if (row.walk === null) { floors.set(row.id, top + 1); continue; }
      const states = row.walk.split(",");
      floors.set(row.id, Number(states[0]));
      unread[row.id] = states.length - 1;
      const seqs: number[] = [];
      for (let at = 1; at < states.length; at++) if (states[at] !== "0") seqs.push(Number(states[at]));
      if (seqs.length) forYou.set(row.id, seqs.sort((a, b) => a - b));
    }
    return { summary: { unread, forYou }, floors };
  }

  /** The unread state (see `state`) of each of the messages `ids` as it is now, with its channel and seq. */
  private states(actorId: string, ids: readonly string[]): Array<{ channel: string; seq: number; state: State }> {
    if (!ids.length) return [];
    return this.all<{ channel: string; seq: number; state: State }>(sql`SELECT m.channel_id AS channel, m.seq AS seq,
        ${this.state(actorId, unread(actorId))} AS state
      FROM messages m JOIN channels c ON c.id = m.channel_id LEFT JOIN channel_archives a ON a.channel_id = c.id
        LEFT JOIN message_reads seen ON seen.agent_id = ${actorId} AND seen.message_id = m.id
      WHERE m.id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`);
  }

  /**
   * Inside the transaction that just changed the reader's receipts or mutes, and nothing else, after the read revision
   * was `from`: once it commits, the kept summary moves along to the revision now, as `update` changes it (its summary,
   * or the channels to walk again). A receipt changes no other message's state and a mute none at all, so the kept
   * summary stays what a walk would find, without the walk. Another reader's change moves only the revision.
   */
  private follow(actorId: string, from: number, update: (kept: Kept) => Partial<Pick<Kept, "summary" | "stale">> = () => ({})) {
    const to = this.revision();
    Storage.for(this.db).afterCommit(() => {
      const kept = this.kept;
      if (!kept || kept.revision !== from || to === from) return;
      this.kept = { ...kept, revision: to, ...(kept.actorId === actorId ? update(kept) : {}) };
    });
  }

  /** `follow` for a change of the reader's receipts that moved each message of `changes` from its state before to after. */
  private followChanges(actorId: string, from: number, changes: readonly Change[]) {
    this.follow(actorId, from, (kept) => ({ summary: changeSummary(kept.summary, kept.channels, kept.seq, changes) }));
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

  /**
   * Marks every unread For you row read (the Unread tab's "Mark all read") in one statement, which reads none of them
   * out however long the backlog: in the kept summary each channel it marked drops its For you rows, now read.
   */
  markMentions(actorId: string, channelIds: string[], projectId?: string) {
    this.atomic(() => {
      const from = this.revision();
      const q = this.forYou(actorId, channelIds, { unreadOnly: true, projectId });
      this.db.prepare(`INSERT OR IGNORE INTO message_reads (agent_id, message_id) SELECT ?, id FROM (${q.sql})`).run(actorId, ...q.params);
      const marked = new Set(projectId === undefined ? channelIds : this.all<{ id: string }>(sql`SELECT id FROM channels
        WHERE id IN (${channelSet(channelIds)}) AND project_id = ${projectId}`).map((row) => row.id));
      this.follow(actorId, from, (kept) => ({ summary: withoutForYou(kept.summary, marked) }));
    });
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

  /**
   * Mutes or unmutes a channel for the reader; a change moves the read revision (see the migration's triggers). A mute
   * changes what a channel shows, not what is unread or For you: the kept summary only follows the revision.
   */
  setMuted(actorId: string, channelId: string, muted: boolean) {
    this.atomic(() => {
      const from = this.revision();
      if (muted) this.db.prepare("INSERT OR IGNORE INTO channel_mutes (agent_id, channel_id, muted_at) VALUES (?, ?, ?)").run(actorId, channelId, Date.now());
      else this.db.prepare("DELETE FROM channel_mutes WHERE agent_id = ? AND channel_id = ?").run(actorId, channelId);
      this.follow(actorId, from);
    });
  }

  /**
   * "Mark unread from here": the reader's receipts of the channel's root messages from `fromSeq` on go. When there are
   * at most `markUnreadRows` of them, the kept summary takes in each one's message as its state says now (it was read).
   * Past that none is read out: one statement deletes them all, and the next summary walks the channel again.
   */
  markUnreadFrom(actorId: string, channelId: string, fromSeq: number) {
    this.atomic(() => {
      const from = this.revision();
      // The channel's roots first (CROSS JOIN), so the lookup stops one past the limit however long the backlog.
      const ids = this.all<{ id: string }>(sql`SELECT m.id FROM messages m
          CROSS JOIN message_reads r ON r.agent_id = ${actorId} AND r.message_id = m.id
        WHERE m.channel_id = ${channelId} AND m.thread_id IS NULL AND m.seq >= ${fromSeq} LIMIT ${this.markUnreadRows + 1}`).map((row) => row.id);
      if (ids.length > this.markUnreadRows) {
        this.db.prepare(`DELETE FROM message_reads WHERE agent_id = ? AND message_id IN
          (SELECT id FROM messages WHERE channel_id = ? AND thread_id IS NULL AND seq >= ?)`).run(actorId, channelId, fromSeq);
        this.follow(actorId, from, (kept) => ({ stale: kept.channels.has(channelId) ? new Set([...kept.stale, channelId]) : kept.stale }));
        return;
      }
      this.db.prepare("DELETE FROM message_reads WHERE agent_id = ? AND message_id IN (SELECT value FROM json_each(?))")
        .run(actorId, JSON.stringify(ids));
      // A message with a receipt was read; without it, it is as its state says now.
      this.followChanges(actorId, from, this.states(actorId, ids).map(({ channel, seq, state }) => ({ channel, seq, before: null, after: state })));
    });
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
      const from = this.revision(), before = this.states(actorId, rows.map((row) => row.id));
      const insert = this.db.prepare("INSERT OR IGNORE INTO message_reads (agent_id, message_id) VALUES (?, ?)");
      for (const row of rows) insert.run(actorId, row.id);
      // With its receipt a message is read, whatever it was before.
      this.followChanges(actorId, from, before.map(({ channel, seq, state }) => ({ channel, seq, before: state, after: null })));
    });
  }
}
