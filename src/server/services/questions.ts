import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { validated } from "../../shared/api-contract.ts";
import { authorizationOutcome, authorizationQuestion, type AuthorizationRequest } from "../../shared/authorization.ts";
import {
  QUESTION_LIMITS, answerBody, answerQuestionsSchema, askHumanSchema, questionBody, resolveAnswers,
  type AskHumanResult, type OpenQuestionsPage, type Question, type QuestionAnswerView, type QuestionChoice,
  type QuestionSetView, type QuestionStatus,
} from "../../shared/questions.ts";
import { HiveError, HUMAN_ID, agentLabel, type Agent, type Message } from "../../shared/types.ts";
import type { ChannelArchiveStore } from "../channel-archives.ts";
import type { ReadState } from "../read-state.ts";
import type { TaskStore } from "../tasks.ts";
import { channelLabel, type ChannelService } from "./channels.ts";
import type { MessageQueries } from "./message-queries.ts";
import type { MessageService } from "./messages.ts";
import type { AgentDirectory, Core } from "./ports.ts";
import { now } from "./rows.ts";

export type QuestionServiceDeps = Core & {
  readonly identity: Pick<AgentDirectory, "getAgent" | "findAgent">;
  readonly channels: Pick<ChannelService, "getChannel" | "canSeeChannel" | "canPost" | "openDm">;
  readonly messageQueries: Pick<MessageQueries, "getMessageById" | "loadMessagesByIds" | "messageRef">;
  /** A question set and its answer insert their own message inside their transaction, as task events do. */
  readonly messages: Pick<MessageService, "insertCoordinationMessage" | "ensureThread" | "publishTaskMessage">;
  readonly archives: Pick<ChannelArchiveStore, "archived">;
  readonly tasks: Pick<TaskStore, "has">;
  readonly readState: Pick<ReadState, "markMessages">;
};

type SetRow = {
  message_id: string; asker_id: string; request_hash: string; questions: string;
  answered_at: number | null; answer: string | null; answer_message_id: string | null;
  /** The action an authorization request names (`{action, request}`); null for any other set. */
  authorization: string | null;
};
type ViewRow = SetRow & { seq: number; gone: number };
export type QuestionViews = { questionSet?: QuestionSetView; questionAnswer?: QuestionAnswerView };

/**
 * SQL over a set `q`, its message `m`, that message's channel `c` and the asking agent `a`: true while an answer can
 * still reach the agent. It has not left the hive and it can read the channel the set is in now, by the rule of
 * ChannelService.canSeeChannel, which `wait` delivers by. A task thread that moved to a channel the agent is not a
 * member of (a replacement worker's) takes its sets along, out of the agent's reach.
 */
const REACHABLE = `(a.removed_at IS NULL AND a.archived_at IS NULL AND a.project_id = c.project_id
  AND (c.type != 'brains' OR a.role = 'brain')
  AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = m.channel_id AND cm.agent_id = q.asker_id))`;

/**
 * What each of `ids` carries of a question set: the set itself on the message that asked, the answer on the reply
 * that delivered it. One statement whatever the number of ids; messages that carry neither are absent from the map.
 */
