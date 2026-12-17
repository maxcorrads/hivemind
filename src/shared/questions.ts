import { z } from "zod";
import {
  authorizationAskSchema, type AuthorizationEscalation, type AuthorizationOutcome, type AuthorizationRequest, type AuthorizationRuleState,
} from "./authorization.ts";
import { referenceSchema } from "./api-contract.ts";
import { requestIdSchema } from "./mutation.ts";
import { FILES_PER_MESSAGE, type AttachmentMeta, type Message } from "./types.ts";

/**
 * Multiple-choice questions from an agent to Human (docs/questions.md). One call posts a question set: 1 to 4
 * questions in one message, which Human answers once, with a click or in free text.
 */
export const QUESTION_LIMITS = { questions: 4, minOptions: 2, options: 4, header: 12, question: 500, label: 80,
  description: 240, other: 2000,
  /** Files on one question, on one option, and in Human's answer. */
  files: 10,
  /** Unanswered question sets one agent may have at a time. */
  openPerAsker: 20 } as const;
/** The most files one message delivers to an agent: a send's, or the files of Human's answer to a question set. */
export const MESSAGE_FILES_MAX = Math.max(FILES_PER_MESSAGE, QUESTION_LIMITS.files);
/** The card always offers free text under this label, so no option may take it. */
export const OTHER_LABEL = "Other";

/**
 * Headers and labels are agent text that Human's reply repeats under Human's name, and that tells options apart on
 * the card. They take one line of visible text: no control characters (line breaks, tabs), no invisible format
 * characters (zero-width, bidirectional overrides) and no line or paragraph separators.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** How a header or label reads on the card: HTML shows a run of whitespace as one space, and case tells nothing apart. */
const shown = (value: string) => value.replace(/\s+/gu, " ").toLowerCase();
const same = (a: string, b: string) => shown(a) === shown(b);
const distinct = (values: string[]) => values.every((value, index) => !values.slice(0, index).some(earlier => same(earlier, value)));
const oneLine = (max: number) => z.string().trim().min(1).max(max)
  .refine(value => !HIDDEN.test(value), "Use one line of visible text: no line breaks, tabs or invisible characters");

/**
 * Files shown with a question, an option or Human's answer (docs/questions.md#files): attachment ids, each once. The
 * server checks that each exists and that whoever passes it may show it there.
 */
const fileIdsSchema = z.array(z.string().uuid()).max(QUESTION_LIMITS.files)
  .refine(ids => new Set(ids).size === ids.length, "List each file once");

const optionSchema = z.object({
  label: oneLine(QUESTION_LIMITS.label),
  description: z.string().trim().min(1).max(QUESTION_LIMITS.description),
  attachmentIds: fileIdsSchema.optional(),
}).strict();

export const questionSchema = z.object({
  question: z.string().trim().min(1).max(QUESTION_LIMITS.question),
  header: oneLine(QUESTION_LIMITS.header),
  options: z.array(optionSchema).min(QUESTION_LIMITS.minOptions).max(QUESTION_LIMITS.options)
    .refine(options => distinct(options.map(option => option.label)), "Option labels must differ")
    .refine(options => !options.some(option => same(option.label, OTHER_LABEL)), `Do not add an "${OTHER_LABEL}" option: Human always has one`),
  multiSelect: z.boolean().optional(),
  attachmentIds: fileIdsSchema.optional(),
}).strict();

export const questionsSchema = z.array(questionSchema).min(1).max(QUESTION_LIMITS.questions)
  .refine(questions => distinct(questions.map(question => question.header)), "Question headers must differ");

/**
 * What an agent sends to ask (MCP `ask_human`, `POST /api/agent/questions`): its own questions, or `authorization` for
 * one action it wants authorized (docs/authorization-rules.md), for which the server builds the card. Human decides
 * it, or when the rules leave the action to a brain, the brain that assigned the worker's task, or for a brain's own
 * request another online brain of the project.
 */
export const askHumanSchema = z.object({
  questions: questionsSchema.optional(),
  authorization: authorizationAskSchema.optional(),
  channel: referenceSchema.optional(),
  threadId: z.string().uuid().optional(),
  requestId: requestIdSchema.optional(),
}).strict().refine(input => (input.questions === undefined) !== (input.authorization === undefined),
  { message: "Pass questions, or authorization for one action, not both", path: ["questions"] });

/** One question's answer: option labels as asked, free text, or (for a multiple selection) both. */
export const questionChoiceSchema = z.object({
  selected: z.array(z.string().min(1).max(QUESTION_LIMITS.label)).max(QUESTION_LIMITS.options),
  other: z.string().trim().min(1).max(QUESTION_LIMITS.other).optional(),
}).strict();

/** What Human sends to answer (`POST /api/ui/questions/:id/answer`): one choice per question, in order. */
export const answerQuestionsSchema = z.object({
  answers: z.array(questionChoiceSchema).min(1).max(QUESTION_LIMITS.questions),
  /** Human's own uploads, which the answer's message takes, as a composer send does, in this order. */
  attachmentIds: fileIdsSchema.optional(),
  /**
   * The channel the card showed the set in. A set whose task thread moved elsewhere since is refused (409), so that
   * neither the answer nor Human's files land in a conversation Human did not see.
   */
  channelId: z.string().min(1).max(100).optional(),
}).strict();

