import { useEffect, useId, useRef, useState, type FormEvent, type MutableRefObject } from "react";
import {
  APPROVE_LABEL, AUTHORIZATION_ACTION_LABELS, AUTHORIZATION_LIMITS, DENY_LABEL, alwaysAllowRule, authorizationOutcome, isCatalogAction,
  ruleStateLine, type AuthorizationOutcome,
} from "../src/shared/authorization.ts";
import {
  OTHER_LABEL, QUESTION_LIMITS, type Question, type QuestionAnswerView, type QuestionChoice, type QuestionSetView, type QuestionView,
} from "../src/shared/questions.ts";
import type { AttachmentMeta, Message } from "../src/shared/types.ts";
import { ApiError, api } from "./api.ts";
import { AttachmentStrip, FileSet, PendingFiles } from "./AttachmentStrip.tsx";
import { RelativeTime } from "./RelativeTime.tsx";
import { useStickyState } from "./sticky-state.tsx";
import { RuleChangeLine, addRule, useSupervision, type RuleNotice, type RulePrefill, type RuleProject } from "./RuleShortcuts.tsx";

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

/** An answered (or closed) set shows its stored choices in the same controls, read-only. */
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

const STATE: Record<QuestionSetView["status"], { tone: string; label: string }> = {
  open: { tone: "warn", label: "Needs your answer" },
  answered: { tone: "ok", label: "Answered" },
  closed: { tone: "muted", label: "Closed" },
};

/**
 * How Human decided an authorization request (docs/authorization-rules.md). Words are neither an approval nor a
 * denial: they authorize only what they plainly allow, so their chip is neutral.
 */
const DECISION: Record<AuthorizationOutcome, { tone: string; label: string }> = {
  approved: { tone: "ok", label: "Approved" },
  denied: { tone: "bad", label: "Denied" },
  other: { tone: "accent", label: "Answered in words" },
};

