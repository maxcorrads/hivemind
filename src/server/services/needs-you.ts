import { randomUUID } from "node:crypto";
import { validated } from "../../shared/api-contract.ts";
import type { HostProblemKind } from "../../shared/hosts.ts";
import { checkpointFreshness } from "../../shared/handoffs.ts";
import {
  DEFAULT_DISCONNECTED_AFTER_MS, DEFAULT_STALLED_AFTER_MS, doneOutcome, HOST_PROBLEM_GRACE_MS, NEEDS_YOU_ACTIVE_LIMIT, NEEDS_YOU_NOTICE_LIMIT,
  NEEDS_YOU_QUESTION_LIMIT, needsYouSettingsSchema, noticeText, sessionKey, type NeedsYouDisconnected, type NeedsYouDone, type NeedsYouHost,
  type NeedsYouItem, type NeedsYouNotice, type NeedsYouNotices, type NeedsYouProject, type NeedsYouSettings, type NeedsYouSummary,
  type NeedsYouView, type ReportedSession,
} from "../../shared/needs-you.ts";
import type { TaskEnvelope, TaskSnapshot } from "../../shared/tasks.ts";
import { HiveError, type Agent } from "../../shared/types.ts";
import type { HostCatalog } from "../host-catalog.ts";
import type { TerminalSessionCatalog } from "../session-catalog.ts";
import type { AgentActivityService } from "./agent-activity.ts";
import type { AgentDirectory, Core, ProjectDirectory } from "./ports.ts";
import type { QuestionService } from "./questions.ts";

export type NeedsYouDeps = Core & {
  readonly identity: Pick<AgentDirectory, "getAgent" | "listAgents">;
  readonly projects: Pick<ProjectDirectory, "listProjects">;
  readonly questions: Pick<QuestionService, "open" | "openDigest">;
  readonly hosts: Pick<HostCatalog, "list" | "known">;
  readonly terminalSessions: Pick<TerminalSessionCatalog, "known" | "list">;
  /** Which agents are not listening (mail queued, no wait in flight), as the activity projection sees them now. */
  readonly activity: Pick<AgentActivityService, "stall">;
};

type OpenTaskRow = { id: string; channel_id: string; project_id: string; snapshot: string; block: string | null };
type FinishedJobRow = { id: string; project_id: string; brain_id: string; brain_name: string | null; title: string;
  state: "done" | "cancelled"; revision: number; finished_revision: number; finished_at: number;
  origin_channel: string | null; origin_thread: string | null };
type JobTaskRow = { id: string; channel_id: string; job_id: string; state: string; objective: string; summary: string | null; updated_at: number };
type QuestionDigest = ReturnType<QuestionService["openDigest"]>[number];
/** The view, plus every open question set in brief: notices and the revision follow all of them, not only those listed. */
type Computed = Omit<NeedsYouView, "revision"> & { digest: QuestionDigest[] };
/** The broker's sessions as Needs you matches them to agents, once Server.app has reported them. */
type SessionMatch = { sessions: ReportedSession[]; claims: Map<string, ReportedSession | undefined>; claimed: Set<string>;
  labels: Map<string, string> };

const HOST_TITLE: Record<HostProblemKind, (label: string) => string> = {
  unreachable: label => `${label} is unreachable`,
  runtime: label => `${label}: the Hivemind runtime failed`,
  listing: label => `${label}: its sessions cannot be listed`,
};

function assertHuman(actor: Agent): void {
  if (actor.role !== "human") throw new HiveError(403, "Only Human reads Needs you");
}

/**
 * Needs you (docs/needs-you.md): what waits for Human, per project, with what runs there; computed from task, agent
 * and message state and from what Hivemind Server.app reports (hosts, the broker's sessions). It calls no model.
 *
 * Every item has a stable id that changes when the item happens again (a task blocked a second time, an agent that
 * reconnected and left again), so Server.app notifies once per item. The revision changes whenever what the view
 * lists changes; `refresh` publishes a `needs-you` event with the new count then.
 */
export class NeedsYouService {
  /** A new server starts a new series, so a client never mistakes an old revision for the current one. */
  private readonly series = randomUUID().slice(0, 8);
  private generation = 0;
  private signature: string | null = null;
  private last: NeedsYouSummary | null = null;
  /** Each stall's session as first matched, by item id: a stall stays bound to it (`stalled`). */
  private readonly stallSessions = new Map<string, string>();

