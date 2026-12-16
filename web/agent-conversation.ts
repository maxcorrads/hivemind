import { useEffect, useState } from "react";
import { CONVERSATION_HOMES_MAX, type CliConversation, type ConversationHome } from "../src/shared/cli-conversations.ts";
import type { Agent } from "../src/shared/types.ts";
import { agentSessionLabel } from "./agent-runtime.ts";
import { api } from "./api.ts";
import type { TerminalSessionInfo } from "./native-bridge.ts";
import { terminalHub, type TerminalHub, type TerminalState } from "./use-terminal.ts";

// The agent panel's Conversation line (docs/terminal-broker.md#conversation-size): the agent's current CLI conversation
// and the size of its transcript file. Information only. The terminal broker in Hivemind Server.app reads it where
// the conversation lives, this Mac or a remote host, so only the apps show the line: a browser has no broker.

/** What the panel shows for the agent's conversation. */
export type AgentConversation =
  /** Nothing: a browser, or a page that may not use terminals. */
  | { state: "hidden" }
  | { state: "looking" }
  | { state: "found"; conversation: CliConversation }
  /** No conversation was found, or it could not be looked for: `reason` says why when there is one. */
  | { state: "unknown"; reason: string | null };

const HIDDEN: AgentConversation = { state: "hidden" };
const LOOKING: AgentConversation = { state: "looking" };
const UNKNOWN: AgentConversation = { state: "unknown", reason: null };

/** How long the panel waits for the broker's status and sessions, and for the server's host and account catalogs. */
export const CONVERSATION_DEADLINE_MS = 10_000;
export const NO_SESSION_LIST = "Hivemind Server did not list its sessions";
export const NOT_SINCE_SESSION = "nothing written since its session started";

/** A file size for people: bytes below 1 KB, then one decimal of KB, MB or GB (1024 each). */
export function conversationSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

type AgentIdentity = Pick<Agent, "id" | "name" | "project" | "terminalSession" | "removedAt" | "archivedAt">;

/**
 * The session whose conversation is `agent`'s, or null when none can be told. The session the agent reported on join
 * counts only when it was launched for the agent's project, and for this agent or for a new one (a fresh launch
 * records no name), and no other agent holds it: the report is the agent's own word. Else the one live session
 * recorded for the agent's project and name that no other agent holds. A reported session that is no longer listed
 * (its host went offline) counts as `seen` last listed it, `listed` false.
 */
export function conversationSession(agent: AgentIdentity, agents: readonly AgentIdentity[], sessions: readonly TerminalSessionInfo[],
  seen: (name: string) => TerminalSessionInfo | undefined = () => undefined): { session: TerminalSessionInfo; listed: boolean } | null {
  if (!agent.project) return null;
  const name = agent.name.toLowerCase();
  const held = (session: TerminalSessionInfo) => agents.some(other => other.id !== agent.id && other.project === agent.project &&
    agentSessionLabel(other) === session.name && other.removedAt === undefined && other.archivedAt === undefined);
  const owned = (session: TerminalSessionInfo) => session.project === agent.project &&
    (session.agent === null || session.agent.toLowerCase() === name) && !held(session);
  const label = agentSessionLabel(agent);
  const reported = label ? sessions.find(item => item.name === label) : undefined;
  const ownReport = reported && owned(reported) ? reported : null;
  if (ownReport?.alive) return { session: ownReport, listed: true };
  const recorded = sessions.filter(item => item.alive && item.project === agent.project && item.agent?.toLowerCase() === name && !held(item));
  if (recorded.length === 1) return { session: recorded[0]!, listed: true };
  if (ownReport) return { session: ownReport, listed: true };
  const remembered = label && !reported ? seen(label) : undefined;
  return remembered && owned(remembered) ? { session: remembered, listed: false } : null;
}

/**
 * The newest conversation of `agent` among `places`: null is this Mac, a string a remote host's id. A place that
 * cannot be asked is skipped; when none answers, the first failure is thrown.
 */
export async function newestConversation(hub: Pick<TerminalHub, "findConversations">,
  agent: { id: string; name: string; worktree: string | null }, places: readonly (string | null)[],
  homes: readonly ConversationHome[] = []): Promise<CliConversation | null> {
  const answers = await Promise.allSettled(places.map(place => hub.findConversations(place, [agent], { homes })));
  let newest: CliConversation | null = null;
  let failure: unknown = null;
  let answered = false;
  for (const answer of answers) {
    if (answer.status === "rejected") { failure ??= answer.reason; continue; }
    answered = true;
    const found = answer.value[agent.id];
    if (found && (!newest || found.at > newest.at)) newest = found;
  }
  if (!answered && failure) throw failure;
  return newest;
}

