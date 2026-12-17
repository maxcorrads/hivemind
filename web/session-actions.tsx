import { useEffect, useRef, useState } from "react";
import type { Agent } from "../src/shared/types.ts";
import { AGENT_ACTION_LABELS, brokerReason, SESSION_REASONS, SessionConfirm, type AgentAction } from "./AgentActions.tsx";
import { stopTarget, type ExpectedSession } from "./agent-runtime.ts";
import { api } from "./api.ts";
import { reasonOf } from "./error-text.ts";
import { useStickyState } from "./sticky-state.tsx";
import { terminalHub, useTerminalState, type TerminalState } from "./use-terminal.ts";

/**
 * The agent actions on a session (docs/needs-you.md#agent-actions), one implementation for Needs you's cards and the agent
 * panel: which are on, why the others are off, the confirmation, and what runs once Human confirms. Each acts on one exact
 * session: its host, name and tmux creation time.
 */

/** A session an action is about: its host (null for this Mac), name and creation time (null when the broker gave none). */
export type ActionSession = { name: string; host: { id: string; label: string } | null; createdAt: number | null };

/** The agent's presence a confirmation stands on: what, if it changes, withdraws the question. */
export type Presence = (agent: Agent) => unknown[];
/** A disconnected agent: whether it came back, and when it was last seen. */
export const disconnectedPresence: Presence = agent => [agent.online, agent.lastSeenAt, agent.terminalSession ?? null];
/** An agent that is not listening is online, and heard from every few minutes: whether it is still online and stalled. */
export const stalledPresence: Presence = agent => [agent.online, agent.activity?.state ?? null, agent.terminalSession ?? null];
/** The agent panel: the session the agent reported. */
/** An agent waiting at a prompt: whether it is still online, in the same session (its activity may change with time alone). */
export const promptPresence: Presence = agent => [agent.online, agent.terminalSession ?? null];
export const panelPresence: Presence = agent => [agent.terminalSession ?? null];

/** A task-bound worker (made from a worker template): its session ends with the worker, not on its own. */
export const isTaskBound = (agent: Pick<Agent, "templateId">) => agent.templateId != null;
const gone = (agent: Agent) => agent.removedAt !== undefined || agent.archivedAt !== undefined;

/** What a confirmation is about: the exact session, what vouches for it, and the agent's presence. */
function stopIdentity(agent: Agent, target: ReturnType<typeof stopTarget>, presence: Presence): string | null {
  return target && JSON.stringify([target.authority, target.session.host ?? null, target.session.name, target.session.createdAt,
    ...presence(agent)]);
}

export type SessionAction = "stop" | "resume";

/** A confirmation withdrawn because what it was about changed. */
const SESSION_CHANGED = "The session changed while you were asked. Check it again before stopping it.";

/** Resuming on the session's host needs that host up: checked before anything is stopped. */
async function destinationProblem(host: { id: string; label: string } | null): Promise<string | null> {
  if (!host) return null;
  const known = (await api.hosts()).hosts.find(entry => entry.id === host.id);
  return known?.online ? null : `${host.label} is ${known ? "offline" : "no longer one of Hivemind Server's hosts"}: ` +
    "nothing was stopped. Retry the host first, or stop the session and launch the agent elsewhere.";
}

/** The broker lists exactly `session` running: the same host, name and creation time. */
export function listsExactly(terminals: Pick<TerminalState, "sessions">, session: ActionSession | null): boolean {
  return Boolean(session && session.createdAt !== null && (terminals.sessions ?? []).some(entry => entry.name === session.name &&
    (entry.host ?? null) === (session.host?.id ?? null) && entry.createdAt === session.createdAt && entry.alive));
}

/**
 * Why `session` cannot be shown in a terminal now: no app, no broker, the broker does not list exactly it running, or it
 * lists another live session of its name too (the Terminals sheet attaches by name). Null when it can.
 */
export function exactTerminalBlocker(terminals: TerminalState, session: ActionSession): string | null {
  const where = session.host ? ` on ${session.host.label}` : "";
  const namesakes = (terminals.sessions ?? []).filter(entry => entry.name === session.name && entry.alive).length;
  return brokerReason(terminals) ?? (!listsExactly(terminals, session) ? SESSION_REASONS.notListed(`${session.name}${where}`)
    : namesakes > 1 ? SESSION_REASONS.namesake(session.name) : null);
}