export function questionViews(db: DatabaseSync, ids: readonly string[]): Map<string, QuestionViews> {
  const views = new Map<string, QuestionViews>();
  if (!ids.length) return views;
  const list = JSON.stringify(ids);
  const rows = db.prepare(`SELECT q.message_id, q.asker_id, q.questions, q.answered_at, q.answer, q.answer_message_id, q.authorization, m.seq,
      CASE WHEN a.id IS NOT NULL AND c.id IS NOT NULL AND ${REACHABLE} THEN 0 ELSE 1 END AS gone
    FROM question_sets q JOIN messages m ON m.id = q.message_id LEFT JOIN channels c ON c.id = m.channel_id
      LEFT JOIN agents a ON a.id = q.asker_id
    WHERE q.message_id IN (SELECT value FROM json_each(?)) OR q.answer_message_id IN (SELECT value FROM json_each(?))`)
    .all(list, list) as ViewRow[];
  const wanted = new Set(ids);
  for (const row of rows) {
    const questions = JSON.parse(row.questions) as Question[];
    const answers = row.answer === null ? undefined : JSON.parse(row.answer) as QuestionChoice[];
    const authorization = row.authorization === null ? undefined : JSON.parse(row.authorization) as AuthorizationRequest;
    if (wanted.has(row.message_id)) {
      const status: QuestionStatus = answers ? "answered" : row.gone ? "closed" : "open";
      views.set(row.message_id, { ...views.get(row.message_id), questionSet: { askerId: row.asker_id, status, questions,
        ...(answers ? { answers, answeredAt: row.answered_at!, answerMessageId: row.answer_message_id! } : {}),
        ...(authorization ? { authorization } : {}) } });
    }
    if (answers && row.answer_message_id && wanted.has(row.answer_message_id)) {
      views.set(row.answer_message_id, { ...views.get(row.answer_message_id), questionAnswer: { questionId: row.message_id,
        questionSeq: row.seq, answers: answers.map((choice, index) => ({ header: questions[index]!.header, ...choice })),
        ...(authorization ? { authorization: { ...authorization, decision: authorizationOutcome(answers[0]!) } } : {}) } });
    }
  }
  return views;
}

/**
 * Multiple-choice questions from an agent to Human (docs/questions.md): a brain or a worker posts a question set,
 * Human answers it once, and the answer is a reply in the same thread addressed to the agent that asked.
 */
export class QuestionService {
  constructor(private readonly deps: QuestionServiceDeps) {}

  private get db() { return this.deps.storage.db; }

  private row(messageId: string): SetRow | undefined {
    return this.db.prepare(`SELECT message_id, asker_id, request_hash, questions, answered_at, answer, answer_message_id, authorization
      FROM question_sets WHERE message_id = ?`).get(messageId) as SetRow | undefined;
  }

  private result(messageId: string, requestId: string, duplicate: boolean): AskHumanResult {
    const message = this.deps.messageQueries.getMessageById(messageId);
    return { ok: true, id: message.id, seq: message.seq, channelId: message.channelId, rootId: message.threadId ?? message.id,
      requestId, status: message.questionSet!.status, ...(duplicate ? { duplicate: true as const } : {}) };
  }

