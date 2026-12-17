import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { validated } from "../../shared/api-contract.ts";
import {
  APPROVE_LABEL, BRAIN_APPROVAL_TIMEOUT_MS, DENY_LABEL, authorizationOutcome, authorizationQuestion, authorizationRoute,
  decideAuthorizationSchema, isCatalogAction, ruleStateFor, type AuthorizationApproverRole, type AuthorizationEscalation,
  type AuthorizationRequest, type AuthorizationRequestAction, type AuthorizationRuleReference, type AuthorizationRuleState,
} from "../../shared/authorization.ts";
import {
  QUESTION_LIMITS, answerBody, answerQuestionsSchema, askHumanSchema, questionBody, questionFileIds, resolveAnswers,
  type AskHumanResult, type AuthorizationApprover, type DecideAuthorizationResult, type OpenQuestionsPage, type Question,
  type QuestionAnswerView, type QuestionChoice, type QuestionSetView, type QuestionStatus, type QuestionTask, type QuestionView,
} from "../../shared/questions.ts";
import { HiveError, HUMAN_ID, agentLabel, type Agent, type AttachmentMeta, type Channel, type Message } from "../../shared/types.ts";
import type { AuthorizationRuleService } from "./authorization.ts";
import type { ChannelArchiveStore } from "../channel-archives.ts";
import type { ReadState } from "../read-state.ts";
import type { TaskStore } from "../tasks.ts";
import { channelLabel, type ChannelService } from "./channels.ts";
import type { FileService } from "./files.ts";
import type { MessageQueries } from "./message-queries.ts";
import type { MessageService } from "./messages.ts";
import type { AgentDirectory, Core } from "./ports.ts";
import { agentLabelSql, now, OPEN_TASK_SQL } from "./rows.ts";

export type QuestionServiceDeps = Core & {
  readonly identity: Pick<AgentDirectory, "getAgent" | "findAgent">;
  readonly channels: Pick<ChannelService, "getChannel" | "canSeeChannel" | "canPost" | "openDm">;
  readonly messageQueries: Pick<MessageQueries, "getMessageById" | "loadMessagesByIds" | "messageRef">;
  /** A question set and its answer insert their own message inside their transaction, as task events do. */
  readonly messages: Pick<MessageService, "insertCoordinationMessage" | "publishTaskMessage">;
  readonly archives: Pick<ChannelArchiveStore, "archived">;
  readonly tasks: Pick<TaskStore, "has">;
  readonly readState: Pick<ReadState, "markMessages" | "stamp">;
  /** Files on questions, options and Human's answer (docs/questions.md#files). */
  readonly files: Pick<FileService, "checkQuestionFiles" | "validateAttachments" | "bindAttachments">;
  /**
   * The project's rules as they are now: who decides an authorization request, and why it came (the rule it found when
   * it arrived) (docs/authorization-rules.md).
   */
  readonly authorization: Pick<AuthorizationRuleService, "snapshot">;
};

type SetRow = {
  message_id: string; asker_id: string; request_hash: string; questions: string; created_at: number;
  answered_at: number | null; answer: string | null; answer_message_id: string | null;
  /** The action an authorization request names (`{action, request}`); null for any other set. */
  authorization: string | null;
  /** The brain that decides an authorization request the rules leave to it; null when Human decides. */
  approver_id: string | null;
  /** When and why such a request went to Human instead. */
  escalated_at: number | null; escalation: AuthorizationEscalation | null;
  /** The reason the brain gave with its decision. */
  decision_reason: string | null;
  /** A worker's authorization request in its task's thread: the task's contract version when it asked. */
  contract_version: number | null;
};
type ViewRow = SetRow & { seq: number; channel_id: string; gone: number; rule_state: string | null; approver_name: string | null;
  answered_by: string | null; asker_role: string | null };
const SET_COLUMNS = `message_id, asker_id, request_hash, questions, created_at, answered_at, answer, answer_message_id, authorization,
  approver_id, escalated_at, escalation, decision_reason, contract_version`;
export type QuestionViews = { questionSet?: QuestionSetView; questionAnswer?: QuestionAnswerView };

/**
 * Who decides an authorization request, and where it is posted (QuestionService.route): a brain, or Human (`brain`
 * null). `peer`: a brain's own request, which another brain of the project decides; with `brain` null, no other brain
 * could. `rule` is the custom rule set to Brain approves the request relies on. The request is posted where it was
 * asked, unless the brain deciding it cannot read that conversation: then in #brains.
 */