/** The key under which a session's actions keep their state across a card mounted again. */
export const sessionKey = (agent: Pick<Agent, "id">, session: ActionSession | null) =>
  `session:${agent.id}:${session ? `${session.host?.id ?? ""}/${session.name}/${session.createdAt ?? ""}` : "none"}`;

/**
 * The exact session `session` names, and what Human may do to it after a confirmation: Stop it, or Resume (stop it, then
 * open Launch agent on its host). Stop, Resume of a running session and a stalled agent's Wake up (one click, no
 * confirmation: `current`) need the app's broker to list exactly that session as the agent's (stopTarget): the broker's
 * record of the agent's name, or, for a session launched as a new agent, Human's confirmation of that exact session. A
 * confirmation lasts only while the session, its authority and the agent's presence stay as they were; it is checked
 * again on the broker's latest list right before the action, and the broker checks it once more itself. Open terminal
 * needs the broker to list that exact session running, and no other live session of its name.
 *
 * `onResume` gets the host to resume on: the session's (null for this Mac), or undefined without a session, so Launch
 * agent uses where the agent last ran. `stillWaiting`, when given, asks the server right before a stop whether what the
 * card is about still holds (a reason when not): then nothing is stopped.
 */
export function useSessionActions(agent: Agent, agents: Agent[], session: ActionSession | null, presence: Presence,
  onResume: (agent: Agent, host: string | null | undefined) => void,
  { onStopped, running = false, stillWaiting }: {
    onStopped?: (message: string) => void;
    /**
     * The agent still runs in `session` (it is online, not listening): Resume always stops that exact session first,
     * so it needs the broker to list it as the agent's, as Stop session does; it never opens Launch agent beside it.
     */
    running?: boolean;
    /**
     * Asks the server right before a stop whether what the card is about still holds (a reason when not): then nothing
     * is stopped (#465).
     */
    stillWaiting?: () => Promise<string | null>;
  } = {}) {
  const terminals = useTerminalState();
  const expected: ExpectedSession | null = session && session.createdAt !== null
    ? { name: session.name, host: session.host?.id ?? null, createdAt: session.createdAt } : null;
  const target = expected && !gone(agent) ? stopTarget(agent, agents, terminals, expected) : null;
  const identity = stopIdentity(agent, target, presence);
  const latest = useRef({ agent, agents });
  latest.current = { agent, agents };
  const key = sessionKey(agent, session);
  const [confirm, setConfirm] = useStickyState<{ action: SessionAction; identity: string } | null>(`${key}:confirm`, null);
  const [busy, setBusy] = useStickyState(`${key}:busy`, false);
  const [message, setMessage] = useStickyState<string | null>(`${key}:message`, null);
  // The session, its owner's record or the agent changed while Human was asked: the question no longer stands.
  useEffect(() => {
    if (!confirm || confirm.identity === identity) return;
    setConfirm(null);
    setMessage(SESSION_CHANGED);
  }, [confirm, identity, setConfirm, setMessage]);
  const sessions = terminals.sessions ?? [];
  /** The broker lists a session of this name running on this host, whichever it is. */
  const listedRunning = Boolean(session && sessions.some(entry => entry.name === session.name &&
    (entry.host ?? null) === (session.host?.id ?? null) && entry.alive));
  /** The broker lists exactly this session running: the same host, name and creation time. */
  const listedExact = listsExactly(terminals, session);
  const where = session?.host ? ` on ${session.host.label}` : "";
  const ended = gone(agent) ? SESSION_REASONS.gone(agent) : null;
  /** Why the exact session cannot be shown in a terminal. */
  const terminalBlocker = ended ?? (!session ? SESSION_REASONS.noSession(agent.name) : exactTerminalBlocker(terminals, session));
  /** Listed with only the broker's estimate of its creation time: nothing may act on its exact identity yet (#481). */
  const provisional = Boolean(expected && sessions.some(entry => entry.name === expected.name &&
    (entry.host ?? null) === expected.host && entry.createdAt === expected.createdAt && entry.alive && entry.provisional));
  /** Why the session cannot be acted on (woken, or stopped by anyone), or null when the broker lists it as the agent's. */
  const blocker = terminalBlocker ?? (!target ? provisional ? SESSION_REASONS.starting(`${session!.name}${where}`)
    : SESSION_REASONS.notOwned(agent.name) : null);
  /** Why it cannot be stopped from here: a task-bound worker's session ends with the worker, never alone; else `blocker`. */
  const stopBlocker = ended ?? (isTaskBound(agent) ? SESSION_REASONS.taskBound : blocker);
  /**
   * Why Resume cannot run. It needs the app's broker, and its list of sessions to tell whether the session still runs;
   * a running session must be stopped first (Resume does, after its confirmation, as Stop session would). An agent that
   * still runs (`running`) is resumed only by stopping its session; one online with no session Hivemind knows runs
   * elsewhere: resuming it would start it twice. Otherwise (the session ended) Launch agent opens at once.
   */
  const resumeBlocker = ended ?? brokerReason(terminals)
    ?? (session && terminals.sessions === null ? SESSION_REASONS.unlisted
      : listedExact ? stopBlocker : listedRunning ? SESSION_REASONS.running(agent.name)
        : running ? stopBlocker : !session && agent.online ? SESSION_REASONS.noSession(agent.name) : null);
  /** Resume stops the session first. */
  const resumeStops = listedExact;

  /** The confirmed identity still holds on the broker's latest list; throws otherwise. */
  const recheck = (hub: NonNullable<ReturnType<typeof terminalHub>>, confirmed: string, what: string) => {
    const now = latest.current;
    if (!expected || stopIdentity(now.agent, stopTarget(now.agent, now.agents, hub.state, expected), presence) !== confirmed)
      throw new Error(`the session changed while you were asked; nothing was ${what}`);
  };
  const stop = async (confirmed: string) => {
    const hub = terminalHub();
    if (!hub || !session || !expected) throw new Error("The native terminal broker is unavailable.");
    try { await api.agentRuntimeEvent(agent.id, "stop_requested", session.name); } catch { /* the stop still runs */ }
    // Right before the kill: what the card is about still holds on the server (an answered prompt, #465).
    const reason = stillWaiting ? await stillWaiting() : null;
    if (reason) throw new Error(`${reason}; nothing was stopped`);
    recheck(hub, confirmed, "stopped");
    // Exactly the session confirmed (#481): the broker kills it in one guarded call only while it is still that one.
    await hub.kill(expected);
    try { await api.agentRuntimeEvent(agent.id, "stop_observed", session.name); } catch { /* recorded best effort */ }
  };
  /** Runs the confirmed action. Resolves true when it was done; never while another action on the session runs. */
  const run = async (action: SessionAction) => {
    if (busy) return false;
    const confirmed = confirm?.identity;
    setConfirm(null); setMessage(null);
    if (!confirmed || confirmed !== identity) { setMessage(SESSION_CHANGED); return false; }
    setBusy(true);
    try {
      if (isTaskBound(latest.current.agent)) throw new Error(SESSION_REASONS.taskBound);
      if (action === "resume") {
        const problem = await destinationProblem(session?.host ?? null);
        if (problem) { setMessage(problem); return false; }
      }
      await stop(confirmed);
      if (action === "resume") onResume(agent, expected?.host ?? null);
      else {
        const done = `Session ${session?.name}${where} stopped.`;
        setMessage(done);
        onStopped?.(done);
      }
      return true;
    } catch (failure) {
      setMessage(`Could not stop the session: ${reasonOf(failure)}. Check it in Terminal sessions, then try again.`);
      return false;
    } finally { setBusy(false); }
  };
  /** The session as the broker's latest list has it, still this one and the agent's (the page's own check before a wake). */
  const current = () => {
    const hub = terminalHub(), now = latest.current;
    return hub && expected && stopIdentity(now.agent, stopTarget(now.agent, now.agents, hub.state, expected), presence) === identity
      ? hub : null;
  };
  const ask = (action: SessionAction) => { if (identity && !busy) { setMessage(null); setConfirm({ action, identity }); } };
  /**
   * Runs `task` (a stalled agent's wake) as the session's one action: a confirmation that was open is withdrawn, and
   * Stop and Resume, their confirmation included, wait until it is done.
   */
  const exclusive = async (task: () => Promise<void>) => {
    if (busy) return;
    setConfirm(null); setBusy(true);
    try { await task(); } finally { setBusy(false); }
  };
  /** Resume…: asks first when it stops the session, else opens Launch agent at once. */
  const resume = () => {
    if (resumeStops) ask("resume");
    else onResume(agent, session ? session.host?.id ?? null : undefined);
  };
  return { terminals, session, expected, target, identity, confirm, setConfirm, busy, message, setMessage, listedRunning, listedExact,
    run, ask, exclusive, resume, current, where, blocker, stopBlocker, resumeBlocker, terminalBlocker, unnamed: target?.authority === "unnamed",
    started: target ? new Date(target.session.createdAt).toLocaleString() : "" };
}

