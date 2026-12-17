import { Check, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type MutableRefObject, type ReactNode } from "react";
import {
  APPROVE_LABEL, AUTHORIZATION_ACTION_LABELS, AUTHORIZATION_LIMITS, BRAIN_APPROVAL_TIMEOUT_MS, DENY_LABEL, alwaysAllowRule, authorizationOutcome, isCatalogAction,
  ruleStateLine, type AuthorizationOutcome, type AuthorizationRequest,
} from "../src/shared/authorization.ts";
import {
  OTHER_LABEL, QUESTION_LIMITS, type Question, type QuestionAnswerView, type QuestionChoice, type QuestionSetView, type QuestionView,
} from "../src/shared/questions.ts";
import type { AttachmentMeta, Message } from "../src/shared/types.ts";
import { ApiError, api } from "./api.ts";
import { AttachmentStrip, FileSet, PendingFiles } from "./AttachmentStrip.tsx";
import { reasonOf } from "./error-text.ts";
import { RelativeTime } from "./RelativeTime.tsx";
import { RuleChangeLine, addRule, useSupervision, type RuleNotice, type RulePrefill, type RuleProject } from "./RuleShortcuts.tsx";
import { useStickyState } from "./sticky-state.tsx";

/** What Human has picked for one question so far: option labels, and whether the free-text answer is on. */
export type QuestionDraft = { selected: string[]; other: boolean; text: string };
const EMPTY: QuestionDraft = { selected: [], other: false, text: "" };

/** A question is ready once it has an option or a written answer; an "Other" left empty is not an answer. */
export function draftReady(draft: QuestionDraft): boolean {
  return draft.other ? draft.text.trim() !== "" : draft.selected.length > 0;
}

/** The choice a draft stands for, as the server takes it. */
export function draftChoice(draft: QuestionDraft): QuestionChoice {
  return { selected: draft.selected, ...(draft.other ? { other: draft.text.trim() } : {}) };
}

/** An answered (or closed) set shows its stored choices in the same rows, read-only. */
function storedDraft(choice: QuestionChoice | undefined): QuestionDraft {
  return choice ? { selected: choice.selected, other: choice.other !== undefined, text: choice.other ?? "" } : EMPTY;
}

/** The longest choice a Submit button repeats before it is cut with an ellipsis. */
const SUBMIT_CHOICE_MAX = 48;

/**
 * The Submit button's words: with one question, the choice it sends once there is one ("Submit: PostgreSQL",
 * "Submit: Sign-in, Export and your answer"); with several, "Submit answers".
 */
export function submitLabel(questions: readonly Question[], drafts: readonly QuestionDraft[]): string {
  if (questions.length !== 1) return "Submit answers";
  const draft = drafts[0]!;
  if (!draftReady(draft)) return "Submit answer";
  const parts = [...draft.selected, ...(draft.other ? ["your answer"] : [])];
  const choice = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]!;
  const points = Array.from(choice);
  return `Submit: ${points.length > SUBMIT_CHOICE_MAX ? `${points.slice(0, SUBMIT_CHOICE_MAX - 1).join("").trimEnd()}…` : choice}`;
}


type Tone = { tone: string; label: string };

const STATE: Record<QuestionSetView["status"], Tone> = {
  open: { tone: "warn", label: "Needs your answer" },
  answered: { tone: "ok", label: "Answered" },
  closed: { tone: "muted", label: "Closed" },
};

/**
 * How Human decided an authorization request (docs/authorization-rules.md). Words are neither an approval nor a
 * denial: they authorize only what they plainly allow, so their chip is neutral.
 */
const DECISION: Record<AuthorizationOutcome, Tone> = {
  approved: { tone: "ok", label: "Approved" },
  denied: { tone: "bad", label: "Denied" },
  other: { tone: "accent", label: "Answered in words" },
};

/**
 * The chip of a set: its state, or for an authorization request, who it waits for (the brain the rules leave it to,
 * until it escalates to Human) and, once answered, the decision.
 */
function chip(set: QuestionSetView): Tone & { outcome?: AuthorizationOutcome } {
  if (!set.authorization) return STATE[set.status];
  if (set.status === "open") return set.approver && !set.approver.escalated ? { tone: "accent", label: `Waiting for ${set.approver.name}` }
    : { tone: "warn", label: "Needs your decision" };
  if (set.status !== "answered" || !set.answers?.[0]) return STATE[set.status];
  const outcome = authorizationOutcome(set.answers[0]);
  return { ...DECISION[outcome], outcome };
}

