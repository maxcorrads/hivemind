import { X } from "lucide-react";
import { createContext, useContext, useRef, useState } from "react";
import {
  AUTHORIZATION_ACTION_NOUNS, conditionWords, holdersLine, normalizeRules, sameRule, withRule,
  type AuthorizationAction, type AuthorizationRule, type AuthorizationRules, type RuleHolder,
} from "../src/shared/authorization.ts";
import { ApiError, api } from "./api.ts";

/** A project as the shortcuts name it: by id (never the slug, which another project may take) and by name. */
export type RuleProject = { id: string; name: string };

/**
 * A rule a card drafts for the rules sheet ("Approve and add a rule…"). `cutFrom` is the whole request when the rule had
 * to be cut from it: the sheet shows the request, and saves the cut rule only once Human checked it.
 */
export type RulePrefill = { rule: AuthorizationRule; cutFrom?: string };

/**
 * What the app gives the cards that act on authorization rules (question cards in threads, For you and Needs you): the
 * project a channel belongs to, the project's rules sheet (optionally with a rule drafted), and, in a view that keeps
 * them after the card leaves it (For you), where the lines a rule shortcut leaves go.
 */
export type Supervision = {
  projectOf: (channelId: string) => RuleProject | undefined;
  openRules: (project: RuleProject, prefill?: RulePrefill) => void;
  onRuleChange?: (notice: RuleNotice) => void;
};
export const SupervisionContext = createContext<Supervision | null>(null);
export const useSupervision = () => useContext(SupervisionContext);

/**
 * What "Approve and always allow" did to the project's rules after the approval went through: added the rule (with
 * the rules before and after, for Undo, and the running agents that still hold older rules), found that a rule already
 * allows the action, found that the rule for the action changed while it saved (that decision stands), could not tell
 * whether the save went through (its answer was lost), or could not save it.
 */
export type RuleNotice = { key: string; project: RuleProject; rule: AuthorizationRule } & (
  | { state: "added"; before: AuthorizationRules; after: AuthorizationRules; holders: RuleHolder[] }
  | { state: "already" }
  | { state: "changed"; current: AuthorizationRule | undefined }
  | { state: "unverified"; error: string }
  | { state: "failed"; error: string });

let notices = 0;
const reason = (failure: unknown) => String((failure as Error)?.message || failure);

/**
 * Saves `rule` into the project's rules, fenced by the revision it has just read. A save that crossed another is
 * retried once on the rules as they then are, but only while the rule for the action is still the one first read: a
 * decision Human made meanwhile (Ask first, say) is never replaced. A catalog action that a rule already allows is left
 * as Human set it. A save whose outcome is unknown (its answer lost, a server error) is checked against the rules as
 * they are now. Never throws: a failure is a notice too.
 */
export async function addRule(project: RuleProject, rule: AuthorizationRule): Promise<RuleNotice> {
  const base = { key: `rule-${++notices}`, project, rule };
  const ruleFor = (rules: AuthorizationRules) => rule.action === "custom" ? undefined : rules.rules.find(entry => entry.action === rule.action);
  let first: AuthorizationRule | undefined;
  try {
    for (let attempt = 0; ; attempt++) {
      const { rules: before } = await api.authorizationRules(project.id);
      if (before.projectId !== project.id) throw new Error("These rules belong to another project");
      const existing = ruleFor(before);
      if (rule.action !== "custom" && (existing?.decision === "allow" || sameRule(existing, rule))) return { ...base, state: "already" };
      if (attempt > 0 && !sameRule(existing, first)) return { ...base, state: "changed", current: existing };
      first = existing;
      try {
        const saved = await api.updateAuthorizationRules(project.id, { expectedRevision: before.revision, rules: withRule(before.rules, rule) });
        return { ...base, state: "added", before, after: saved.rules, holders: saved.holders ?? [] };
      } catch (failure) {
        if (failure instanceof ApiError && failure.status === 409 && attempt === 0) continue;
        // Refused: nothing was saved. Anything else may have followed a committed save.
        if (failure instanceof ApiError && failure.status < 500) throw failure;
        return await reconcile(base, before, rule, failure);
      }
    }
  } catch (failure) {
    return { ...base, state: "failed", error: reason(failure) };
  }
}

/**
 * After a save whose outcome is unknown, the rules as they are now: still at the revision read, nothing was saved; one
 * revision on and exactly the list sent, it was; anything else cannot be told apart from a change made meanwhile.
 */
async function reconcile(base: Pick<RuleNotice, "key" | "project" | "rule">, before: AuthorizationRules, rule: AuthorizationRule,
  failure: unknown): Promise<RuleNotice> {
  try {
    const { rules: now, holders } = await api.authorizationRules(base.project.id);
    if (now.projectId === base.project.id) {
      if (now.revision === before.revision) return { ...base, state: "failed", error: reason(failure) };
      if (now.revision === before.revision + 1 &&
        JSON.stringify(normalizeRules(now.rules)) === JSON.stringify(withRule(before.rules, rule)))
        return { ...base, state: "added", before, after: now, holders: holders ?? [] };
    }
  } catch { /* still unknown */ }
  return { ...base, state: "unverified", error: reason(failure) };
}

/** The rule in words, as the notice names it: `merges allowed when CI is green and the brain accepted the result`. */
function ruleWords(rule: AuthorizationRule): string {
  if (rule.action === "custom") return `"${rule.text ?? ""}" ${rule.decision === "allow" ? "allowed" : "asks first"}`;
  const noun = AUTHORIZATION_ACTION_NOUNS[rule.action as AuthorizationAction].plural;
  const when = rule.decision === "allow" ? conditionWords(rule) : "";
  return `${noun} ${rule.decision === "allow" ? "allowed" : "ask first"}${when ? ` when ${when}` : ""}`;
}