export type SessionActions = ReturnType<typeof useSessionActions>;

/**
 * The shared actions on a session, in their order: Open terminal, Resume…, Open agent (unless `onOpenAgent` is absent,
 * as in the agent's own panel), Stop session…, each with the same rule and reason wherever it is shown.
 */
export function sessionActionBar(actions: SessionActions, agent: Agent, { onTerminal, onOpenAgent }: {
  onTerminal: (session: string) => void; onOpenAgent?: (agent: Agent) => void;
}): AgentAction[] {
  const { busy, session } = actions;
  return [
    { id: "terminal", label: AGENT_ACTION_LABELS.terminal, blocked: actions.terminalBlocker, onClick: () => { if (session) onTerminal(session.name); } },
    { id: "resume", label: AGENT_ACTION_LABELS.resume, busy, blocked: actions.resumeBlocker, onClick: actions.resume },
    ...(onOpenAgent ? [{ id: "open", label: AGENT_ACTION_LABELS.open, onClick: () => onOpenAgent(agent) }] : []),
    { id: "stop", label: AGENT_ACTION_LABELS.stop, danger: true, busy, blocked: actions.stopBlocker, onClick: () => actions.ask("stop") },
  ];
}

/**
 * Open terminal's sheet, while the exact session it was opened for (its host, name and creation time, as they were when
 * it opened) is the only live session of its name the broker lists: a session that ended, was replaced under the same
 * name, or got a namesake closes it. The sheet gets that exact session, which its terminal attaches to and no other
 * (`attach.exact`): one made under the name after the page's last list is refused by the broker, not shown in its place,
 * so nothing typed there reaches another session.
 */