/** A check for an approval, a cross for a denial: a decision reads by its mark as well as its colour. */
function decisionIcon(outcome: AuthorizationOutcome | undefined, size: number) {
  return outcome === "approved" ? <Check size={size} strokeWidth={2.5} aria-hidden="true" />
    : outcome === "denied" ? <X size={size} strokeWidth={2.5} aria-hidden="true" /> : null;
}

/** The state chip; a decision's chip carries its mark in place of the dot, and words keep the plain dot. */
function DecisionChip({ tone, label, outcome }: Tone & { outcome?: AuthorizationOutcome }) {
  const icon = decisionIcon(outcome, 12);
  return <span className={`tone-chip ${tone}${icon ? " has-icon" : ""}`}>{icon}{label}</span>;
}

/** Every file a set shows, in the card's order: each question's, then its options', then Human's answer's. */
export function questionSetFiles(set: QuestionSetView): AttachmentMeta[] {
  return [...set.questions.flatMap(question => [...question.attachments ?? [], ...question.options.flatMap(option => option.attachments ?? [])]),
    ...set.answerAttachments ?? []];
}

/** What goes with Human's answer besides the choices: Human's files, and the channel the card showed the set in. */
export type AnswerOptions = { attachmentIds?: string[]; channelId?: string };

/**
 * How long an uploaded file's id is reused for a retried answer. The hive drops an upload that was never sent after
 * a day (docs/storage-and-backup.md), so an older one is uploaded again.
 */
export const UPLOAD_REUSE_MS = 12 * 3_600_000;

const MINUTES = BRAIN_APPROVAL_TIMEOUT_MS / 60_000;

/**
 * What became of a request the rules leave to a brain (docs/authorization-rules.md): the brain that assigned the task,
 * or for a brain's own request another brain of the project. It waits for that brain (Human may still decide it
 * first), it escalated to Human and why, or that brain decided it, with its reason.
 */
function ApproverNote({ set }: { set: QuestionSetView }) {
  const approver = set.approver;
  if (!approver || set.status === "closed") return null;
  const who = approver.peer ? "another brain of this project" : "the brain that assigned this task";
  if (approver.decided) return <p className="card-meta question-approver">
    Decided by <bdi>{approver.name}</bdi>, {who}.
    {approver.decided.reason !== undefined && <> Reason: <bdi>{approver.decided.reason}</bdi></>}
  </p>;
  if (set.status !== "open") return null;
  if (approver.escalated) return <p className="card-meta question-approver" role="status">
    The rules leave this to <bdi>{approver.name}</bdi>, {who}, but it {approver.escalated.reason === "offline"
      ? "was offline or could no longer read this conversation" : `did not answer within ${MINUTES} minutes`}: the decision is yours.
  </p>;
  return <p className="card-meta question-approver">
    The rules leave this to <bdi>{approver.name}</bdi>, {who}. It comes to you if that brain does
    not answer within {MINUTES} minutes or goes offline; you can also decide it now.
  </p>;
}

/** The set as the server holds it, when a refusal carries it (409: answered in another window, or closed). */
function refusedState(failure: unknown): QuestionSetView | undefined {
  if (!(failure instanceof ApiError) || failure.status !== 409) return undefined;
  const message = failure.body?.message as Message | undefined;
  return message?.questionSet && message.questionSet.status !== "open" ? message.questionSet : undefined;
}

/** A failed send, with what to do next: a refusal says why on its own; anything else leaves the choices to send again. */
function sendError(failure: unknown, refused: boolean): string {
  if (refused || (failure instanceof ApiError && failure.status < 500)) return String((failure as Error).message || failure);
  return `${reasonOf(failure)}. Your choices are kept: submit again once Hivemind Server is reachable.`;
}

/**
 * A custom rule drafted from a request: its words, or when they are longer than a rule, the first of them (never
 * splitting a character) with the whole request, so the sheet can show what was cut before it is saved.
 */
function draftedRule(request: string): RulePrefill {
  const points = Array.from(request.trim());
  if (points.length <= AUTHORIZATION_LIMITS.text) return { rule: { action: "custom", decision: "allow", text: request.trim() } };
  return { rule: { action: "custom", decision: "allow", text: points.slice(0, AUTHORIZATION_LIMITS.text).join("").trim() }, cutFrom: request };
}