/**
 * The line a rule shortcut leaves: "Rule added · Undo · Edit rules", with what the rule says and, while running
 * agents hold older rules, the offer to ask them to reread. Undo puts back the rules as they were, fenced by the
 * revision the shortcut saved: a change made since is never overwritten. Undo is a change too: the agents that read the
 * added rule hold it until they reread, so the offer comes again for the revision Undo saved.
 */
export function RuleChangeLine({ notice, onEditRules, onDismiss }: {
  notice: RuleNotice;
  onEditRules?: () => void;
  onDismiss?: () => void;
}) {
  const [undo, setUndo] = useState<{ state: "idle" | "busy" } | { state: "done"; revision: number; holders: RuleHolder[] }>({ state: "idle" });
  const [error, setError] = useState<string | null>(null);
  const where = `in ${notice.project.name}`;
  const run = async () => {
    if (notice.state !== "added") return;
    setUndo({ state: "busy" }); setError(null);
    try {
      const result = await api.updateAuthorizationRules(notice.project.id, { expectedRevision: notice.after.revision, rules: notice.before.rules });
      setUndo({ state: "done", revision: result.rules.revision, holders: result.holders ?? [] });
    } catch (failure) {
      setUndo({ state: "idle" });
      setError(failure instanceof ApiError && failure.status === 409
        ? "The rules changed since this rule was added, so nothing was undone. Open Edit rules to change them."
        : `Could not undo: ${reason(failure)}`);
    }
  };
  const edit = onEditRules && <button type="button" className="text-btn" onClick={onEditRules}>Edit rules</button>;
  const tail = edit && <> · {edit}</>;
  const noun = notice.rule.action === "custom" ? "this action" : AUTHORIZATION_ACTION_NOUNS[notice.rule.action as AuthorizationAction].plural;
  return <div className="rule-notice" role="status">
    {notice.state === "failed" ? <p className="rule-notice-text">
      <strong>Approved, but the rule was not saved</strong> · {notice.error}{tail}</p>
      : notice.state === "unverified" ? <p className="rule-notice-text">
        <strong>Approved, but Hivemind could not confirm the rule was saved</strong> ({notice.error}): check the rules {where}{tail}</p>
        : notice.state === "changed" ? <p className="rule-notice-text">
          <strong>Approved, but no rule was added</strong>: the rule for {noun} {where} changed while this one was saved, and the
          newer decision stands ({notice.current ? ruleWords(notice.current) : `no rule for ${noun}`}){tail}</p>
          : notice.state === "already" ? <p className="rule-notice-text">
            <strong>A rule already allows this</strong> {where}, so none was added{tail}</p>
            : undo.state === "done" ? <p className="rule-notice-text"><strong>Rule removed</strong>: the rules {where} are back as they were
              {tail}</p>
              : <p className="rule-notice-text"><strong>Rule added</strong> {where}: {ruleWords(notice.rule)} · <button type="button"
                className="text-btn" disabled={undo.state === "busy"} onClick={() => void run()}>{undo.state === "busy" ? "Undoing…" : "Undo"}</button>
                {tail}</p>}
    {notice.state === "added" && (undo.state === "done"
      ? <RereadPrompt key={`undo-${undo.revision}`} project={notice.project} revision={undo.revision} holders={undo.holders} />
      : <RereadPrompt key={`added-${notice.after.revision}`} project={notice.project} revision={notice.after.revision} holders={notice.holders} />)}
    {error && <p className="inline-err" role="alert">{error}</p>}
    {onDismiss && <button type="button" className="icon-btn rule-notice-close" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>
      <X size={14} aria-hidden="true" /></button>}
  </div>;
}

/**
 * After a change of the rules, the running agents that hold an older revision: "2 running agents hold revision 3 ·
 * Ask them to reread", which sends them a message in the project's #general (one per 32 agents). The request names the
 * revision and the agents shown here, so nobody else is asked and never for another revision; it keeps one request id
 * until it succeeds, so a retry after a lost answer sends nothing twice.
 */
export function RereadPrompt({ project, revision, holders }: { project: RuleProject; revision: number; holders: RuleHolder[] }) {
  const [state, setState] = useState<"idle" | "busy" | "sent">("idle");
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(crypto.randomUUID());
  if (!holders.length) return null;
  const ask = async () => {
    setState("busy"); setError(null);
    try {
      const { agents, skipped } = await api.askToRereadRules(project.id,
        { revision, agents: holders.map(holder => holder.id), requestId: requestId.current });
      const left = skipped.length ? ` ${names(skipped.map(agent => agent.name))} no longer ${skipped.length === 1 ? "holds" : "hold"} older rules.` : "";
      setResult(`Asked ${names(agents.map(agent => agent.name))} in #general to reread their orders.${left}`);
      setState("sent");
    } catch (failure) {
      setState("idle");
      setError(`Could not ask them: ${reason(failure)}`);
    }
  };
  return <p className="reread-prompt">
    {state === "sent" ? result : <>{holdersLine(holders)} · <button type="button" className="text-btn" disabled={state === "busy"}
      title={`Asks ${names(holders.map(holder => holder.name))} in #general`} onClick={() => void ask()}>
      {state === "busy" ? "Asking…" : "Ask them to reread"}</button></>}
    {error && <span className="inline-err" role="alert"> {error}</span>}
  </p>;
}

function names(list: string[]): string {
  return list.length <= 1 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}
