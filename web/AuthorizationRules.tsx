import { Plus, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  AUTHORIZATION_ACTIONS, AUTHORIZATION_ACTION_LABELS, AUTHORIZATION_LIMITS,
  type AuthorizationRule, type AuthorizationRuleAction, type AuthorizationRules, type RuleHolder,
} from "../src/shared/authorization.ts";
import type { Project } from "../src/shared/types.ts";
import { ApiError, api } from "./api.ts";
import { Modal } from "./Modal.tsx";
import { RereadPrompt, type RulePrefill } from "./RuleShortcuts.tsx";

/**
 * A row of the sheet. `cut` marks a custom rule drafted from a request longer than a rule: it holds the whole request,
 * and the row is saved only once Human checked the shorter words (ticked, or edited them).
 */
type Draft = { key: number; rule: AuthorizationRule; cut?: { request: string; checked: boolean } };

/** A rule as the server takes it: only the fields its action and decision use. */
export function cleanRule(rule: AuthorizationRule): AuthorizationRule {
  if (rule.action === "custom") return { action: "custom", decision: rule.decision, text: (rule.text ?? "").trim() };
  if (rule.action === "merge_pull_request" && rule.decision === "allow")
    return { action: rule.action, decision: "allow", requireCiGreen: Boolean(rule.requireCiGreen), requireBrainAccepted: Boolean(rule.requireBrainAccepted) };
  return { action: rule.action, decision: rule.decision };
}

/** The rule a new row starts with: the first catalog action without a rule, allowed; a custom rule once all have one. */
export function nextRule(rules: readonly AuthorizationRule[]): AuthorizationRule {
  const free = AUTHORIZATION_ACTIONS.find(action => !rules.some(rule => rule.action === action));
  return free ? { action: free, decision: "allow" } : { action: "custom", decision: "allow", text: "" };
}

/**
 * The drafts a sheet opens with: the saved rules, plus `prefill` (a card's "Approve and add a rule…") in place of the
 * rule its catalog action had, or added; a custom rule already saved with the same words is not added twice.
 */
export function withPrefill(rules: readonly AuthorizationRule[], prefill: AuthorizationRule | undefined): AuthorizationRule[] {
  if (!prefill) return [...rules];
  const same = (rule: AuthorizationRule) => prefill.action === "custom"
    ? rule.action === "custom" && (rule.text ?? "").trim().toLowerCase() === (prefill.text ?? "").trim().toLowerCase()
    : rule.action === prefill.action;
  return rules.some(same) ? rules.map(rule => same(rule) ? { ...rule, ...prefill } : rule) : [...rules, prefill];
}

/**
 * Project settings → Authorization rules: what the project's agents may do without asking Human. Nothing is allowed
 * by default. The whole list is saved at once, fenced by the revision it was read at. The sheet reads and saves by the
 * project's id, never its slug: a slug can name another project once this one is deleted, and a save meant for this one
 * must not reach it. A card's "Approve and add a rule…" opens it with that rule drafted (`prefill`), still to be saved;
 * a rule cut from a longer request shows the whole request, and Save waits until Human checked the cut words.
 * After a save, the running agents that hold older rules are named, with the offer to ask them to reread their orders.
 */