export type QuestionOption = z.infer<typeof optionSchema>;
/** A stored question; `multiSelect` is always present, `attachmentIds` (here and on options) only when files were given. */
export type Question = { question: string; header: string; options: QuestionOption[]; multiSelect: boolean; attachmentIds?: string[] };
/** An option as a view carries it: its files' metadata in place of their ids. */
export type QuestionOptionView = Omit<QuestionOption, "attachmentIds"> & { attachments?: AttachmentMeta[] };
/** A question as a view carries it (`Message.questionSet`): its files and its options' files as metadata. */
export type QuestionView = Omit<Question, "options" | "attachmentIds"> & { options: QuestionOptionView[]; attachments?: AttachmentMeta[] };
export type AskHumanInput = z.infer<typeof askHumanSchema>;
export type QuestionChoice = { selected: string[]; other?: string };
export type AnswerQuestionsInput = z.infer<typeof answerQuestionsSchema>;

/**
 * `open`: waiting for Human (or, for an authorization request the rules leave to a brain, for that brain).
 * `answered`: answered, once. `closed`: never answered, and the agent that asked was removed or archived, so no answer
 * could reach it.
 */
export type QuestionStatus = "open" | "answered" | "closed";

/**
 * The brain that decides an authorization request the rules leave to it (docs/authorization-rules.md): the brain that
 * assigned the asking worker's task, or for a brain's own request another brain of the project (`peer`). `escalated`
 * once the request went to Human instead, because that brain did not answer in time, was offline or could no longer
 * read the conversation; `decided` once that brain decided, with its reason when it gave one.
 */
export type AuthorizationApprover = {
  id: string;
  name: string;
  /** Another brain of the project, deciding a brain's own request (not the brain that assigned a task). */
  peer?: true;
  escalated?: { at: number; reason: AuthorizationEscalation };
  decided?: { reason?: string };
};

/** A question set as its message carries it (`Message.questionSet`), for Human and for agents reading history. */
export type QuestionSetView = {
  askerId: string;
  status: QuestionStatus;
  questions: QuestionView[];
  /** One choice per question, in order; present once answered. */
  answers?: QuestionChoice[];
  answeredAt?: number;
  /** The Human reply that carries the answer, in the same thread. */
  answerMessageId?: string;
  /** The files Human attached to the answer: the attachments of its reply. */
  answerAttachments?: AttachmentMeta[];
  /** Present when the set asks Human to authorize one action (docs/authorization-rules.md). */
  authorization?: AuthorizationRequest;
  /**
   * For a request about a catalog action, the project's rule for it when the request arrived: why it came
   * (docs/authorization-rules.md#why-a-request-came). Absent for `other` and for requests asked before it was recorded.
   */
  ruleState?: AuthorizationRuleState;
  /** An authorization request the rules leave to a brain: that brain, and what became of it. */
  approver?: AuthorizationApprover;
  /**
   * A worker's authorization request in its task's thread: the version of the task contract it was asked under. It
   * closes once the contract is replaced (a revision), so no decision applies to work the contract no longer asks for.
   */
  contractVersion?: number;
};

/** The answer as its message carries it (`Message.questionAnswer`): what the asking agent receives from `wait`. */
export type QuestionAnswerView = {
  /** The question set's message. */
  questionId: string;
  questionSeq: number;
  answers: Array<QuestionChoice & { header: string }>;
  /**
   * The answer to an authorization request: what was asked and the decision, by Human or by the brain the rules left
   * it to (the message's author), with that brain's reason when it gave one.
   */
  authorization?: AuthorizationRequest & { decision: AuthorizationOutcome; reason?: string };
};

/**
 * The task a question set was asked in, when its thread is a task's: the objective (linked to the thread) and the
 * brain that assigned it, so Human sees what the question is about without opening the thread.
 */
export type QuestionTask = { id: string; channelId: string; objective: string; brain: { id: string; name: string } };

/**
 * One unanswered question set (`GET /api/ui/questions`): its message, with `questionSet`, its project's slug and, when
 * it was asked in a task thread, that task.
 */
export type OpenQuestionItem = { message: Message; project: string; task?: QuestionTask };
export type OpenQuestionsPage = { items: OpenQuestionItem[]; hasMore: boolean };

/**
 * What `ask_human` answers: where the set was posted and its state. A retry with the same requestId answers the same.
 * An authorization request names who decides it now (`approver`): `Human`, or the name of the brain the rules leave
 * it to.
 */
export type AskHumanResult = {
  ok: true; id: string; seq: number; channelId: string; rootId: string; requestId: string; status: QuestionStatus;
  approver?: string; duplicate?: true;
};

/** What `decide_authorization` answers: the request, the decision and the reply that delivered it to the agent that asked. */
export type DecideAuthorizationResult = {
  ok: true; questionId: string; questionSeq: number; decision: Exclude<AuthorizationOutcome, "other">;
  id: string; seq: number; duplicate?: true;
};

