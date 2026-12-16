import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { validated } from "../../shared/api-contract.ts";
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
};
type ViewRow = SetRow & { seq: number; gone: number };
export type QuestionViews = { questionSet?: QuestionSetView; questionAnswer?: QuestionAnswerView };

/**
 * What each of `ids` carries of a question set: the set itself on the message that asked, the answer on the reply
 * that delivered it. One statement whatever the number of ids; messages that carry neither are absent from the map.
 */
export function questionViews(db: DatabaseSync, ids: readonly string[]): Map<string, QuestionViews> {
  const views = new Map<string, QuestionViews>();
  if (!ids.length) return views;
  const list = JSON.stringify(ids);
  const rows = db.prepare(`SELECT q.message_id, q.asker_id, q.questions, q.answered_at, q.answer, q.answer_message_id, m.seq,
      (a.id IS NULL OR a.removed_at IS NOT NULL OR a.archived_at IS NOT NULL) AS gone
    FROM question_sets q JOIN messages m ON m.id = q.message_id LEFT JOIN agents a ON a.id = q.asker_id
    WHERE q.message_id IN (SELECT value FROM json_each(?)) OR q.answer_message_id IN (SELECT value FROM json_each(?))`)
    .all(list, list) as ViewRow[];
  const wanted = new Set(ids);
  for (const row of rows) {
    const questions = JSON.parse(row.questions) as Question[];
    const answers = row.answer === null ? undefined : JSON.parse(row.answer) as QuestionChoice[];
    if (wanted.has(row.message_id)) {
      const status: QuestionStatus = answers ? "answered" : row.gone ? "closed" : "open";
      views.set(row.message_id, { ...views.get(row.message_id), questionSet: { askerId: row.asker_id, status, questions,
        ...(answers ? { answers, answeredAt: row.answered_at!, answerMessageId: row.answer_message_id! } : {}) } });
    }
    if (answers && row.answer_message_id && wanted.has(row.answer_message_id)) {
      views.set(row.answer_message_id, { ...views.get(row.answer_message_id), questionAnswer: { questionId: row.message_id,
        questionSeq: row.seq, answers: answers.map((choice, index) => ({ header: questions[index]!.header, ...choice })) } });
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
    return this.db.prepare(`SELECT message_id, asker_id, request_hash, questions, answered_at, answer, answer_message_id
      FROM question_sets WHERE message_id = ?`).get(messageId) as SetRow | undefined;
  }

  private result(messageId: string, requestId: string, duplicate: boolean): AskHumanResult {
    const message = this.deps.messageQueries.getMessageById(messageId);
    return { ok: true, id: message.id, seq: message.seq, channelId: message.channelId, rootId: message.threadId ?? message.id,
      requestId, status: message.questionSet!.status, ...(duplicate ? { duplicate: true as const } : {}) };
  }

  /**
   * Posts a question set for Human. It wakes no agent: Human is its only recipient. A brain that names no channel
   * asks in its DM with Human; a worker names the channel it works in, since it never opens a DM with Human.
   */
  ask(actor: Agent, raw: unknown): AskHumanResult {
    if (actor.role !== "brain" && actor.role !== "worker") throw new HiveError(403, "Only brains and workers ask Human questions");
    const input = validated(askHumanSchema, raw);
    const questions: Question[] = input.questions.map(question => ({ ...question, multiSelect: question.multiSelect ?? false }));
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
      const hash = createHash("sha256").update(JSON.stringify([channel.id, rootId, questions])).digest("hex");
      const earlier = this.db.prepare("SELECT message_id, request_hash FROM question_sets WHERE asker_id = ? AND request_id = ?")
        .get(actor.id, requestId) as Pick<SetRow, "message_id" | "request_hash"> | undefined;
      if (earlier) {
        if (earlier.request_hash !== hash) throw new HiveError(409, "requestId was already used for another question set");
        return this.result(earlier.message_id, requestId, true);
      }
      if (this.deps.archives.archived(channel.id) && (!rootId || !this.deps.tasks.has(rootId)))
        throw new HiveError(409, "Archived channel: no new work or root messages; use an existing task thread for closure");
      const open = Number((this.db.prepare("SELECT COUNT(*) AS n FROM question_sets WHERE asker_id = ? AND answered_at IS NULL")
        .get(actor.id) as { n: number }).n);
      if (open >= QUESTION_LIMITS.openPerAsker)
        throw new HiveError(409, `You already have ${open} unanswered question sets; wait for Human before asking more`);
      const id = randomUUID(), at = now();
      this.deps.messages.insertCoordinationMessage({ id, channelId: channel.id, threadId: rootId, authorId: actor.id,
        body: questionBody(questions), eventType: "question", mentions: "[]", recipients: JSON.stringify([HUMAN_ID]), createdAt: at });
      if (rootId) this.deps.messages.ensureThread(rootId, channel.id);
      this.db.prepare(`INSERT INTO question_sets(message_id, asker_id, request_id, request_hash, questions, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(id, actor.id, requestId, hash, JSON.stringify(questions), at);
      const message = this.deps.messageQueries.getMessageById(id);
      this.deps.storage.afterCommit(() => this.deps.messages.publishTaskMessage(message));
      return this.result(id, requestId, false);
    });
  }

  /**
   * Human's answer to a question set, once. It is posted as a reply in the set's thread, addressed to the agent that
   * asked, and the set's message is read for Human from then on. A second answer, or one for an agent that left, is
   * refused with the reason.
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
      const questions = JSON.parse(row.questions) as Question[];
      const resolved = resolveAnswers(questions, input.answers);
      if (!resolved.ok) throw new HiveError(400, resolved.reason);
      const question = this.deps.messageQueries.getMessageById(messageId);
      const rootId = question.threadId ?? question.id, id = randomUUID(), at = now();
      this.deps.messages.insertCoordinationMessage({ id, channelId: question.channelId, threadId: rootId, authorId: actor.id,
        body: answerBody(question.seq, questions, resolved.answers), eventType: "decision", mentions: "[]",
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
   * The question sets that wait for Human, oldest first: unanswered, and asked by an agent that can still receive
   * the answer. With `projectId`, only that project's.
   */
  open(actor: Agent, options: { projectId?: string; limit?: number } = {}): OpenQuestionsPage {
    if (actor.role !== "human") throw new HiveError(403, "Only Human lists the questions that wait for an answer");
    const limit = Number.isFinite(options.limit) ? Math.min(100, Math.max(1, Math.trunc(options.limit!))) : 100;
    // CROSS JOIN keeps the open sets as the outer loop (their partial index): ordering by seq must never walk messages.
    const rows = this.db.prepare(`SELECT q.message_id AS id, p.slug AS project FROM question_sets q
      CROSS JOIN messages m ON m.id = q.message_id JOIN channels c ON c.id = m.channel_id JOIN agents a ON a.id = q.asker_id
      LEFT JOIN projects p ON p.id = c.project_id
      WHERE q.answered_at IS NULL AND a.removed_at IS NULL AND a.archived_at IS NULL AND (? IS NULL OR c.project_id = ?)
      ORDER BY m.seq LIMIT ?`).all(options.projectId ?? null, options.projectId ?? null, limit + 1) as { id: string; project: string | null }[];
    const page = rows.slice(0, limit), projects = new Map(page.map(row => [row.id, row.project ?? ""]));
    const messages = this.deps.messageQueries.loadMessagesByIds(page.map(row => row.id), actor.id);
    return { items: messages.map(message => ({ message, project: projects.get(message.id)! })), hasMore: rows.length > limit };
  }
}
