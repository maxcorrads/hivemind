import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { validated } from "../../shared/api-contract.ts";
import {
  authorizationOutcome, authorizationQuestion, isCatalogAction, ruleStateFor, type AuthorizationRequest, type AuthorizationRuleState,
} from "../../shared/authorization.ts";
import {
  QUESTION_LIMITS, answerBody, answerQuestionsSchema, askHumanSchema, questionBody, questionFileIds, resolveAnswers,
  type AskHumanResult, type OpenQuestionsPage, type Question, type QuestionAnswerView, type QuestionChoice,
  type QuestionSetView, type QuestionStatus, type QuestionTask, type QuestionView,
} from "../../shared/questions.ts";
import { HiveError, HUMAN_ID, agentLabel, type Agent, type AttachmentMeta, type Message } from "../../shared/types.ts";
import type { ChannelArchiveStore } from "../channel-archives.ts";
import type { ReadState } from "../read-state.ts";
import type { TaskStore } from "../tasks.ts";
import type { AuthorizationRuleService } from "./authorization.ts";
import { channelLabel, type ChannelService } from "./channels.ts";
import type { FileService } from "./files.ts";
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
  /** Files on questions, options and Human's answer (docs/questions.md#files). */
  readonly files: Pick<FileService, "checkQuestionFiles" | "validateAttachments" | "bindAttachments">;
  /** The project's rules when an authorization request arrives: why it came (docs/authorization-rules.md). */
  readonly authorization: Pick<AuthorizationRuleService, "snapshot">;
};

type SetRow = {
  message_id: string; asker_id: string; request_hash: string; questions: string;
  answered_at: number | null; answer: string | null; answer_message_id: string | null;
  /** The action an authorization request names (`{action, request}`); null for any other set. */
  authorization: string | null;
};
type ViewRow = SetRow & { seq: number; channel_id: string; gone: number; rule_state: string | null };
export type QuestionViews = { questionSet?: QuestionSetView; questionAnswer?: QuestionAnswerView };

/** A task is over for its authorization requests once it is cancelled, or its worker rejected it. */
const ENDED_TASK_STATES = ["cancelled", "rejected"] as const;

/**
 * SQL over a set `q` and its message `m`: false for an authorization request asked in a task thread once the agent
 * that asked is neither the task's worker nor the brain that assigned it (the task was reassigned), or the task was
 * cancelled or rejected. Any other set is bound to nothing. A request reopens if its task comes back to the agent (a
 * later revision).
 */
const BOUND = `(q.authorization IS NULL OR NOT EXISTS (SELECT 1 FROM task_records t WHERE t.id = m.thread_id
  AND ((t.worker_id != q.asker_id AND json_extract(t.snapshot, '$.assignerId') IS NOT q.asker_id)
    OR json_extract(t.snapshot, '$.state') IN (${ENDED_TASK_STATES.map(state => `'${state}'`).join(", ")}))))`;

/**
 * SQL over a set `q`, its message `m`, that message's channel `c` and the asking agent `a`: true while an answer can
 * still reach the agent (supervision statistics read it too, to tell a set that waits from one that closed). It has not left the hive and it can read the channel the set is in now, by the rule of
 * ChannelService.canSeeChannel, which `wait` delivers by. A task thread that moved to a channel the agent is not a
 * member of (a replacement worker's) takes its sets along, out of the agent's reach. An authorization request also
 * stays bound to its task (BOUND).
 */
export const REACHABLE = `(a.removed_at IS NULL AND a.archived_at IS NULL AND a.project_id = c.project_id
  AND (c.type != 'brains' OR a.role = 'brain')
  AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = m.channel_id AND cm.agent_id = q.asker_id)
  AND ${BOUND})`;

type FileRow = AttachmentMeta & { message_id: string; channel_id: string };
/** A file a set names, with the channel its message is in now. */
type NamedFile = { meta: AttachmentMeta; channelId: string };

/**
 * The files of `sets`: what their questions and options name, by id, with the channel each one's message is in now,
 * and what each answer's reply carries, in the order Human attached them. A file that no longer exists is left out.
 */