type Route = { brain: Agent | null; peer?: true; rule?: string; channel: Channel; rootId: string | null };

/** A task is over for its authorization requests once it is cancelled, or its worker rejected it. */
const ENDED_TASK_STATES = ["cancelled", "rejected"] as const;

/**
 * SQL over a set `q`: false for an authorization request asked in a task thread (`task_id`, the task it is about even
 * when it is posted in #brains for another brain to decide) once the agent that asked is neither the task's worker nor
 * the brain that assigned it (the task was reassigned), a worker's request once the contract it was asked under was
 * replaced (a revision, even to the same worker: `contract_version`), or once the task was cancelled or rejected. Any
 * other set is bound to nothing. A request asked before contract versions were recorded (NULL) reopens if its task
 * comes back to the agent.
 */
const BOUND = `(q.authorization IS NULL OR NOT EXISTS (SELECT 1 FROM task_records t WHERE t.id = q.task_id
  AND ((t.worker_id != q.asker_id AND json_extract(t.snapshot, '$.assignerId') IS NOT q.asker_id)
    OR (q.contract_version IS NOT NULL AND json_extract(t.snapshot, '$.contractVersion') IS NOT q.contract_version)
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
 * SQL over a set `q`: true when Human is the one to decide it. Every set, except an authorization request the rules
 * leave to a brain until it escalates to Human (that brain did not answer in time, or could not decide it: BRAIN_AWAY).
 * Needs you, Human's list of open sets and For you's count of what Needs you holds take only these; the thread shows
 * them all.
 */
export const FOR_HUMAN = "(q.approver_id IS NULL OR q.escalated_at IS NOT NULL)";

/**
 * SQL over the deciding brain `b` of a set `q` whose message `m` is in channel `c`: it cannot decide it now, as it is
 * offline, gone from the hive, or can no longer read the conversation the request is in, by the rule of
 * ChannelService.canSeeChannel (a task thread moved to a replacement worker's channel, or the brain left the channel).
 */
const BRAIN_AWAY = `(b.id IS NULL OR b.removed_at IS NOT NULL OR b.archived_at IS NOT NULL OR b.online = 0
  OR b.project_id IS NOT c.project_id OR (c.type = 'brains' AND b.role != 'brain')
  OR NOT EXISTS (SELECT 1 FROM channel_members bm WHERE bm.channel_id = m.channel_id AND bm.agent_id = q.approver_id))`;

/** An agent that cannot decide now: offline, or gone from the hive. */
const offline = (agent: Agent) => agent.removedAt !== undefined || agent.archivedAt !== undefined || !agent.online;

/** Why a request went to Human instead of the brain, as the refusal to that brain says it. */
const ESCALATED: Record<AuthorizationEscalation, string> = {
  timeout: `you did not decide it within ${BRAIN_APPROVAL_TIMEOUT_MS / 60_000} minutes`,
  offline: "you were offline, or could no longer read it",
};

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
      q.rule_state, q.approver_id, q.escalated_at, q.escalation, q.decision_reason, q.contract_version, m.seq, m.channel_id, a.role AS asker_role,
      CASE WHEN a.id IS NOT NULL AND c.id IS NOT NULL AND ${REACHABLE} THEN 0 ELSE 1 END AS gone,
      CASE WHEN ap.id IS NULL THEN NULL ELSE ${agentLabelSql("ap")} END AS approver_name, am.author_id AS answered_by
    FROM question_sets q JOIN messages m ON m.id = q.message_id LEFT JOIN channels c ON c.id = m.channel_id
      LEFT JOIN agents a ON a.id = q.asker_id LEFT JOIN agents ap ON ap.id = q.approver_id
      LEFT JOIN messages am ON am.id = q.answer_message_id
    WHERE q.message_id IN (SELECT value FROM json_each(?)) OR q.answer_message_id IN (SELECT value FROM json_each(?))`)
    .all(list, list) as ViewRow[];
  const wanted = new Set(ids);
  const sets = rows.map(row => ({ row, questions: JSON.parse(row.questions) as Question[],
    answerMessageId: wanted.has(row.message_id) ? row.answer_message_id : null }));
  const files = setFiles(db, sets.filter(set => wanted.has(set.row.message_id)));
  for (const { row, questions } of sets) {
    const answers = row.answer === null ? undefined : JSON.parse(row.answer) as QuestionChoice[];
    const authorization = row.authorization === null ? undefined : JSON.parse(row.authorization) as AuthorizationRequest;
    const reason = row.decision_reason === null ? {} : { reason: row.decision_reason };
    const ruleState = row.rule_state === null ? undefined : JSON.parse(row.rule_state) as AuthorizationRuleState;
    if (wanted.has(row.message_id)) {
      const status: QuestionStatus = answers ? "answered" : row.gone ? "closed" : "open";
      // A brain's own request is left to another brain of the project; a worker's, to the brain that assigned its task.
      const approver: AuthorizationApprover | undefined = row.approver_id === null ? undefined : { id: row.approver_id,
        name: row.approver_name ?? "a removed brain", ...(row.asker_role === "brain" ? { peer: true as const } : {}),
        ...(row.escalated_at === null ? {} : { escalated: { at: Number(row.escalated_at), reason: row.escalation ?? "timeout" } }),
        ...(answers && row.answered_by === row.approver_id ? { decided: reason } : {}) };
      const answerFiles = row.answer_message_id ? files.byAnswer.get(row.answer_message_id) : undefined;
      views.set(row.message_id, { ...views.get(row.message_id), questionSet: { askerId: row.asker_id, status,
        questions: questions.map(question => questionView(question, files.byId, row.channel_id)),
        ...(answers ? { answers, answeredAt: row.answered_at!, answerMessageId: row.answer_message_id! } : {}),
        ...(answerFiles ? { answerAttachments: answerFiles } : {}),
        ...(authorization ? { authorization } : {}), ...(ruleState ? { ruleState } : {}), ...(approver ? { approver } : {}),
        ...(row.contract_version === null ? {} : { contractVersion: Number(row.contract_version) }) } });
    }
    if (answers && row.answer_message_id && wanted.has(row.answer_message_id)) {
      views.set(row.answer_message_id, { ...views.get(row.answer_message_id), questionAnswer: { questionId: row.message_id,
        questionSeq: row.seq, answers: answers.map((choice, index) => ({ header: questions[index]!.header, ...choice })),
        ...(authorization ? { authorization: { ...authorization, decision: authorizationOutcome(answers[0]!), ...reason } } : {}) } });
    }
  }
  return views;
}