/** The chip of a set: its state, or for an answered authorization request, the decision. */
function chip(set: QuestionSetView): { tone: string; label: string } {
  if (!set.authorization) return STATE[set.status];
  if (set.status === "open") return { tone: "warn", label: "Needs your decision" };
  return set.status === "answered" && set.answers?.[0] ? DECISION[authorizationOutcome(set.answers[0])] : STATE[set.status];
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

/** The set as the server holds it, when a refusal carries it (409: answered in another window, or closed). */
function refusedState(failure: unknown): QuestionSetView | undefined {
  if (!(failure instanceof ApiError) || failure.status !== 409) return undefined;
  const message = failure.body?.message as Message | undefined;
  return message?.questionSet && message.questionSet.status !== "open" ? message.questionSet : undefined;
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
 * shows the choices, read-only. A set answered or closed meanwhile shows the server's state with its reason. Inside a
 * StickyScope (Needs you), the draft, the words of a reply and a submit in flight are kept by the set's message, so the
 * card mounted again (another order or filter) has them still.
 *
 * An authorization request (docs/authorization-rules.md) takes one click: Approve or Deny send at once, "Reply in
 * words…" opens a field with its own Send, and for a catalog action "Approve and always allow in <Project>" also saves
 * a rule that allows it from then on (for `other`, "Approve and add a rule…" opens the rules sheet with it drafted).
 */
export function QuestionCard({ m, submit = api.answerQuestions, upload = api.upload, project: given, onResolved, onRuleChange, decide,
  locked = false }: {
  m: Message;
  /** Sends the answers, with the ids of Human's files and the set's channel; the default posts them to the hive. */
  submit?: (id: string, answers: QuestionChoice[], options?: AnswerOptions) => Promise<{ message: Message }>;
  /** Uploads one of Human's files for the answer; the default is the composer's upload. */
  upload?: (file: File) => Promise<{ id: string }>;
  /** The project the set was asked in; by default the channel's, as the app knows it. */
  project?: RuleProject;
  /** Called once the hive took Human's answer; without it the card takes the focus its buttons leave (never focus elsewhere). */
  onResolved?: () => void;
  /**
   * Takes the line a rule shortcut leaves, in a view that keeps it after the card goes (Needs you; For you through the
   * supervision context); otherwise the card shows it.
   */
  onRuleChange?: (notice: RuleNotice) => void;
  /** Filled while the card is an open authorization request: Needs you's `a` and `d` keys. */
  decide?: MutableRefObject<DecisionKeys | null>;
  /** Decided elsewhere right now (Needs you's Approve all): no decision from this card until that one is done. */
  locked?: boolean;
}) {
  const supervision = useSupervision();
  const project = given ?? supervision?.projectOf(m.channelId);
  // The answer this card just sent, or the state a refusal carried, until the stream delivers the updated message.
  const key = `question:${m.id}`;
  const [sent, setSent] = useStickyState<QuestionSetView | null>(`${key}:sent`, null);
  const set = m.questionSet?.status === "open" && sent ? sent : m.questionSet!;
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
  const open = set.status === "open";
  const shown = open ? drafts : set.questions.map((_, index) => storedDraft(set.answers?.[index]));
  const ready = shown.every(draftReady);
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
        if (result.message.questionSet) setSent(result.message.questionSet);
        if (onResolved) onResolved(); else if (focusFollows(card.current)) card.current?.focus();
        await then?.();
      }, failure => {
        // An upload the hive no longer knows (collected, or never there) is uploaded again on the next try.
        if (failure instanceof ApiError && failure.status === 404) uploaded.current.clear();
        const current = refusedState(failure);
        if (current) setSent(current);
        setError(String(failure?.message || failure));
      })
      .finally(() => setBusy(false));
  };
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (ready) answer(drafts.map(draftChoice));
  };
  const count = set.questions.length, authorization = set.authorization, state = chip(set);
  const name = authorization ? "Authorization request" : count === 1 ? "Question" : "Questions";
  const catalog = authorization && isCatalogAction(authorization.action) ? authorization.action : null;
  const ruleLine = open && catalog && set.ruleState ? ruleStateLine(set.ruleState, catalog, project?.name ?? null, m.authorName) : null;
  const approve = () => answer(APPROVE), deny = () => answer(DENY);
  const keep = onRuleChange ?? supervision?.onRuleChange;
  const ruleDone = (next: RuleNotice) => { if (keep) keep(next); else setNotice(next); };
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
    <section ref={card} tabIndex={-1} className={`stream-card question-card ${set.status}${authorization ? " authorization-card" : ""}`}
      aria-label={`${name} from ${m.authorName}`}>
      <FileSet files={questionSetFiles(set)}>
      {authorization && open ? <>
        <div className="card-body">
          <div className="card-top">
            <span className={`tone-chip ${state.tone}`}>{state.label}</span>
            <small className="card-note">Authorization request</small>
          </div>
          {/* The agent's words are isolated, so right-to-left text in them cannot reorder the label around them. */}
          <p className="authorization-request"><span className="question-header">{set.questions[0]!.header}</span>
            {AUTHORIZATION_ACTION_LABELS[authorization.action]}: <bdi>{authorization.request}</bdi></p>
          {ruleLine && <p className="card-meta authorization-why">{ruleLine}</p>}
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
        </div>
      </> : <form onSubmit={send}>
        <div className="card-body">
          <div className="card-top">
            <span className={`tone-chip ${state.tone}`}>{state.label}</span>
            <small className="card-note">
              {set.status === "answered" && set.answeredAt !== undefined ? <RelativeTime at={set.answeredAt} />
                : authorization ? "Authorization request" : `${count} ${count === 1 ? "question" : "questions"}`}
            </small>
          </div>
          {set.questions.map((question, index) => (
            <QuestionField key={question.header} id={`${m.id}-${index}`} question={question} draft={shown[index]!} authorization={authorization}
              disabled={!open || busy} readOnly={!open} onChange={next => change(index, next)} />
          ))}
          {(set.answerAttachments?.length ?? 0) > 0 && (
            <div className="question-files">
              <small>Your files</small>
              <AttachmentStrip files={set.answerAttachments} label="Files in your answer" />
            </div>
          )}
          {set.status === "closed" && <p className="card-meta" role="status">{m.authorName} can no longer receive an answer here: it left the hive or this conversation{authorization ? ", or its task went to another agent or was cancelled" : ""}.</p>}
          {/* The refusal stays beside the state it brought (answered elsewhere, closed) until the stream replaces it. */}
          {error && (open || sent === set) && <p className="question-error" role="alert">{error}</p>}
        </div>
        {open && (
          <div className="card-actions">
            <button type="submit" className="btn btn-primary" disabled={!ready || busy}>
              {busy ? "Sending…" : submitLabel(set.questions, drafts)}</button>
            <PendingFiles files={files} onChange={changeFiles} max={QUESTION_LIMITS.files} disabled={busy} />
            {!ready && <small>{count === 1 ? "Choose an option or write an answer." : "Answer every question to submit."}</small>}
          </div>
        )}
      </form>}
      </FileSet>
      {notice && <RuleChangeLine notice={notice} onDismiss={() => setNotice(null)}
        onEditRules={project && supervision ? () => supervision.openRules(project) : undefined} />}
    </section>
  );
}