/** Whether the focus is still where a decision on `card` left it: on the card, or dropped to the page by its buttons. */
export function focusFollows(card: Element | null): boolean {
  const active = document.activeElement;
  return !active || active === document.body || !active.isConnected || Boolean(card?.contains(active));
}

/** One-key decisions Needs you's keyboard queue sends to the focused authorization card. */
export type DecisionKeys = { approve: () => void; deny: () => void };

const APPROVE: QuestionChoice[] = [{ selected: [APPROVE_LABEL] }];
const DENY: QuestionChoice[] = [{ selected: [DENY_LABEL] }];

/**
 * A question set from an agent (ask_human): one group per question, a radio button or a checkbox per option, and
 * "Other" with a text field for a written answer. Native controls, so the keyboard works as in any form: Tab moves
 * between questions, the arrow keys between the options of a single selection, Space ticks, Enter in a text field
 * submits. Submit sends every answer at once and, with one question, names the choice it sends; from then on the card
 * shows a compact summary of the choices, with Show options for the whole set, read-only. A set answered or closed
 * meanwhile shows the server's state with its reason. Inside a StickyScope (Needs you), the draft, the words of a reply
 * and a submit in flight are kept by the set's message, so the card mounted again (another order or filter) has them
 * still.
 *
 * An authorization request (docs/authorization-rules.md) reads as the action, small, over the agent's request as
 * plain text, and takes one click: Approve or Deny send at once, "Reply in words…" opens a field with its own Send, and
 * for a catalog action "Approve and always allow in <Project>" also saves a rule that allows it from then on (for
 * `other`, "Approve and add a rule…" opens the rules sheet with it drafted). `embedded` is the card inside a Needs you
 * card, which names the kind and holds the frame: no frame or state chip here, and the full width.
 */
