import type { DatabaseSync } from "node:sqlite";
import { cursorSchema, limitSchema, validated } from "../../shared/api-contract.ts";
import type { QuestionSetView } from "../../shared/questions.ts";
import { clampSearchLimit, parseSearchQuery, snippetAround } from "../../shared/search-query.ts";
import type { StoredTaskEnvelope } from "../../shared/tasks.ts";
import {
  HiveError,
  type Agent,
  type AttachmentMeta,
  type Message,
  type ReactionCount,
  type Role,
  type SearchHit,
} from "../../shared/types.ts";
import type { ChannelService } from "./channels.ts";
import type { Core, MessageReader, ProjectDirectory } from "./ports.ts";
import { findMessages, searchIndexComplete, searchIndexStep, type SearchScope } from "./message-search.ts";
import { pullRequestViews } from "./pull-requests.ts";
import { questionViews } from "./questions.ts";
import { agentLabelSql, batches, type MessageRow } from "./rows.ts";

export type MessageRef = { id: string; channelId: string; threadId: string | null; createdAt: number };
export type WakeHeader = Record<string, any>;

export type MessageQueriesDeps = Core & {
  readonly channels: Pick<ChannelService, "getChannel" | "canSeeChannel" | "visibleChannelCondition">;
  readonly projects: { searchProject(actor: Agent, slug?: string | null): ReturnType<ProjectDirectory["getProject"]> };
};

/**
 * When the newest message was posted, or null in a hive without one. Task events are messages too. `hivemind backup`
 * reads it on its own read-only connection to tell a quiet hive (docs/storage-and-backup.md#automatic-backups).
 */
export function newestMessageAt(db: DatabaseSync): number | null {
  const row = db.prepare("SELECT created_at AS at FROM messages ORDER BY seq DESC LIMIT 1").get() as { at: number } | undefined;
  return row ? Number(row.at) : null;
}

/** Message reads: hydration (authors, provenance, attachments, reactions), history pages, digests and search. */
export class MessageQueries implements MessageReader {
  /** Once true, the search index holds every message and stays so (the backfill never restarts). */
  private searchIndexed = false;

  constructor(private readonly deps: MessageQueriesDeps) {}

  private get db() { return this.deps.storage.db; }

  getVisibleMessage(actor: Agent, seq: number): Message {
    const msg = this.getMessageBySeq(seq);
    const ch = this.deps.channels.getChannel(msg.channelId);
    if (!this.deps.channels.canSeeChannel(actor, ch)) throw new HiveError(403, "Cannot read this message");
    return this.decorate([msg], actor.id)[0]!;
  }

  getMessageBySeq(seq: number): Message {
    const row = this.db.prepare("SELECT *, CAST(body AS BLOB) AS body FROM messages WHERE seq = ?").get(seq) as MessageRow | undefined;
    if (!row) throw new HiveError(404, "Message not found");
    return this.decorate([this.mapMessage(row)])[0]!;
  }

  getMessageById(id: string): Message {
    const row = this.db.prepare("SELECT *, CAST(body AS BLOB) AS body FROM messages WHERE id = ?").get(id) as MessageRow | undefined;
    if (!row) throw new HiveError(404, "Message not found");
    return this.decorate([this.mapMessage(row)])[0]!;
  }