  /**
   * Posts a question set for Human. It wakes no agent: Human is its only recipient. A brain that names no channel
   * asks in its DM with Human; a worker names the channel it works in, since it never opens a DM with Human. An
   * authorization request (docs/authorization-rules.md) is a set of one question the server builds: Approve or Deny.
   */
  ask(actor: Agent, raw: unknown): AskHumanResult {
    if (actor.role !== "brain" && actor.role !== "worker") throw new HiveError(403, "Only brains and workers ask Human questions");
    const input = validated(askHumanSchema, raw);
    const authorization = input.authorization ? { action: input.authorization.action, request: input.authorization.request } : null;
    const questions: Question[] = authorization ? [authorizationQuestion(authorization)]
      : input.questions!.map(question => ({ ...question, multiSelect: question.multiSelect ?? false }));
    const requestId = input.requestId ?? randomUUID();
    return this.deps.storage.transaction(() => {
      if (!input.channel && actor.role !== "brain")
        throw new HiveError(400, "Pass the channel you work in (and its threadId): only a brain may omit it, to ask in its DM with Human");
      const channel = input.channel ? this.deps.channels.getChannel(input.channel, actor.projectId)
        : this.deps.channels.openDm(actor, this.deps.identity.getAgent(HUMAN_ID).name);
      if (!this.deps.channels.canSeeChannel(actor, channel) || !this.deps.channels.canPost(actor, channel))
        throw new HiveError(403, `You cannot post to ${channelLabel(channel)}`);
      const thread = input.threadId ? this.deps.messageQueries.messageRef(input.threadId) : undefined;
      if (input.threadId && thread?.channelId !== channel.id) throw new HiveError(400, "Thread not in this channel");
      const rootId = thread ? thread.threadId ?? thread.id : null;
      const hash = createHash("sha256").update(JSON.stringify([channel.id, rootId, questions, ...(authorization ? [authorization] : [])])).digest("hex");
      const earlier = this.db.prepare("SELECT message_id, request_hash FROM question_sets WHERE asker_id = ? AND request_id = ?")
        .get(actor.id, requestId) as Pick<SetRow, "message_id" | "request_hash"> | undefined;
      if (earlier) {
        if (earlier.request_hash !== hash) throw new HiveError(409, "requestId was already used for another question set");
        return this.result(earlier.message_id, requestId, true);
      }
      if (this.deps.archives.archived(channel.id) && (!rootId || !this.deps.tasks.has(rootId)))
        throw new HiveError(409, "Archived channel: no new work or root messages; use an existing task thread for closure");
      // Only sets that can still be answered count: one the agent can no longer read is closed, not waiting.
      const open = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM question_sets q JOIN messages m ON m.id = q.message_id
        JOIN channels c ON c.id = m.channel_id JOIN agents a ON a.id = q.asker_id
        WHERE q.asker_id = ? AND q.answered_at IS NULL AND ${REACHABLE}`).get(actor.id) as { n: number }).n);
      if (open >= QUESTION_LIMITS.openPerAsker)
        throw new HiveError(409, `You already have ${open} unanswered question sets; wait for Human before asking more`);
      const id = randomUUID(), at = now();
      this.deps.messages.insertCoordinationMessage({ id, channelId: channel.id, threadId: rootId, authorId: actor.id,
        body: questionBody(questions, Boolean(authorization)), eventType: "question", mentions: "[]", recipients: JSON.stringify([HUMAN_ID]), createdAt: at });
      if (rootId) this.deps.messages.ensureThread(rootId, channel.id);
      this.db.prepare(`INSERT INTO question_sets(message_id, asker_id, request_id, request_hash, questions, created_at, authorization)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, actor.id, requestId, hash, JSON.stringify(questions), at,
        authorization ? JSON.stringify(authorization) : null);
      const message = this.deps.messageQueries.getMessageById(id);
      this.deps.storage.afterCommit(() => this.deps.messages.publishTaskMessage(message));
      return this.result(id, requestId, false);
    });
  }

  /**
   * Human's answer to a question set, once. It is posted as a reply in the set's thread, addressed to the agent that
   * asked, and the set's message is read for Human from then on. A second answer, or one that could not reach the
   * agent (it left the hive, or can no longer read the channel the set is in), is refused with the reason.
   */
  answer(actor: Agent, messageId: string, raw: unknown): { message: Message; answer: Message } {
    if (actor.role !== "human") throw new HiveError(403, "Only Human answers a question set");
    const input = validated(answerQuestionsSchema, raw);
    return this.deps.storage.transaction(() => {
      const row = this.row(messageId);
      if (!row) throw new HiveError(404, "Question set not found");
      if (row.answered_at !== null) throw new HiveError(409, "This question set was already answered");
      const asker = this.deps.identity.findAgent(row.asker_id);
      if (!asker || asker.removedAt !== undefined || asker.archivedAt !== undefined)
        throw new HiveError(409, `${asker ? agentLabel(asker) : "The agent that asked"} left the hive: this question set is closed`);
      const question = this.deps.messageQueries.getMessageById(messageId);
      if (!this.deps.channels.canSeeChannel(asker, this.deps.channels.getChannel(question.channelId)))
        throw new HiveError(409, `${agentLabel(asker)} can no longer read this conversation: this question set is closed`);
      const questions = JSON.parse(row.questions) as Question[];
      const resolved = resolveAnswers(questions, input.answers);
      if (!resolved.ok) throw new HiveError(400, resolved.reason);
      const rootId = question.threadId ?? question.id, id = randomUUID(), at = now();
      this.deps.messages.insertCoordinationMessage({ id, channelId: question.channelId, threadId: rootId, authorId: actor.id,
        body: answerBody(question.seq, questions, resolved.answers, row.authorization === null ? undefined : authorizationOutcome(resolved.answers[0]!)),
        eventType: "decision", mentions: "[]",
        recipients: JSON.stringify([asker.id]), createdAt: at });
      this.deps.messages.ensureThread(rootId, question.channelId);
      this.db.prepare("UPDATE question_sets SET answered_at = ?, answer = ?, answer_message_id = ? WHERE message_id = ?")
        .run(at, JSON.stringify(resolved.answers), id, messageId);
      this.deps.readState.markMessages(actor.id, question.channelId, [question.seq], question.threadId);
      const answer = this.deps.messageQueries.getMessageById(id);
      const [message] = this.deps.messageQueries.loadMessagesByIds([messageId], actor.id);
      this.deps.storage.afterCommit(() => {
        this.deps.messages.publishTaskMessage(answer);
        this.deps.bus.emit("question", { seq: message!.seq, message: message! });
      });
      return { message: message!, answer };
    });
  }

  /**
   * Every question set that waits for Human, oldest first, in brief: who asked, when, in which project, and its
   * questions' text. What Needs you notifies of and watches for changes, however many there are; `open` pages the
   * full messages for display.
   */
  openDigest(): { id: string; seq: number; createdAt: number; projectId: string; authorName: string; questions: string[]; body: string;
    authorization: boolean }[] {
    const rows = this.db.prepare(`SELECT q.message_id AS id, m.seq, m.created_at AS createdAt, c.project_id AS projectId,
        a.name AS authorName, q.questions, m.body, q.authorization FROM question_sets q
      CROSS JOIN messages m ON m.id = q.message_id JOIN channels c ON c.id = m.channel_id JOIN agents a ON a.id = q.asker_id
      WHERE q.answered_at IS NULL AND ${REACHABLE} ORDER BY m.seq`).all() as
      { id: string; seq: number; createdAt: number; projectId: string; authorName: string; questions: string; body: string;
        authorization: string | null }[];
    return rows.map(row => ({ id: row.id, seq: Number(row.seq), createdAt: Number(row.createdAt), projectId: row.projectId,
      authorName: row.authorName, body: row.body, questions: (JSON.parse(row.questions) as Question[]).map(entry => entry.question),
      authorization: row.authorization !== null }));
  }

  /**
   * The question sets that wait for Human, oldest first: unanswered, and asked by an agent that can still receive
   * the answer. With `projectId`, only that project's. A page ends at `limit`; the next one starts after the last
   * set's `seq` (`afterSeq`), so sets answered in between shift nothing.
   */
  open(actor: Agent, options: { projectId?: string; limit?: number; afterSeq?: number } = {}): OpenQuestionsPage {
    if (actor.role !== "human") throw new HiveError(403, "Only Human lists the questions that wait for an answer");
    const limit = Number.isFinite(options.limit) ? Math.min(100, Math.max(1, Math.trunc(options.limit!))) : 100;
    const afterSeq = Number.isFinite(options.afterSeq) ? Math.max(0, Math.trunc(options.afterSeq!)) : 0;
    // CROSS JOIN keeps the open sets as the outer loop (their partial index): ordering by seq must never walk messages.
    const rows = this.db.prepare(`SELECT q.message_id AS id, p.slug AS project FROM question_sets q
      CROSS JOIN messages m ON m.id = q.message_id JOIN channels c ON c.id = m.channel_id JOIN agents a ON a.id = q.asker_id
      LEFT JOIN projects p ON p.id = c.project_id
      WHERE q.answered_at IS NULL AND m.seq > ? AND ${REACHABLE} AND (? IS NULL OR c.project_id = ?)
      ORDER BY m.seq LIMIT ?`).all(afterSeq, options.projectId ?? null, options.projectId ?? null, limit + 1) as { id: string; project: string | null }[];
    const page = rows.slice(0, limit), projects = new Map(page.map(row => [row.id, row.project ?? ""]));
    const messages = this.deps.messageQueries.loadMessagesByIds(page.map(row => row.id), actor.id);
    return { items: messages.map(message => ({ message, project: projects.get(message.id)! })), hasMore: rows.length > limit };
  }
}