/** Every file a set's questions and options name, each once, in the order the card shows them. */
export function questionFileIds(questions: readonly Question[]): string[] {
  return [...new Set(questions.flatMap(question => [...question.attachmentIds ?? [],
    ...question.options.flatMap(option => option.attachmentIds ?? [])]))];
}

/**
 * Agent text and Human's own words in a line of Human's reply: a JSON string, so that no label, header or written
 * answer can pass for a delimiter, a second choice or another line. Line and paragraph separators, which JSON leaves
 * as they are, are escaped too.
 */
const quoted = (value: string) => JSON.stringify(value).replace(/[\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16)}`);
const choiceText = (choice: QuestionChoice) =>
  [...choice.selected.map(quoted), ...(choice.other === undefined ? [] : [`${OTHER_LABEL}: ${quoted(choice.other)}`])].join(", ");

/**
 * Who an authorization request is for, in its body: Human, the brain that assigned the task (`brain`), or Human because
 * that brain is offline (`offline`); for a brain's own request another brain of the project (`peer`), or Human because
 * no other brain is online (`noBrain`). With the custom rule set to Brain approves that the request relies on (`rule`).
 */
export type AuthorizationAudience = { to: "human"; noBrain?: true; rule?: string }
  | { to: "brain" | "offline"; brain: string; peer?: true; rule?: string };

/**
 * The readable body of a question set: history, search and notifications show it where no card is drawn. Its first
 * line names who the set is for, as it was asked.
 */
export function questionBody(questions: readonly Question[], authorization?: AuthorizationAudience): string {
  const who = authorization && authorization.to !== "human" && authorization.peer ? "another brain of this project"
    : "the brain that assigned this task";
  const head = !authorization ? `Question${questions.length === 1 ? "" : "s"} for Human`
    : authorization.to === "human" ? `Authorization request for Human${authorization.noBrain ? " (no other brain of this project is online)" : ""}`
      : authorization.to === "brain" ? `Authorization request for ${authorization.brain}, ${who}`
        : `Authorization request for Human (${authorization.brain}, ${who}, is offline)`;
  const rule = authorization?.rule !== undefined ? [`Under the custom rule set to Brain approves: ${quoted(authorization.rule)}`] : [];
  return [head, ...rule, ...questions.flatMap((question, index) => [
    `${index + 1}. [${question.header}] ${question.question} (${question.multiSelect ? "choose any" : "choose one"})`,
    ...question.options.map(option => `   - ${option.label}: ${option.description}`),
  ])].join("\n");
}

/**
 * The readable body of an answer: a first line, then one line per question with its header and the choices, every
 * one quoted (`"Scope": "Sign-in", "Export", Other: "Search can wait"`). The first line alone goes with the
 * structured answer in a compact wait. A brain's decision on an authorization request names the brain (`by`) and ends
 * with its reason, quoted, when it gave one.
 */
export function answerBody(questionSeq: number, questions: readonly Question[], answers: readonly QuestionChoice[],
  decision?: AuthorizationOutcome, brain?: { by: string; reason?: string }): string {
  const by = brain?.by ?? "Human";
  const first = decision === undefined ? `Human answered question set #${questionSeq}`
    : decision === "other" ? `${by} answered authorization request #${questionSeq} in words`
      : `${by} ${decision} authorization request #${questionSeq}`;
  return [first,
    ...questions.map((question, index) => `${quoted(question.header)}: ${choiceText(answers[index]!)}`),
    ...(brain?.reason === undefined ? [] : [`Reason: ${quoted(brain.reason)}`])].join("\n");
}

/**
 * Checks Human's choices against the questions and returns them as stored: labels in the order they were asked.
 * Every question needs an answer; a single selection takes one option or free text, a multiple selection any
 * options with or without free text. Returns the reason when a choice does not fit.
 */
export function resolveAnswers(questions: readonly Question[], answers: readonly QuestionChoice[]):
  { ok: true; answers: QuestionChoice[] } | { ok: false; reason: string } {
  if (answers.length !== questions.length)
    return { ok: false, reason: `Expected ${questions.length} answer${questions.length === 1 ? "" : "s"}, one per question` };
  const resolved: QuestionChoice[] = [];
  for (const [index, question] of questions.entries()) {
    const choice = answers[index]!, name = `Question ${index + 1} (${question.header})`;
    const labels = question.options.map(option => option.label);
    if (choice.selected.some(label => !labels.includes(label))) return { ok: false, reason: `${name}: unknown option` };
    if (new Set(choice.selected).size !== choice.selected.length) return { ok: false, reason: `${name}: an option is selected twice` };
    const count = choice.selected.length + (choice.other === undefined ? 0 : 1);
    if (count === 0) return { ok: false, reason: `${name}: choose an option or write an answer` };
    if (!question.multiSelect && count > 1) return { ok: false, reason: `${name}: choose one option or write an answer, not both` };
    resolved.push({ selected: labels.filter(label => choice.selected.includes(label)),
      ...(choice.other === undefined ? {} : { other: choice.other }) });
  }
  return { ok: true, answers: resolved };
}
