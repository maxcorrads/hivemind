import { MCP_HEARTBEAT_MS, MCP_WAIT_POLL_MS, PRESENCE_IDLE_MS } from "./types.ts";

/** Presence describes observed agent work, independently of a tmux session label. */
export type AgentActivity = {
  state: "ready" | "working" | "stalled" | "offline" | "superseded";
  /** Unix milliseconds when this server first observed the current state. */
  since: number;
  /** A short factual explanation for states requiring attention. */
  hint?: string;
  /**
   * Unix milliseconds of the agent's last observed action on this server: a successful agent operation other than a
   * heartbeat or a wait, or a wait that returned mail. Absent until this server has seen one (a restart forgets it).
   */
  lastActiveAt?: number;
};

/** An agent's last action is published at most this often (an `agent` event), so the UI's "active 4m ago" stays current. */
export const ACTIVITY_ACTIVE_PUBLISH_MS = 60_000;

/** Allow normal gaps between the MCP client's 20-second HTTP wait polls. */
export const ACTIVITY_WAIT_GRACE_MS = 2 * MCP_WAIT_POLL_MS + 5_000;
/** Two missed heartbeat periods with queued mail and no wait/action is a delivery stall. */
export const ACTIVITY_STALL_MS = 2 * MCP_HEARTBEAT_MS;
/**
 * The stall threshold of an agent whose last activity was a finished turn (Codex's `notify`, or Claude Code's Stop hook
 * letting the turn end): it is not working, so its mail need not wait the full ACTIVITY_STALL_MS (docs/needs-you.md).
 */
export const ACTIVITY_TURN_END_STALL_MS = 60_000;
/**
 * The broker's reads of an agent's CLI waiting at its composer make one run only while each comes within this of the
 * last (it reads a quiet agent's pane every 2 minutes, later when many are due): past it, what the screen showed in
 * between was not seen, and the run starts again (docs/needs-you.md#screen-patterns).
 */
export const ACTIVITY_SCREEN_IDLE_GAP_MS = 5 * 60_000;
/** A past action cannot certify continued work forever when no wait is observed. */
export const ACTIVITY_ACTION_GRACE_MS = PRESENCE_IDLE_MS;

export const ACTIVITY_STALL_HINT = "Mail is queued, but no wait or agent action has been observed recently.";
export const ACTIVITY_UNCLAIMED_HINT = "The launched worker has not joined its reserved identity.";
export const ACTIVITY_SUPERSEDED_HINT = "An older inbox session was superseded; awaiting activity from the current session.";