export function QuestionCard({ m, submit = api.answerQuestions, upload = api.upload, embedded = false, actions, project: given, onResolved,
  onRuleChange, decide, locked = false }: {
  m: Message;
  /** Sends the answers, with the ids of Human's files and the set's channel; the default posts them to the hive. */
  submit?: (id: string, answers: QuestionChoice[], options?: AnswerOptions) => Promise<{ message: Message }>;
  /** Uploads one of Human's files for the answer; the default is the composer's upload. */
  upload?: (file: File) => Promise<{ id: string }>;
  embedded?: boolean;
  /** Further buttons for the card's action row, after Submit or the decisions (Open thread, in Needs you). */
  actions?: ReactNode;
  /** The project the set was asked in; by default the channel's, as the app knows it. */
  project?: RuleProject;
  /** Called once the hive took Human's answer; without it the card takes the focus its buttons leave (never focus elsewhere). */
  onResolved?: () => void;
  /** Takes the line a rule shortcut leaves, in a view that keeps it after the card goes (Needs you); otherwise the card shows it. */
  onRuleChange?: (notice: RuleNotice) => void;
  /** Filled while the card is an open authorization request: Needs you's `a` and `d` keys. */
  decide?: MutableRefObject<DecisionKeys | null>;
  /** Decided elsewhere right now (Needs you's Approve all): no decision from this card until that one is done. */
  locked?: boolean;
}) {
  const supervision = useSupervision();
  const project = given ?? supervision?.projectOf(m.channelId);
  // The answer this card just sent, until the stream delivers the updated message; or the state a refusal carried (409:
  // answered elsewhere, or closed), over the state it refused (`over`) only. An answer is final, but a closed request can
  // open again (its task came back to the agent): a later revision of the message that shows it open is the latest word.
  const key = `question:${m.id}`;
  const [sent, setSent] = useStickyState<{ set: QuestionSetView; over?: QuestionSetView } | null>(`${key}:sent`, null);
  const shown = useRef(m.questionSet);
  shown.current = m.questionSet;
  const override = sent && (sent.set.status === "answered" || sent.over === m.questionSet) ? sent.set : null;
  const set = m.questionSet?.status === "open" && override ? override : m.questionSet!;
  const [drafts, setDrafts] = useStickyState<QuestionDraft[]>(`${key}:drafts`, () => set.questions.map(() => EMPTY));
  const [busy, setBusy] = useStickyState(`${key}:busy`, false);
  const [error, setError] = useStickyState<string | null>(`${key}:error`, null);
  const [words, setWords] = useStickyState<string | null>(`${key}:words`, null);
  // Human's files for the answer, kept with the draft. A file uploaded once keeps its id for a while, so a retried answer
  // does not upload it again; a file removed from the answer leaves the cache with it.
  const [files, setFiles] = useStickyState<File[]>(`${key}:files`, []);
  const [uploaded] = useStickyState(`${key}:uploaded`, () => ({ current: new Map<File, { id: string; at: number }>() }));
  const changeFiles = (next: File[]) => {
    for (const file of uploaded.current.keys()) if (!next.includes(file)) uploaded.current.delete(file);
    setFiles(next);
  };
  const [notice, setNotice] = useState<RuleNotice | null>(null);
  const card = useRef<HTMLElement>(null);
  // A refusal a later revision replaced leaves, with its reason.
  useEffect(() => {
    if (sent && !override) { setSent(null); setError(null); }
  }, [sent, override, setSent, setError]);
  const open = set.status === "open";
  const ready = drafts.every(draftReady);
  const change = (index: number, next: (draft: QuestionDraft) => QuestionDraft) =>
    setDrafts(current => current.map((draft, at) => at === index ? next(draft) : draft));
  /**
   * Sends `answers` with Human's files (uploaded first); once the hive took them, `then` runs (a rule shortcut) and the
   * focus moves on.
   */
  const answer = (answers: QuestionChoice[], then?: () => Promise<void> | void) => {
    if (!open || busy || locked) return;
    setBusy(true); setError(null);
    (async () => {
      const ids: string[] = [];
      for (const file of files) {
        const cached = uploaded.current.get(file);
        if (!cached || Date.now() - cached.at > UPLOAD_REUSE_MS) uploaded.current.set(file, { id: (await upload(file)).id, at: Date.now() });
        ids.push(uploaded.current.get(file)!.id);
      }
      return submit(m.id, answers, { ...(ids.length ? { attachmentIds: ids } : {}), channelId: m.channelId });
    })()
      .then(async result => {
        // Sent: the files are the answer's now.
        uploaded.current.clear();
        setFiles([]);
        if (result.message.questionSet) setSent({ set: result.message.questionSet });
        if (onResolved) onResolved(); else if (focusFollows(card.current)) card.current?.focus();
        await then?.();
      }, failure => {
        // An upload the hive no longer knows (collected, or never there) is uploaded again on the next try.
        if (failure instanceof ApiError && failure.status === 404) uploaded.current.clear();
        const current = refusedState(failure);
        if (current) setSent({ set: current, over: shown.current });
        setError(sendError(failure, Boolean(current)));
      })
      .finally(() => setBusy(false));
  };
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (ready) answer(drafts.map(draftChoice));
  };
  const count = set.questions.length, authorization = set.authorization, state = chip(set);
  const name = authorization ? "Authorization request" : count === 1 ? "Question" : "Questions";
  const note = set.status === "answered" && set.answeredAt !== undefined ? <RelativeTime at={set.answeredAt} />
    : open && !authorization ? `${count} ${count === 1 ? "question" : "questions"}` : null;
  const catalog = authorization && isCatalogAction(authorization.action) ? authorization.action : null;
  const ruleLine = open && catalog && set.ruleState ? ruleStateLine(set.ruleState, catalog, project?.name ?? null, m.authorName) : null;
  const approve = () => answer(APPROVE), deny = () => answer(DENY);
  const ruleDone = (next: RuleNotice) => { if (onRuleChange) onRuleChange(next); else setNotice(next); };
  const alwaysAllow = catalog && project && set.ruleState?.decision !== "allow"
    ? () => answer(APPROVE, async () => ruleDone(await addRule(project, alwaysAllowRule(catalog)))) : null;
  const addCustom = authorization?.action === "other" && project && supervision ? () => answer(APPROVE, () =>
    supervision.openRules(project, draftedRule(authorization.request))) : null;
  const decideNow = open && authorization && !locked ? { approve, deny } : null;
  useEffect(() => {
    if (!decide) return;
    decide.current = decideNow;
    return () => { decide.current = null; };
  });
  const sendWords = (event: FormEvent) => {
    event.preventDefault();
    if (words?.trim()) answer([{ selected: [], other: words.trim() }]);
  };
  return (
    <section ref={card} tabIndex={-1} className={`question-card ${set.status}${embedded ? " embedded" : " stream-card"}${authorization ? " authorization-card" : ""}`}
      aria-label={`${name} from ${m.authorName}`}>
      <FileSet files={questionSetFiles(set)}>
      {authorization && open ? <>
        <div className="card-body">
          {!embedded && <div className="card-top"><DecisionChip {...state} /></div>}
          <p className="question-request-block"><RequestText authorization={authorization} /></p>
          {ruleLine && <p className="card-meta authorization-why">{ruleLine}</p>}
          {/* The custom rule the worker relied on to send it to the brain: Human's words, read with the request. */}
          {authorization.rule !== undefined && <p className="card-meta">Under the custom rule set to Brain approves: <bdi>{authorization.rule}</bdi></p>}
          <ApproverNote set={set} />
          {words !== null && <form className="authorization-words" onSubmit={sendWords}>
            <input type="text" aria-label={`Your answer in words to ${m.authorName}`} placeholder="Yes, after the release tag…"
              maxLength={QUESTION_LIMITS.other} value={words} disabled={busy} autoFocus onChange={event => setWords(event.target.value)} />
            <button type="submit" className="btn" disabled={busy || locked || !words.trim()}>Send</button>
            <button type="button" className="text-btn" disabled={busy} onClick={() => setWords(null)}>Cancel</button>
          </form>}
          {error && <p className="question-error" role="alert">{error}</p>}
        </div>
        <div className="card-actions authorization-actions">
          <button type="button" className="btn btn-primary" disabled={busy || locked} onClick={approve}>{APPROVE_LABEL}</button>
          <button type="button" className="btn" disabled={busy || locked} onClick={deny}>{DENY_LABEL}</button>
          {alwaysAllow && <button type="button" className="btn" disabled={busy || locked} onClick={alwaysAllow}>
            Approve and always allow in {project!.name}</button>}
          {addCustom && <button type="button" className="btn" disabled={busy || locked} onClick={addCustom}>Approve and add a rule…</button>}
          {words === null && <button type="button" className="text-btn" disabled={busy || locked} onClick={() => setWords("")}>Reply in words…</button>}
          {actions}
        </div>
      </> : <form onSubmit={send}>
        <div className="card-body">
          {!embedded && <div className="card-top">
            <DecisionChip {...state} />
            {note && <small className="card-note">{note}</small>}
          </div>}
          {open ? set.questions.map((question, index) => (
            <QuestionField key={question.header} id={`${m.id}-${index}`} question={question} draft={drafts[index]!} authorization={authorization}
              disabled={busy} onChange={next => change(index, next)} />
          )) : <AnsweredSummary set={set} id={m.id} embedded={embedded} />}
          {authorization?.rule !== undefined && <p className="card-meta">Under the custom rule set to Brain approves: <bdi>{authorization.rule}</bdi></p>}
          <ApproverNote set={set} />
          {(set.answerAttachments?.length ?? 0) > 0 && (
            <div className="question-files">
              <small>Your files</small>
              <AttachmentStrip files={set.answerAttachments} label="Files in your answer" />
            </div>
          )}
          {set.status === "closed" && <p className="card-meta" role="status">{m.authorName} can no longer receive an answer here: it left the hive or this conversation{authorization ? ", or its task went to another agent or was cancelled" : ""}.</p>}
          {/* The refusal stays beside the state it brought (answered elsewhere, closed) until the stream replaces it. */}
          {error && (open || override === set) && <p className="question-error" role="alert">{error}</p>}
        </div>
        {(open || actions) && (
          <div className="card-actions">
            {open && <button type="submit" className="btn btn-primary" disabled={!ready || busy}>
              {busy ? "Sending…" : submitLabel(set.questions, drafts)}</button>}
            {open && <PendingFiles files={files} onChange={changeFiles} max={QUESTION_LIMITS.files} disabled={busy} />}
            {actions}
            {open && !ready && <small>{count === 1 ? "Choose an option or write an answer." : "Answer every question to submit."}</small>}
          </div>
        )}
      </form>}
      </FileSet>
      {notice && <RuleChangeLine notice={notice} onDismiss={() => setNotice(null)}
        onEditRules={project && supervision ? () => supervision.openRules(project) : undefined} />}
    </section>
  );
}