  constructor(private readonly deps: NeedsYouDeps) {}

  private get db() { return this.deps.storage.db; }

  settings(): NeedsYouSettings {
    const row = this.db.prepare("SELECT disconnected_after_ms AS disconnected, stalled_after_ms AS stalled FROM needs_you_policy WHERE id = 1")
      .get() as { disconnected: number; stalled: number | null } | undefined;
    return { disconnectedAfterMs: row ? Number(row.disconnected) : DEFAULT_DISCONNECTED_AFTER_MS,
      stalledAfterMs: row?.stalled == null ? DEFAULT_STALLED_AFTER_MS : Number(row.stalled) };
  }

  /** Sets either threshold or both; the one not named keeps its value. */
  setSettings(actor: Agent, raw: unknown): NeedsYouSettings {
    assertHuman(actor);
    const input = validated(needsYouSettingsSchema, raw);
    this.deps.storage.transaction(() => {
      const current = this.settings();
      const next = { disconnectedAfterMs: input.disconnectedAfterMs ?? current.disconnectedAfterMs,
        stalledAfterMs: input.stalledAfterMs ?? current.stalledAfterMs };
      this.db.prepare(`INSERT INTO needs_you_policy(id, disconnected_after_ms, stalled_after_ms) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET disconnected_after_ms = excluded.disconnected_after_ms, stalled_after_ms = excluded.stalled_after_ms`)
        .run(next.disconnectedAfterMs, next.stalledAfterMs);
    });
    this.refresh();
    return this.settings();
  }

  /** The whole view for Human, as of `at`. */
  view(actor: Agent, at = Date.now()): NeedsYouView {
    assertHuman(actor);
    const computed = this.compute(at);
    const { revision } = this.commit(computed);
    const { digest: _digest, ...view } = computed;
    return { ...view, revision };
  }

  /** The count and revision of the last computation (computing it the first time). */
  summary(): NeedsYouSummary {
    return this.last ?? this.refresh();
  }

  /**
   * Recomputes the view and, when what it lists changed, moves the revision on and publishes a `needs-you` event. The
   * running server calls it after the events that can change it (coalesced) and on its 15-second sweep, which also
   * catches the thresholds that pass with time.
   */
  refresh(at = Date.now()): NeedsYouSummary {
    return this.commit(this.compute(at));
  }

  /**
   * What Hivemind Server.app notifies of: the newest items with their text (at most NEEDS_YOU_NOTICE_LIMIT of what
   * waits, and as many finished jobs apart), every item by id, and whether the session list and the host catalog are
   * known yet. Question sets come from all the open ones, not only those the view lists inline.
   */
  notices(at = Date.now()): NeedsYouNotices {
    const computed = this.compute(at);
    const { revision } = this.commit(computed);
    const names = new Map(computed.projects.map(group => [group.project.id, group.project.name]));
    type Timed = NeedsYouNotice & { since: number };
    const waiting: Timed[] = [];
    for (const group of computed.projects) {
      for (const item of group.items) if (item.kind !== "question") waiting.push({ ...itemNotice(item, group.project.name), since: item.since });
    }
    for (const set of computed.digest) {
      const project = names.get(set.projectId);
      if (project !== undefined) waiting.push({ ...questionNotice(set, project), since: set.createdAt });
    }
    for (const host of computed.hosts) waiting.push({ id: host.id, since: host.since,
      title: noticeText(HOST_TITLE[host.problem.kind](host.host.label), 120), body: noticeText(host.problem.message, 240) });
    const finished: Timed[] = computed.finished.map(job => ({ id: job.id, since: job.since,
      title: noticeText(`Job ${job.job.title} finished · ${job.project.name}`, 120), body: noticeText(doneOutcome(job), 240) }));
    const order = (a: Timed, b: Timed) => a.since - b.since || a.id.localeCompare(b.id);
    waiting.sort(order);
    finished.sort(order);
    // Finished jobs stay listed until Human sees them, so they can pile up: they have their own bound, and never push
    // out an item that waits (a disconnected agent's or a stall's `since` is older than the moment it is listed).
    const notices = [...waiting.slice(-NEEDS_YOU_NOTICE_LIMIT), ...finished.slice(-NEEDS_YOU_NOTICE_LIMIT)].sort(order);
    const all = [...waiting, ...finished].sort(order);
    const active = all.slice(-NEEDS_YOU_ACTIVE_LIMIT).map(notice => notice.id);
    return { revision, notices: notices.map(({ since: _since, ...notice }) => notice),
      active, truncated: active.length < all.length,
      sessionsKnown: computed.sessionsKnown, hostsKnown: this.deps.hosts.known };
  }