export function AuthorizationRulesSheet({ project, prefill, onClose }: { project: Project; prefill?: RulePrefill; onClose: () => void }) {
  const [saved, setSaved] = useState<AuthorizationRules | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [holders, setHolders] = useState<RuleHolder[]>([]);
  const keys = useRef(0);
  // The draft is added once, to the rules first read; a reload after a refused save shows the saved rules only.
  const prefilled = useRef(prefill);
  const rows = (rules: AuthorizationRule[]) => rules.map(rule => ({ key: ++keys.current, rule }));
  useEffect(() => {
    let active = true;
    setError(""); setConflict(false);
    api.authorizationRules(project.id)
      .then(result => {
        if (!active) return;
        if (result.rules.projectId !== project.id) throw new Error("These rules belong to another project; close this sheet and open it again");
        const draft = prefilled.current;
        const drafted = (rule: AuthorizationRule) => draft?.cutFrom !== undefined && rule.action === "custom" &&
          (rule.text ?? "").trim().toLowerCase() === (draft.rule.text ?? "").trim().toLowerCase();
        setSaved(result.rules);
        setDrafts(rows(withPrefill(result.rules.rules, draft?.rule)).map(row => drafted(row.rule)
          ? { ...row, cut: { request: draft!.cutFrom!, checked: false } } : row));
        if (draft) setStatus(draft.cutFrom !== undefined
          ? "The rule from the request is added below, cut to fit a rule. Check that it does not allow more than the request, then save the rules."
          : "The rule from the request is added below. Check it, then save the rules.");
        prefilled.current = undefined;
      })
      .catch(failure => { if (active) setError(String(failure.message || failure)); });
    return () => { active = false; };
  }, [project.id, reload]);

  const rules = drafts.map(draft => draft.rule);
  const custom = rules.filter(rule => rule.action === "custom").length;
  const full = AUTHORIZATION_ACTIONS.every(action => rules.some(rule => rule.action === action)) && custom >= AUTHORIZATION_LIMITS.customRules;
  const ready = saved !== null && !busy && rules.every(rule => rule.action !== "custom" || (rule.text ?? "").trim() !== "") &&
    drafts.every(draft => !draft.cut || draft.cut.checked || draft.rule.action !== "custom");
  // Editing the words of a cut rule is checking them.
  const change = (key: number, patch: Partial<AuthorizationRule>) => {
    setStatus(""); setHolders([]);
    setDrafts(current => current.map(draft => draft.key === key ? { ...draft, rule: { ...draft.rule, ...patch },
      ...(draft.cut && patch.text !== undefined ? { cut: { ...draft.cut, checked: true } } : {}) } : draft));
  };
  const check = (key: number, checked: boolean) =>
    setDrafts(current => current.map(draft => draft.key === key && draft.cut ? { ...draft, cut: { ...draft.cut, checked } } : draft));
  const save = async () => {
    if (!ready || !saved) return;
    setBusy(true); setError(""); setStatus(""); setConflict(false);
    try {
      const result = await api.updateAuthorizationRules(project.id, { expectedRevision: saved.revision, rules: rules.map(cleanRule) });
      setSaved(result.rules); setDrafts(rows(result.rules.rules)); setHolders(result.holders ?? []);
      setStatus("Saved. Running agents read the new rules the next time they read their standing orders; tasks assigned from now on carry them.");
    } catch (failure) {
      setError(String((failure as Error).message || failure));
      setConflict(failure instanceof ApiError && failure.status === 409);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={() => { if (!busy) onClose(); }}>
      <div className="sheet sheet-wide authorization-rules" role="dialog" aria-modal="true" aria-label={`Authorization rules for ${project.name}`}
        onClick={event => event.stopPropagation()}>
        <header className="sheet-head">
          <div>
            <h2>{project.name} · Authorization rules</h2>
            <p>What this project's agents may do without asking you. Nothing is allowed by default: an action without a rule, or
              set to Ask, comes to you as an authorization request, in its thread and in Needs you.</p>
          </div>
          <button type="button" className="icon-btn" aria-label="Close dialog" title="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <form className="sheet-body" aria-label="Authorization rules" onSubmit={event => { event.preventDefault(); void save(); }}>
          {error && <p className="err" role="alert">{error}{conflict && <> <button type="button" className="text-btn"
            onClick={() => setReload(value => value + 1)}>Reload the rules</button></>}</p>}
          {saved === null && !error && <p role="status">Loading…</p>}
          {saved !== null && drafts.length === 0 && (
            <p className="help-p">No rules: agents ask you before they merge, push, open a pull request, deploy or change anything else
              outside their worktree.</p>
          )}
          {drafts.map((draft, index) => (
            <RuleRow key={draft.key} index={index} rule={draft.rule} others={rules.filter((_, at) => at !== index)} disabled={busy}
              cut={draft.cut} onChecked={checked => check(draft.key, checked)} onChange={patch => change(draft.key, patch)}
              onRemove={() => { setStatus(""); setDrafts(current => current.filter(entry => entry.key !== draft.key)); }} />
          ))}
          {saved !== null && (
            <p>
              <button type="button" className="btn" disabled={busy || full}
                onClick={() => { setStatus(""); setDrafts(current => [...current, { key: ++keys.current, rule: nextRule(rules) }]); }}>
                <Plus size={14} aria-hidden="true" /> Add rule
              </button>
            </p>
          )}
          <p className="help-p">Agents find these rules in their standing orders, and each task assignment carries the rules in force
            when it was sent. Rules are instructions with an audit trail, not a sandbox: what an agent runs in its terminal is limited
            only by its CLI's own permissions.</p>
          {status && <p className="help-p" role="status">{status}</p>}
          {status && saved && holders.length > 0 && <RereadPrompt key={saved.revision} project={project} revision={saved.revision} holders={holders} />}
          <div className="row">
            <button type="button" disabled={busy} onClick={onClose}>Close</button>
            <button type="submit" className="primary" disabled={!ready}>{busy ? "Saving…" : "Save rules"}</button>
          </div>
        </form>
      </div>
    </Modal>
  );
}

function RuleRow({ index, rule, others, disabled, cut, onChecked, onChange, onRemove }: {
  index: number;
  rule: AuthorizationRule;
  /** A rule cut from a longer request: the whole request, and whether Human checked the cut words. */
  cut?: Draft["cut"];
  onChecked: (checked: boolean) => void;
  /** The other rows: a catalog action takes one rule. */
  others: AuthorizationRule[];
  disabled: boolean;
  onChange: (patch: Partial<AuthorizationRule>) => void;
  onRemove: () => void;
}) {
  const name = `rule-${index}`;
  const label = rule.action === "custom" ? "Custom rule" : AUTHORIZATION_ACTION_LABELS[rule.action];
  const choices: AuthorizationRuleAction[] = [...AUTHORIZATION_ACTIONS.filter(action => action === rule.action ||
    !others.some(other => other.action === action)), "custom"];
  return (
    <section className="settings-card authorization-rule" aria-label={`Rule ${index + 1}: ${label}`}>
      <label>
        Action
        <select value={rule.action} disabled={disabled}
          onChange={event => {
            const action = event.target.value as AuthorizationRuleAction;
            onChange(action === "custom" ? { action, text: rule.text ?? "" } : { action, text: undefined });
          }}>
          {choices.map(action => <option key={action} value={action}>{action === "custom" ? "Custom rule…" : AUTHORIZATION_ACTION_LABELS[action]}</option>)}
        </select>
      </label>
      {rule.action === "custom" && (
        <label>
          Rule, in your words
          <input value={rule.text ?? ""} maxLength={AUTHORIZATION_LIMITS.text} disabled={disabled} aria-invalid={(rule.text ?? "").trim() === "" ? true : undefined}
            placeholder="e.g. Run the database migrations on the staging database" onChange={event => onChange({ text: event.target.value })} />
        </label>
      )}
      {rule.action === "custom" && cut && <div className="authorization-cut" role="note">
        <p>The request is longer than a rule ({AUTHORIZATION_LIMITS.text} characters), so these words are
          cut from it: what it asked to do may end in the part left out, and the shorter words can allow more. The whole request:</p>
        {/* The agent's words are isolated, so right-to-left text in them cannot reorder the sheet around them. */}
        <blockquote><bdi>{cut.request}</bdi></blockquote>
        <label className="check">
          <input type="checkbox" checked={cut.checked} disabled={disabled} onChange={event => onChecked(event.target.checked)} />
          I checked the shorter rule: it allows no more than the request
        </label>
      </div>}
      <fieldset className="launch-seg" disabled={disabled}>
        <legend>Decision</legend>
        <div className="seg">
          {([["allow", "Allowed"], ["ask", "Ask first"]] as const).map(([value, text]) => (
            <label key={value} className={rule.decision === value ? "on" : ""}>
              <input type="radio" className="sr-only" name={name} value={value} checked={rule.decision === value}
                onChange={() => onChange({ decision: value })} />
              {text}
            </label>
          ))}
        </div>
      </fieldset>
      {rule.action === "merge_pull_request" && rule.decision === "allow" && <>
        <label className="check">
          <input type="checkbox" checked={Boolean(rule.requireCiGreen)} disabled={disabled}
            onChange={event => onChange({ requireCiGreen: event.target.checked })} />
          Only when its CI checks are green
        </label>
        <label className="check">
          <input type="checkbox" checked={Boolean(rule.requireBrainAccepted)} disabled={disabled}
            onChange={event => onChange({ requireBrainAccepted: event.target.checked })} />
          Only after the assigning brain accepted the task's result
        </label>
      </>}
      <div className="row">
        <button type="button" className="btn btn-danger" disabled={disabled} aria-label={`Remove rule ${index + 1}`} onClick={onRemove}>
          <Trash2 size={13} aria-hidden="true" /> Remove
        </button>
      </div>
    </section>
  );
}