/** An authorization request's words: the action as a small caption, then the agent's request, isolated from it. */
function RequestText({ authorization }: { authorization: AuthorizationRequest }) {
  return <>
    <span className="question-caption">{AUTHORIZATION_ACTION_LABELS[authorization.action]}</span>
    <bdi className="question-request">{authorization.request}</bdi>
  </>;
}

/**
 * An answered or closed set, compact: each question's header with what was chosen, or for an authorization request
 * the request and the decision. Show options opens every question with its options, read-only, the chosen ones ticked.
 */
function AnsweredSummary({ set, id, embedded }: { set: QuestionSetView; id: string; embedded: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const authorization = set.authorization;
  const answers = set.status === "answered" ? set.answers : undefined;
  const decision = authorization && answers?.[0] ? chip(set) : null;
  return <div className="question-summary">
    {authorization && <p className="question-request-block"><RequestText authorization={authorization} /></p>}
    {/* Inside Needs you there is no chip: the decision reads here as text with its mark, and an answered set says when. */}
    {embedded && decision && <p className={`question-decision ${decision.tone}`}>{decisionIcon(decision.outcome, 14)}<strong>{decision.label}</strong>
      {set.answeredAt !== undefined && <small> · <RelativeTime at={set.answeredAt} /></small>}</p>}
    {embedded && !authorization && answers && set.answeredAt !== undefined &&
      <p className="card-meta">Answered <RelativeTime at={set.answeredAt} /></p>}
    {answers && (!authorization || answers[0]?.other !== undefined) && (
      <AnswerGrid rows={set.questions.map((question, index) => ({ header: question.header, ...(answers[index] ?? { selected: [] }) }))}
        hideHeaders={Boolean(authorization)} />
    )}
    {!answers && !authorization && <dl className="answer-grid">
      {set.questions.map(question => <div key={question.header}><dt>{question.header}</dt><dd>{question.question}</dd></div>)}
    </dl>}
    <button type="button" className="text-btn question-toggle" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      {expanded ? "Hide options" : "Show options"}</button>
    {expanded && set.questions.map((question, index) => (
      <QuestionField key={question.header} id={`${id}-${index}`} question={question} draft={storedDraft(answers?.[index])}
        authorization={authorization} disabled readOnly onChange={() => undefined} />
    ))}
  </div>;
}

/**
 * Answers as a two-column grid: each header beside its choices, every chosen label with a check, and any written
 * answer. `hideHeaders` leaves out the header column (an authorization request has one question, headed by the
 * request itself).
 */
function AnswerGrid({ rows, hideHeaders = false }: { rows: Array<QuestionChoice & { header: string }>; hideHeaders?: boolean }) {
  return <dl className={`answer-grid${hideHeaders ? " single" : ""}`}>
    {rows.map(choice => (
      <div key={choice.header}>
        <dt className={hideHeaders ? "sr-only" : undefined}>{choice.header}</dt>
        <dd>
          {choice.selected.map(label => <span key={label} className="answer-pick"><Check size={13} strokeWidth={2.5} aria-hidden="true" />{label}</span>)}
          {choice.other !== undefined && <span className="answer-other"><strong>{OTHER_LABEL}:</strong> {choice.other}</span>}
        </dd>
      </div>
    ))}
  </dl>;
}

function QuestionField({ id, question, draft, authorization, disabled, readOnly = false, onChange }: {
  id: string;
  question: QuestionView;
  draft: QuestionDraft;
  /** An authorization request: the action's label as a caption, then the agent's words, isolated from it. */
  authorization?: QuestionSetView["authorization"];
  disabled: boolean;
  /** An answered or closed set: every option, the chosen ones ticked, with a written answer as text. */
  readOnly?: boolean;
  onChange: (next: (draft: QuestionDraft) => QuestionDraft) => void;
}) {
  const type = question.multiSelect ? "checkbox" : "radio";
  const pick = (label: string, on: boolean) => onChange(current => question.multiSelect
    ? { ...current, selected: on ? [...current.selected, label] : current.selected.filter(item => item !== label) }
    : { ...current, selected: [label], other: false });
  const other = (on: boolean) => onChange(current => question.multiSelect ? { ...current, other: on } : { ...current, selected: [], other: on });
  const row = (chosen: boolean, extra = "") => `question-option${extra}${chosen ? " chosen" : ""}`;
  // Unique on the page, where the same set may show twice (in its channel and in its open thread).
  const uid = useId();
  const files = <AttachmentStrip files={question.attachments} label={`Files for ${question.header}`} />;
  const legend = authorization
    ? (readOnly ? <span className="sr-only">{question.header}</span> : <RequestText authorization={authorization} />)
    : <><span className="question-header">{question.header}</span>{question.question}
      {!readOnly && <small>{question.multiSelect ? "Choose any" : "Choose one"}</small>}</>;
  if (readOnly) {
    // No controls: a check marks what was chosen, and the label of a chosen row is heavier.
    const mark = (chosen: boolean) => chosen
      ? <><Check className="question-mark" size={14} strokeWidth={2.5} aria-hidden="true" /><span className="sr-only">Chosen: </span></>
      : <span className="question-mark" aria-hidden="true" />;
    return (
      <fieldset className="question read-only" disabled>
        <legend className={authorization ? "question-legend-request" : undefined}>{legend}</legend>
        {files}
        {question.options.map(option => {
          const chosen = draft.selected.includes(option.label);
          return <div key={option.label} className={row(chosen)}>
            {mark(chosen)}<span><strong>{option.label}</strong><small>{option.description}</small>
              <AttachmentStrip files={option.attachments} label={`Files for ${option.label}`} /></span>
          </div>;
        })}
        {draft.other && <div className={row(true, " question-other")}>
          {mark(true)}<span><strong>{OTHER_LABEL}</strong><span className="question-other-text">{draft.text}</span></span>
        </div>}
      </fieldset>
    );
  }
  return (
    <fieldset className="question" disabled={disabled}>
      <legend className={authorization ? "question-legend-request" : undefined}>{legend}</legend>
      {files}
      {question.options.map((option, index) => {
        const chosen = draft.selected.includes(option.label);
        // An option with files names its control by its label and description alone, not by the file buttons in it.
        const named = option.attachments?.length ? `${uid}-${index}` : undefined;
        return (
          <label key={option.label} className={row(chosen)}>
            <input type={type} name={id} checked={chosen} onChange={event => pick(option.label, event.target.checked)}
              {...named ? { "aria-labelledby": `${named}-label`, "aria-describedby": `${named}-description` } : {}} />
            <span>
              <strong id={named && `${named}-label`}>{option.label}</strong><small id={named && `${named}-description`}>{option.description}</small>
              <AttachmentStrip files={option.attachments} label={`Files for ${option.label}`} />
            </span>
          </label>
        );
      })}
      <div className={row(draft.other, " question-other")}>
        <label>
          <input type={type} name={id} checked={draft.other} onChange={event => other(event.target.checked)} />
          <strong>{OTHER_LABEL}</strong>
        </label>
        {/* Writing an answer chooses "Other": no second click on its button. Beside the options of a multiple
            selection, emptying the field gives it up again, so the options alone stay the answer. */}
        <input type="text" className="question-other-text" aria-label={`${OTHER_LABEL}: your own answer for ${question.header}`}
          placeholder="Write your own answer" maxLength={QUESTION_LIMITS.other} value={draft.text}
          onChange={event => onChange(current => ({ ...current, text: event.target.value,
            ...(question.multiSelect ? { other: event.target.value.trim() !== "" } : { other: true, selected: [] }) }))} />
      </div>
    </fieldset>
  );
}

/**
 * Human's answer in the thread: a grid of each question's header beside the chosen labels and any written answer.
 * The answer to an authorization request leads with the decision, then the action and the request.
 */
export function QuestionAnswerCard({ answer, files }: {
  answer: QuestionAnswerView;
  /** Human's files: the attachments of the answer's message. */
  files?: readonly AttachmentMeta[];
}) {
  const decision = answer.authorization ? { ...DECISION[answer.authorization.decision], outcome: answer.authorization.decision }
    : { tone: "ok", label: "Answer" };
  return (
    <section className="stream-card question-answer" aria-label={answer.authorization ? "Decision on an authorization request" : "Answer to a question set"}>
      <div className="card-body">
        <div className="card-top"><DecisionChip {...decision} /></div>
        {/* The agent's words are isolated, so right-to-left text in them cannot reorder the label around them. */}
        {answer.authorization && <p className="question-request-block"><RequestText authorization={answer.authorization} /></p>}
        {/* A brain's decision may give its reason. */}
        {answer.authorization?.reason !== undefined && <p className="card-meta">Reason: <bdi>{answer.authorization.reason}</bdi></p>}
        {(!answer.authorization || answer.authorization.decision === "other") &&
          <AnswerGrid rows={answer.answers} hideHeaders={Boolean(answer.authorization)} />}
        <AttachmentStrip files={files} label="Files in the answer" />
      </div>
    </section>
  );
}