  private commit(computed: Computed): NeedsYouSummary {
    // Everything the view shows (and every open question set's id), but not the time it was computed at: a change of
    // a host's message, a project's name or a session's host is a new revision as much as a new item is.
    const { at: _at, digest, ...shown } = computed;
    const signature = JSON.stringify([shown, digest.map(set => set.id), this.deps.hosts.known]);
    if (signature !== this.signature || !this.last) {
      const changed = this.signature !== null;
      this.signature = signature;
      this.generation++;
      this.last = { count: computed.count, revision: `${this.series}.${this.generation}`,
        finishedThreads: computed.finished.flatMap(item => item.thread
          ? [{ jobId: item.job.id, finishedRevision: item.job.finishedRevision, ...item.thread }] : []) };
      if (changed) this.deps.bus.emit("needs-you", this.last);
    }
    return this.last;
  }

  private compute(at: number): Computed {
    const human = this.deps.identity.getAgent("human");
    return this.deps.storage.transaction(() => {
      const settings = this.settings();
      const projects = this.deps.projects.listProjects();
      const agents = this.deps.identity.listAgents(human);
      const groups = new Map<string, NeedsYouProject>(projects.map(project => [project.id, {
        project: { id: project.id, slug: project.slug, name: project.name },
        running: { tasks: 0, paused: 0, brains: 0, workers: 0, checkpoint: null }, items: [], moreQuestions: 0,
      }]));
      this.tasks(groups, new Map(agents.map(agent => [agent.id, agent.name])), at);
      for (const agent of agents) {
        const running = agent.projectId ? groups.get(agent.projectId)?.running : undefined;
        if (!running || !agent.online || agent.removedAt !== undefined || agent.archivedAt !== undefined || agent.pending) continue;
        // A row still marked online but silent past the threshold (a server that slept or restarted before its presence
        // sweep) is listed as disconnected below, never also counted as running.
        if (at - agent.lastSeenAt >= settings.disconnectedAfterMs) continue;
        if (agent.role === "brain") running.brains++;
        else if (agent.role === "worker") running.workers++;
      }
      const digest = this.deps.questions.openDigest();
      this.questions(human, groups, digest);
      const live = agents.filter(agent => agent.removedAt === undefined && agent.archivedAt === undefined);
      const match = this.matchSessions(live);
      this.disconnected(live, groups, settings, at, match);
      this.stalled(live, groups, settings, at, match);
      const hosts = this.hostProblems(at);
      const finished = this.finishedJobs(groups);
      const list = [...groups.values()];
      for (const group of list) group.items.sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
      // A finished job waits for nothing: it is listed apart and not counted.
      const count = list.reduce((sum, group) => sum + group.items.length + group.moreQuestions, 0) + hosts.length;
      return { count, projects: list, hosts, finished, settings, sessionsKnown: this.deps.terminalSessions.known, at, digest };
    }, { immediate: false });
  }

