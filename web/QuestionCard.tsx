import { useId, type FormEvent } from "react";
import { AUTHORIZATION_ACTION_LABELS, authorizationOutcome, type AuthorizationOutcome } from "../src/shared/authorization.ts";
import { OTHER_LABEL, QUESTION_LIMITS, type QuestionAnswerView, type QuestionChoice, type QuestionSetView, type QuestionView } from "../src/shared/questions.ts";
import type { AttachmentMeta, Message } from "../src/shared/types.ts";
import { ApiError, api } from "./api.ts";
import { AttachmentStrip, FileSet, PendingFiles } from "./AttachmentStrip.tsx";
import { RelativeTime } from "./RelativeTime.tsx";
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

/** An answered (or closed) set shows its stored choices in the same controls, read-only. */
function storedDraft(choice: QuestionChoice | undefined): QuestionDraft {
  return choice ? { selected: choice.selected, other: choice.other !== undefined, text: choice.other ?? "" } : EMPTY;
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
 * A question set from an agent (ask_human): one group per question, a radio button or a checkbox per option, and
 * "Other" with a text field for a written answer. Native controls, so the keyboard works as in any form: Tab moves
 * between questions, the arrow keys between the options of a single selection, Space ticks, Enter in a text field
 * submits. Submit sends every answer at once; from then on the card shows the choices, read-only. A set answered or
 * closed meanwhile shows the server's state with its reason. Inside a StickyScope (Needs you), the draft and a submit in
 * flight are kept by the set's message, so the card mounted again (another order or filter) has them still.
 */
export function QuestionCard({ m, submit = api.answerQuestions, upload = api.upload }: {
  m: Message;
  /** Sends the answers, with the ids of Human's files and the set's channel; the default posts them to the hive. */
  submit?: (id: string, answers: QuestionChoice[], options?: AnswerOptions) => Promise<{ message: Message }>;
  /** Uploads one of Human's files for the answer; the default is the composer's upload. */
  upload?: (file: File) => Promise<{ id: string }>;
}) {
  // The answer this card just sent, or the state a refusal carried, until the stream delivers the updated message.
  const key = `question:${m.id}`;
  const [sent, setSent] = useStickyState<QuestionSetView | null>(`${key}:sent`, null);
  const set = m.questionSet?.status === "open" && sent ? sent : m.questionSet!;
  const [drafts, setDrafts] = useStickyState<QuestionDraft[]>(`${key}:drafts`, () => set.questions.map(() => EMPTY));
  const [busy, setBusy] = useStickyState(`${key}:busy`, false);
  const [error, setError] = useStickyState<string | null>(`${key}:error`, null);
  // Human's files for the answer, kept with the draft. A file uploaded once keeps its id for a while, so a retried answer
  // does not upload it again; a file removed from the answer leaves the cache with it.
  const [files, setFiles] = useStickyState<File[]>(`${key}:files`, []);
  const [uploaded] = useStickyState(`${key}:uploaded`, () => ({ current: new Map<File, { id: string; at: number }>() }));
  const changeFiles = (next: File[]) => {
    for (const file of uploaded.current.keys()) if (!next.includes(file)) uploaded.current.delete(file);
    setFiles(next);
  };
  const open = set.status === "open";
  const shown = open ? drafts : set.questions.map((_, index) => storedDraft(set.answers?.[index]));
  const ready = shown.every(draftReady);
  const change = (index: number, next: (draft: QuestionDraft) => QuestionDraft) =>
    setDrafts(current => current.map((draft, at) => at === index ? next(draft) : draft));
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (!open || !ready || busy) return;
    setBusy(true); setError(null);
    (async () => {
      const ids: string[] = [];
      for (const file of files) {
        const cached = uploaded.current.get(file);
        if (!cached || Date.now() - cached.at > UPLOAD_REUSE_MS) uploaded.current.set(file, { id: (await upload(file)).id, at: Date.now() });
        ids.push(uploaded.current.get(file)!.id);
      }
      return submit(m.id, drafts.map(draftChoice), { ...(ids.length ? { attachmentIds: ids } : {}), channelId: m.channelId });
    })()
      .then(result => {
        // Sent: the files are the answer's now.
        uploaded.current.clear();
        setFiles([]);
        if (result.message.questionSet) setSent(result.message.questionSet);
      },
        failure => {
          // An upload the hive no longer knows (collected, or never there) is uploaded again on the next try.
          if (failure instanceof ApiError && failure.status === 404) uploaded.current.clear();
          const current = refusedState(failure);
          if (current) setSent(current);
          setError(String(failure?.message || failure));
        })
      .finally(() => setBusy(false));
  };
  const count = set.questions.length, authorization = set.authorization, state = chip(set);
  const name = authorization ? "Authorization request" : count === 1 ? "Question" : "Questions";
  return (
    <section className={`stream-card question-card ${set.status}`} aria-label={`${name} from ${m.authorName}`}>
      <FileSet files={questionSetFiles(set)}>
      <form onSubmit={send}>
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
              {busy ? "Sending…" : authorization ? "Submit decision" : count === 1 ? "Submit answer" : "Submit answers"}</button>
            <PendingFiles files={files} onChange={changeFiles} max={QUESTION_LIMITS.files} disabled={busy} />
            {!ready && <small>{authorization ? "Approve, deny, or write an answer." : count === 1 ? "Choose an option or write an answer." : "Answer every question to submit."}</small>}
          </div>
        )}
      </form>
      </FileSet>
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