export function useTerminalFor(actions: Pick<SessionActions, "terminals" | "expected" | "listedExact">):
  [ExpectedSession | null, (session: string | null) => void] {
  const [open, setOpen] = useState<ExpectedSession | null>(null);
  const { sessions, broker } = actions.terminals;
  const known = broker === "connected" && sessions !== null;
  const live = open ? (sessions ?? []).filter(entry => entry.name === open.name && entry.alive) : [];
  const holds = live.length === 1 && (live[0]!.host ?? null) === open?.host && live[0]!.createdAt === open?.createdAt;
  useEffect(() => { if (open && known && !holds) setOpen(null); }, [open, known, holds]);
  // Only the session the actions name now, exactly: Open terminal is on only while the broker lists it so.
  const show = (name: string | null) => setOpen(name !== null && actions.expected?.name === name && actions.listedExact
    ? actions.expected : null);
  return [open, show];
}

/** The confirmation of Stop session or Resume, the same on a card and in the agent panel. */
export function SessionActionConfirm({ actions, agent, className = "needs-you-confirm" }: { actions: SessionActions; agent: Agent;
  className?: string }) {
  const { confirm, target, busy, session } = actions;
  if (!confirm || !target || !session) return null;
  return <SessionConfirm action={confirm.action} session={session.name} where={actions.where} agent={agent.name} className={className}
    warning={<UnnamedWarning actions={actions} agent={agent} />}
    disabled={busy || confirm.identity !== actions.identity} onCancel={() => actions.setConfirm(null)}
    onConfirm={() => void actions.run(confirm.action)} />;
}

/** A session launched as a new agent: the broker cannot vouch for its owner, so Human is told and decides. */
export function UnnamedWarning({ actions, agent }: { actions: SessionActions; agent: Agent }) {
  if (!actions.unnamed || !actions.session) return null;
  return <p className="needs-you-warn">Hivemind cannot confirm that {actions.session.name}{actions.where} is {agent.name}&apos;s: it
    was launched as a new agent, and {agent.name} reported it when it joined. It started {actions.started}. Go on only if that is
    {" "}{agent.name}&apos;s session.</p>;
}