function QuestionField({ id, question, draft, authorization, disabled, readOnly, onChange }: {
  id: string;
  question: QuestionView;
  draft: QuestionDraft;
  /** An authorization request: the action's label, then the agent's words, isolated from it. */
  authorization?: QuestionSetView["authorization"];
  disabled: boolean;
  /** An answered or closed set: the stored choices, with a written answer as text. */
  readOnly: boolean;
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
  return (
    <fieldset className="question" disabled={disabled}>
      <legend>
        <span className="question-header">{question.header}</span>
        {authorization ? <>{AUTHORIZATION_ACTION_LABELS[authorization.action]}: <bdi>{authorization.request}</bdi></> : question.question}
        {!readOnly && <small>{question.multiSelect ? "Choose any" : "Choose one"}</small>}
      </legend>
      <AttachmentStrip files={question.attachments} label={`Files for ${question.header}`} />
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
      {readOnly ? draft.other && (
        <label className={row(true, " question-other")}>
          <input type={type} name={id} checked readOnly />
          <span><strong>{OTHER_LABEL}</strong><span className="question-other-text">{draft.text}</span></span>
        </label>
      ) : (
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
      )}
    </fieldset>
  );
}

/**
 * Human's answer in the thread: each question's header with the chosen labels and any written answer. The answer to
 * an authorization request leads with the decision and the action.
 */
export function QuestionAnswerCard({ answer, files }: {
  answer: QuestionAnswerView;
  /** Human's files: the attachments of the answer's message. */
  files?: readonly AttachmentMeta[];
}) {
  const decision = answer.authorization ? DECISION[answer.authorization.decision] : { tone: "ok", label: "Answer" };
  return (
    <section className="stream-card question-answer" aria-label={answer.authorization ? "Decision on an authorization request" : "Answer to a question set"}>
      <div className="card-body">
        <div className="card-top">
          <span className={`tone-chip ${decision.tone}`}>{decision.label}</span>
          <small className="card-id">{`to #${answer.questionSeq}`}</small>
        </div>
        {/* The agent's words are isolated, so right-to-left text in them cannot reorder the label around them. */}
        {answer.authorization && <p className="card-meta">{AUTHORIZATION_ACTION_LABELS[answer.authorization.action]}: <bdi>{answer.authorization.request}</bdi></p>}
        <dl>
          {answer.answers.map(choice => (
            <div key={choice.header}>
              <dt>{choice.header}</dt>
              <dd>
                {choice.selected.map(label => <span key={label} className="answer-chip">{label}</span>)}
                {choice.other !== undefined && <span className="answer-other">{`${OTHER_LABEL}: ${choice.other}`}</span>}
              </dd>
            </div>
          ))}
        </dl>
        <AttachmentStrip files={files} label="Files in the answer" />
      </div>
    </section>
  );
}
