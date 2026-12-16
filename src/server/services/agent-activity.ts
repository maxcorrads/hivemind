import {
  ACTIVITY_ACTION_GRACE_MS,
  ACTIVITY_STALL_HINT,
  ACTIVITY_STALL_MS,
  ACTIVITY_SUPERSEDED_HINT,
  ACTIVITY_UNCLAIMED_HINT,
  ACTIVITY_WAIT_GRACE_MS,
  type AgentActivity,
} from "../../shared/agent-activity.ts";
import type { PromptSource } from "../../shared/needs-you.ts";
import { PRESENCE_IDLE_MS, type Agent } from "../../shared/types.ts";
import type { AgentLifecycleLog } from './agent-lifecycle-log.ts';

export type WaitEndReason = "mail" | "idle" | "aborted" | "superseded" | "shutdown" | "error";

export type AgentActivityDeps = {
  readonly identity: { getAgent(id: string): Agent; listAgents(): Agent[] };
  readonly delivery: { queuedCount(agentId: string): number };
  readonly launcherQueue?: { launchPresence(agentId: string): { state: string; since: number } | null };
  readonly bus: { emit(type: "agent", agent: Agent): void };
  readonly lifecycleLog?: Pick<AgentLifecycleLog, 'record'>;
};

/** A prompt the agent's CLI showed: its words, when Hivemind first learned of it, and when it last heard of it. */
type PromptSeen = { text: string; since: number; at: number };

type Observation = {
  /** When this server started observing the agent: its quiet time counts from here after a restart. */
  createdAt: number;
  /** A prompt Claude Code's hook reported through the agent's MCP process, since the agent last did anything. */
  hookPrompt: PromptSeen | null;
  /** A prompt the broker read on the agent's pane, since the agent last did anything. */
  screenPrompt: PromptSeen | null;
  /** When the broker last read the agent's pane for a prompt. */
  checkedAt: number | null;
  nextWaitToken: number;
  activeWaitToken: number | null;
  superseded: boolean;
  lastIdleWaitAt: number | null;
  lastWorkAt: number | null;
  lastProgressAt: number | null;
  queueSince: number | null;
  queued: number;
  current: AgentActivity | null;
  lastLoggedState: AgentActivity['state'] | null;
};

/**
 * Ephemeral evidence of an agent's MCP loop. The durable agent heartbeat is only
 * a liveness bound: it never proves the agent is waiting or working. A server
 * restart intentionally forgets wait/action evidence and projects conservatively
 * until the current client acts again. No timer or database write lives here.
 */
export class AgentActivityService {
  private readonly observations = new Map<string, Observation>();

  constructor(private readonly deps: AgentActivityDeps) {}

  private observation(id: string, at = Date.now()): Observation {
    let value = this.observations.get(id);
    if (!value) {
      value = { createdAt: at, hookPrompt: null, screenPrompt: null, checkedAt: null,
        nextWaitToken: 0, activeWaitToken: null, superseded: false,
        lastIdleWaitAt: null, lastWorkAt: null, lastProgressAt: null,
        queueSince: null, queued: 0, current: null, lastLoggedState: null };
      this.observations.set(id, value);
    }
    return value;
  }

  /** A validated, admitted wait. The token fences late cleanup from an older overlapping wait. */
  waitStarted(id: string, _sessionId: string, at = Date.now()): number {
    const entry = this.observation(id, at);
    const token = ++entry.nextWaitToken;
    entry.activeWaitToken = token;
    entry.superseded = false;
    entry.lastProgressAt = at;
    forgetPrompt(entry);
    this.refresh(id, at);
    return token;
  }

  waitEnded(id: string, token: number, reason: WaitEndReason, at = Date.now()): void {
    const entry = this.observations.get(id);
    if (!entry || entry.activeWaitToken !== token) return;
    entry.activeWaitToken = null;
    if (reason === "superseded") entry.superseded = true;
    if (reason === "mail" || reason === "idle") {
      entry.lastProgressAt = at;
      forgetPrompt(entry);
      if (reason === "mail") { entry.lastWorkAt = at; entry.lastIdleWaitAt = null; }
      else entry.lastIdleWaitAt = at;
    }
    this.refresh(id, at);
  }

  /** Only an actual inbox-session replacement marks superseded; replacing one HTTP wait does not. */
  sessionSuperseded(id: string, at = Date.now()): void {
    const entry = this.observation(id, at);
    entry.superseded = true;
    forgetPrompt(entry);
    this.refresh(id, at);
  }

  /** A successful authenticated agent operation, excluding heartbeat and wait transport. */
  action(id: string, at = Date.now()): void {
    const entry = this.observation(id, at);
    entry.lastWorkAt = at;
    entry.lastProgressAt = at;
    entry.superseded = false;
    forgetPrompt(entry);
    this.refresh(id, at);
  }