  mapMessages(rows: MessageRow[]): Message[] {
    type Author = { id: string; name: string; role: Role };
    const authors = new Map<string, Author>();
    const taskEvents = new Map<string, StoredTaskEnvelope>();
    for (const ids of batches(rows.map(row => row.id))) {
      const found = this.db.prepare(`SELECT message_id, envelope FROM task_events WHERE message_id IN (${ids.map(() => "?").join(",")})`)
        .all(...ids) as Array<{ message_id: string; envelope: string }>;
      for (const event of found) taskEvents.set(event.message_id, JSON.parse(event.envelope) as StoredTaskEnvelope);
    }
    const questions = questionViews(this.db, rows.map(row => row.id));
    const pullRequests = pullRequestViews(this.db, rows.map(row => row.id));
    for (const ids of batches([...new Set(rows.map((row) => row.author_id))])) {
      const found = this.db.prepare(
        `SELECT id, ${agentLabelSql("agents")} AS name, role FROM agents WHERE id IN (${ids.map(() => "?").join(",")})`,
      ).all(...ids) as Author[];
      for (const author of found) authors.set(author.id, author);
    }
    return rows.map((row) => ({
      id: row.id, seq: row.seq, channelId: row.channel_id, threadId: row.thread_id,
      authorId: row.author_id,
      authorName: authors.get(row.author_id)?.name ?? "unknown",
      authorRole: authors.get(row.author_id)?.role ?? "worker",
      // Read message bodies through a BLOB projection: older Node SQLite TEXT
      // conversion truncates at embedded NUL even though the stored value is intact.
      body: typeof row.body === "string" ? row.body : Buffer.from(row.body).toString("utf8"),
      kind: row.kind, control: row.control,
      ...(row.event_type ? { eventType: row.event_type } : {}),
      mentions: JSON.parse(row.mentions) as string[], createdAt: row.created_at,
      ...(row.recipients && row.recipients !== '[]' ? { recipientIds: JSON.parse(row.recipients) as string[] } : {}),
      ...(taskEvents.has(row.id) ? { taskEvent: taskEvents.get(row.id)! } : {}),
      ...questions.get(row.id),
      ...(pullRequests.has(row.id) ? { pullRequest: pullRequests.get(row.id)! } : {}),
    }));
  }

  mapMessage(row: MessageRow): Message {
    return this.mapMessages([row])[0]!;
  }

  /** Hydrates messages in the order of `ids`, decorated for `actorId`. */
  loadMessagesByIds(ids: string[], actorId: string): Message[] {
    const byId = new Map<string, MessageRow>();
    for (const batch of batches([...new Set(ids)])) {
      const rows = this.db.prepare(
        `SELECT *, CAST(body AS BLOB) AS body FROM messages WHERE id IN (${batch.map(() => "?").join(",")})`,
      ).all(...batch) as MessageRow[];
      for (const row of rows) byId.set(row.id, row);
    }
    return this.decorate(this.mapMessages(
      ids.map((id) => byId.get(id)).filter((row): row is MessageRow => Boolean(row)),
    ), actorId);
  }

  /** Adds attachments and reaction counts (`mine` from `actorId`'s point of view). */
  decorate(messages: Message[], actorId?: string): Message[] {
    if (messages.length === 0) return messages;
    const atts: Array<{ id: string; message_id: string; name: string; mime: string; bytes: number }> = [];
    const reacts: Array<{ message_id: string; emoji: string; agent_id: string }> = [];
    for (const ids of batches([...new Set(messages.map((m) => m.id))])) {
      const placeholders = ids.map(() => "?").join(",");
      atts.push(...this.db.prepare(
        // In the order they were sent (migration 58); `fetch_file` by seq and index reads this list.
        `SELECT id, message_id, name, mime, bytes FROM attachments WHERE message_id IN (${placeholders}) ORDER BY position, id`,
      ).all(...ids) as typeof atts);
      reacts.push(...this.db.prepare(
        `SELECT message_id, emoji, agent_id FROM reactions WHERE message_id IN (${placeholders})`,
      ).all(...ids) as typeof reacts);
    }
    const attMap = new Map<string, AttachmentMeta[]>();
    for (const a of atts) {
      const list = attMap.get(a.message_id) ?? [];
      list.push({ id: a.id, name: a.name, mime: a.mime, bytes: a.bytes });
      attMap.set(a.message_id, list);
    }
    const reactMap = new Map<string, ReactionCount[]>();
    for (const r of reacts) {
      const list = reactMap.get(r.message_id) ?? [];
      const found = list.find((x) => x.emoji === r.emoji);
      if (found) {
        found.count += 1;
        if (actorId && r.agent_id === actorId) found.mine = true;
      } else {
        list.push({ emoji: r.emoji, count: 1, mine: Boolean(actorId && r.agent_id === actorId) });
      }
      reactMap.set(r.message_id, list);
    }
    return messages.map((m) => ({
      ...m,
      attachments: attMap.get(m.id) ?? [],
      reactions: reactMap.get(m.id) ?? [],
    }));
  }

