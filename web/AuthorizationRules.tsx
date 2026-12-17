import { Check, Plus, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  AUTHORIZATION_ACTIONS, AUTHORIZATION_ACTION_LABELS, AUTHORIZATION_LIMITS, BRAIN_APPROVAL_TIMEOUT_MS,
  type AuthorizationAction, type AuthorizationDecision, type AuthorizationRule, type AuthorizationRules, type RuleHolder,
} from "../src/shared/authorization.ts";
import type { Project } from "../src/shared/types.ts";
import { ApiError, api } from "./api.ts";
import { reasonOf } from "./error-text.ts";
import { Modal } from "./Modal.tsx";
import { RereadPrompt, type RulePrefill } from "./RuleShortcuts.tsx";

/**
 * A catalog action's row: Ask me or Allowed, with the merge's conditions. Every row is saved as a rule, Ask me as an
 * Ask first rule: an action without one would leave room for a custom rule that allows part of it, and the row would
 * say Ask me while the agents read an allowance (docs/authorization-rules.md#when-rules-overlap).
 */
type FixedDraft = { decision: AuthorizationDecision; requireCiGreen: boolean; requireBrainAccepted: boolean };
/**
 * A custom rule's row. `cut` marks one drafted from a request longer than a rule: it holds the whole request, and the
 * row is saved only once Human checked the shorter words (ticked, or edited them).
 */
type CustomDraft = { key: number; decision: AuthorizationDecision; text: string; cut?: { request: string; checked: boolean } };
type Drafts = { fixed: Record<AuthorizationAction, FixedDraft>; custom: CustomDraft[] };

/** A rule as the server takes it: only the fields its action and decision use. */
export function cleanRule(rule: AuthorizationRule): AuthorizationRule {
  if (rule.action === "custom") return { action: "custom", decision: rule.decision, text: (rule.text ?? "").trim() };
  if (rule.action === "merge_pull_request" && rule.decision === "allow")
    return { action: rule.action, decision: "allow", requireCiGreen: Boolean(rule.requireCiGreen), requireBrainAccepted: Boolean(rule.requireBrainAccepted) };
  return { action: rule.action, decision: rule.decision };
}

/** Whether two lists hold the same rules, in the same order, field by field. */
export function sameRules(a: readonly AuthorizationRule[], b: readonly AuthorizationRule[]): boolean {
  const key = (rule: AuthorizationRule) => {
    const clean = cleanRule(rule);
    return [clean.action, clean.decision, clean.text ?? null, clean.requireCiGreen ?? null, clean.requireBrainAccepted ?? null].join("\u0000");
  };
  return a.length === b.length && a.every((rule, index) => key(rule) === key(b[index]!));
}

/** The sheet's rows for saved rules: every catalog action once (Ask me when it has no rule), then the custom rules in their order. */
export function draftsFrom(rules: readonly AuthorizationRule[], nextKey: () => number): Drafts {
  const fixed = Object.fromEntries(AUTHORIZATION_ACTIONS.map(action => {
    const rule = rules.find(entry => entry.action === action);
    return [action, { decision: rule?.decision ?? "ask", requireCiGreen: Boolean(rule?.requireCiGreen),
      requireBrainAccepted: Boolean(rule?.requireBrainAccepted) }];
  })) as Record<AuthorizationAction, FixedDraft>;
  const custom = rules.filter(rule => rule.action === "custom").map(rule => ({ key: nextKey(), decision: rule.decision, text: rule.text ?? "" }));
  return { fixed, custom };
}

/**
 * The rules a sheet opens with: the saved rules, plus `prefill` (a card's "Approve and add a rule…") in place of the
 * rule its catalog action had, or added; a custom rule already saved with the same words is not added twice.
 */
export function withPrefill(rules: readonly AuthorizationRule[], prefill: AuthorizationRule | undefined): AuthorizationRule[] {
  if (!prefill) return [...rules];
  const same = (rule: AuthorizationRule) => prefill.action === "custom"
    ? rule.action === "custom" && (rule.text ?? "").trim().toLowerCase() === (prefill.text ?? "").trim().toLowerCase()
    : rule.action === prefill.action;
  return rules.some(same) ? rules.map(rule => same(rule) ? { ...rule, ...prefill } : rule) : [...rules, prefill];
}