function setFiles(db: DatabaseSync, sets: ReadonlyArray<{ questions: Question[]; answerMessageId: string | null }>) {
  const byId = new Map<string, NamedFile>(), byAnswer = new Map<string, AttachmentMeta[]>();
  const meta = ({ id, name, mime, bytes }: FileRow): AttachmentMeta => ({ id, name, mime, bytes });
  const named = [...new Set(sets.flatMap(set => questionFileIds(set.questions)))];
  if (named.length) {
    for (const row of db.prepare(`SELECT a.id, a.message_id, a.name, a.mime, a.bytes, om.channel_id FROM attachments a
      JOIN messages om ON om.id = a.message_id WHERE a.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(named)) as FileRow[])
      byId.set(row.id, { meta: meta(row), channelId: row.channel_id });
  }
  const answers = sets.flatMap(set => set.answerMessageId ? [set.answerMessageId] : []);
  if (answers.length) {
    for (const row of db.prepare(`SELECT id, message_id, name, mime, bytes FROM attachments
      WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY position, id`).all(JSON.stringify(answers)) as FileRow[]) {
      byAnswer.set(row.message_id, [...byAnswer.get(row.message_id) ?? [], meta(row)]);
    }
  }
  return { byId, byAnswer };
}

/**
 * A stored question as a view carries it: the metadata of its files and its options' files, in place of their ids.
 * Only files whose message is in the set's channel now: a task thread moved to another channel takes the set and the
 * files posted in the thread along, while a file posted outside the thread stays behind, and the readers of the new
 * channel see nothing of it.
 */
function questionView(question: Question, files: ReadonlyMap<string, NamedFile>, channelId: string): QuestionView {
  const shown = (ids: readonly string[] | undefined) => {
    const found = (ids ?? []).flatMap(id => {
      const file = files.get(id);
      return file && file.channelId === channelId ? [file.meta] : [];
    });
    return found.length ? { attachments: found } : {};
  };
  const { attachmentIds, ...rest } = question;
  return { ...rest, options: rest.options.map(({ attachmentIds: ids, ...option }) => ({ ...option, ...shown(ids) })), ...shown(attachmentIds) };
}

/**
 * What each of `ids` carries of a question set: the set itself on the message that asked, the answer on the reply
 * that delivered it. One statement whatever the number of ids, and at most two more for the sets' files; messages
 * that carry neither are absent from the map.
 */
export function questionViews(db: DatabaseSync, ids: readonly string[]): Map<string, QuestionViews> {
  const views = new Map<string, QuestionViews>();
  if (!ids.length) return views;
  const list = JSON.stringify(ids);
  const rows = db.prepare(`SELECT q.message_id, q.asker_id, q.questions, q.answered_at, q.answer, q.answer_message_id, q.authorization,
      q.rule_state, m.seq, m.channel_id,
      CASE WHEN a.id IS NOT NULL AND c.id IS NOT NULL AND ${REACHABLE} THEN 0 ELSE 1 END AS gone
    FROM question_sets q JOIN messages m ON m.id = q.message_id LEFT JOIN channels c ON c.id = m.channel_id
      LEFT JOIN agents a ON a.id = q.asker_id
    WHERE q.message_id IN (SELECT value FROM json_each(?)) OR q.answer_message_id IN (SELECT value FROM json_each(?))`)
    .all(list, list) as ViewRow[];
  const wanted = new Set(ids);
  const sets = rows.map(row => ({ row, questions: JSON.parse(row.questions) as Question[],
    answerMessageId: wanted.has(row.message_id) ? row.answer_message_id : null }));
  const files = setFiles(db, sets.filter(set => wanted.has(set.row.message_id)));
  for (const { row, questions } of sets) {
    const answers = row.answer === null ? undefined : JSON.parse(row.answer) as QuestionChoice[];
    const authorization = row.authorization === null ? undefined : JSON.parse(row.authorization) as AuthorizationRequest;
    const ruleState = row.rule_state === null ? undefined : JSON.parse(row.rule_state) as AuthorizationRuleState;
    if (wanted.has(row.message_id)) {
      const status: QuestionStatus = answers ? "answered" : row.gone ? "closed" : "open";
      const answerFiles = row.answer_message_id ? files.byAnswer.get(row.answer_message_id) : undefined;
      views.set(row.message_id, { ...views.get(row.message_id), questionSet: { askerId: row.asker_id, status,
        questions: questions.map(question => questionView(question, files.byId, row.channel_id)),
        ...(answers ? { answers, answeredAt: row.answered_at!, answerMessageId: row.answer_message_id! } : {}),
        ...(answerFiles ? { answerAttachments: answerFiles } : {}),
        ...(authorization ? { authorization } : {}), ...(ruleState ? { ruleState } : {}) } });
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
    // Stored as asked, in the schema's key order; a file list is kept only when it names a file.
    const files = (ids: string[] | undefined) => ids?.length ? { attachmentIds: ids } : {};
    const questions: Question[] = authorization ? [authorizationQuestion(authorization)]
      : input.questions!.map(({ attachmentIds, ...question }) => ({ ...question,
        options: question.options.map(({ attachmentIds: ids, ...option }) => ({ ...option, ...files(ids) })),
        multiSelect: question.multiSelect ?? false, ...files(attachmentIds) }));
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
      if (authorization) this.bindAuthorization(actor, rootId);
      if (this.deps.archives.archived(channel.id) && (!rootId || !this.deps.tasks.has(rootId)))
        throw new HiveError(409, "Archived channel: no new work or root messages; use an existing task thread for closure");
      // Only sets that can still be answered count: one the agent can no longer read is closed, not waiting.
      const open = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM question_sets q JOIN messages m ON m.id = q.message_id
        JOIN channels c ON c.id = m.channel_id JOIN agents a ON a.id = q.asker_id
        WHERE q.asker_id = ? AND q.answered_at IS NULL AND ${REACHABLE}`).get(actor.id) as { n: number }).n);
      if (open >= QUESTION_LIMITS.openPerAsker)
        throw new HiveError(409, `You already have ${open} unanswered question sets; wait for Human before asking more`);
      const uploads = this.deps.files.checkQuestionFiles(actor, channel.id, questionFileIds(questions));
      const id = randomUUID(), at = now();
      this.deps.messages.insertCoordinationMessage({ id, channelId: channel.id, threadId: rootId, authorId: actor.id,
        body: questionBody(questions, Boolean(authorization)), eventType: "question", mentions: "[]", recipients: JSON.stringify([HUMAN_ID]), createdAt: at });
      if (rootId) this.deps.messages.ensureThread(rootId, channel.id);
      // Why the request came: the project's rule for a catalog action as it stands now, kept with the request.
      const ruleState = authorization && isCatalogAction(authorization.action)
        ? ruleStateFor(this.deps.authorization.snapshot(channel.projectId), authorization.action) : null;
      this.db.prepare(`INSERT INTO question_sets(message_id, asker_id, request_id, request_hash, questions, created_at, authorization, rule_state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, actor.id, requestId, hash, JSON.stringify(questions), at,
        authorization ? JSON.stringify(authorization) : null, ruleState ? JSON.stringify(ruleState) : null);
      // The asking agent's own uploads go with the set's message; files posted earlier stay on theirs.
      this.deps.files.bindAttachments(id, uploads);
      const message = this.deps.messageQueries.getMessageById(id);
      this.deps.storage.afterCommit(() => this.deps.messages.publishTaskMessage(message));
      return this.result(id, requestId, false);
    });
  }

  /**
   * Where an authorization request may be asked (docs/authorization-rules.md). In a task thread, only by the task's
   * worker or the brain that assigned it, and not once the task was cancelled or rejected. A worker with an unfinished
   * task asks in a task thread, so the decision lands on that task's timeline; a brain may ask about anything, in its
   * DM with Human or elsewhere.
   */
  private bindAuthorization(actor: Agent, rootId: string | null): void {
    const task = rootId ? this.db.prepare(`SELECT worker_id AS workerId, json_extract(snapshot, '$.assignerId') AS assignerId,
      json_extract(snapshot, '$.state') AS state FROM task_records WHERE id = ?`).get(rootId) as
      { workerId: string; assignerId: string; state: string } | undefined : undefined;
    if (task) {
      if (task.workerId !== actor.id && task.assignerId !== actor.id)
        throw new HiveError(403, "Only the task's worker or the brain that assigned it asks for authorization in its thread");
      if ((ENDED_TASK_STATES as readonly string[]).includes(task.state))
        throw new HiveError(409, `This task was ${task.state}: it needs no authorization`);
      return;
    }
    if (actor.role !== "worker") return;
    const open = this.db.prepare(`SELECT id, channel_id AS channelId FROM task_records WHERE worker_id = ?
      AND json_extract(snapshot, '$.state') NOT IN ('accepted_complete', 'rejected', 'cancelled') ORDER BY rowid DESC LIMIT 1`)
      .get(actor.id) as { id: string; channelId: string } | undefined;
    if (open) throw new HiveError(400, `Ask for authorization in the thread of the task it concerns: pass that task's channel `
      + `and its id as threadId (your unfinished task ${open.id} is in channel ${open.channelId})`);
  }

  /** Whether an authorization request is still bound to its task (BOUND); any other set always is. */
  private bound(messageId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM question_sets q JOIN messages m ON m.id = q.message_id
      WHERE q.message_id = ? AND ${BOUND}`).get(messageId));
  }

  /**
   * Human's answer to a question set, once. It is posted as a reply in the set's thread, addressed to the agent that
   * asked, and the set's message is read for Human from then on. A second answer, or one that could not reach the
   * agent (it left the hive, or can no longer read the channel the set is in), is refused with the reason, as is a
   * decision on an authorization request whose task went to another agent or was cancelled or rejected.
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
      // A card loaded before its task thread moved to another channel answers where Human saw it, or not at all.
      if (input.channelId !== undefined && input.channelId !== question.channelId)
        throw new HiveError(409, "This question set moved to another conversation: open it there to answer");
      if (!this.deps.channels.canSeeChannel(asker, this.deps.channels.getChannel(question.channelId)))
        throw new HiveError(409, `${agentLabel(asker)} can no longer read this conversation: this question set is closed`);
      if (!this.bound(messageId))
        throw new HiveError(409, `${agentLabel(asker)} no longer works on this task, or it was cancelled or rejected: this authorization request is closed`);
      const questions = JSON.parse(row.questions) as Question[];
      const resolved = resolveAnswers(questions, input.answers);
      if (!resolved.ok) throw new HiveError(400, resolved.reason);
      // Human's files are uploads of its own, as in a composer send; the answer's reply takes them.
      const files = input.attachmentIds ?? [];
      if (files.length) this.deps.files.validateAttachments(actor, files);
      const rootId = question.threadId ?? question.id, id = randomUUID(), at = now();
      this.deps.messages.insertCoordinationMessage({ id, channelId: question.channelId, threadId: rootId, authorId: actor.id,
        body: answerBody(question.seq, questions, resolved.answers, row.authorization === null ? undefined : authorizationOutcome(resolved.answers[0]!)),
        eventType: "decision", mentions: "[]",
        recipients: JSON.stringify([asker.id]), createdAt: at });
      this.deps.messages.ensureThread(rootId, question.channelId);
      this.deps.files.bindAttachments(id, files);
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
    const tasks = this.tasksOf(messages.map(message => message.threadId).filter((id): id is string => Boolean(id)));
    return { items: messages.map(message => {
      const task = message.threadId ? tasks.get(message.threadId) : undefined;
      return { message, project: projects.get(message.id)!, ...(task ? { task } : {}) };
    }), hasMore: rows.length > limit };
  }

  /** The tasks among thread roots `ids`, with their objective and the brain that assigned them; one statement. */
  private tasksOf(ids: string[]): Map<string, QuestionTask> {
    if (!ids.length) return new Map();
    const rows = this.db.prepare(`SELECT t.id, t.channel_id AS channelId, json_extract(t.snapshot, '$.contract.objective') AS objective,
        json_extract(t.snapshot, '$.assignerId') AS brainId, COALESCE(b.name, json_extract(t.snapshot, '$.assignerName')) AS brainName
      FROM task_records t LEFT JOIN agents b ON b.id = json_extract(t.snapshot, '$.assignerId')
      WHERE t.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...new Set(ids)])) as
      { id: string; channelId: string; objective: string; brainId: string; brainName: string }[];
    return new Map(rows.map(row => [row.id, { id: row.id, channelId: row.channelId, objective: row.objective,
      brain: { id: row.brainId, name: row.brainName } }]));
  }
}
