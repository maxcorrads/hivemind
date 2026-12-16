import { useState, type FormEvent } from "react";
import {
  AUTHORIZATION_ACTION_LABELS, BRAIN_APPROVAL_TIMEOUT_MS, authorizationOutcome, type AuthorizationOutcome,
} from "../src/shared/authorization.ts";
import { OTHER_LABEL, QUESTION_LIMITS, type Question, type QuestionAnswerView, type QuestionChoice, type QuestionSetView } from "../src/shared/questions.ts";
import type { Message } from "../src/shared/types.ts";
import { ApiError, api } from "./api.ts";
import { RelativeTime } from "./RelativeTime.tsx";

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

/**
 * The chip of a set: its state, or for an authorization request, who it waits for (the brain the rules leave it to,
 * until it escalates to Human) and, once answered, the decision.
 */
function chip(set: QuestionSetView): { tone: string; label: string } {
  if (!set.authorization) return STATE[set.status];
  if (set.status === "open") return set.approver && !set.approver.escalated ? { tone: "accent", label: `Waiting for ${set.approver.name}` }
    : { tone: "warn", label: "Needs your decision" };
  return set.status === "answered" && set.answers?.[0] ? DECISION[authorizationOutcome(set.answers[0])] : STATE[set.status];
}

const MINUTES = BRAIN_APPROVAL_TIMEOUT_MS / 60_000;

/**
 * What became of a request the rules leave to the brain that assigned the task (docs/authorization-rules.md): it
 * waits for that brain (Human may still decide it first), it escalated to Human and why, or that brain decided it, with
 * its reason.
 */
function ApproverNote({ set }: { set: QuestionSetView }) {
  const approver = set.approver;
  if (!approver || set.status === "closed") return null;
  if (approver.decided) return <p className="card-meta question-approver">
    Decided by <bdi>{approver.name}</bdi>, the brain that assigned this task.
    {approver.decided.reason !== undefined && <> Reason: <bdi>{approver.decided.reason}</bdi></>}
  </p>;
  if (set.status !== "open") return null;
  if (approver.escalated) return <p className="card-meta question-approver" role="status">
    The rules leave this to <bdi>{approver.name}</bdi>, the brain that assigned this task, but it {approver.escalated.reason === "offline"
      ? "was offline" : `did not answer within ${MINUTES} minutes`}: the decision is yours.
  </p>;
  return <p className="card-meta question-approver">
    The rules leave this to <bdi>{approver.name}</bdi>, the brain that assigned this task. It comes to you if that brain does
    not answer within {MINUTES} minutes or goes offline; you can also decide it now.
  </p>;
}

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
 * closed meanwhile shows the server's state with its reason.
 */
export function QuestionCard({ m, submit = api.answerQuestions }: {
  m: Message;
  /** Sends the answers; the default posts them to the hive. */
  submit?: (id: string, answers: QuestionChoice[]) => Promise<{ message: Message }>;
}) {
  // The answer this card just sent, or the state a refusal carried, until the stream delivers the updated message.
  const [sent, setSent] = useState<QuestionSetView | null>(null);
  const set = m.questionSet?.status === "open" && sent ? sent : m.questionSet!;
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() => set.questions.map(() => EMPTY));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = set.status === "open";
  const shown = open ? drafts : set.questions.map((_, index) => storedDraft(set.answers?.[index]));
  const ready = shown.every(draftReady);
  const change = (index: number, next: (draft: QuestionDraft) => QuestionDraft) =>
    setDrafts(current => current.map((draft, at) => at === index ? next(draft) : draft));
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (!open || !ready || busy) return;
    setBusy(true); setError(null);
    submit(m.id, drafts.map(draftChoice))
      .then(result => { if (result.message.questionSet) setSent(result.message.questionSet); },
        failure => {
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
          {/* The custom rule the worker relied on to send it to the brain: Human's words, read with the request. */}
          {authorization?.rule !== undefined && <p className="card-meta">Under the custom rule set to Brain approves: <bdi>{authorization.rule}</bdi></p>}
          <ApproverNote set={set} />
          {set.status === "closed" && <p className="card-meta" role="status">{m.authorName} can no longer receive an answer here: it left the hive or this conversation{authorization ? ", or its task went to another agent or was cancelled" : ""}.</p>}
          {/* The refusal stays beside the state it brought (answered elsewhere, closed) until the stream replaces it. */}
          {error && (open || sent === set) && <p className="question-error" role="alert">{error}</p>}
        </div>
        {open && (
          <div className="card-actions">
            <button type="submit" className="btn btn-primary" disabled={!ready || busy}>
              {busy ? "Sending…" : authorization ? "Submit decision" : count === 1 ? "Submit answer" : "Submit answers"}</button>
            {!ready && <small>{authorization ? "Approve, deny, or write an answer." : count === 1 ? "Choose an option or write an answer." : "Answer every question to submit."}</small>}
          </div>
        )}
      </form>
    </section>
  );
}

function QuestionField({ id, question, draft, authorization, disabled, readOnly, onChange }: {
  id: string;
  question: Question;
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
  return (
    <fieldset className="question" disabled={disabled}>
      <legend>
        <span className="question-header">{question.header}</span>
        {authorization ? <>{AUTHORIZATION_ACTION_LABELS[authorization.action]}: <bdi>{authorization.request}</bdi></> : question.question}
        {!readOnly && <small>{question.multiSelect ? "Choose any" : "Choose one"}</small>}
      </legend>
      {question.options.map(option => {
        const chosen = draft.selected.includes(option.label);
        return (
          <label key={option.label} className={row(chosen)}>
            <input type={type} name={id} checked={chosen} onChange={event => pick(option.label, event.target.checked)} />
            <span><strong>{option.label}</strong><small>{option.description}</small></span>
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
export function QuestionAnswerCard({ answer }: { answer: QuestionAnswerView }) {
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
        {/* A brain's decision may give its reason. */}
        {answer.authorization?.reason !== undefined && <p className="card-meta">Reason: <bdi>{answer.authorization.reason}</bdi></p>}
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
      </div>
    </section>
  );
}