/**
 * Multiple-choice questions from an agent to Human (docs/questions.md): a brain or a worker posts a question set,
 * Human answers it once, and the answer is a reply in the same thread addressed to the agent that asked. An
 * authorization request the rules leave to a brain goes to that brain instead (the one that assigned the worker's
 * task, or for a brain's own request another online brain of the project), which decides it with `decide`, until it
 * escalates to Human (docs/authorization-rules.md).
 */
export class QuestionService {
  constructor(private readonly deps: QuestionServiceDeps) {}

  private get db() { return this.deps.storage.db; }

  private row(messageId: string): SetRow | undefined {
    return this.db.prepare(`SELECT ${SET_COLUMNS} FROM question_sets WHERE message_id = ?`).get(messageId) as SetRow | undefined;
  }

  private result(messageId: string, requestId: string, duplicate: boolean): AskHumanResult {
    const message = this.deps.messageQueries.getMessageById(messageId), set = message.questionSet!;
    // Who decides an authorization request now: the brain the rules leave it to, until it escalates; Human otherwise.
    const approver = !set.authorization ? undefined : set.approver && !set.approver.escalated ? set.approver.name : "Human";
    return { ok: true, id: message.id, seq: message.seq, channelId: message.channelId, rootId: message.threadId ?? message.id,
      requestId, status: set.status, ...(approver ? { approver } : {}), ...(duplicate ? { duplicate: true as const } : {}) };
  }

