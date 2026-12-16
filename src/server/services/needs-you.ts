import { randomUUID } from "node:crypto";
import { validated } from "../../shared/api-contract.ts";
import type { HostProblemKind } from "../../shared/hosts.ts";
import {
  DEFAULT_DISCONNECTED_AFTER_MS, HOST_PROBLEM_GRACE_MS, NEEDS_YOU_NOTICE_LIMIT, NEEDS_YOU_QUESTION_LIMIT,
  needsYouSettingsSchema, noticeText, type NeedsYouHost, type NeedsYouItem, type NeedsYouNotice, type NeedsYouNotices,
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
  readonly questions: Pick<QuestionService, "open" | "openCounts">;
  readonly hosts: Pick<HostCatalog, "list">;
  readonly terminalSessions: Pick<TerminalSessionCatalog, "known" | "list">;
};

type OpenTaskRow = { id: string; channel_id: string; project_id: string; snapshot: string; block: string | null };
type Computed = Omit<NeedsYouView, "revision">;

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
    return { ...computed, revision: this.commit(computed).revision };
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

  /** What Hivemind Server.app notifies of: one notice per item, oldest first, at most NEEDS_YOU_NOTICE_LIMIT. */
  notices(at = Date.now()): NeedsYouNotices {
    const computed = this.compute(at);
    const { revision } = this.commit(computed);
    const notices: Array<NeedsYouNotice & { since: number }> = [];
    for (const group of computed.projects) {
      for (const item of group.items) notices.push({ ...itemNotice(item, group.project.name), since: item.since });
    }
    for (const host of computed.hosts) notices.push({ id: host.id, since: host.since,
      title: noticeText(HOST_TITLE[host.problem.kind](host.host.label), 120), body: noticeText(host.problem.message, 240) });
    notices.sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
    return { revision, notices: notices.slice(-NEEDS_YOU_NOTICE_LIMIT).map(({ since: _since, ...notice }) => notice) };
  }

  private commit(computed: Computed): NeedsYouSummary {
    const signature = JSON.stringify([
      computed.projects.map(group => [group.project.id, group.items.map(item => item.id), group.moreQuestions, group.running]),
      computed.hosts.map(host => host.id), computed.settings, computed.sessionsKnown,
    ]);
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
      this.tasks(groups);
      for (const agent of agents) {
        const running = agent.projectId ? groups.get(agent.projectId)?.running : undefined;
        if (!running || !agent.online || agent.removedAt !== undefined || agent.archivedAt !== undefined || agent.pending) continue;
        if (agent.role === "brain") running.brains++;
        else if (agent.role === "worker") running.workers++;
      }
      this.questions(human, groups);
      this.disconnected(agents, groups, settings, at);
      const hosts = this.hostProblems(at);
      const list = [...groups.values()];
      for (const group of list) group.items.sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
      const count = list.reduce((sum, group) => sum + group.items.length + group.moreQuestions, 0) + hosts.length;
      return { count, projects: list, hosts, settings, sessionsKnown: this.deps.terminalSessions.known, at };
    }, { immediate: false });
  }

  /** Open tasks: the running counts, the newest checkpoint, and each blocked task with what its worker needs. */
  private tasks(groups: Map<string, NeedsYouProject>): void {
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
        running.checkpoint = { taskId: task.id, channelId: row.channel_id, workerName: task.workerName,
          objective: task.contract.objective, nextAction: checkpoint.data.nextAction, savedAt: checkpoint.savedAt };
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

  /** The question sets that wait for an answer, oldest first; beyond the inline limit they only count. */
  private questions(human: Agent, groups: Map<string, NeedsYouProject>): void {
    const counts = this.deps.questions.openCounts();
    const listed = new Map<string, number>();
    const bySlug = new Map([...groups.values()].map(group => [group.project.slug, group]));
    for (const { message, project } of this.deps.questions.open(human, { limit: NEEDS_YOU_QUESTION_LIMIT }).items) {
      const group = bySlug.get(project);
      if (!group) continue;
      group.items.push({ kind: "question", id: `question:${message.id}`, since: message.createdAt, message });
      listed.set(group.project.id, (listed.get(group.project.id) ?? 0) + 1);
    }
    for (const [projectId, count] of counts) {
      const group = groups.get(projectId);
      if (group) group.moreQuestions = Math.max(0, count - (listed.get(projectId) ?? 0));
    }
  }

  /**
   * Sessions the broker lists whose agent has not been seen for the threshold. An agent's session is the one its
   * last join reported (agent.terminalSession); without one, the only unclaimed session launched for its project and
   * name stands in for it, as in the Sessions sheet.
   */
  private disconnected(agents: Agent[], groups: Map<string, NeedsYouProject>, settings: NeedsYouSettings, at: number): void {
    if (!this.deps.terminalSessions.known) return;
    const sessions = this.deps.terminalSessions.list();
    const byName = new Map(sessions.map(session => [session.name, session]));
    const claimed = new Set(agents.filter(agent => agent.removedAt === undefined && agent.archivedAt === undefined)
      .map(agent => agent.terminalSession).filter((name): name is string => Boolean(name)));
    const labels = new Map(this.deps.hosts.list().map(host => [host.id, host.label]));
    for (const agent of agents) {
      if ((agent.role !== "brain" && agent.role !== "worker") || agent.removedAt !== undefined || agent.archivedAt !== undefined ||
        agent.pending || !agent.projectId || at - agent.lastSeenAt < settings.disconnectedAfterMs) continue;
      const group = groups.get(agent.projectId);
      const session = agent.terminalSession ? byName.get(agent.terminalSession) : recorded(agent, sessions, claimed);
      if (!group || !session) continue;
      group.items.push({ kind: "disconnected", id: `disconnected:${agent.id}:${agent.lastSeenAt}`, since: agent.lastSeenAt, agent,
        session: { name: session.name, host: session.host ? { id: session.host, label: labels.get(session.host) ?? "a remote host" } : null } });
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

function recorded(agent: Agent, sessions: ReportedSession[], claimed: Set<string>): ReportedSession | undefined {
  const matches = sessions.filter(session => session.project === agent.project && !claimed.has(session.name) &&
    session.agent?.toLowerCase() === agent.name.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}

function itemNotice(item: NeedsYouItem, project: string): NeedsYouNotice {
  const title = (text: string) => noticeText(`${text} · ${project}`, 120);
  if (item.kind === "blocked")
    return { id: item.id, title: title(`${item.worker.name} is blocked`), body: noticeText(item.needed || item.task.objective, 240) };
  if (item.kind === "question") {
    const questions = item.message.questionSet?.questions ?? [];
    const first = questions[0]?.question ?? item.message.body;
    return { id: item.id, title: title(`${item.message.authorName} asks`),
      body: noticeText(`${first}${questions.length > 1 ? ` (+${questions.length - 1} more)` : ""}`, 240) };
  }
  const where = item.session.host ? ` on ${item.session.host.label}` : "";
  return { id: item.id, title: title(`${item.agent.name} is disconnected`),
    body: noticeText(`Its session ${item.session.name}${where} is still open. Resume or stop it in Needs you.`, 240) };
}