  /**
   * Open tasks: the running counts, the newest checkpoint, and each blocked task with what its worker needs. A
   * checkpoint is shown with the worker that saved it and the objective it was saved for, never the task's current
   * ones: after a reassignment or revision the old checkpoint stays, marked stale (checkpointFreshness).
   */
  private tasks(groups: Map<string, NeedsYouProject>, names: Map<string, string>, at: number): void {
    const rows = this.db.prepare(`SELECT t.id, t.channel_id, c.project_id, t.snapshot,
        CASE WHEN json_extract(t.snapshot,'$.state')='blocked' THEN (SELECT json_object('at', m.created_at, 'envelope', json(e.envelope))
          FROM task_events e JOIN messages m ON m.id = e.message_id
          WHERE e.task_id=t.id AND json_extract(e.envelope,'$.action.type')='block' ORDER BY e.rowid DESC LIMIT 1) END AS block
      FROM task_records t JOIN channels c ON c.id = t.channel_id
      WHERE json_extract(t.snapshot,'$.state') NOT IN ('accepted_complete','rejected','cancelled')`).all() as OpenTaskRow[];
    for (const row of rows) {
      const group = groups.get(row.project_id);
      if (!group) continue;
      const task = JSON.parse(row.snapshot) as TaskSnapshot, running = group.running;
      if (task.state === "paused") running.paused++; else running.tasks++;
      const checkpoint = task.checkpoint;
      if (checkpoint && (!running.checkpoint || checkpoint.savedAt > running.checkpoint.savedAt)) {
        const workerName = checkpoint.workerId === task.workerId ? task.workerName : names.get(checkpoint.workerId) ?? "a former worker";
        running.checkpoint = { taskId: task.id, channelId: row.channel_id, workerName, objective: checkpoint.objective,
          nextAction: checkpoint.data.nextAction, savedAt: checkpoint.savedAt,
          stale: checkpointFreshness(task, at).freshness !== "current" };
      }
      if (task.state !== "blocked") continue;
      const block = row.block ? JSON.parse(row.block) as { at: number; envelope: TaskEnvelope } : null;
      const action = block?.envelope.action;
      const needed = action?.type === "block" ? action.needed : "";
      group.items.push({ kind: "blocked", id: `blocked:${task.id}:${block?.envelope.revision ?? task.revision}`,
        since: block?.at ?? task.updatedAt,
        task: { id: task.id, channelId: row.channel_id, objective: task.contract.objective, revision: task.revision },
        worker: { id: task.workerId, name: task.workerName }, brain: { id: task.assignerId, name: task.assignerName }, needed });
    }
  }

  /**
   * The question sets that wait for an answer: each project lists its oldest NEEDS_YOU_QUESTION_LIMIT inline; the rest
   * count, and the view loads them on demand.
   */
  private questions(human: Agent, groups: Map<string, NeedsYouProject>, digest: QuestionDigest[]): void {
    const counts = new Map<string, number>();
    for (const set of digest) counts.set(set.projectId, (counts.get(set.projectId) ?? 0) + 1);
    for (const [projectId, count] of counts) {
      const group = groups.get(projectId);
      if (!group) continue;
      const page = this.deps.questions.open(human, { projectId, limit: NEEDS_YOU_QUESTION_LIMIT }).items;
      for (const { message } of page) group.items.push({ kind: "question", id: `question:${message.id}`, since: message.createdAt, message });
      group.moreQuestions = Math.max(0, count - page.length);
    }
  }

  /**
   * Sessions the broker lists whose agent has not been seen for the threshold. An agent's session is the one its
   * last join reported (agent.terminalSession), but only when the broker's own record agrees: the same project, no
   * other agent's name, created before the agent was last seen, and on one host only. Without a label, the only
   * unclaimed session launched for its project and name stands in for it, as in the Sessions sheet. A label the broker
   * contradicts claims nothing, so it never hides the session from the agent it was launched for.
   */
  private disconnected(live: Agent[], groups: Map<string, NeedsYouProject>, settings: NeedsYouSettings, at: number,
    match: SessionMatch | null): void {
    if (!match) return;
    for (const agent of live) {
      if ((agent.role !== "brain" && agent.role !== "worker") || agent.pending || !agent.projectId ||
        at - agent.lastSeenAt < settings.disconnectedAfterMs) continue;
      const group = groups.get(agent.projectId);
      const session = agentSession(agent, match);
      if (!group || !session) continue;
      group.items.push({ kind: "disconnected", id: `disconnected:${agent.id}:${agent.lastSeenAt}`, since: agent.lastSeenAt, agent,
        session: shownSession(session, match) });
    }
  }

