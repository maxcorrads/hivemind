import { randomUUID } from "node:crypto";
import { validated } from "../../shared/api-contract.ts";
import type { HostProblemKind } from "../../shared/hosts.ts";
import { checkpointFreshness } from "../../shared/handoffs.ts";
import {
  DEFAULT_DISCONNECTED_AFTER_MS, HOST_PROBLEM_GRACE_MS, NEEDS_YOU_ACTIVE_LIMIT, NEEDS_YOU_NOTICE_LIMIT, NEEDS_YOU_QUESTION_LIMIT,
  needsYouSettingsSchema, noticeText, sessionKey, type NeedsYouHost, type NeedsYouItem, type NeedsYouNotice, type NeedsYouNotices,
  type NeedsYouProject, type NeedsYouSettings, type NeedsYouSummary, type NeedsYouView,
  type ReportedSession,
} from "../../shared/needs-you.ts";
import type { TaskEnvelope, TaskSnapshot } from "../../shared/tasks.ts";
import { HiveError, type Agent } from "../../shared/types.ts";
import type { HostCatalog } from "../host-catalog.ts";
import type { TerminalSessionCatalog } from "../session-catalog.ts";
import type { AgentDirectory, Core, ProjectDirectory } from "./ports.ts";
import type { QuestionService } from "./questions.ts";

export type NeedsYouDeps = Core & {
  readonly identity: Pick<AgentDirectory, "getAgent" | "listAgents">;
  readonly projects: Pick<ProjectDirectory, "listProjects">;
  readonly questions: Pick<QuestionService, "open" | "openDigest">;
  readonly hosts: Pick<HostCatalog, "list" | "known">;
  readonly terminalSessions: Pick<TerminalSessionCatalog, "known" | "list">;
};

type OpenTaskRow = { id: string; channel_id: string; project_id: string; snapshot: string; block: string | null };
type QuestionDigest = ReturnType<QuestionService["openDigest"]>[number];
/** The view, plus every open question set in brief: notices and the revision follow all of them, not only those listed. */
type Computed = Omit<NeedsYouView, "revision"> & { digest: QuestionDigest[] };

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

  constructor(private readonly deps: NeedsYouDeps) {}

  private get db() { return this.deps.storage.db; }

  settings(): NeedsYouSettings {
    const row = this.db.prepare("SELECT disconnected_after_ms AS ms FROM needs_you_policy WHERE id = 1").get() as { ms: number } | undefined;
    return { disconnectedAfterMs: row ? Number(row.ms) : DEFAULT_DISCONNECTED_AFTER_MS };
  }

  setSettings(actor: Agent, raw: unknown): NeedsYouSettings {
    assertHuman(actor);
    const input = validated(needsYouSettingsSchema, raw);
    this.db.prepare(`INSERT INTO needs_you_policy(id, disconnected_after_ms) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET disconnected_after_ms = excluded.disconnected_after_ms`).run(input.disconnectedAfterMs);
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
   * What Hivemind Server.app notifies of: the newest items with their text (at most NEEDS_YOU_NOTICE_LIMIT), every item
   * that waits by id, and whether the session list and the host catalog are known yet. Question sets come from all
   * the open ones, not only those the view lists inline.
   */
  notices(at = Date.now()): NeedsYouNotices {
    const computed = this.compute(at);
    const { revision } = this.commit(computed);
    const names = new Map(computed.projects.map(group => [group.project.id, group.project.name]));
    const notices: Array<NeedsYouNotice & { since: number }> = [];
    for (const group of computed.projects) {
      for (const item of group.items) if (item.kind !== "question") notices.push({ ...itemNotice(item, group.project.name), since: item.since });
    }
    for (const set of computed.digest) {
      const project = names.get(set.projectId);
      if (project !== undefined) notices.push({ ...questionNotice(set, project), since: set.createdAt });
    }
    for (const host of computed.hosts) notices.push({ id: host.id, since: host.since,
      title: noticeText(HOST_TITLE[host.problem.kind](host.host.label), 120), body: noticeText(host.problem.message, 240) });
    notices.sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
    const active = notices.slice(-NEEDS_YOU_ACTIVE_LIMIT).map(notice => notice.id);
    return { revision, notices: notices.slice(-NEEDS_YOU_NOTICE_LIMIT).map(({ since: _since, ...notice }) => notice),
      active, truncated: active.length < notices.length,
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
      this.last = { count: computed.count, revision: `${this.series}.${this.generation}` };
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
      this.disconnected(agents, groups, settings, at);
      const hosts = this.hostProblems(at);
      const list = [...groups.values()];
      for (const group of list) group.items.sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
      const count = list.reduce((sum, group) => sum + group.items.length + group.moreQuestions, 0) + hosts.length;
      return { count, projects: list, hosts, settings, sessionsKnown: this.deps.terminalSessions.known, at, digest };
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
  private disconnected(agents: Agent[], groups: Map<string, NeedsYouProject>, settings: NeedsYouSettings, at: number): void {
    if (!this.deps.terminalSessions.known) return;
    const sessions = this.deps.terminalSessions.list();
    const live = agents.filter(agent => agent.removedAt === undefined && agent.archivedAt === undefined);
    const claims = new Map(live.map(agent => [agent.id, claimedSession(agent, sessions)]));
    const claimed = new Set([...claims.values()].filter((session): session is ReportedSession => Boolean(session)).map(sessionKey));
    const labels = new Map(this.deps.hosts.list().map(host => [host.id, host.label]));
    for (const agent of live) {
      if ((agent.role !== "brain" && agent.role !== "worker") || agent.pending || !agent.projectId ||
        at - agent.lastSeenAt < settings.disconnectedAfterMs) continue;
      const group = groups.get(agent.projectId);
      const session = agent.terminalSession ? claims.get(agent.id) : recorded(agent, sessions, claimed);
      if (!group || !session) continue;
      group.items.push({ kind: "disconnected", id: `disconnected:${agent.id}:${agent.lastSeenAt}`, since: agent.lastSeenAt, agent,
        session: { name: session.name, createdAt: session.createdAt,
          host: session.host ? { id: session.host, label: labels.get(session.host) ?? "a remote host" } : null } });
    }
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
  const where = item.session.host ? ` on ${item.session.host.label}` : "";
  return { id: item.id, title: title(`${item.agent.name} is disconnected`),
    body: noticeText(`Its session ${item.session.name}${where} is still open. Resume or stop it in Needs you.`, 240) };
}
