import { useEffect, useState } from "react";
import type { CliConversation } from "../src/shared/cli-conversations.ts";
import type { Agent } from "../src/shared/types.ts";
import { api } from "./api.ts";
import { terminalHub, type TerminalHub, type TerminalState } from "./use-terminal.ts";

// The agent panel's Conversation line (docs/terminal-broker.md#conversation-size): the agent's last CLI conversation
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

/** A file size for people: bytes below 1 KB, then one decimal of KB, MB or GB (1024 each). */
export function conversationSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/**
 * The newest conversation of `agent` among `places`: null is this Mac, a string a remote host's id. A place that
 * cannot be asked is skipped; when none answers, the first failure is thrown.
 */
export async function newestConversation(hub: Pick<TerminalHub, "findConversations">,
  agent: { id: string; name: string; worktree: string | null }, places: readonly (string | null)[]): Promise<CliConversation | null> {
  const answers = await Promise.allSettled(places.map(place => hub.findConversations(place, [agent])));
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
 * The conversation of `agent` for its panel, looked for once when the panel opens and again when its session moves.
 * `session` is the agent's session name, if it has one: its conversation is on that session's host, or on this Mac.
 * An agent with no session is looked for on this Mac and on every online host, and its newest conversation wins, as
 * Find last conversations does. Pass null for `agent` to show nothing (a removed or archived agent).
 */
export function useAgentConversation(agent: Pick<Agent, "id" | "name"> | null, worktree: string | null,
  terminals: TerminalState, session: string | null): AgentConversation {
  const [result, setResult] = useState<{ key: string; value: AgentConversation } | null>(null);
  const shown = agent !== null && terminals.native && terminals.broker !== "unverified";
  // Until the broker's status and its sessions are known, where the session runs is not.
  const settled = terminals.broker !== null && (terminals.broker !== "connected" || terminals.sessions !== null);
  const connected = terminals.broker === "connected" && terminals.sessions !== null;
  const listed = connected && session ? terminals.sessions!.find(item => item.name === session) : undefined;
  const place = listed ? listed.host ?? "mac" : "anywhere";
  const id = agent?.id ?? null, name = agent?.name ?? null;
  const key = shown && connected && id !== null ? [id, name, worktree ?? "", place].join("\n") : null;
  useEffect(() => {
    const hub = terminalHub();
    if (key === null || id === null || name === null || !hub) return;
    let active = true;
    const places = place === "anywhere"
      // Every online host too; a catalog that cannot be read leaves this Mac.
      ? api.hosts().then(view => [null, ...view.hosts.filter(host => host.online).map(host => host.id)], () => [null])
      : Promise.resolve([place === "mac" ? null : place]);
    places.then(list => newestConversation(hub, { id, name, worktree }, list)).then(
      conversation => { if (active) setResult({ key, value: conversation ? { state: "found", conversation } : UNKNOWN }); },
      (failure: unknown) => {
        if (active) setResult({ key, value: { state: "unknown", reason: String((failure as Error)?.message || failure) } });
      });
    return () => { active = false; };
  }, [key, id, name, worktree, place]);
  if (!shown) return HIDDEN;
  if (!settled) return LOOKING;
  // A missing broker connection means unknown, as for the session.
  if (!connected) return UNKNOWN;
  return result !== null && result.key === key ? result.value : LOOKING;
}