  /**
   * Agents that are not listening: online, with mail queued and no wait in flight (their activity `stalled`), for at
   * least the threshold. Each stall is an item of its own (`stalled:<agent>:<since>`): an agent that listens again and
   * stops again is a new one. The stall is what this server observed, so a restart starts it again.
   *
   * The card names the session the stalled CLI runs in, which Wake up types into and Resume stops: the agent's session,
   * matched as for a disconnected agent, but only one created before the agent last did anything (`quietSince`, with no
   * allowance for a host's clock: a doubt names no session). A session made since, under the same name or another, is
   * a replacement that never answered for the agent; it takes over only once the agent acts from it, which ends this
   * stall. And a stall stays bound to the session it first named: should another match later, the card names none.
   */
  private stalled(live: Agent[], groups: Map<string, NeedsYouProject>, settings: NeedsYouSettings, at: number,
    match: SessionMatch | null): void {
    const listed = new Set<string>();
    for (const agent of live) {
      if ((agent.role !== "brain" && agent.role !== "worker") || agent.pending || !agent.projectId) continue;
      const group = groups.get(agent.projectId);
      const stall = group ? this.deps.activity.stall(agent, at) : null;
      if (!group || !stall || at - stall.since < settings.stalledAfterMs) continue;
      const id = `stalled:${agent.id}:${stall.since}`;
      listed.add(id);
      const found = match ? agentSession(agent, match) : undefined;
      const session = found && found.createdAt <= stall.quietSince ? found : undefined;
      const identity = session && `${sessionKey(session)}@${session.createdAt}`;
      const bound = this.stallSessions.get(id);
      if (identity && bound === undefined) this.stallSessions.set(id, identity);
      group.items.push({ kind: "stalled", id, since: stall.since, agent, queued: stall.queued,
        session: session && match && (bound === undefined || bound === identity) ? shownSession(session, match) : null });
    }
    for (const id of this.stallSessions.keys()) if (!listed.has(id)) this.stallSessions.delete(id);
  }

  /** Each live agent's claim on the broker's sessions (see `disconnected`); null until Server.app reported them. */
  private matchSessions(live: Agent[]): SessionMatch | null {
    if (!this.deps.terminalSessions.known) return null;
    const sessions = this.deps.terminalSessions.list();
    const claims = new Map(live.map(agent => [agent.id, claimedSession(agent, sessions)]));
    const claimed = new Set([...claims.values()].filter((session): session is ReportedSession => Boolean(session)).map(sessionKey));
    return { sessions, claims, claimed, labels: new Map(this.deps.hosts.list().map(host => [host.id, host.label])) };
  }

