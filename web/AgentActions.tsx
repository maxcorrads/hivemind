import { useId, type ReactNode } from "react";
import type { Agent } from "../src/shared/types.ts";
import type { TerminalState } from "./use-terminal.ts";

/**
 * The one set of agent actions (docs/needs-you.md#agent-actions): Needs you's cards, the agent panel and restart recovery
 * offer the same ones under the same labels, with the same confirmations and the same reasons when one is off. The
 * reasons are visible text under the buttons, not only a tooltip, and destructive actions come last.
 */
export const AGENT_ACTION_LABELS = {
  terminal: "Open terminal",
  resume: "Resume…",
  open: "Open agent",
  stop: "Stop session…",
} as const;

export type AgentAction = {
  /** Stable within one bar: it ties a reason to its button. */
  id: string;
  label: string;
  onClick: () => void;
  /** Why it cannot run now, shown under the buttons; null or absent when it can. */
  blocked?: string | null;
  /** Off for a moment (a request running), with nothing to explain. */
  busy?: boolean;
  /** Ends something: drawn as such and put last. */
  danger?: boolean;
  /** The one primary action of a card. */
  primary?: boolean;
  /** What it does, on hover. */
  hint?: string;
};

/** Why an action on an agent's session is off, in words that do not name the action (several may share one). */
export const SESSION_REASONS = {
  app: "only in Hivemind.app, which has the terminal broker",
  broker: "Hivemind Server's terminal broker is not connected",
  noSession: (agent: string) => `Hivemind knows no terminal session of ${agent}: it may run outside Hivemind's terminals, ` +
    "or Hivemind Server has not reported its sessions yet",
  notListed: (session: string) => `the broker does not list ${session} running`,
  unlisted: "Hivemind Server has not reported its terminal sessions yet",
  notOwned: (agent: string) => `the broker does not list this exact session as ${agent}'s`,
  /** Just started on a host: its creation time is only the broker's estimate until the host lists it (#481). */
  starting: (session: string) => `${session} just started: wait until its host lists it`,
  namesake: (session: string) => `another session named ${session} is listed too: open it from Terminals instead`,
  running: (agent: string) => `a session of ${agent} is running: stop it first`,
  taskBound: "a task-bound worker's session ends when the worker is removed, from its agent panel",
  gone: (agent: Pick<Agent, "name" | "removedAt">) => `${agent.name} was ${agent.removedAt !== undefined ? "removed" : "archived"}`,
};

/** Why nothing can be done to a session through the broker right now: no app, or no broker. Null when the broker is there. */
export function brokerReason(terminals: Pick<TerminalState, "native" | "broker">): string | null {
  if (!terminals.native) return SESSION_REASONS.app;
  return terminals.broker === "connected" ? null : SESSION_REASONS.broker;
}

/** The label without its trailing ellipsis, as a reason names it. */
const bare = (label: string) => label.replace(/…$/, "");

/** Reasons in the order of their first action, each naming every action it holds back. */
export function actionReasons(actions: readonly AgentAction[]): Array<{ actions: AgentAction[]; reason: string }> {
  const out: Array<{ actions: AgentAction[]; reason: string }> = [];
  for (const action of actions) {
    if (!action.blocked) continue;
    const same = out.find(entry => entry.reason === action.blocked);
    if (same) same.actions.push(action); else out.push({ actions: [action], reason: action.blocked });
  }
  return out;
}

/** The actions in their order: as given, with destructive ones moved last. */
export function orderedActions(actions: readonly AgentAction[]): AgentAction[] {
  return [...actions.filter(action => !action.danger), ...actions.filter(action => action.danger)];
}

/** One row of agent actions and, under it, why the ones that are off are off. */
export function AgentActionBar({ actions, className = "agent-actions" }: { actions: readonly AgentAction[]; className?: string }) {
  const id = useId();
  const ordered = orderedActions(actions);
  const reasons = actionReasons(ordered);
  const reasonId = (action: AgentAction) => {
    const index = reasons.findIndex(entry => entry.actions.includes(action));
    return index < 0 ? undefined : `${id}-reason-${index}`;
  };
  return <>
    <div className={className}>
      {ordered.map(action => <button key={action.id} type="button" className={action.danger ? "btn btn-danger" : action.primary ? "btn btn-primary" : "btn"}
        disabled={Boolean(action.blocked) || action.busy} aria-describedby={reasonId(action)}
        title={action.blocked ?? action.hint} onClick={action.onClick}>{action.label}</button>)}
    </div>
    {reasons.length > 0 && <ul className="agent-action-reasons">
      {reasons.map((entry, index) => <li key={entry.reason} id={`${id}-reason-${index}`}>
        <strong>{entry.actions.map(action => bare(action.label)).join(", ")}:</strong> {entry.reason}.</li>)}
    </ul>}
  </>;
}

export type SessionConfirmAction = "stop" | "resume";

/**
 * The confirmation before an action that ends a session, the same wherever it is asked: what is stopped, what follows,
 * Keep running, and the action. `warning` comes first (a session Hivemind cannot vouch for).
 */
export function SessionConfirm({ action, session, where, agent, warning, disabled, onCancel, onConfirm, className = "agent-confirm" }: {
  action: SessionConfirmAction; session: string; where: string; agent: string; warning?: ReactNode; disabled?: boolean;
  onCancel: () => void; onConfirm: () => void; className?: string;
}) {
  return <div className={className} role="group" aria-label={action === "stop" ? "Confirm session stop" : "Confirm resume"}>
    {warning}
    <p>{action === "stop" ? `Stop ${session}${where}? The broker ends the session and whatever runs in it.`
      : `Resuming stops ${session}${where} first, then opens Launch agent for ${agent}${where}, which looks up its last ` +
        "conversation and the account that holds it: check them there before you launch."}</p>
    <button type="button" className="btn" onClick={onCancel}>Keep running</button>
    <button type="button" className="btn btn-danger" disabled={disabled} onClick={onConfirm}>
      {action === "stop" ? "Confirm stop" : "Stop and resume"}</button>
  </div>;
}
