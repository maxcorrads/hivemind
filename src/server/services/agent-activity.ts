import {
  ACTIVITY_ACTION_GRACE_MS,
  ACTIVITY_ACTIVE_PUBLISH_MS,
  ACTIVITY_STALL_HINT,
  ACTIVITY_STALL_MS,
  ACTIVITY_SUPERSEDED_HINT,
  ACTIVITY_TURN_END_STALL_MS,
  ACTIVITY_UNCLAIMED_HINT,
  ACTIVITY_WAIT_GRACE_MS,
  type AgentActivity,
} from "../../shared/agent-activity.ts";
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

type Observation = {
  nextWaitToken: number;
  activeWaitToken: number | null;
  superseded: boolean;
  lastIdleWaitAt: number | null;
  lastWorkAt: number | null;
  lastProgressAt: number | null;
  /** When its CLI last reported a finished turn (`/api/agent/turn-ended`); evidence only while nothing came after it. */
  turnEndedAt: number | null;
  queueSince: number | null;
  queued: number;
  current: AgentActivity | null;
  /**
   * When a read of the queued-mail stall (`stall`) first saw it, before the projection recorded it. The projection takes
   * that start when it does, so every read and sweep names the stall the same; anything else clears it.
   */
  stallSeenAt: number | null;
  lastLoggedState: AgentActivity['state'] | null;
  /** The last action the UI was told of (`lastActiveAt` in the last `agent` event), and when that event went out. */
  publishedWorkAt: number | null;
  publishedAt: number | null;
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

  private observation(id: string): Observation {
    let value = this.observations.get(id);
    if (!value) {
      value = { nextWaitToken: 0, activeWaitToken: null, superseded: false,
        lastIdleWaitAt: null, lastWorkAt: null, lastProgressAt: null, turnEndedAt: null,
        queueSince: null, queued: 0, current: null, stallSeenAt: null, lastLoggedState: null, publishedWorkAt: null, publishedAt: null };
      this.observations.set(id, value);
    }
    return value;
  }

  /** A validated, admitted wait. The token fences late cleanup from an older overlapping wait. */
  waitStarted(id: string, _sessionId: string, at = Date.now()): number {
    const entry = this.observation(id);
    const token = ++entry.nextWaitToken;
    entry.activeWaitToken = token;
    entry.superseded = false;
    entry.lastProgressAt = at;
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
      if (reason === "mail") { entry.lastWorkAt = at; entry.lastIdleWaitAt = null; }
      else entry.lastIdleWaitAt = at;
    }
    this.refresh(id, at, undefined, reason === "mail" && this.activeNews(entry, at));
  }

  /** Only an actual inbox-session replacement marks superseded; replacing one HTTP wait does not. */
  sessionSuperseded(id: string, at = Date.now()): void {
    const entry = this.observation(id);
    entry.superseded = true;
    this.refresh(id, at);
  }

  /** A successful authenticated agent operation, excluding heartbeat and wait transport. */
  action(id: string, at = Date.now()): void {
    const entry = this.observation(id);
    entry.lastWorkAt = at;
    entry.lastProgressAt = at;
    entry.superseded = false;
    this.refresh(id, at, undefined, this.activeNews(entry, at));
  }

  /**
   * Whether the last action is news to the UI now: one it was not told of, the first seen or the first a publish period
   * after the last `agent` event. Measured from that event, not from the previous action, so an agent that acts every
   * few seconds is still published once a period, and the sweep publishes the last action of a burst.
   */
  private activeNews(entry: Observation, at: number): boolean {
    if (entry.lastWorkAt === null || entry.lastWorkAt === entry.publishedWorkAt) return false;
    return entry.publishedWorkAt === null || entry.publishedAt === null || at - entry.publishedAt >= ACTIVITY_ACTIVE_PUBLISH_MS;
  }

  /**
   * A successful join. The agent is at work, so it is progress (not an action: it is not shown working), and a turn its
   * CLI reported ending before is no evidence any more. A join that gave another session key (`replaced`: a resume by
   * name, a claim) starts the session's evidence afresh: the old session's superseded or idle wait is not the new
   * one's, and the old wait's late end is fenced out (its token is no longer the active one).
   */
  joined(id: string, replaced: boolean, at = Date.now()): void {
    const entry = this.observation(id);
    entry.turnEndedAt = null;
    entry.lastProgressAt = at;
    if (replaced) { entry.superseded = false; entry.activeWaitToken = null; entry.lastIdleWaitAt = null; }
    this.refresh(id, at);
  }

  /**
   * The agent's CLI finished a turn (docs/agent-connection.md#keeping-agents-listening): Codex's `notify`, or Claude
   * Code's Stop hook letting the turn end with no wait in flight. Not an action: until the agent waits or acts again,
   * queued mail makes it stalled after ACTIVITY_TURN_END_STALL_MS instead of ACTIVITY_STALL_MS.
   */
  turnEnded(id: string, at = Date.now()): void {
    this.observation(id).turnEndedAt = at;
    this.refresh(id, at);
  }

  /**
   * Whether the agent's last activity this server saw was a finished turn (nothing since, no wait and no action), and
   * its mail has waited ACTIVITY_TURN_END_STALL_MS since that turn or since the mail came, whichever is later.
   */
  private quietTurn(entry: Observation, at: number): boolean {
    if (entry.turnEndedAt === null || entry.turnEndedAt < (entry.lastProgressAt ?? -Infinity)) return false;
    return at - Math.max(entry.lastProgressAt ?? -Infinity, entry.queueSince ?? -Infinity, entry.turnEndedAt) >= ACTIVITY_TURN_END_STALL_MS;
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
    // Today's detection stays the fallback; a finished turn with nothing since only makes it sooner.
    if (entry.queued > 0 && (at - lastProgress >= ACTIVITY_STALL_MS || this.quietTurn(entry, at))) return { state: "stalled", hint: ACTIVITY_STALL_HINT };
    if (entry.lastIdleWaitAt !== null && at - entry.lastIdleWaitAt <= ACTIVITY_WAIT_GRACE_MS &&
      (entry.lastWorkAt === null || entry.lastIdleWaitAt >= entry.lastWorkAt)) return { state: "ready" };
    if (entry.lastWorkAt !== null && at - entry.lastWorkAt <= ACTIVITY_ACTION_GRACE_MS) return { state: "working" };
    return { state: "offline" };
  }

  /**
   * Whether `agent` is not listening (Needs you, docs/needs-you.md): online, its mail queued and no wait in flight, so
   * its activity is `stalled` with the queued-mail hint (a launched worker that never joined is not this). Gives since
   * when this server has seen it so, the queued count, and `quietSince`: the last time this server saw it do anything,
   * or its mail start waiting, whichever came later (a session made after that never answered for it). `turnEnded`:
   * its last activity was a finished turn, a minute ago or more after its mail, so it is not working and Needs you lists
   * it without its threshold. Null otherwise. It reads the projection as of `at` without moving it, so the next refresh
   * still publishes the change; the first read of a stall fixes its start, which that refresh then takes.
   */
  stall(agent: Agent, at = Date.now()): { since: number; queued: number; quietSince: number; turnEnded: boolean } | null {
    const entry = this.observations.get(agent.id);
    if (!entry) return null;
    const next = agent.pending || entry.queued <= 0 ? null : this.classify(agent, entry, at);
    if (next?.state !== "stalled" || next.hint !== ACTIVITY_STALL_HINT) { entry.stallSeenAt = null; return null; }
    const current = entry.current;
    const since = current?.state === next.state && current.hint === next.hint ? current.since : (entry.stallSeenAt ??= at);
    return { since, queued: entry.queued, quietSince: Math.max(entry.lastProgressAt ?? -Infinity, entry.queueSince ?? -Infinity),
      turnEnded: this.quietTurn(entry, at) };
  }

  /** Current projection. `queued` may come from a snapshot to avoid rescanning the inbox. */
  forAgent(agent: Agent, queued = this.observation(agent.id).queued, at = Date.now()): AgentActivity {
    const entry = this.observation(agent.id);
    const count = Number.isFinite(queued) ? Math.max(0, queued) : 0;
    if (count > 0 && entry.queued === 0) entry.queueSince = at;
    if (count === 0) entry.queueSince = null;
    entry.queued = count;
    const next = this.classify(agent, entry, at);
    if (entry.current?.state !== next.state || entry.current?.hint !== next.hint) {
      // A stall a read already saw (`stall`) starts when that read saw it.
      const seen = next.state === "stalled" && next.hint === ACTIVITY_STALL_HINT ? entry.stallSeenAt : null;
      entry.current = { ...next, since: seen !== null && seen <= at ? seen : at };
    }
    entry.stallSeenAt = null;
    return entry.lastWorkAt === null ? entry.current! : { ...entry.current!, lastActiveAt: entry.lastWorkAt };
  }

  /** Recomputes the projection; publishes the agent when its state changed, or with `announce` (a new last action). */
  private refresh(id: string, at: number, queued?: number, announce = false): void {
    const agent = this.deps.identity.getAgent(id);
    if (agent.role !== "brain" && agent.role !== "worker") return;
    const entry = this.observation(id);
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
    if (announce || before?.state !== after.state || before?.hint !== after.hint) {
      entry.publishedWorkAt = entry.lastWorkAt;
      entry.publishedAt = at;
      this.deps.bus.emit("agent", agent);
    }
  }

  /** Invoked by the server's existing maintenance sweep; no timer is retained in fixtures. */
  sweep(at = Date.now()): void {
    const agents = this.deps.identity.listAgents();
    const active = new Set(agents.map(agent => agent.id));
    for (const agent of agents) {
      const queued = agent.role === "brain" || agent.role === "worker" ? this.deps.delivery.queuedCount(agent.id) : 0;
      const entry = this.observations.get(agent.id);
      // The last action of a burst the period held back goes out now.
      this.refresh(agent.id, at, queued, entry ? this.activeNews(entry, at) : false);
    }
    for (const id of this.observations.keys()) if (!active.has(id)) this.observations.delete(id);
  }
}