  hasReaction(agentId: string, messageId: string, emoji: string): boolean {
    return Boolean(
      this.db.prepare(
        "SELECT 1 AS ok FROM reactions WHERE message_id = ? AND agent_id = ? AND emoji = ?",
      ).get(messageId, agentId, emoji),
    );
  }

  listMessages(
    actor: Agent,
    channelRef: string,
    opts: { threadId?: string | null; afterSeq?: number; beforeSeq?: number; limit?: number } = {},
  ): { messages: Message[]; hasOlder: boolean; hasNewer: boolean; cursors: { before?: number; after?: number } } {
    const ch = this.deps.channels.getChannel(channelRef, actor.projectId);
    if (!this.deps.channels.canSeeChannel(actor, ch)) throw new HiveError(403, "Cannot read this channel");
    for (const [name, value] of [["afterSeq", opts.afterSeq], ["beforeSeq", opts.beforeSeq]] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new HiveError(400, `${name} must be a nonnegative safe integer`);
      }
    }
    if (opts.afterSeq !== undefined && opts.beforeSeq !== undefined) {
      throw new HiveError(400, "Use either afterSeq or beforeSeq, not both");
    }
    if (opts.limit !== undefined && (!Number.isSafeInteger(opts.limit) || opts.limit < 1)) {
      throw new HiveError(400, "limit must be a positive safe integer");
    }
    const limit = Math.min(opts.limit ?? 80, 200);
    // Root-channel reads default to latest-N. Explicit forward cursors and a
    // thread's default opening page are oldest-first.
    const ascending = opts.beforeSeq === undefined && (opts.afterSeq !== undefined || Boolean(opts.threadId));
    const op = ascending ? ">" : "<";
    const order = ascending ? "ASC" : "DESC";
    const boundary = ascending ? (opts.afterSeq ?? 0) : (opts.beforeSeq ?? Number.MAX_SAFE_INTEGER);
    let rows: MessageRow[];

    if (opts.threadId) {
      // Keep the root PK lookup separate from the indexed reply range. An OR
      // over id/thread_id can otherwise scan unrelated channel history.
      const root = this.db.prepare(
        `SELECT *, CAST(body AS BLOB) AS body FROM messages WHERE id = ? AND channel_id = ? AND seq ${op} ?`,
      ).get(opts.threadId, ch.id, boundary) as MessageRow | undefined;
      const replies = this.db.prepare(
        `SELECT *, CAST(body AS BLOB) AS body FROM messages WHERE channel_id = ? AND thread_id = ? AND seq ${op} ?
         ORDER BY seq ${order} LIMIT ?`,
      ).all(ch.id, opts.threadId, boundary, limit) as MessageRow[];
      rows = [...(root ? [root] : []), ...replies]
        .sort((a, b) => (ascending ? a.seq - b.seq : b.seq - a.seq))
        .slice(0, limit);
    } else {
      rows = this.db.prepare(
        `SELECT *, CAST(body AS BLOB) AS body FROM messages WHERE channel_id = ? AND thread_id IS NULL AND seq ${op} ?
         ORDER BY seq ${order} LIMIT ?`,
      ).all(ch.id, boundary, limit) as MessageRow[];
    }