/**
 * The account homes of the server's catalog for a scan (docs/accounts.md): each account's shared tree and shadow as
 * stored, `~/` left for the Mac that scans; the defaults (`~/.claude`, `~/.codex`) are read anyway.
 */
export function accountHomes(accounts: readonly { driver: ConversationHome["driver"]; homePath: string; shadowPath: string }[]): ConversationHome[] {
  const homes = new Map<string, ConversationHome>();
  for (const account of accounts) {
    for (const path of [account.homePath, account.shadowPath]) {
      if (path) homes.set(`${account.driver} ${path}`, { driver: account.driver, path });
    }
  }
  return [...homes.values()].slice(0, CONVERSATION_HOMES_MAX);
}

/** `promise`, or a rejection once `ms` passed: a catalog that does not come is one that cannot be read. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no answer")), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, (failure: unknown) => { clearTimeout(timer); reject(failure); });
  });
}

/**
 * The conversation of `agent` for its panel, looked for when the panel opens and again when the agent's session
 * changes: another session, the same name created anew, a session that ends, a host that goes or comes back, a join,
 * a reconnect of Hivemind Server. Never on a timer.
 *
 * With a session (conversationSession) it is looked for where that session runs, and must have been written since the
 * session started: an older one is not that session's, and the line says unknown. A session whose host went offline
 * is still asked there, and the broker answers that the host is offline. An agent with no session is looked for on
 * this Mac and on every online host, and its newest conversation wins, as Find last conversations does. Each scan reads
 * the catalog's account homes too. Pass null for `agent` to show nothing (a removed or archived agent).
 */
export function useAgentConversation(agent: (AgentIdentity & Pick<Agent, "online">) | null, agents: readonly AgentIdentity[],
  worktree: string | null, terminals: TerminalState): AgentConversation {
  const [result, setResult] = useState<{ key: string; value: AgentConversation } | null>(null);
  const [late, setLate] = useState(false);
  const shown = agent !== null && terminals.native && terminals.broker !== "unverified";
  // Until the broker's status and its sessions are known, where the session runs is not: each wait bounded, as a
  // listing that fails answers nothing (docs/terminal-broker.md#conversation-size).
  const waiting = !shown ? null : terminals.broker === null ? "status"
    : terminals.broker === "connected" && terminals.sessions === null ? "sessions" : null;
  const connected = terminals.broker === "connected" && terminals.sessions !== null;
  const hub = terminalHub();
  const anchor = shown && connected ? conversationSession(agent!, agents, terminals.sessions!, name => hub?.seenSession(name)) : null;
  const id = agent?.id ?? null, name = agent?.name ?? null;
  const host = anchor ? anchor.session.host ?? null : null;
  const since = anchor ? anchor.session.createdAt : null;
  const key = shown && connected && agent ? JSON.stringify([agent.id, agent.name, worktree, agent.online, agentSessionLabel(agent),
    anchor && [anchor.session.name, host, since, anchor.session.alive, anchor.listed]]) : null;

  useEffect(() => {
    setLate(false);
    if (!waiting) return;
    const timer = setTimeout(() => setLate(true), CONVERSATION_DEADLINE_MS);
    return () => clearTimeout(timer);
  }, [waiting]);

  useEffect(() => {
    const hub = terminalHub();
    if (key === null || id === null || name === null || !hub) return;
    let active = true;
    const places = since === null
      // Every online host too; a catalog that cannot be read leaves this Mac.
      ? within(api.hosts(), CONVERSATION_DEADLINE_MS).then(view => [null, ...view.hosts.filter(item => item.online).map(item => item.id)],
        () => [null])
      : Promise.resolve([host]);
    // A catalog that cannot be read leaves the default homes.
    const homes = within(api.accounts(), CONVERSATION_DEADLINE_MS).then(view => accountHomes(view.accounts), () => []);
    Promise.all([places, homes]).then(([list, read]) => newestConversation(hub, { id, name, worktree }, list, read)).then(
      conversation => {
        if (!active) return;
        const value: AgentConversation = !conversation ? UNKNOWN
          : since !== null && conversation.at < since ? { state: "unknown", reason: NOT_SINCE_SESSION }
          : { state: "found", conversation };
        setResult({ key, value });
      },
      (failure: unknown) => {
        if (active) setResult({ key, value: { state: "unknown", reason: String((failure as Error)?.message || failure) } });
      });
    // A lookup no longer current leaves nothing behind: a reconnect looks again, and shows looking meanwhile.
    return () => { active = false; setResult(null); };
  }, [key, id, name, worktree, host, since]);
  if (!shown) return HIDDEN;
  if (waiting) return late ? { state: "unknown", reason: NO_SESSION_LIST } : LOOKING;
  // A missing broker connection means unknown, as for the session.
  if (!connected) return UNKNOWN;
  return result !== null && result.key === key ? result.value : LOOKING;
}