  /**
   * Posts a question set for Human. It wakes no agent: Human is its only recipient. A brain that names no channel
   * asks in its DM with Human; a worker names the channel it works in, since it never opens a DM with Human. An
   * authorization request (docs/authorization-rules.md) is a set of one question the server builds: Approve or Deny.
   * One the rules leave to a brain (route) is addressed to that brain instead, and wakes it; asked while the brain that
   * assigned the worker's task is offline, it goes to Human at once, already escalated.
   */
  ask(actor: Agent, raw: unknown): AskHumanResult {
    if (actor.role !== "brain" && actor.role !== "worker") throw new HiveError(403, "Only brains and workers ask Human questions");
    const input = validated(askHumanSchema, raw);
    const asked = input.authorization ? { action: input.authorization.action, request: input.authorization.request } : null;
    const wanted = input.authorization?.approver, reference = input.authorization?.rule;
    // Stored as asked, in the schema's key order; a file list is kept only when it names a file.
    const files = (ids: string[] | undefined) => ids?.length ? { attachmentIds: ids } : {};
    const questions: Question[] = asked ? [authorizationQuestion(asked)]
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
      const hash = createHash("sha256").update(JSON.stringify([channel.id, rootId, questions, ...(asked ? [asked] : []),
        ...(wanted ? [wanted] : []), ...(reference ? [reference] : [])])).digest("hex");
      const earlier = this.db.prepare("SELECT message_id, request_hash FROM question_sets WHERE asker_id = ? AND request_id = ?")
        .get(actor.id, requestId) as Pick<SetRow, "message_id" | "request_hash"> | undefined;
      if (earlier) {
        if (earlier.request_hash !== hash) throw new HiveError(409, "requestId was already used for another question set");
        return this.result(earlier.message_id, requestId, true);
      }
      const { taskId, contractVersion } = asked ? this.bindAuthorization(actor, rootId) : { taskId: null, contractVersion: null };
      if (this.deps.archives.archived(channel.id) && (!rootId || !this.deps.tasks.has(rootId)))
        throw new HiveError(409, "Archived channel: no new work or root messages; use an existing task thread for closure");
      // Only sets that can still be answered count: one the agent can no longer read is closed, not waiting.
      const open = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM question_sets q JOIN messages m ON m.id = q.message_id
        JOIN channels c ON c.id = m.channel_id JOIN agents a ON a.id = q.asker_id
        WHERE q.asker_id = ? AND q.answered_at IS NULL AND ${REACHABLE}`).get(actor.id) as { n: number }).n);
      if (open >= QUESTION_LIMITS.openPerAsker)
        throw new HiveError(409, `You already have ${open} unanswered question sets; wait for Human before asking more`);
      // A request the rules leave to a brain goes to that brain, or straight to Human, marked escalated, when the brain
      // that assigned the worker's task is offline. One sent under a custom rule carries that rule, for whoever decides.
      const routed: Route = asked ? this.route(actor, channel, rootId, asked.action, wanted, reference) : { brain: null, channel, rootId };
      const brain = routed.brain, rule = routed.rule, peer = routed.peer ? { peer: true as const } : {};
      const authorization: AuthorizationRequest | null = asked && rule !== undefined ? { ...asked, rule } : asked;
      const away = brain !== null && offline(brain);
      const uploads = this.deps.files.checkQuestionFiles(actor, channel.id, questionFileIds(questions));
      const id = randomUUID(), at = now();
      const ruled = rule !== undefined ? { rule } : {};
      this.deps.messages.insertCoordinationMessage({ id, channelId: routed.channel.id, threadId: routed.rootId, authorId: actor.id,
        body: questionBody(questions, !authorization ? undefined
          : brain ? { to: away ? "offline" : "brain", brain: brain.name, ...peer, ...ruled }
            : { to: "human", ...(routed.peer ? { noBrain: true as const } : {}), ...ruled }),
        eventType: "question", mentions: "[]", recipients: JSON.stringify([brain && !away ? brain.id : HUMAN_ID]), createdAt: at });
      // Why the request came: the project's rule for a catalog action as it stands now, kept with the request.
      const ruleState = asked && isCatalogAction(asked.action)
        ? ruleStateFor(this.deps.authorization.snapshot(channel.projectId), asked.action) : null;
      this.db.prepare(`INSERT INTO question_sets(message_id, asker_id, request_id, request_hash, questions, created_at, authorization,
        rule_state, approver_id, escalated_at, escalation, contract_version, task_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id,
        actor.id, requestId, hash, JSON.stringify(questions), at, authorization ? JSON.stringify(authorization) : null,
        ruleState ? JSON.stringify(ruleState) : null, brain?.id ?? null, away ? at : null, away ? "offline" : null, contractVersion, taskId);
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
   * DM with Human or elsewhere. Returns what the request is bound to (BOUND): the task whose thread it is asked in,
   * wherever it is posted, and for the worker's request the task's contract version; null otherwise.
   */
  private bindAuthorization(actor: Agent, rootId: string | null): { taskId: string | null; contractVersion: number | null } {
    const task = rootId ? this.db.prepare(`SELECT worker_id AS workerId, json_extract(snapshot, '$.assignerId') AS assignerId,
      json_extract(snapshot, '$.state') AS state, json_extract(snapshot, '$.contractVersion') AS contractVersion
      FROM task_records WHERE id = ?`).get(rootId) as
      { workerId: string; assignerId: string; state: string; contractVersion: number } | undefined : undefined;
    if (task) {
      if (task.workerId !== actor.id && task.assignerId !== actor.id)
        throw new HiveError(403, "Only the task's worker or the brain that assigned it asks for authorization in its thread");
      if ((ENDED_TASK_STATES as readonly string[]).includes(task.state))
        throw new HiveError(409, `This task was ${task.state}: it needs no authorization`);
      return { taskId: rootId, contractVersion: task.workerId === actor.id ? Number(task.contractVersion) : null };
    }
    const unbound = { taskId: null, contractVersion: null };
    if (actor.role !== "worker") return unbound;
    const open = this.db.prepare(`SELECT id, channel_id AS channelId FROM task_records WHERE worker_id = ?
      AND ${OPEN_TASK_SQL} ORDER BY rowid DESC LIMIT 1`)
      .get(actor.id) as { id: string; channelId: string } | undefined;
    if (open) throw new HiveError(400, `Ask for authorization in the thread of the task it concerns: pass that task's channel `
      + `and its id as threadId (your unfinished task ${open.id} is in channel ${open.channelId})`);
    return unbound;
  }

  /**
   * Who decides an authorization request asked in `channel` (docs/authorization-rules.md), when the project's rules
   * leave the action to a brain (authorizationRoute), with the custom rule named for it; otherwise Human. A worker's
   * request goes to the brain that assigned the task it asks about, in that task's thread; a worker's outside such a
   * task always goes to Human, and asking that one for the brain is refused with the reason. A brain's own request goes
   * to another online brain of the project, never back to the brain asking (peerFor); with none, to Human.
   */
  private route(actor: Agent, channel: Channel, rootId: string | null, action: AuthorizationRequestAction,
    wanted: AuthorizationApproverRole | undefined, reference: AuthorizationRuleReference | undefined): Route {
    const human: Route = { brain: null, channel, rootId };
    if (actor.role === "brain") {
      const route = authorizationRoute(this.deps.authorization.snapshot(actor.projectId), action, wanted, reference, "another brain");
      if ("refused" in route) throw new HiveError(route.status, route.refused);
      if (route.approver === "human") return human;
      return { ...human, ...this.peerFor(actor, channel, rootId), peer: true, ...(route.rule !== undefined ? { rule: route.rule } : {}) };
    }
    const task = rootId ? this.db.prepare(`SELECT json_extract(snapshot, '$.assignerId') AS assignerId
      FROM task_records WHERE id = ? AND worker_id = ?`).get(rootId, actor.id) as { assignerId: string } | undefined : undefined;
    const brain = task ? this.deps.identity.findAgent(task.assignerId) : null;
    if (!brain || brain.role !== "brain") {
      if (wanted === "brain")
        throw new HiveError(400, "Only a request in the thread of a task a brain assigned you goes to that brain: ask without approver, for Human");
      return human;
    }
    const route = authorizationRoute(this.deps.authorization.snapshot(actor.projectId), action, wanted, reference);
    if ("refused" in route) throw new HiveError(route.status, route.refused);
    return route.approver === "brain" ? { ...human, brain, ...(route.rule !== undefined ? { rule: route.rule } : {}) } : human;
  }

  /**
   * The brain that decides a brain's own request the rules leave to a brain, and where it is posted: another online
   * brain of the project, never `actor`, the one heard from most recently among those that can read the conversation it
   * is asked in (`channel`), so it stays there. When none of them can (a DM with Human, a task thread in a DM with a
   * worker), the one heard from most recently that reads the project's #brains, where the request is posted instead.
   * With no other brain online (or none that reads #brains, or #brains archived), Human decides it, where it was asked.
   */
  private peerFor(actor: Agent, channel: Channel, rootId: string | null): Pick<Route, "brain" | "channel" | "rootId"> {
    const brains = (this.db.prepare(`SELECT id FROM agents WHERE project_id = ? AND role = 'brain' AND id != ? AND online = 1
      AND removed_at IS NULL AND archived_at IS NULL ORDER BY last_seen_at DESC, created_at, id`).all(actor.projectId, actor.id) as { id: string }[])
      .map(row => this.deps.identity.getAgent(row.id)).filter(brain => !offline(brain));
    const reader = brains.find(brain => this.deps.channels.canSeeChannel(brain, channel));
    if (reader) return { brain: reader, channel, rootId };
    const room = this.db.prepare(`SELECT id FROM channels WHERE project_id = ? AND type = 'brains'
      ORDER BY lower(name) = 'brains' DESC, created_at, id LIMIT 1`).get(actor.projectId) as { id: string } | undefined;
    const brainsChannel = room && !this.deps.archives.archived(room.id) ? this.deps.channels.getChannel(room.id) : null;
    const member = brainsChannel && this.deps.channels.canPost(actor, brainsChannel)
      ? brains.find(brain => this.deps.channels.canSeeChannel(brain, brainsChannel)) : undefined;
    return member ? { brain: member, channel: brainsChannel!, rootId: null } : { brain: null, channel, rootId };
  }

  /** Whether an authorization request is still bound to its task (BOUND); any other set always is. */
  private bound(messageId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM question_sets q WHERE q.message_id = ? AND ${BOUND}`).get(messageId));
  }

  /**
   * Human's answer to a question set, once. It is posted as a reply in the set's thread, addressed to the agent that
   * asked, and the set's message is read for Human from then on. A second answer, or one that could not reach the
   * agent (it left the hive, or can no longer read the channel the set is in), is refused with the reason, as is a
   * decision on an authorization request whose task went to another agent or was cancelled or rejected. Human may
   * also decide a request the rules leave to a brain, before that brain does.
   */
  answer(actor: Agent, messageId: string, raw: unknown): { message: Message; answer: Message } {
    if (actor.role !== "human") throw new HiveError(403, "Only Human answers a question set");
    const input = validated(answerQuestionsSchema, raw);
    return this.deps.storage.transaction(() => {
      const row = this.row(messageId);
      if (!row) throw new HiveError(404, "Question set not found");
      if (row.answered_at !== null) throw new HiveError(409, "This question set was already answered");
      const question = this.deps.messageQueries.getMessageById(messageId);
      // A card loaded before its task thread moved to another channel answers where Human saw it, or not at all.
      if (input.channelId !== undefined && input.channelId !== question.channelId)
        throw new HiveError(409, "This question set moved to another conversation: open it there to answer");
      const asker = this.reachableAsker(row, question);
      const questions = JSON.parse(row.questions) as Question[];
      const resolved = resolveAnswers(questions, input.answers);
      if (!resolved.ok) throw new HiveError(400, resolved.reason);
      // Human's files are uploads of its own, as in a composer send; the answer's reply takes them.
      const files = input.attachmentIds ?? [];
      if (files.length) this.deps.files.validateAttachments(actor, files);
      return this.deliver(actor, row, question, asker, resolved.answers, undefined, files);
    });
  }

  /**
   * A brain's decision on an authorization request the rules leave to it (docs/authorization-rules.md): a worker's
   * request about the task that brain assigned, or another brain's own request. Approve or deny, with an optional
   * reason. Posted like Human's answer, as a reply in the request's thread addressed to the agent that asked, so it
   * reaches that agent and, in a task thread, the task timeline. Only that brain decides, once, and not after the
   * request escalated to Human; the same decision again answers the same. The deadline holds at the decision itself:
   * a request past it goes to Human now, even before the sweep comes by (or after a restart), and the brain is refused.
   */
  decide(actor: Agent, messageId: string, raw: unknown): DecideAuthorizationResult {
    if (actor.role !== "brain") throw new HiveError(403, "Only the brain the rules leave an authorization request to decides it");
    const input = validated(decideAuthorizationSchema, raw);
    const at = now();
    this.escalate(at, messageId);
    return this.deps.storage.transaction(() => {
      const row = this.row(messageId);
      const question = row?.authorization ? this.deps.messageQueries.getMessageById(messageId) : undefined;
      const visible = question && this.deps.channels.canSeeChannel(actor, this.deps.channels.getChannel(question.channelId));
      if (!row || !question || !visible) throw new HiveError(404, "Authorization request not found");
      if (row.approver_id !== actor.id)
        throw new HiveError(403, "This authorization request is not yours to decide: the rules leave it to Human, or to another brain");
      const decision = input.decision === "approve" ? "approved" : "denied";
      const result = (answer: Message, duplicate: boolean): DecideAuthorizationResult => ({ ok: true, questionId: question.id,
        questionSeq: question.seq, decision, id: answer.id, seq: answer.seq, ...(duplicate ? { duplicate: true as const } : {}) });
      if (row.answered_at !== null) {
        const answer = this.deps.messageQueries.getMessageById(row.answer_message_id!);
        const same = answer.authorId === actor.id && authorizationOutcome((JSON.parse(row.answer!) as QuestionChoice[])[0]!) === decision
          && (row.decision_reason ?? undefined) === input.reason;
        if (same) return result(answer, true);
        throw new HiveError(409, `This authorization request was already decided, by ${answer.authorId === actor.id ? "you" : answer.authorName}`);
      }
      if (row.escalated_at !== null)
        throw new HiveError(409, `This authorization request went to Human: ${ESCALATED[row.escalation ?? "timeout"]}`);
      const asker = this.reachableAsker(row, question);
      // escalate() above sent it to Human if it was past its deadline; the deadline holds here even had it not.
      if (Number(row.created_at) <= at - BRAIN_APPROVAL_TIMEOUT_MS)
        throw new HiveError(409, `This authorization request went to Human: ${ESCALATED.timeout}`);
      const answers = [{ selected: [decision === "approved" ? APPROVE_LABEL : DENY_LABEL] }];
      return result(this.deliver(actor, row, question, asker, answers, input.reason).answer, false);
    });
  }

  /**
   * The agent an answer would reach, or the refusal: it left the hive, can no longer read the conversation, or (for an
   * authorization request) no longer works on the task, or the task was cancelled or rejected.
   */
  private reachableAsker(row: SetRow, question: Message): Agent {
    const asker = this.deps.identity.findAgent(row.asker_id);
    if (!asker || asker.removedAt !== undefined || asker.archivedAt !== undefined)
      throw new HiveError(409, `${asker ? agentLabel(asker) : "The agent that asked"} left the hive: this question set is closed`);
    if (!this.deps.channels.canSeeChannel(asker, this.deps.channels.getChannel(question.channelId)))
      throw new HiveError(409, `${agentLabel(asker)} can no longer read this conversation: this question set is closed`);
    if (!this.bound(row.message_id))
      throw new HiveError(409, `${agentLabel(asker)} no longer works on this task, or it was cancelled or rejected: this authorization request is closed`);
    return asker;
  }

  /**
   * Inside the transaction: posts the answer (Human's, or the brain's decision with its reason) as a reply in the set's
   * thread addressed to the agent that asked, with Human's files (`files`), records it on the set, and publishes both
   * once committed.
   */
  private deliver(actor: Agent, row: SetRow, question: Message, asker: Agent, answers: QuestionChoice[], reason?: string,
    files: readonly string[] = []): { message: Message; answer: Message } {
    const questions = JSON.parse(row.questions) as Question[];
    const rootId = question.threadId ?? question.id, id = randomUUID(), at = now();
    const outcome = row.authorization === null ? undefined : authorizationOutcome(answers[0]!);
    this.deps.messages.insertCoordinationMessage({ id, channelId: question.channelId, threadId: rootId, authorId: actor.id,
      body: answerBody(question.seq, questions, answers, outcome, actor.role === "brain" ? { by: actor.name, reason } : undefined),
      eventType: "decision", mentions: "[]", recipients: JSON.stringify([asker.id]), createdAt: at });
    this.deps.files.bindAttachments(id, [...files]);
    this.db.prepare("UPDATE question_sets SET answered_at = ?, answer = ?, answer_message_id = ?, decision_reason = ? WHERE message_id = ?")
      .run(at, JSON.stringify(answers), id, reason ?? null, row.message_id);
    if (actor.role === "human") this.deps.readState.markMessages(actor.id, question.channelId, [question.seq], question.threadId);
    const answer = this.deps.messageQueries.getMessageById(id);
    const [message] = this.deps.messageQueries.loadMessagesByIds([row.message_id]);
    this.deps.storage.afterCommit(() => {
      this.deps.messages.publishTaskMessage(answer);
      this.deps.bus.emit("question", { seq: message!.seq, message: message! });
      // Human's answer read the set's message: like any read change of Human's, the stamp tells every window to catch
      // up, since a message of Human's own asks none of them for the read state.
      if (actor.role === "human") this.deps.bus.emit("read-state", this.deps.readState.stamp());
    });
    return { message: message!, answer };
  }

  /**
   * Sends to Human every request the rules leave to a brain that the brain has not decided: after
   * BRAIN_APPROVAL_TIMEOUT_MS (`timeout`), or as soon as that brain is offline, gone from the hive or no longer able to
   * read the conversation the request is in (`offline`: BRAIN_AWAY). From then on it is in Needs you, Human decides it
   * and the brain no longer may. The server runs it when it starts, on its sweep and as soon as a brain goes offline;
   * `decide` runs it for the request it decides (`only`). A test passes `at`. Returns how many it escalated.
   */
  escalate(at = now(), only?: string): number {
    return this.deps.storage.transaction(() => {
      const rows = this.db.prepare(`SELECT q.message_id AS id, CASE WHEN ${BRAIN_AWAY} THEN 'offline' ELSE 'timeout' END AS reason
        FROM question_sets q CROSS JOIN messages m ON m.id = q.message_id JOIN channels c ON c.id = m.channel_id
          JOIN agents a ON a.id = q.asker_id LEFT JOIN agents b ON b.id = q.approver_id
        WHERE q.answered_at IS NULL AND q.approver_id IS NOT NULL AND q.escalated_at IS NULL AND ${REACHABLE}
          AND (q.created_at <= ? OR ${BRAIN_AWAY}) AND (? IS NULL OR q.message_id = ?)`)
        .all(at - BRAIN_APPROVAL_TIMEOUT_MS, only ?? null, only ?? null) as { id: string; reason: AuthorizationEscalation }[];
      const mark = this.db.prepare("UPDATE question_sets SET escalated_at = ?, escalation = ? WHERE message_id = ? AND escalated_at IS NULL");
      for (const row of rows) mark.run(at, row.reason, row.id);
      // The cards in the thread and Needs you take the new state at once.
      if (rows.length) this.deps.storage.afterCommit(() => {
        for (const message of this.deps.messageQueries.loadMessagesByIds(rows.map(row => row.id)))
          this.deps.bus.emit("question", { seq: message.seq, message });
      });
      return rows.length;
    });
  }

  /**
   * Every question set that waits for Human, oldest first, in brief: who asked, when, in which project, its questions'
   * text, and for a request that escalated from a brain, that brain and why. What Needs you notifies of and watches for
   * changes, however many there are; `open` pages the full messages for display. A request still with its brain is
   * not Human's yet.
   */
  openDigest(): { id: string; seq: number; createdAt: number; projectId: string; authorName: string; questions: string[]; body: string;
    authorization: boolean; escalated?: { from: string; reason: AuthorizationEscalation } }[] {
    const rows = this.db.prepare(`SELECT q.message_id AS id, m.seq, m.created_at AS createdAt, c.project_id AS projectId,
        a.name AS authorName, q.questions, m.body, q.authorization, b.name AS approverName, q.escalation FROM question_sets q
      CROSS JOIN messages m ON m.id = q.message_id JOIN channels c ON c.id = m.channel_id JOIN agents a ON a.id = q.asker_id
      LEFT JOIN agents b ON b.id = q.approver_id
      WHERE q.answered_at IS NULL AND ${FOR_HUMAN} AND ${REACHABLE} ORDER BY m.seq`).all() as
      { id: string; seq: number; createdAt: number; projectId: string; authorName: string; questions: string; body: string;
        authorization: string | null; approverName: string | null; escalation: AuthorizationEscalation | null }[];
    return rows.map(row => ({ id: row.id, seq: Number(row.seq), createdAt: Number(row.createdAt), projectId: row.projectId,
      authorName: row.authorName, body: row.body, questions: (JSON.parse(row.questions) as Question[]).map(entry => entry.question),
      authorization: row.authorization !== null,
      ...(row.approverName !== null && row.escalation !== null ? { escalated: { from: row.approverName, reason: row.escalation } } : {}) }));
  }

  /**
   * The question sets that wait for Human, oldest first: unanswered, asked by an agent that can still receive the
   * answer, and not with the brain the rules leave them to. With `projectId`, only that project's. A page ends at `limit`; the next one starts after the last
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
      WHERE q.answered_at IS NULL AND m.seq > ? AND ${FOR_HUMAN} AND ${REACHABLE} AND (? IS NULL OR c.project_id = ?)
      ORDER BY m.seq LIMIT ?`).all(afterSeq, options.projectId ?? null, options.projectId ?? null, limit + 1) as { id: string; project: string | null }[];
    const page = rows.slice(0, limit), projects = new Map(page.map(row => [row.id, row.project ?? ""]));
    const messages = this.deps.messageQueries.loadMessagesByIds(page.map(row => row.id));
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