  /**
   * Jobs that are done or cancelled, not closed by Human, and whose finish Human has not seen (the app showed the job's
   * thread), oldest finish first (docs/needs-you.md#finished-jobs). Each names its accepted tasks with their result,
   * how many were cancelled, and the job's thread, where Open thread goes: the Human request's, else its task updated last.
   */
  private finishedJobs(groups: Map<string, NeedsYouProject>): NeedsYouDone[] {
    // The same terms as idx_jobs_finished's, which holds only these jobs.
    const jobs = this.db.prepare(`SELECT j.id, j.project_id, j.brain_id, a.name AS brain_name, j.title, j.state, j.revision,
        j.finished_revision, j.finished_at, m.channel_id AS origin_channel, COALESCE(m.thread_id, m.id) AS origin_thread
      FROM jobs j LEFT JOIN agents a ON a.id = j.brain_id LEFT JOIN messages m ON m.id = j.origin_message_id
      WHERE j.closed_at IS NULL AND j.finished_revision IS NOT NULL AND j.seen_revision IS NOT j.finished_revision
        AND j.state IN ('done','cancelled')
      ORDER BY j.finished_at, j.id`).all() as FinishedJobRow[];
    if (!jobs.length) return [];
    const tasks = new Map<string, JobTaskRow[]>();
    for (const task of this.db.prepare(`SELECT id, channel_id, job_id, json_extract(snapshot,'$.state') AS state,
        json_extract(snapshot,'$.contract.objective') AS objective, json_extract(snapshot,'$.result.summary') AS summary,
        json_extract(snapshot,'$.updatedAt') AS updated_at
      FROM task_records WHERE job_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
      .all(JSON.stringify(jobs.map(job => job.id))) as JobTaskRow[]) {
      const own = tasks.get(task.job_id);
      if (own) own.push(task); else tasks.set(task.job_id, [task]);
    }
    return jobs.flatMap(job => {
      const group = groups.get(job.project_id), own = tasks.get(job.id) ?? [];
      if (!group) return [];
      const last = own.reduce<JobTaskRow | undefined>((newest, task) => !newest || task.updated_at > newest.updated_at ? task : newest, undefined);
      const thread = job.origin_channel && job.origin_thread ? { channelId: job.origin_channel, threadId: job.origin_thread }
        : last ? { channelId: last.channel_id, threadId: last.id } : null;
      return [{ kind: "done" as const, id: `done:${job.id}:${job.finished_revision}`, since: job.finished_at,
        project: group.project,
        job: { id: job.id, title: job.title, state: job.state, revision: job.revision, finishedRevision: job.finished_revision },
        brain: { id: job.brain_id, name: job.brain_name ?? "a former brain" },
        accepted: own.filter(task => task.state === "accepted_complete")
          .map(task => ({ id: task.id, channelId: task.channel_id, objective: task.objective, summary: task.summary ?? "" })),
        cancelled: own.filter(task => task.state === "cancelled" || task.state === "rejected").length,
        total: own.length, thread }];
    });
  }

  /** Hosts whose problem has lasted the grace period. */
  private hostProblems(at: number): NeedsYouHost[] {
    return this.deps.hosts.list().flatMap(host => {
      const problem = host.problem;
      if (!problem || at - problem.since < HOST_PROBLEM_GRACE_MS) return [];
      return [{ kind: "host" as const, id: `host:${host.id}:${problem.kind}:${problem.since}`, since: problem.since,
        host: { id: host.id, label: host.label }, problem: { kind: problem.kind, message: problem.message } }];
    });
  }
}

/**
 * How much later than the agent's last contact a session may seem to have been created and still be its own: a remote
 * host's tmux reads that host's clock, which may run a little ahead of this Mac's.
 */
const SESSION_CLOCK_SKEW_MS = 5 * 60_000;

/** Whether the broker's record of `session` allows it to be `agent`'s: same project, no other name, older than its last contact. */
function consistent(agent: Agent, session: ReportedSession): boolean {
  return session.project !== null && session.project === agent.project &&
    session.createdAt <= agent.lastSeenAt + SESSION_CLOCK_SKEW_MS &&
    (session.agent === null || session.agent.toLowerCase() === agent.name.toLowerCase());
}

/** The one session `agent`'s reported label names that the broker's record agrees with; none when ambiguous or contradicted. */
function claimedSession(agent: Agent, sessions: ReportedSession[]): ReportedSession | undefined {
  if (!agent.terminalSession) return undefined;
  const matches = sessions.filter(session => session.name === agent.terminalSession && consistent(agent, session));
  return matches.length === 1 ? matches[0] : undefined;
}

function recorded(agent: Agent, sessions: ReportedSession[], claimed: Set<string>): ReportedSession | undefined {
  const matches = sessions.filter(session => !claimed.has(sessionKey(session)) && session.agent !== null && consistent(agent, session));
  return matches.length === 1 ? matches[0] : undefined;
}

/** `agent`'s session: the one its label names when the broker agrees, else the only unclaimed one recorded for it. */
function agentSession(agent: Agent, match: SessionMatch): ReportedSession | undefined {
  return agent.terminalSession ? match.claims.get(agent.id) : recorded(agent, match.sessions, match.claimed);
}

/** A matched session as a card names it: its name, creation time and host with the host's label. */
function shownSession(session: ReportedSession, match: SessionMatch): NeedsYouDisconnected["session"] {
  return { name: session.name, createdAt: session.createdAt,
    host: session.host ? { id: session.host, label: match.labels.get(session.host) ?? "a remote host" } : null };
}

function questionNotice(set: QuestionDigest, project: string): NeedsYouNotice {
  const first = set.questions[0] ?? set.body;
  // An authorization request's one question is the action and what the agent wants to do with it.
  return { id: `question:${set.id}`, title: noticeText(`${set.authorName} ${set.authorization ? "asks for authorization" : "asks"} · ${project}`, 120),
    body: noticeText(`${first}${set.questions.length > 1 ? ` (+${set.questions.length - 1} more)` : ""}`, 240) };
}

function itemNotice(item: Exclude<NeedsYouItem, { kind: "question" }>, project: string): NeedsYouNotice {
  const title = (text: string) => noticeText(`${text} · ${project}`, 120);
  if (item.kind === "blocked")
    return { id: item.id, title: title(`${item.worker.name} is blocked`), body: noticeText(item.needed || item.task.objective, 240) };
  if (item.kind === "stalled") {
    const mail = `${item.queued} message${item.queued === 1 ? " waits" : "s wait"} for it`;
    return { id: item.id, title: title(`${item.agent.name} is not listening`),
      body: noticeText(`${mail}, and it is not waiting for mail. Wake it up or resume it in Needs you.`, 240) };
  }
  const where = item.session.host ? ` on ${item.session.host.label}` : "";
  return { id: item.id, title: title(`${item.agent.name} is disconnected`),
    body: noticeText(`Its session ${item.session.name}${where} is still open. Resume or stop it in Needs you.`, 240) };
}