/** The rules the rows stand for, as the server stores them: every catalog action in catalog order, then custom rules. */
export function rulesFrom(drafts: Drafts): AuthorizationRule[] {
  return [
    ...AUTHORIZATION_ACTIONS.map(action => {
      const row = drafts.fixed[action];
      return cleanRule({ action, decision: row.decision, requireCiGreen: row.requireCiGreen, requireBrainAccepted: row.requireBrainAccepted });
    }),
    ...drafts.custom.map(row => cleanRule({ action: "custom", decision: row.decision, text: row.text })),
  ];
}

/**
 * Saved rules as the sheet would save them unchanged: a catalog action without a rule reads as Ask me. A project never
 * saved from the sheet has no rules, and opening it is no change.
 */
export function sheetRules(rules: readonly AuthorizationRule[]): AuthorizationRule[] {
  return [
    ...AUTHORIZATION_ACTIONS.map(action => cleanRule(rules.find(rule => rule.action === action) ?? { action, decision: "ask" })),
    ...rules.filter(rule => rule.action === "custom").map(cleanRule),
  ];
}

/** Ask me first: it is what an action without a rule does. Brain approves leaves a worker's request to its brain (#467). */
const DECISIONS = [["ask", "Ask me"], ["brain", "Brain approves"], ["allow", "Allowed"]] as const;

/**
 * Project settings → Authorization rules: what the project's agents may do without asking Human. Nothing is allowed
 * by default. Each catalog action is one row, Ask me or Allowed; custom rules, in Human's words, follow. The whole list
 * is saved at once, fenced by the revision it was read at; Save waits for a change, and closing with unsaved changes
 * asks first. The sheet reads and saves by the project's id, never its slug: a slug can name another project once
 * this one is deleted, and a save meant for this one must not reach it. A card's "Approve and add a rule…" opens it with
 * that rule drafted (`prefill`), still to be saved; a rule cut from a longer request shows the whole request, and Save
 * waits until Human checked the cut words. After a save, the running agents that hold older rules are named, with the
 * offer to ask them to reread their orders.
 */