    if (!ascending) rows.reverse();
    const messages = this.decorate(this.mapMessages(rows), actor.id);
    const existsBeyond = (operator: "<" | ">", seq: number): boolean => {
      if (opts.threadId) {
        return Boolean(this.db.prepare(
          `SELECT 1 FROM messages WHERE id = ? AND channel_id = ? AND seq ${operator} ? LIMIT 1`,
        ).get(opts.threadId, ch.id, seq)) || Boolean(this.db.prepare(
          `SELECT 1 FROM messages WHERE channel_id = ? AND thread_id = ? AND seq ${operator} ? LIMIT 1`,
        ).get(ch.id, opts.threadId, seq));
      }
      return Boolean(this.db.prepare(
        `SELECT 1 FROM messages WHERE channel_id = ? AND thread_id IS NULL AND seq ${operator} ? LIMIT 1`,
      ).get(ch.id, seq));
    };
    const oldest = messages[0]?.seq;
    const newest = messages.at(-1)?.seq;
    const hasOlder = oldest !== undefined && existsBeyond("<", oldest);
    const hasNewer = newest !== undefined && existsBeyond(">", newest);
    return {
      messages,
      hasOlder,
      hasNewer,
      cursors: {
        before: hasOlder ? oldest : undefined,
        after: hasNewer ? newest : undefined,
      },
    };
  }

  searchMessages(
    actor: Agent,
    input: { q: string; project?: string | null; channel?: string | null; beforeSeq?: number; limit?: number },
  ): { hits: SearchHit[]; hasMore: boolean } {
    if (input.beforeSeq !== undefined) validated(cursorSchema, input.beforeSeq);
    if (input.limit !== undefined) validated(limitSchema, input.limit);
    const tokens = parseSearchQuery(input.q ?? "");
    if (tokens.length === 0) throw new HiveError(400, "Search needs a query");
    const project = this.deps.projects.searchProject(actor, input.project);
    // The scope stays in SQL: listing every visible channel would cost more than the search itself.
    let channelScope: SearchScope["channels"];
    if (input.channel) {
      const ch = this.deps.channels.getChannel(input.channel, project.id);
      if (!this.deps.channels.canSeeChannel(actor, ch) || ch.projectId !== project.id) {
        throw new HiveError(403, "Cannot search this channel");
      }
      channelScope = { sql: "c.id = ?", args: [ch.id] };
    } else {
      // Human sees every channel of the project (null); anyone else only theirs.
      channelScope = this.deps.channels.visibleChannelCondition(actor);
    }
    const limit = clampSearchLimit(input.limit);
    const before =
      Number.isFinite(input.beforeSeq) && Number(input.beforeSeq) > 0
        ? Number(input.beforeSeq)
        : Number.MAX_SAFE_INTEGER;
    this.searchIndexed ||= searchIndexComplete(this.db);
    const rows = findMessages(this.db, tokens, { projectId: project.id, channels: channelScope }, before, limit,
      { indexed: this.searchIndexed });
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const messages = this.loadMessagesByIds(
      page.map((row) => row.id),
      actor.id,
    );
    const bySeq = new Map(page.map((row) => [row.seq, row]));
    return {
      hasMore,
      hits: messages.map((msg) => {
        const row = bySeq.get(msg.seq)!;
        return {
          seq: msg.seq,
          channelId: msg.channelId,
          channelName: row.channelName,
          channelType: row.channelType,
          threadId: msg.threadId,
          authorName: msg.authorName,
          authorRole: msg.authorRole,
          body: snippetAround(msg.body, tokens),
          createdAt: msg.createdAt,
          kind: msg.kind,
          // Its own files, then those its question set names (on the set's card, posted earlier or uploaded for it), once each.
          attachments: [...new Map([...msg.attachments ?? [], ...msg.questionSet ? namedFiles(msg.questionSet) : []]
            .map((file) => [file.id, file.name])).values()],
          reactions: [...new Set((msg.reactions ?? []).map((r) => r.emoji))],
        };
      }),
    };
  }

  /**
   * One bounded step of filling the search index with the messages stored before it existed (docs/search.md):
   * true while work is left. The server runs it between requests until it returns false.
   */
  buildSearchIndex(): boolean {
    return this.deps.storage.transaction(() => searchIndexStep(this.db));
  }

  /** Reply counts per thread root of a channel; with `roots`, only those roots (a page's window). */
  replyCounts(channelId: string, roots?: readonly string[]): Record<string, number> {
    const rows = (roots
      ? this.db.prepare(`SELECT thread_id AS id, COUNT(*) AS n FROM messages
         WHERE channel_id = ? AND thread_id IN (SELECT value FROM json_each(?)) GROUP BY thread_id`).all(channelId, JSON.stringify(roots))
      : this.db.prepare(`SELECT thread_id AS id, COUNT(*) AS n FROM messages
         WHERE channel_id = ? AND thread_id IS NOT NULL GROUP BY thread_id`).all(channelId)) as { id: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.id, r.n]));
  }

  /** A message's identity and position, without decoration; undefined when it does not exist. */
  messageRef(id: string): MessageRef | undefined {
    const row = this.db.prepare("SELECT id, channel_id, thread_id, created_at FROM messages WHERE id = ?").get(id) as
      { id: string; channel_id: string; thread_id: string | null; created_at: number } | undefined;
    return row && { id: row.id, channelId: row.channel_id, threadId: row.thread_id, createdAt: row.created_at };
  }

  /** True when the thread has a message newer than `afterSeq` in the channel. */
  hasNewerInThread(channelId: string, threadId: string, afterSeq: number): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM messages WHERE channel_id = ? AND thread_id = ? AND seq > ? LIMIT 1",
    ).get(channelId, threadId, afterSeq));
  }

  /** Seqs of the given messages (missing ids are skipped). */
  seqsOf(ids: string[]): number[] {
    return (this.db.prepare("SELECT seq FROM messages WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(ids)) as { seq: number }[])
      .map((row) => row.seq);
  }

  /** The routing facts of one message that explain why an agent was woken (timeline wake reasons). */
  wakeHeader(seq: number): WakeHeader | undefined {
    return this.db.prepare(`SELECT m.id, m.seq, m.channel_id, COALESCE(m.thread_id,m.id) AS root_id,
      m.author_id, m.kind, m.event_type, m.created_at, m.mentions, m.recipients,
      c.type, c.project_id, a.role AS author_role,
      EXISTS(SELECT 1 FROM task_events t WHERE t.message_id=m.id) AS task,
      EXISTS(SELECT 1 FROM attachments f WHERE f.message_id=m.id) AS evidence
      FROM messages m JOIN channels c ON c.id=m.channel_id LEFT JOIN agents a ON a.id=m.author_id
      WHERE m.seq=?`).get(seq) as WakeHeader | undefined;
  }

  /**
   * The messages of one trace in seq order: those whose recorded provenance names the trace, and
   * those without provenance whose thread root is the trace id. Includes author and task envelope.
   * The `m.id IN` candidates (provenance naming the trace, replies in its thread, the root itself) are found by index;
   * the COALESCE term still decides which of them belong, so the trace is read without scanning every message.
   * Anonymous `?` only: Node 22.13's positional binding skips numbered (`?1`) parameters.
   */
  traceMessages(traceId: string, limit: number): Array<Record<string, any>> {
    return this.db.prepare(`SELECT m.id,m.seq,m.channel_id,m.author_id,m.body,m.event_type,m.created_at,
      ${agentLabelSql("a")} AS author_name,a.role AS author_role,p.trace_id,p.parent_message_id,p.cause_message_id,p.source,
      te.envelope,qs.authorization AS asked_authorization,qa.authorization AS answered_authorization,qa.answer AS answered_choices,
      qa.message_id AS answered_question_id,qm.seq AS answered_question_seq,qa.decision_reason AS answered_reason,
      CASE WHEN qb.id IS NULL THEN NULL ELSE ${agentLabelSql("qb")} END AS asked_approver,qs.escalated_at AS asked_escalated_at,
      qs.escalation AS asked_escalation
      FROM messages m
      LEFT JOIN message_provenance p ON p.message_id=m.id
      LEFT JOIN agents a ON a.id=m.author_id LEFT JOIN task_events te ON te.message_id=m.id
      LEFT JOIN question_sets qs ON qs.message_id=m.id LEFT JOIN question_sets qa ON qa.answer_message_id=m.id
      LEFT JOIN messages qm ON qm.id=qa.message_id LEFT JOIN agents qb ON qb.id=qs.approver_id
      WHERE m.id IN (SELECT message_id FROM message_provenance WHERE trace_id=?
          UNION SELECT id FROM messages WHERE thread_id=? UNION SELECT ?)
        AND COALESCE(p.trace_id,COALESCE(m.thread_id,m.id))=?
      ORDER BY m.seq LIMIT ?`).all(traceId, traceId, traceId, traceId, limit) as Array<Record<string, any>>;
  }

  /** True when `messageId` is a message of `channelId`. */
  isInChannel(messageId: string, channelId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM messages WHERE id = ? AND channel_id = ?").get(messageId, channelId));
  }

  latestSeq(channelId: string): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM messages WHERE channel_id = ?").get(
      channelId,
    ) as { n: number };
    return row.n;
  }
}

/** The files a question set names on its questions and options, in the card's order. */
function namedFiles(set: QuestionSetView): AttachmentMeta[] {
  return set.questions.flatMap((question) => [...question.attachments ?? [],
    ...question.options.flatMap((option) => option.attachments ?? [])]);
}
