import { blockReasonLabel, type AgentWork, type TaskState } from "../src/shared/tasks.ts";
import type { Agent } from "../src/shared/types.ts";
import { terminalSessionName } from "../src/shared/terminal-session.ts";
import type { TerminalSessionInfo } from "./native-bridge.ts";
import type { TerminalState } from "./use-terminal.ts";

type AgentIdentity = Pick<Agent, "name" | "project" | "removedAt" | "terminalSession"> &
  Partial<Pick<Agent, "archivedAt">>;
type Roster = { agents: readonly AgentIdentity[] };
export type AgentSessionState = "unknown" | "absent" | "running" | "ended" | "reconnecting";

/** A task state as the roster and Needs you say it: "working" for accepted, "in review" for a submitted result. */
export const STATE_LABEL: Record<TaskState, string> = {
  sent: "assigned", delivered: "assigned", accepted: "working", blocked: "blocked",
  result_submitted: "in review", changes_requested: "changes requested", rejected: "rejected",
  accepted_complete: "done", cancelled: "cancelled", paused: "paused",
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function agentSessionLabel(agent: Pick<Agent, "terminalSession"> | null | undefined): string | null {
  return terminalSessionName(agent?.terminalSession);
}

/**
 * Whether the broker's record makes `session` `agent`'s: launched for the agent's project and its name, or for no agent
 * yet (a new agent's hm-<project>-new-<n>) in its project and named by the label the agent reported. The label alone
 * never does: any agent can report any session, so a session recorded for another employee stays that employee's.
 */
export function ownsSession(agent: Pick<Agent, "name" | "project" | "terminalSession">,
  session: { name: string; project: string | null; agent: string | null }): boolean {
  if (!agent.project || session.project !== agent.project) return false;
  if (session.agent != null) return session.agent.toLowerCase() === agent.name.toLowerCase();
  return agentSessionLabel(agent) === session.name;
}

/** The live session `agent` runs in by ownsSession, its reported one first; null when none. */
export function ownedLiveSession(agent: Pick<Agent, "name" | "project" | "terminalSession">,
  sessions: readonly TerminalSessionInfo[]): TerminalSessionInfo | null {
  const owned = sessions.filter(session => session.alive && ownsSession(agent, session));
  return owned.find(session => session.name === agentSessionLabel(agent)) ?? owned[0] ?? null;
}

/** Only one unclaimed, live session recorded for this project and name may stand in for a missing join label. */
export function recordedAgentSession(agent: AgentIdentity, roster: Roster,
  sessions: readonly TerminalSessionInfo[]): TerminalSessionInfo | null {
  if (!agent.project || agent.removedAt !== undefined || agent.archivedAt !== undefined) return null;
  const claimed = new Set(roster.agents.map(agentSessionLabel).filter(Boolean));
  const matches = sessions.filter(session => session.alive && session.project === agent.project &&
    session.agent?.toLowerCase() === agent.name.toLowerCase() && !claimed.has(session.name));
  return matches.length === 1 ? matches[0]! : null;
}

/** Native Stop requires a connected broker and one live session owned by the agent's name: that session, else null. */
export function verifiedStopEntry(agent: Agent, agents: readonly Agent[], terminals: TerminalState): TerminalSessionInfo | null {
  if (!terminals.native || terminals.broker !== 'connected' || !terminals.sessions || !agent.project ||
      agent.removedAt !== undefined || agent.archivedAt !== undefined) return null;
  const label = agentSessionLabel(agent);
  const matches = terminals.sessions.filter(session => session.alive && session.project === agent.project &&
    session.agent?.toLowerCase() === agent.name.toLowerCase() && (!label || session.name === label));
  if (matches.length !== 1) return null;
  const session = matches[0]!;
  if (agents.some(other => other.id !== agent.id && other.project === agent.project &&
      other.terminalSession === session.name && other.removedAt === undefined && other.archivedAt === undefined)) return null;
  return session;
}

/** The name of verifiedStopEntry's session. */
export function verifiedStopSession(agent: Agent, agents: readonly Agent[], terminals: TerminalState): string | null {
  return verifiedStopEntry(agent, agents, terminals)?.name ?? null;
}

/**
 * The exact session verifiedStopEntry names: its host (null for this Mac), name and tmux creation time, for a Stop that
 * must end that session and no other that took its name meanwhile. Null while it is provisional: just started on a
 * host, its creation time is only the broker's estimate (#481).
 */
export function verifiedStopTarget(agent: Agent, agents: readonly Agent[], terminals: TerminalState): ExpectedSession | null {
  const entry = verifiedStopEntry(agent, agents, terminals);
  return entry?.provisional ? null : expectedSession(entry);
}

/** The exact session Needs you or the agent panel's Stop names: its host (null for this Mac), name and tmux creation time. */
export type ExpectedSession = { name: string; host: string | null; createdAt: number };

/** `session` as a kill with `expect` names it; null for none. */
export function expectedSession(session: TerminalSessionInfo | null): ExpectedSession | null {
  return session && { name: session.name, host: session.host ?? null, createdAt: session.createdAt };
}

/** Whether `a` and `b` are one session: same host, name and creation time (a later session of the same name is another). */
export function sameSession(a: ExpectedSession | null, b: ExpectedSession | null): boolean {
  return Boolean(a && b && a.name === b.name && a.host === b.host && a.createdAt === b.createdAt);
}

/**
 * What Needs you's Stop may end for `agent`: the broker's live session that is exactly `expected` (same host, name and
 * creation time), and on what authority. `owned` when the broker recorded the agent's name for it (verifiedStopSession);
 * `unnamed` when it was launched for the agent's project without a name (Launch agent's new agent) and the agent
 * reported it on join: the broker cannot vouch for the owner, so Human confirms that exact session. Null otherwise,
 * also when another agent holds the session or the broker cannot be asked.
 */
export function stopTarget(agent: Agent, agents: readonly Agent[], terminals: TerminalState,
  expected: ExpectedSession): { session: TerminalSessionInfo; authority: "owned" | "unnamed" } | null {
  if (!terminals.native || terminals.broker !== "connected" || !terminals.sessions || !agent.project ||
      agent.removedAt !== undefined || agent.archivedAt !== undefined) return null;
  // A session just started on a host has only the broker's estimate of its creation time: it is exactly no one's yet.
  const session = terminals.sessions.find(entry => entry.name === expected.name && (entry.host ?? null) === expected.host &&
    entry.createdAt === expected.createdAt && entry.alive && !entry.provisional);
  if (!session || session.project !== agent.project) return null;
  if (verifiedStopSession(agent, agents, terminals) === session.name && !terminals.sessions.some(entry =>
    entry !== session && entry.name === session.name && entry.alive)) return { session, authority: "owned" };
  if (session.agent !== null || agentSessionLabel(agent) !== session.name) return null;
  if (agents.some(other => other.id !== agent.id && other.terminalSession === session.name && other.removedAt === undefined &&
      other.archivedAt === undefined)) return null;
  return { session, authority: "unnamed" };
}

function statusLine(agent: Agent, work?: AgentWork): string | null {
  if (agent.role === "human") return null;
  if (agent.pending) return "starting…";
  let detail: string | null = null;
  if (work?.task) {
    const { state, needed, objective, blockReason } = work.task;
    const more = work.assigned > 1 ? ` (+${work.assigned - 1} more)` : "";
    const why = state === "blocked" && blockReason ? ` (${blockReasonLabel(blockReason)})` : "";
    detail = `${STATE_LABEL[state]}${why}: ${state === "blocked" && needed ? needed : objective}${more}`;
  } else if (work?.toReview) detail = `reviewing ${plural(work.toReview, "result")}`;
  else if (work?.delegated) detail = `coordinating ${plural(work.delegated, "task")}`;

  const activity = agent.activity;
  if (activity?.state === "stalled" || activity?.state === "superseded")
    return `${activity.state}${activity.hint ? `: ${activity.hint}` : detail ? ` · ${detail}` : ""}`;
  if (activity?.state === "offline") return detail ? `offline · ${detail}` : "offline";
  return detail ?? (activity?.state ?? (agent.online ? "idle" : "offline"));
}

/** One pure projection for the roster, DMs, and terminal sheet. Broker state never defines server activity. */
export function agentRuntime(agent: Agent | null | undefined, snapshot: Roster | null | undefined,
  terminals: TerminalState, work?: AgentWork) {
  const activity = agent?.activity;
  if (!agent || !terminals.native || terminals.broker === "unverified" || agent.removedAt !== undefined ||
      agent.archivedAt !== undefined) {
    return { sessionName: null, session: null, sessionState: "unknown" as AgentSessionState,
      activity, statusLine: agent ? statusLine(agent, work) : null };
  }
  const known = terminals.broker === "connected" && terminals.sessions !== null;
  const sessions = known ? terminals.sessions : terminals.lastKnownSessions ?? null;
  const label = agentSessionLabel(agent);
  const fallback = !label && sessions ? recordedAgentSession(agent, snapshot ?? { agents: [agent] }, sessions) : null;
  const sessionName = label ?? fallback?.name ?? null;
  const session = sessions?.find(item => item.name === sessionName) ?? null;
  const sessionState: AgentSessionState = known
    ? session?.alive ? "running" : session ? "ended" : "absent"
    : sessionName && (sessions !== null || terminals.broker === "unavailable") ? "reconnecting" : "unknown";
  return { sessionName, session: known ? session : null, sessionState, activity, statusLine: statusLine(agent, work) };
}