export function AuthorizationRulesSheet({ project, prefill, onClose }: { project: Project; prefill?: RulePrefill; onClose: () => void }) {
  const [saved, setSaved] = useState<AuthorizationRules | null>(null);
  const [drafts, setDrafts] = useState<Drafts | null>(null);
  /** The rules did not load: nothing to edit. */
  const [error, setError] = useState("");
  /** A save or reload that failed, in the footer beside Save, wherever the form is scrolled to. */
  const [saveError, setSaveError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [discarding, setDiscarding] = useState(false);
  const [reload, setReload] = useState(0);
  const [holders, setHolders] = useState<RuleHolder[]>([]);
  /** What the sheet was opened with (a card's drafted rule), said above the rules until they are saved. */
  const [note, setNote] = useState("");
  const keys = useRef(0);
  const nextKey = () => ++keys.current;
  // The draft is added once, to the rules first read; a reload after a refused save shows the saved rules only.
  const prefilled = useRef(prefill);
  useEffect(() => {
    let active = true;
    setLoading(true);
    api.authorizationRules(project.id)
      .then(result => {
        if (!active) return;
        if (result.rules.projectId !== project.id) throw new Error("these rules belong to another project");
        // The draft is replaced only here, by the rules as they now stand: a reload that fails keeps it.
        const draft = prefilled.current;
        const fresh = draftsFrom(withPrefill(result.rules.rules, draft?.rule), nextKey);
        const drafted = (row: CustomDraft) => draft?.cutFrom !== undefined && draft.rule.action === "custom" &&
          row.text.trim().toLowerCase() === (draft.rule.text ?? "").trim().toLowerCase();
        setSaved(result.rules);
        setDrafts({ ...fresh, custom: fresh.custom.map(row => drafted(row) ? { ...row, cut: { request: draft!.cutFrom!, checked: false } } : row) });
        setNote(!draft ? "" : draft.cutFrom !== undefined
          ? "The rule from the request is added below, cut to fit a rule. Check that it does not allow more than the request, then save the rules."
          : "The rule from the request is added below. Check it, then save the rules.");
        prefilled.current = undefined;
        setError(""); setSaveError(""); setConflict(false);
      })
      .catch(failure => {
        if (!active) return;
        if (reload === 0) setError(`Could not load the rules: ${reasonOf(failure)}. Close this sheet and open it again.`);
        else setSaveError(`Could not reload the rules: ${reasonOf(failure)}. Your changes are kept.`);
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [project.id, reload]);

  const rules = drafts ? rulesFrom(drafts) : [];
  const dirty = saved !== null && drafts !== null && !sameRules(rules, sheetRules(saved.rules));
  const customFull = (drafts?.custom.length ?? 0) >= AUTHORIZATION_LIMITS.customRules;
  const locked = busy || loading;
  // A rule cut from a longer request is saved only once Human checked its words.
  const ready = saved !== null && !locked && dirty && (drafts?.custom.every(row => row.text.trim() !== "" && (!row.cut || row.cut.checked)) ?? false);
  const edit = (next: (current: Drafts) => Drafts) => { setStatus(""); setHolders([]); setDrafts(current => current && next(current)); };
  const setFixed = (action: AuthorizationAction, patch: Partial<FixedDraft>) =>
    edit(current => ({ ...current, fixed: { ...current.fixed, [action]: { ...current.fixed[action], ...patch } } }));
  // Editing the words of a cut rule is checking them.
  const setCustom = (key: number, patch: Partial<CustomDraft>) =>
    edit(current => ({ ...current, custom: current.custom.map(row => row.key === key ? { ...row, ...patch,
      ...(row.cut && patch.text !== undefined ? { cut: { ...row.cut, checked: true } } : {}) } : row) }));
  const save = async () => {
    if (!ready || !saved) return;
    setBusy(true); setSaveError(""); setStatus(""); setConflict(false);
    try {
      const result = await api.updateAuthorizationRules(project.id, { expectedRevision: saved.revision, rules });
      setSaved(result.rules); setDrafts(draftsFrom(result.rules.rules, nextKey)); setHolders(result.holders ?? []); setNote("");
      setStatus("Saved. Running agents read the new rules the next time they read their standing orders; tasks assigned from now on carry them.");
    } catch (failure) {
      const refused = failure instanceof ApiError && failure.status === 409;
      const reason = reasonOf(failure);
      // A refusal over newer rules says what to do, beside Reload the rules; anything else keeps the changes to save again.
      const gone = failure instanceof ApiError && failure.status === 404;
      setSaveError(refused ? `${reason}. Reloading replaces your changes here.` : `Could not save the rules: ${reason}. ${gone
        ? "The project may have been deleted: close this sheet." : "Your changes are kept: save again."}`);
      setConflict(refused);
    } finally {
      setBusy(false);
    }
  };
  /** Close, Escape and a backdrop click: unsaved changes are never dropped without a confirmation. */
  const requestClose = () => {
    if (busy) return;
    if (dirty) setDiscarding(true);
    else onClose();
  };
  /** After a refused save: the rules as they now stand, in place of the draft once they arrive. */
  const reloadRules = () => { setStatus(""); setReload(value => value + 1); };

  return (
    <Modal usage="screen.authorization-rules" onClose={requestClose}>
      <div className="sheet sheet-wide authorization-rules" role="dialog" aria-modal="true" aria-label={`Authorization rules for ${project.name}`}
        onClick={event => event.stopPropagation()}>
        <header className="sheet-head">
          <div>
            <h2>{project.name} · Authorization rules</h2>
            <p>What this project's agents may do without asking you. Nothing is allowed by default: an action set to Ask me
              comes to you as an authorization request, in its thread and in Needs you.</p>
          </div>
          <button type="button" className="icon-btn" aria-label="Close dialog" title="Close" onClick={requestClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="sheet-body">
          <form id="authorization-rules-form" className="rules-form" aria-label="Authorization rules"
            onSubmit={event => { event.preventDefault(); void save(); }}>
            {error && <p className="err" role="alert">{error}</p>}
            {saved === null && !error && <p role="status">Loading…</p>}
            {note && <p className="help-p" role="status">{note}</p>}
            {drafts && <>
              <section className="rules-group" aria-label="Actions">
                <h3>Actions</h3>
                <ul className="rules-list">
                  {AUTHORIZATION_ACTIONS.map(action => (
                    <FixedRow key={action} action={action} row={drafts.fixed[action]} disabled={locked}
                      onChange={patch => setFixed(action, patch)} />
                  ))}
                </ul>
              </section>
              <section className="rules-group" aria-label="Custom rules">
                <h3>Custom rules</h3>
                {drafts.custom.length === 0
                  ? <p className="help-p">None. Add one for anything else, in your words: allowed, or for agents to ask you first.</p>
                  : <ul className="rules-list">
                    {drafts.custom.map((row, index) => (
                      <CustomRow key={row.key} index={index} row={row} disabled={locked} onChange={patch => setCustom(row.key, patch)}
                        onRemove={() => edit(current => ({ ...current, custom: current.custom.filter(entry => entry.key !== row.key) }))} />
                    ))}
                  </ul>}
                <p>
                  {/* A new rule asks first: words alone never allow anything. */}
                  <button type="button" className="btn" disabled={locked || customFull}
                    title={customFull ? `At most ${AUTHORIZATION_LIMITS.customRules} custom rules` : undefined}
                    onClick={() => edit(current => ({ ...current, custom: [...current.custom, { key: nextKey(), decision: "ask", text: "" }] }))}>
                    <Plus size={14} aria-hidden="true" /> Add custom rule
                  </button>
                </p>
              </section>
            </>}
            <p className="help-p">Brain approves: a worker asks the brain that assigned its task, which approves or denies in your place,
              in the task's thread. It comes to you, in Needs you, if that brain does not answer
              within {BRAIN_APPROVAL_TIMEOUT_MS / 60_000} minutes or is offline. A brain's own request goes to another brain of
              the project that is online, never back to the brain asking, and to you when there is none.</p>
            <p className="help-p">Agents find these rules in their standing orders, and each task assignment carries the rules in force
              when it was sent. Rules are instructions with an audit trail, not a sandbox: what an agent runs in its terminal is limited
              only by its CLI's own permissions.</p>
          </form>
        </div>
        {status && saved && holders.length > 0 && <div className="sheet-reread">
          <RereadPrompt key={saved.revision} project={project} revision={saved.revision} holders={holders} />
        </div>}
        <div className="row sheet-foot">
          {saveError
            ? <p className="sheet-foot-note err" role="alert">{saveError}{conflict && <> <button type="button" className="text-btn"
              disabled={loading} onClick={reloadRules}>{loading ? "Reloading…" : "Reload the rules"}</button></>}</p>
            : status && <p className="sheet-foot-note sheet-saved" role="status"><Check size={14} strokeWidth={2.5} aria-hidden="true" />{status}</p>}
          <button type="button" disabled={busy} onClick={requestClose}>Close</button>
          <button type="submit" form="authorization-rules-form" className="primary" disabled={!ready}>{busy ? "Saving…" : "Save rules"}</button>
        </div>
      </div>
      {discarding && (
        <Modal usage="screen.authorization-rules.discard" onClose={() => setDiscarding(false)}>
          <div className="sheet" role="alertdialog" aria-modal="true" aria-label="Discard unsaved changes?" onClick={event => event.stopPropagation()}>
            <h2>Discard unsaved changes?</h2>
            <p className="help-p">Your changes to {project.name}'s authorization rules are not saved. Discarding keeps the rules as they were.</p>
            <div className="row sheet-foot">
              <button type="button" onClick={() => setDiscarding(false)}>Keep editing</button>
              <button type="button" className="danger" onClick={() => { setDiscarding(false); onClose(); }}>Discard</button>
            </div>
          </div>
        </Modal>
      )}
    </Modal>
  );
}

/** One catalog action: its label, Ask me or Allowed, and for an allowed merge its two conditions. */
function FixedRow({ action, row, disabled, onChange }: {
  action: AuthorizationAction;
  row: FixedDraft;
  disabled: boolean;
  onChange: (patch: Partial<FixedDraft>) => void;
}) {
  const label = AUTHORIZATION_ACTION_LABELS[action];
  const value = row.decision;
  return (
    <li className="rule-row">
      <div className="rule-main">
        <span className="rule-label" id={`rule-${action}`}>{label}</span>
        <Decision name={`rule-${action}-decision`} labelledBy={`rule-${action}`} value={value} disabled={disabled}
          onChange={decision => onChange({ decision })} />
      </div>
      {action === "merge_pull_request" && value === "allow" && (
        <div className="rule-conditions">
          <label className="check">
            <input type="checkbox" checked={row.requireCiGreen} disabled={disabled}
              onChange={event => onChange({ requireCiGreen: event.target.checked })} />
            Only when its CI checks are green
          </label>
          <label className="check">
            <input type="checkbox" checked={row.requireBrainAccepted} disabled={disabled}
              onChange={event => onChange({ requireBrainAccepted: event.target.checked })} />
            Only after the assigning brain accepted the task's result
          </label>
        </div>
      )}
    </li>
  );
}

/**
 * A custom rule: Human's words, Ask me or Allowed, and a trash button. One cut from a longer request shows the whole
 * request, with the box Human ticks once the shorter words allow no more than it.
 */
function CustomRow({ index, row, disabled, onChange, onRemove }: {
  index: number;
  row: CustomDraft;
  disabled: boolean;
  onChange: (patch: Partial<CustomDraft>) => void;
  onRemove: () => void;
}) {
  const name = `Custom rule ${index + 1}`;
  return (
    <li className="rule-row rule-custom">
      <div className="rule-main">
        <input value={row.text} maxLength={AUTHORIZATION_LIMITS.text} disabled={disabled} aria-label={`${name}, in your words`}
          aria-invalid={row.text.trim() === "" ? true : undefined} placeholder="e.g. Change a database migration"
          onChange={event => onChange({ text: event.target.value })} />
        <Decision name={`custom-${row.key}-decision`} label={name} value={row.decision} disabled={disabled}
          onChange={decision => onChange({ decision })} />
        <button type="button" className="icon-btn rule-remove" disabled={disabled} aria-label={`Remove ${name.toLowerCase()}`} title="Remove"
          onClick={onRemove}>
          <Trash2 size={15} aria-hidden="true" />
        </button>
      </div>
      {row.cut && <div className="authorization-cut" role="note">
        <p>The request is longer than a rule ({AUTHORIZATION_LIMITS.text} characters), so these words are
          cut from it: what it asked to do may end in the part left out, and the shorter words can allow more. The whole request:</p>
        {/* The agent's words are isolated, so right-to-left text in them cannot reorder the sheet around them. */}
        <blockquote><bdi>{row.cut.request}</bdi></blockquote>
        <label className="check">
          <input type="checkbox" checked={row.cut.checked} disabled={disabled}
            onChange={event => onChange({ cut: { ...row.cut!, checked: event.target.checked } })} />
          I checked the shorter rule: it allows no more than the request
        </label>
      </div>}
    </li>
  );
}

/** Ask me / Allowed, as a segmented pair of radio buttons named by the row. */
function Decision({ name, label, labelledBy, value, disabled, onChange }: {
  name: string;
  label?: string;
  labelledBy?: string;
  value: AuthorizationDecision;
  disabled: boolean;
  onChange: (value: AuthorizationDecision) => void;
}) {
  return (
    <div className="seg rule-decision" role="radiogroup" aria-label={label} aria-labelledby={labelledBy}>
      {DECISIONS.map(([option, text]) => (
        <label key={option} className={value === option ? "on" : ""}>
          <input type="radio" className="sr-only" name={name} value={option} checked={value === option} disabled={disabled}
            onChange={() => onChange(option)} />
          {text}
        </label>
      ))}
    </div>
  );
}