  /**
   * Claude Code's Notification hook saw a permission prompt in the agent's session, and its MCP process said so
   * (docs/needs-you.md#waiting-at-its-terminal). It stands until the agent next does anything Hivemind sees, or the
   * broker reads its pane after this and finds no prompt. Another prompt meanwhile keeps the first one's `since`.
   */
  promptReported(id: string, text: string, at = Date.now()): void {
    const entry = this.observation(id, at);
    entry.hookPrompt = { text, since: entry.hookPrompt?.since ?? at, at };
  }

  /**
   * What the broker read on the agent's pane at `at` (docs/needs-you.md#waiting-at-its-terminal): a prompt with its
   * words, or `clear` (no prompt: the CLI waits at its composer, runs a turn, or exited), which also ends a prompt the
   * hook reported before that read; `unknown` proves nothing either way, so only the screen's own prompt goes. A read
   * from before the agent's last progress is out of date and kept only as the time of the check.
   */
  screenChecked(id: string, state: "prompt" | "clear" | "unknown", text: string | undefined, at: number): void {
    const entry = this.observation(id, at);
    entry.checkedAt = Math.max(entry.checkedAt ?? at, at);
    if (entry.lastProgressAt !== null && at <= entry.lastProgressAt) return;
    if (state === "prompt" && text) entry.screenPrompt = { text, since: entry.screenPrompt?.since ?? at, at };
    else entry.screenPrompt = null;
    if (state === "clear" && entry.hookPrompt && entry.hookPrompt.at <= at) entry.hookPrompt = null;
  }

  /**
   * Whether `agent` looks busy, as Needs you's prompt check asks (docs/needs-you.md#waiting-at-its-terminal): a brain or
   * worker online (its MCP process heard from), not reserved, its inbox session current, with no wait in flight. Gives
   * since when this server has seen nothing from it (its last request, or when it started observing it), and when its
   * pane was last read, and since when a prompt the hook reported stands. Null otherwise.
   */
  quiet(agent: Agent, at = Date.now()): { quietSince: number; checkedAt: number | null; hookPromptSince: number | null } | null {
    if (!this.looksBusy(agent, at)) return null;
    const entry = this.observation(agent.id, at);
    return { quietSince: entry.lastProgressAt ?? entry.createdAt, checkedAt: entry.checkedAt,
      hookPromptSince: entry.hookPrompt?.since ?? null };
  }

  /**
   * The prompt `agent` waits at, while it looks busy: its words (the screen's when the broker read them, else the
   * hook's), where they come from, since when, the mail queued meanwhile, and since when the agent has been quiet.
   * Null when no prompt is known since its last progress.
   */
  prompt(agent: Agent, at = Date.now()): { text: string; source: PromptSource; since: number; queued: number; quietSince: number } | null {
    const entry = this.observations.get(agent.id);
    if (!entry || (!entry.hookPrompt && !entry.screenPrompt) || !this.looksBusy(agent, at)) return null;
    const shown = entry.screenPrompt ?? entry.hookPrompt!;
    const since = Math.min(entry.hookPrompt?.since ?? Infinity, entry.screenPrompt?.since ?? Infinity);
    return { text: shown.text, source: entry.screenPrompt ? "screen" : "hook", since, queued: entry.queued,
      quietSince: entry.lastProgressAt ?? entry.createdAt };
  }

  private looksBusy(agent: Agent, at: number): boolean {
    if ((agent.role !== "brain" && agent.role !== "worker") || agent.pending || agent.removedAt !== undefined ||
      agent.archivedAt !== undefined || !agent.online || at - agent.lastSeenAt >= PRESENCE_IDLE_MS) return false;
    const entry = this.observations.get(agent.id);
    return !entry || (!entry.superseded && entry.activeWaitToken === null);
  }

  /**
   * Called with the already-computed inbox estimate after a committed queue change. An estimate that did not reach the
   * end of the inbox (`exact` false: it read one window) is a lower bound: it never lowers the count the projection
   * holds, so mail behind others' chatter does not vanish until the sweep counts past that window again.
   */
  queueChanged(id: string, queued: number, at = Date.now(), exact = true): void {
    const held = this.observations.get(id)?.queued ?? 0;
    this.refresh(id, at, exact ? queued : Math.max(queued, held));
  }

