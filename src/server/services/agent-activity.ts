import {
  ACTIVITY_ACTION_GRACE_MS,
  ACTIVITY_ACTIVE_PUBLISH_MS,
  ACTIVITY_SCREEN_IDLE_GAP_MS,
  ACTIVITY_STALL_HINT,
  ACTIVITY_STALL_MS,
  ACTIVITY_SUPERSEDED_HINT,
  ACTIVITY_TURN_END_STALL_MS,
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
  readonly delivery: { queuedCountsOf(agents: readonly Agent[]): Map<string, number> };
  readonly launcherQueue?: { launchPresence(agentId: string): { state: string; since: number } | null };
  /** `published`: how many events the bus has delivered so far, its own and the agent events this service publishes. */
  readonly bus: { emit(type: "agent", agent: Agent): void; readonly published: number };
  readonly lifecycleLog?: Pick<AgentLifecycleLog, 'record'>;
};

/** A prompt the agent's CLI showed: its words, and when Hivemind last heard of them. */
type PromptSeen = { text: string; at: number };

type Observation = {
  /** When this server started observing the agent: its quiet time counts from here after a restart. */
  createdAt: number;
  /**
   * Since when the agent has waited at a prompt, uninterrupted: when the first word of one came after its last progress,
   * whichever source it came from. It stays while either source still holds one, so the wait keeps its item.
   */
  promptSince: number | null;
  /** A prompt Claude Code's hook reported through the agent's MCP process, since the agent last did anything. */
  hookPrompt: PromptSeen | null;
  /** A prompt the broker read on the agent's pane, since the agent last did anything, with that session's identity. */
  screenPrompt: (PromptSeen & { session: string }) | null;
  /** When the broker last read the agent's pane for a prompt. */
  checkedAt: number | null;
  /** When the newest read that counted was made: an older one that arrives later says nothing new. */
  screenReadAt: number | null;
  nextWaitToken: number;
  activeWaitToken: number | null;
  superseded: boolean;
  lastIdleWaitAt: number | null;
  lastWorkAt: number | null;
  lastProgressAt: number | null;
  /** When its CLI last reported a finished turn (`/api/agent/turn-ended`); evidence only while nothing came after it. */
  turnEndedAt: number | null;
  /**
   * The broker's reads of its CLI waiting at its composer since its last progress, one after the other: the first and
   * the latest. Any other read (a turn running, a prompt, a screen it cannot read, a pane too small to tell), or one
   * more than ACTIVITY_SCREEN_IDLE_GAP_MS after the last, ends the run.
   */
  idleRun: { since: number; at: number } | null;
  /**
   * A finished turn its CLI did not report, as a read confirmed it (`idleRun`, screenChecked): evidence for the mail that
   * waited then (`queueSince`) until the agent makes progress. Kept apart from a reported one, and never taken back by
   * a read: a read only ever adds it.
   */
  screenTurnEnd: { since: number; queueSince: number } | null;
  /** The last time it listened: a wait admitted, or one that ended with its mail. Any other request is not listening. */
  lastListenAt: number | null;
  queueSince: number | null;
  queued: number;
  /** Whether a sweep has counted this queue since the server started (see sweep). */
  queueCounted: boolean;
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

  private observation(id: string, at = Date.now()): Observation {
    let value = this.observations.get(id);
    if (!value) {
      value = { createdAt: at, promptSince: null, hookPrompt: null, screenPrompt: null, checkedAt: null, screenReadAt: null,
        nextWaitToken: 0, activeWaitToken: null, superseded: false,
        lastIdleWaitAt: null, lastWorkAt: null, lastProgressAt: null, turnEndedAt: null, idleRun: null, screenTurnEnd: null,
        lastListenAt: null,
        queueSince: null, queued: 0, queueCounted: false, current: null, stallSeenAt: null, lastLoggedState: null,
        publishedWorkAt: null, publishedAt: null };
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
    entry.lastListenAt = at;
    this.refresh(id, at, undefined, forgetPrompt(entry));
    return token;
  }

  waitEnded(id: string, token: number, reason: WaitEndReason, at = Date.now()): void {
    const entry = this.observations.get(id);
    if (!entry || entry.activeWaitToken !== token) return;
    entry.activeWaitToken = null;
    if (reason === "superseded") entry.superseded = true;
    let forgot = false;
    if (reason === "mail" || reason === "idle") {
      entry.lastProgressAt = at;
      forgot = forgetPrompt(entry);
      if (reason === "mail") { entry.lastWorkAt = at; entry.lastIdleWaitAt = null; entry.lastListenAt = at; }
      else entry.lastIdleWaitAt = at;
    }
    this.refresh(id, at, undefined, (reason === "mail" && this.activeNews(entry, at)) || forgot);
  }

  /** Only an actual inbox-session replacement marks superseded; replacing one HTTP wait does not. */
  sessionSuperseded(id: string, at = Date.now()): void {
    const entry = this.observation(id, at);
    entry.superseded = true;
    this.refresh(id, at, undefined, forgetPrompt(entry));
  }

  /**
   * The agent joined (`POST /api/agent/join`): a launch claimed its reservation, a resume replaced its session, or its
   * process joined again. That is a fresh start for what Needs you reads of it: it made progress now (so a session
   * created for it before this is its own, and its quiet time counts from here), and whatever prompt was known goes.
   * A turn its CLI reported ending before is no evidence any more (docs/agent-connection.md#keeping-agents-listening).
   * With `replaced` (a new session key), the old session's waits and reads go too: its superseded or idle wait is not
   * the new one's, its late cleanup is fenced off, and its pane is read afresh.
   */
  joined(id: string, replaced: boolean, at = Date.now()): void {
    const entry = this.observation(id, at);
    entry.turnEndedAt = null;
    entry.lastProgressAt = at;
    if (replaced) {
      entry.activeWaitToken = null;
      entry.superseded = false;
      entry.lastIdleWaitAt = null;
      forgetChecks(entry);
    }
    this.refresh(id, at, undefined, forgetPrompt(entry));
  }

  /** A successful authenticated agent operation, excluding heartbeat and wait transport. */
  action(id: string, at = Date.now()): void {
    const entry = this.observation(id, at);
    entry.lastWorkAt = at;
    entry.lastProgressAt = at;
    entry.superseded = false;
    const forgot = forgetPrompt(entry);
    this.refresh(id, at, undefined, this.activeNews(entry, at) || forgot);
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
   * Claude Code's Notification hook saw a permission prompt in the agent's session, and its MCP process said so
   * (docs/needs-you.md#waiting-at-its-terminal). It stands until the agent next does anything Hivemind sees, or the
   * broker reads its pane after this and finds no prompt. Another prompt meanwhile is the same wait.
   */
  promptReported(id: string, text: string, at = Date.now()): void {
    const entry = this.observation(id, at);
    entry.hookPrompt = { text, at };
    entry.promptSince ??= at;
  }

  /**
   * What the broker read on the agent's pane `session` (its identity: host, name and creation time) at `at`
   * (docs/needs-you.md#waiting-at-its-terminal), `at` being when the read began: a prompt with its words, or `clear` (no
   * prompt: the CLI waits at its composer, runs a turn, or exited), which also ends a prompt the hook reported before
   * that read; `unknown` proves nothing either way, so only the screen's own prompt goes. A read from before the agent's
   * last progress, or older than one already taken, is out of date and kept only as the time of the check.
   *
   * `idle`: the read shows the CLI waiting at its composer (idleComposer, docs/agent-connection.md#codex-turn-ends), so
   * its turn ended, reported or not (Codex runs no `notify` after a turn that ended in an error or was interrupted). One
   * read is no proof (someone may start a turn in the session right after it, and a running turn's status may not show):
   * it takes reads of the idle composer one after the other (`idleRun`), the latest at least ACTIVITY_TURN_END_STALL_MS
   * after the first and after the mail came, to confirm that turn's end for the mail waiting then (`screenTurnEnd`), so
   * that the stall it makes is due at a read, never on an old one. Any other read only ends the run: a turn end known
   * already, reported or confirmed, stays (a busy word on screen may be the conversation's own text).
   */
  screenChecked(id: string, state: "prompt" | "clear" | "unknown", text: string | undefined, at: number, session: string,
    idle = false): void {
    const entry = this.observation(id, at);
    entry.checkedAt = Math.max(entry.checkedAt ?? at, at);
    if ((entry.lastProgressAt !== null && at <= entry.lastProgressAt) || (entry.screenReadAt !== null && at < entry.screenReadAt)) return;
    entry.screenReadAt = at;
    idleRead(entry, idle, at);
    if (state === "prompt" && text) entry.screenPrompt = { text, at, session };
    else entry.screenPrompt = null;
    if (state === "clear" && entry.hookPrompt && entry.hookPrompt.at <= at) entry.hookPrompt = null;
    if (entry.screenPrompt || entry.hookPrompt) entry.promptSince ??= at;
    else entry.promptSince = null;
  }

  /**
   * The presence sweep marked the agent offline (or its client said goodbye): it waits at no prompt Hivemind can vouch
   * for, so what was known of one, and of the reads of its pane, goes now (docs/needs-you.md#waiting-at-its-terminal).
   * Not at the next activity sweep: a heartbeat before it would make the agent present again, its old prompt with it.
   * The `agent` event that tells of the change publishes it.
   */
  wentOffline(id: string): void {
    const entry = this.observations.get(id);
    if (!entry) return;
    forgetPrompt(entry);
    forgetChecks(entry);
  }

  /**
   * Whether `agent` looks busy, as Needs you's prompt check asks (docs/needs-you.md#waiting-at-its-terminal): a brain or
   * worker online (its MCP process heard from), not reserved, its inbox session current, with no wait in flight. Gives
   * since when this server has seen nothing from it (its last request or join, or when it started observing it), when its
   * pane was last read, and when the hook last reported a prompt that still stands. Null otherwise.
   */
  quiet(agent: Agent, at = Date.now()): { quietSince: number; checkedAt: number | null; hookPromptAt: number | null } | null {
    if (!this.looksBusy(agent, at)) return null;
    const entry = this.observation(agent.id, at);
    return { quietSince: entry.lastProgressAt ?? entry.createdAt, checkedAt: entry.checkedAt,
      hookPromptAt: entry.hookPrompt?.at ?? null };
  }

  /**
   * The prompt `agent` waits at, while it looks busy: the newest words Hivemind has of it (the screen's or the hook's,
   * whichever came last) and where they come from, since when it has waited (the same for the whole wait, whichever
   * source tells of it), the mail queued meanwhile, and since when the agent has been quiet; `session`, the identity of
   * the session the screen showed a prompt on, null when no read did (then the hook's word is all there is). Null when
   * no prompt is known since its last progress.
   */
  prompt(agent: Agent, at = Date.now()): { text: string; source: PromptSource; since: number; queued: number; quietSince: number;
    session: string | null } | null {
    const entry = this.observations.get(agent.id);
    const { hookPrompt: hook, screenPrompt: screen } = entry ?? {};
    if (!entry || entry.promptSince === null || (!hook && !screen) || !this.looksBusy(agent, at)) return null;
    const source: PromptSource = screen && (!hook || screen.at >= hook.at) ? "screen" : "hook";
    return { text: source === "screen" ? screen!.text : hook!.text, source, since: entry.promptSince, queued: entry.queued,
      quietSince: entry.lastProgressAt ?? entry.createdAt, session: screen?.session ?? null };
  }

  private looksBusy(agent: Agent, at: number): boolean {
    if ((agent.role !== "brain" && agent.role !== "worker") || agent.pending || agent.removedAt !== undefined ||
      agent.archivedAt !== undefined || !agent.online || at - agent.lastSeenAt >= PRESENCE_IDLE_MS) return false;
    const entry = this.observations.get(agent.id);
    return !entry || (!entry.superseded && entry.activeWaitToken === null);
  }

  /**
   * The agent's CLI finished a turn (docs/agent-connection.md#keeping-agents-listening): Codex's `notify`, or Claude
   * Code's Stop hook letting the turn end with no wait in flight. Not an action: until the agent waits or acts again,
   * queued mail makes it stalled after ACTIVITY_TURN_END_STALL_MS instead of ACTIVITY_STALL_MS. A turn its CLI did not
   * report is known from the broker's reads of its composer instead (screenChecked).
   */
  turnEnded(id: string, at = Date.now()): void {
    this.observation(id, at).turnEndedAt = at;
    this.refresh(id, at);
  }

  /**
   * Whether the agent's last activity this server saw was a finished turn (nothing since, no wait and no action), and
   * its mail has waited ACTIVITY_TURN_END_STALL_MS since that turn or since the mail came, whichever is later: a turn
   * its CLI reported, or one the broker's reads confirmed for this very mail (screenChecked), which they did at that
   * minute or later.
   */
  private quietTurn(entry: Observation, at: number): boolean {
    if (screenTurnEnded(entry)) return true;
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
    if (!present(agent, at)) return { state: "offline" };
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

  /**
   * Whether `agent` listened since `since`, or has nothing left to listen for: a wait in flight or admitted since then,
   * or no mail queued (read or withdrawn). Another request (reading its identity, posting) leaves an agent that is not
   * listening off Needs you as `working`, but it has not listened (supervision statistics, docs/supervision.md).
   */
  listenedSince(agent: Agent, since: number): boolean {
    const entry = this.observations.get(agent.id);
    if (!entry) return false;
    return entry.queued === 0 || entry.activeWaitToken !== null || (entry.lastListenAt !== null && entry.lastListenAt >= since);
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
      // A stall a read already saw (`stall`) starts when that read saw it.
      const seen = next.state === "stalled" && next.hint === ACTIVITY_STALL_HINT ? entry.stallSeenAt : null;
      entry.current = { ...next, since: seen !== null && seen <= at ? seen : at };
    }
    entry.stallSeenAt = null;
    return entry.lastWorkAt === null ? entry.current! : { ...entry.current!, lastActiveAt: entry.lastWorkAt };
  }

  /**
   * Moves the projection on and publishes the agent when it changed, with `announce` (a new last action), or when a
   * prompt Needs you listed went (its activity may well stay the same). `known` is the agent as just read (the sweep's
   * roster); without it, the agent is read. True when it published the agent.
   */
  private refresh(id: string, at: number, queued?: number, announce = false, known?: Agent): boolean {
    const agent = known ?? this.deps.identity.getAgent(id);
    if (agent.role !== "brain" && agent.role !== "worker") return false;
    const entry = this.observation(id, at);
    // An agent gone offline waits at no prompt Hivemind can vouch for: what was known goes, so one that comes back
    // starts afresh, and a prompt found again is a new one.
    if (!agent.online || at - agent.lastSeenAt >= PRESENCE_IDLE_MS) {
      if (forgetPrompt(entry)) announce = true;
      forgetChecks(entry);
    }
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
    if (!announce && before?.state === after.state && before?.hint === after.hint) return false;
    entry.publishedWorkAt = entry.lastWorkAt;
    entry.publishedAt = at;
    this.deps.bus.emit("agent", agent);
    return true;
  }

  /**
   * Invoked by the server's existing maintenance sweep; no timer is retained in fixtures. A brain or worker's inbox is
   * counted at the first sweep that lists it, whatever its presence: mail already waiting when the server started (or
   * before it was observed) dates from then, so a stall and its `quietSince` are told from that evidence. After that,
   * only one that classify() reads the queue of (joined, not removed or archived, and present) is counted again: any
   * other is offline or pending whatever its mail, so it keeps the count it holds, which its queue changes still move,
   * rather than scanning up to ADDRESSED_SCAN_MAX rows each sweep. Its queue is counted again at the first sweep after
   * it is present again.
   *
   * The roster is read once, and the queues it counts all together before any agent is published: a few statements per
   * sweep whatever the number of agents, not a few per agent (docs/diagnostics.md, "Sweeps"). Publishing an agent runs
   * the bus's listeners, which may change what comes after it (post mail, change a membership, remove an agent): when
   * anything else was published meanwhile, the agents after it are read again, and their queues counted again, as they
   * stand then. Whether a queue is counted is decided from the roster as the sweep first read it.
   */
  sweep(at = Date.now()): void {
    const agents = this.deps.identity.listAgents();
    const active = new Set(agents.map(agent => agent.id));
    let swept = agents.filter(agent => agent.role === "brain" || agent.role === "worker");
    const counted = new Set(swept.filter(agent => !this.observation(agent.id, at).queueCounted || (agent.removedAt === undefined &&
      agent.archivedAt === undefined && !agent.pending && present(agent, at))).map(agent => agent.id));
    const count = (list: readonly Agent[]) => this.deps.delivery.queuedCountsOf(list.filter(agent => counted.has(agent.id)));
    let counts = count(swept);
    for (let i = 0; i < swept.length; i++) {
      const agent = swept[i]!, entry = this.observation(agent.id, at);
      if (counted.has(agent.id)) entry.queueCounted = true;
      const published = this.deps.bus.published;
      // The last action of a burst the period held back goes out now.
      const own = this.refresh(agent.id, at, counts.get(agent.id), this.activeNews(entry, at), agent) ? 1 : 0;
      if (this.deps.bus.published - published <= own || i + 1 === swept.length) continue;
      const roster = new Map(this.deps.identity.listAgents().map(agent => [agent.id, agent]));
      for (const id of roster.keys()) active.add(id);
      // One that left the roster meanwhile (removed or archived) is published as it is now.
      const rest = swept.slice(i + 1).map(agent => roster.get(agent.id) ?? this.deps.identity.getAgent(agent.id));
      swept = [...swept.slice(0, i + 1), ...rest];
      counts = count(rest);
    }
    for (const id of this.observations.keys()) if (!active.has(id)) this.observations.delete(id);
  }
}

/** The agent did something Hivemind saw (or listens again): whatever prompt held it is behind it. True when one was known. */
function forgetPrompt(entry: Observation): boolean {
  const known = entry.hookPrompt !== null || entry.screenPrompt !== null;
  entry.hookPrompt = null;
  entry.screenPrompt = null;
  entry.promptSince = null;
  return known;
}

/**
 * A read that counted (screenChecked): one of the CLI waiting at its composer (`idle`) goes on the run of such reads, or
 * starts one (the first since the agent's progress, or one long after the last); any other ends it. A run whose latest
 * read is ACTIVITY_TURN_END_STALL_MS after its first, after the agent's progress and after its mail came confirms the
 * turn's end for that mail.
 */
function idleRead(entry: Observation, idle: boolean, at: number): void {
  if (!idle) { entry.idleRun = null; return; }
  const progress = entry.lastProgressAt ?? -Infinity;
  const run = entry.idleRun;
  entry.idleRun = run && run.since > progress && at - run.at <= ACTIVITY_SCREEN_IDLE_GAP_MS ? { since: run.since, at } : { since: at, at };
  if (entry.queued > 0 && entry.queueSince !== null && !screenTurnEnded(entry) &&
    at - Math.max(progress, entry.queueSince, entry.idleRun.since) >= ACTIVITY_TURN_END_STALL_MS)
    entry.screenTurnEnd = { since: entry.idleRun.since, queueSince: entry.queueSince };
}

/** Whether the broker's reads confirmed a finished turn since the agent's last progress, for the mail that waits now. */
function screenTurnEnded(entry: Observation): boolean {
  const end = entry.screenTurnEnd;
  return end !== null && end.queueSince === entry.queueSince && end.since > (entry.lastProgressAt ?? -Infinity);
}

/** Another session, or none: the reads of the agent's pane so far were of another, and the next one is due at once. */
function forgetChecks(entry: Observation): void {
  entry.checkedAt = null;
  entry.screenReadAt = null;
  entry.idleRun = null;
  entry.screenTurnEnd = null;
}

/** Presence as the projection reads it: marked online and heard from within PRESENCE_IDLE_MS. */
function present(agent: Agent, at: number): boolean {
  return agent.online && at - agent.lastSeenAt < PRESENCE_IDLE_MS;
}