  private classify(agent: Agent, entry: Observation, at: number): Pick<AgentActivity, "state" | "hint"> {
    if (agent.role !== "brain" && agent.role !== "worker") return { state: "offline" };
    if (agent.removedAt !== undefined || agent.archivedAt !== undefined) return { state: "offline" };
    if (agent.pending) {
      const launch = this.deps.launcherQueue?.launchPresence(agent.id);
      return launch?.state === "launched" && at - launch.since >= ACTIVITY_STALL_MS
        ? { state: "stalled", hint: ACTIVITY_UNCLAIMED_HINT } : { state: "offline" };
    }
    if (!agent.online || at - agent.lastSeenAt >= PRESENCE_IDLE_MS) return { state: "offline" };
    if (entry.superseded) return { state: "superseded", hint: ACTIVITY_SUPERSEDED_HINT };
    if (entry.activeWaitToken !== null) return { state: "ready" };
    const lastProgress = Math.max(entry.lastProgressAt ?? -Infinity, entry.queueSince ?? -Infinity);
    if (entry.queued > 0 && at - lastProgress >= ACTIVITY_STALL_MS) return { state: "stalled", hint: ACTIVITY_STALL_HINT };
    if (entry.lastIdleWaitAt !== null && at - entry.lastIdleWaitAt <= ACTIVITY_WAIT_GRACE_MS &&
      (entry.lastWorkAt === null || entry.lastIdleWaitAt >= entry.lastWorkAt)) return { state: "ready" };
    if (entry.lastWorkAt !== null && at - entry.lastWorkAt <= ACTIVITY_ACTION_GRACE_MS) return { state: "working" };
    return { state: "offline" };
  }

  /**
   * Whether `agent` is not listening (Needs you, docs/needs-you.md): online, its mail queued and no wait in flight, so
   * its activity is `stalled` with the queued-mail hint (a launched worker that never joined is not this). Gives since
   * when this server has seen it so, the queued count, and `quietSince`: the last time this server saw it do anything,
   * or its mail start waiting, whichever came later (a session made after that never answered for it). Null otherwise.
   * It reads the projection as of `at` without moving it, so the next refresh still publishes the change.
   */
  stall(agent: Agent, at = Date.now()): { since: number; queued: number; quietSince: number } | null {
    const entry = this.observations.get(agent.id);
    if (!entry || agent.pending || entry.queued <= 0) return null;
    const next = this.classify(agent, entry, at);
    if (next.state !== "stalled" || next.hint !== ACTIVITY_STALL_HINT) return null;
    const current = entry.current;
    return { since: current?.state === next.state && current.hint === next.hint ? current.since : at, queued: entry.queued,
      quietSince: Math.max(entry.lastProgressAt ?? -Infinity, entry.queueSince ?? -Infinity) };
  }

  /** Current projection. `queued` may come from a snapshot to avoid rescanning the inbox. */
  forAgent(agent: Agent, queued = this.observation(agent.id).queued, at = Date.now()): AgentActivity {
    const entry = this.observation(agent.id, at);
    const count = Number.isFinite(queued) ? Math.max(0, queued) : 0;
    if (count > 0 && entry.queued === 0) entry.queueSince = at;
    if (count === 0) entry.queueSince = null;
    entry.queued = count;
    const next = this.classify(agent, entry, at);
    if (entry.current?.state !== next.state || entry.current?.hint !== next.hint) {
      entry.current = { ...next, since: at };
    }
    return entry.current!;
  }

  private refresh(id: string, at: number, queued?: number): void {
    const agent = this.deps.identity.getAgent(id);
    if (agent.role !== "brain" && agent.role !== "worker") return;
    const entry = this.observation(id, at);
    const before = entry.current;
    const after = this.forAgent(agent, queued ?? entry.queued, at);
    if (entry.lastLoggedState !== null && entry.lastLoggedState !== after.state) {
      const kind = after.state;
      if (kind === 'offline' || kind === 'stalled' || kind === 'superseded') {
        const summary = kind === 'offline' ? 'Agent activity became offline' :
          kind === 'stalled' ? 'Agent activity stalled' : 'Inbox session superseded';
        this.deps.lifecycleLog?.record({ agentId: agent.id, projectId: agent.projectId,
          actorId: null, kind, summary, at, source: 'server' });
      }
    }
    entry.lastLoggedState = after.state;
    if (before?.state !== after.state || before?.hint !== after.hint) this.deps.bus.emit("agent", agent);
  }

  /** Invoked by the server's existing maintenance sweep; no timer is retained in fixtures. */
  sweep(at = Date.now()): void {
    const agents = this.deps.identity.listAgents();
    const active = new Set(agents.map(agent => agent.id));
    for (const agent of agents) {
      const queued = agent.role === "brain" || agent.role === "worker" ? this.deps.delivery.queuedCount(agent.id) : 0;
      this.refresh(agent.id, at, queued);
    }
    for (const id of this.observations.keys()) if (!active.has(id)) this.observations.delete(id);
  }
}

/** The agent did something Hivemind saw (or listens again): whatever prompt held it is behind it. */
function forgetPrompt(entry: Observation): void {
  entry.hookPrompt = null;
  entry.screenPrompt = null;
}
