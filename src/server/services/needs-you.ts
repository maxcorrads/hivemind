import { randomUUID } from "node:crypto";
import { validated } from "../../shared/api-contract.ts";
import { backupHeadline, backupRemedy } from "../../shared/backups.ts";
import type { HostProblemKind } from "../../shared/hosts.ts";
import { checkpointFreshness } from "../../shared/handoffs.ts";
import {
  DEFAULT_DISCONNECTED_AFTER_MS, DEFAULT_STALLED_AFTER_MS, doneOutcome, HOST_PROBLEM_GRACE_MS, NEEDS_YOU_ACTIVE_LIMIT,
  NEEDS_YOU_AGENT_TASK_LIMIT, NEEDS_YOU_NOTICE_LIMIT, NEEDS_YOU_QUESTION_LIMIT, needsYouSettingsSchema, noticeText,
  PROMPT_CHECK_EVERY_MS, PROMPT_CHECK_LIMIT, PROMPT_CHECK_QUIET_MS, PROMPT_HOOK_CONFIRM_MS, promptCheckResultsSchema, promptWords,
  idleComposer, sessionKey, UNJOINED_AFTER_MS, type NeedsYouAgentTask, type NeedsYouBackup, type NeedsYouDisconnected, type NeedsYouDone, type NeedsYouHost,
  type NeedsYouItem, type NeedsYouNotice, type NeedsYouNotices, type NeedsYouProject, type NeedsYouSettings, type NeedsYouSummary,
  type NeedsYouView, type PromptChecks, type ReportedSession, type UnjoinedCheck, type UnjoinedCheckResult,
  type UnjoinedReason,
} from "../../shared/needs-you.ts";
import {
  EPISODE_KINDS, WAKE_UP_REPORT_MAX_AGE_MS, wakeUpRecordSchema, type EpisodeKind, type EpisodeOutcome,
} from "../../shared/supervision.ts";
import type { TaskEnvelope, TaskSnapshot } from "../../shared/tasks.ts";
import { HiveError, type Agent } from "../../shared/types.ts";
import type { BackupStatus } from "../backup-status.ts";
import type { HostCatalog } from "../host-catalog.ts";
import type { TerminalSessionCatalog } from "../session-catalog.ts";
import type { AgentActivityService } from "./agent-activity.ts";
import type { DeliveryService } from "./delivery.ts";
import type { IdentityService } from "./identity.ts";
import type { AuthorizationRuleService } from "./authorization.ts";
import type { JobStatusService } from "./job-status.ts";
import type { AgentDirectory, Core, ProjectDirectory } from "./ports.ts";
import { OPEN_TASK_SQL } from "./rows.ts";
import type { QuestionService } from "./questions.ts";

export type NeedsYouDeps = Core & {
  /** The agents, and when each last joined (Not joined, docs/needs-you.md#not-joined). */
  readonly identity: Pick<AgentDirectory, "getAgent" | "listAgents" | "findAgent"> & Pick<IdentityService, "joinTimes">;
  readonly projects: Pick<ProjectDirectory, "listProjects">;
  readonly questions: Pick<QuestionService, "open" | "openDigest">;
  readonly hosts: Pick<HostCatalog, "list" | "known" | "get">;
  readonly terminalSessions: Pick<TerminalSessionCatalog, "known" | "list">;
  /** Whether Server.app's daily backups fail, as it last reported. */
  readonly backupStatus: Pick<BackupStatus, "known" | "problem" | "lastBackupAt">;
  /**
   * Which agents are not listening (mail queued, no wait in flight), and which wait at a prompt in their terminal or
   * look busy but quiet, as the activity projection sees them now; and where the broker's reads of their panes go.
   */
  readonly activity: Pick<AgentActivityService, "stall" | "prompt" | "quiet" | "screenChecked" | "listenedSince">;
  /** The mail queued for a disconnected agent, on its card, as exactly as the inbox can count it. */
  readonly delivery: Pick<DeliveryService, "queuedEstimate">;
  /** Each project's rules in brief: a project without any asks Human for every merge, push and PR. */
  readonly authorization: Pick<AuthorizationRuleService, "counts">;
  /** Each open job's status, and Human's seen marker per job (docs/needs-you.md#jobs). */
  readonly jobStatus: Pick<JobStatusService, "open" | "markSeen">;
};

type OpenTaskRow = { row_order: number; id: string; channel_id: string; project_id: string; snapshot: string; block: string | null };
type FinishedJobRow = { id: string; project_id: string; brain_id: string; brain_name: string | null; title: string;
  state: "done" | "cancelled"; revision: number; finished_revision: number; finished_at: number;
  origin_channel: string | null; origin_thread: string | null };
type JobTaskRow = { id: string; channel_id: string; job_id: string; state: string; objective: string; summary: string | null; updated_at: number };
type QuestionDigest = ReturnType<QuestionService["openDigest"]>[number];
/** The view, plus every open question set in brief: notices and the revision follow all of them, not only those listed. */
type Computed = Omit<NeedsYouView, "revision"> & { digest: QuestionDigest[] };
/**
 * Each agent's open tasks, most recently updated first: those it works on (`as: "worker"`) and, for a brain, those it
 * delegated, whose results it reviews (`as: "assigner"`).
 */
type TasksByWorker = Map<string, Array<NeedsYouAgentTask & { updatedAt: number }>>;
/** The broker's sessions as Needs you matches them to agents, once Server.app has reported them. */
type SessionMatch = { sessions: ReportedSession[]; claims: Map<string, ReportedSession | undefined>; claimed: Set<string>;
  labels: Map<string, string> };
/** An episode as this server listed it (supervision statistics): its kind, project, start and when it was first listed. */
type ListedEpisode = { kind: EpisodeKind; projectId: string | null; since: number; listedAt: number };
/** A broker's session as Not joined keeps what it knows of it: its host, name and creation time, and when it was last listed. */
type KeptSession = { host: string | null; name: string; createdAt: number; listedAt: number };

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
 * and message state and from what Hivemind Server.app reports (hosts, the broker's sessions, its daily backups). It
 * calls no model.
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
  /** Something the view is computed from changed since `last` (invalidate): summary() computes it again. */
  private stale = false;
  /** Each stall's or prompt's session as first matched, by item id: the item stays bound to it (`bind`). */
  private readonly boundSessions = new Map<string, string>();
  /** The episodes last recorded: the ids listed and which kinds' evidence was known (`recordEpisodes`); null before. */
  private recorded: string | null = null;
  /** The episodes this server lists now, by id. One left open by an earlier run ended while no server watched it. */
  private readonly listedEpisodes = new Map<string, ListedEpisode>();
  /** The episodes this server listed that have left, with when and how, until a write records them. */
  private readonly leftEpisodes = new Map<string, ListedEpisode & { at: number; outcome: EpisodeOutcome }>();
  /**
   * The broker's sessions an agent was certainly seen to have joined from (sessionIdentity, `joinEvidence`): such a
   * session is never listed as not joined afterwards, whatever its agent does since (it may join from another). Kept
   * while the session may still run (`forgets`): a host that cannot be reached lists none of its sessions for a while.
   */
  private readonly joinedSessions = new Map<string, KeptSession>();
  /**
   * The broker's last read of each session no agent has joined from (sessionIdentity): when it began, and what it says
   * of why, while the session stays so (docs/needs-you.md#not-joined), and may still run (`forgets`).
   */
  private readonly launchReads = new Map<string, KeptSession & { at: number; reason: UnjoinedReason | null }>();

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

  /**
   * Human was shown these jobs (`{jobs: [{id, seq}]}`): their seen markers move, and the view with them, so every
   * window marks the same changes.
   */
  markJobsSeen(actor: Agent, raw: unknown): void {
    if (this.deps.jobStatus.markSeen(actor, raw)) this.refresh();
  }

  /** The whole view for Human, as of `at`. */
  view(actor: Agent, at = Date.now()): NeedsYouView {
    assertHuman(actor);
    const computed = this.compute(at);
    const { revision } = this.commit(computed);
    const { digest: _digest, ...view } = computed;
    return { ...view, revision };
  }

  /**
   * The count and revision of the last computation, computed again when an input changed since (and the first time):
   * a snapshot taken before the running server's coalesced refresh must not give a count its read state contradicts.
   */
  summary(): NeedsYouSummary {
    return this.last && !this.stale ? this.last : this.refresh();
  }

  /** An input of the view changed (a task, an agent, a question set…): the next summary() computes it again. */
  invalidate(): void {
    this.stale = true;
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
   * waits, and as many finished jobs apart), every item by id, and whether the session list, the host catalog and the
   * backup state are known yet. Question sets come from all the open ones, not only those the view lists inline.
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
    if (computed.backup) waiting.push({ ...backupNotice(computed.backup), since: computed.backup.since });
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
      sessionsKnown: computed.sessionsKnown, hostsKnown: this.deps.hosts.known, backupKnown: this.deps.backupStatus.known };
  }

  private commit(computed: Computed): NeedsYouSummary {
    this.stale = false;
    // Everything the view shows (and every open question set's id), but not the time it was computed at: a change of
    // a host's message, a project's name or a session's host is a new revision as much as a new item is. So is a
    // catalog becoming known, which the notices say.
    const { at: _at, digest, ...shown } = computed;
    const signature = JSON.stringify([shown, digest.map(set => set.id), this.deps.hosts.known, this.deps.backupStatus.known]);
    this.recordEpisodes(computed);
    if (signature !== this.signature || !this.last) {
      const changed = this.signature !== null;
      this.signature = signature;
      this.generation++;
      const projects: Record<string, number> = {};
      for (const group of computed.projects) {
        const waiting = group.items.length + group.moreQuestions;
        if (waiting > 0) projects[group.project.id] = waiting;
      }
      this.last = { count: computed.count, revision: `${this.series}.${this.generation}`, projects,
        finishedThreads: computed.finished.flatMap(item => item.thread
          ? [{ jobId: item.job.id, finishedRevision: item.job.finishedRevision, ...item.thread }] : []) };
      if (changed) this.deps.bus.emit("needs-you", this.last);
    }
    return this.last;
  }

  /**
   * Records each listed item Hivemind keeps no other history of (EPISODE_KINDS) for supervision statistics
   * (docs/supervision.md): when Needs you first listed it, and when and how it left (`episodeOutcome`). An item absent
   * for want of evidence (the sessions or hosts Server.app has not reported yet) has not left. One that an earlier run
   * listed and this one never did ended while no server watched it (or, for a stall, with the evidence the restart
   * forgot): it is closed as interrupted, without a duration. An item listed again after it left (the same id) is open
   * again.
   *
   * Statistics only, so never at Needs you's expense. What this server sees is kept in memory first, with its times, and
   * written only when the episodes change (not on every change of what the view shows), without waiting for a busy
   * database (`wait: false`): a write that fails (a `hivemind gc` holding the database) is retried by the next pass,
   * with the times seen.
   */
  private recordEpisodes(computed: Computed): void {
    const listed = new Map<string, Omit<ListedEpisode, "listedAt">>();
    for (const group of computed.projects) {
      for (const item of group.items) {
        if ((EPISODE_KINDS as readonly string[]).includes(item.kind))
          listed.set(item.id, { kind: item.kind as EpisodeKind, projectId: group.project.id, since: item.since });
      }
    }
    for (const host of computed.hosts) listed.set(host.id, { kind: "host", projectId: null, since: host.since });
    const known: Record<EpisodeKind, boolean> = { stalled: true, disconnected: computed.sessionsKnown, host: this.deps.hosts.known };
    for (const [id, episode] of listed) {
      if (!this.listedEpisodes.has(id)) this.listedEpisodes.set(id, { ...episode, listedAt: computed.at });
      this.leftEpisodes.delete(id);
    }
    for (const [id, episode] of this.listedEpisodes) {
      if (listed.has(id) || !known[episode.kind]) continue;
      const outcome = this.episodeOutcome(id, episode.kind, computed);
      // Off the list but not over: its agent made another request without listening. It ends when the agent listens.
      if (outcome === null) continue;
      this.listedEpisodes.delete(id);
      this.leftEpisodes.set(id, { ...episode, at: computed.at, outcome });
    }
    const key = JSON.stringify([[...listed.keys()].sort(), known]);
    if (key === this.recorded && !this.leftEpisodes.size) return;
    try {
      this.deps.storage.transaction(() => {
        const open = this.db.prepare(`INSERT INTO needs_you_episodes(id, kind, project_id, since, listed_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET resolved_at = NULL, outcome = NULL WHERE resolved_at IS NOT NULL`);
        for (const [id, episode] of this.listedEpisodes) open.run(id, episode.kind, episode.projectId, episode.since, episode.listedAt);
        // One that left before a write recorded it is recorded closed; its project may be gone meanwhile.
        const close = this.db.prepare(`INSERT INTO needs_you_episodes(id, kind, project_id, since, listed_at, resolved_at, outcome)
          SELECT ?, ?, ?, ?, ?, ?, ? WHERE ?3 IS NULL OR EXISTS (SELECT 1 FROM projects WHERE id = ?3)
          ON CONFLICT(id) DO UPDATE SET resolved_at = excluded.resolved_at, outcome = excluded.outcome WHERE resolved_at IS NULL`);
        for (const [id, episode] of this.leftEpisodes)
          close.run(id, episode.kind, episode.projectId, episode.since, episode.listedAt, episode.at, episode.outcome);
        const interrupted = this.db.prepare("UPDATE needs_you_episodes SET resolved_at = ?, outcome = 'interrupted' WHERE id = ?");
        for (const row of this.db.prepare("SELECT id, kind FROM needs_you_episodes WHERE resolved_at IS NULL").all() as
          { id: string; kind: EpisodeKind }[]) {
          // One this server still follows (listed, or off the list while its agent has not listened) is not interrupted.
          if (!this.listedEpisodes.has(row.id) && known[row.kind]) interrupted.run(computed.at, row.id);
        }
      }, { wait: false });
      this.leftEpisodes.clear();
      this.recorded = key;
    } catch (error) {
      console.error(`hivemind needs-you episodes not recorded yet: ${String((error as Error)?.message ?? error)}`);
    }
  }

  /**
   * How an episode this server listed left it (EPISODE_OUTCOMES), from the evidence now: its agent gone (offline,
   * archived, removed) or its host removed; still there under a threshold Human raised; or its problem over. A stall
   * that ended and began again is another item (another `since`), so a stall with this one's start is the same: it
   * left for the threshold only while the threshold is what hides it (no finished turn lists it at once), and is not
   * over otherwise (listed as a prompt meanwhile). A stall is over only once its agent listened (a wait, its mail read):
   * null while it only made other requests, which take it off Needs you as working, so that a Wake up is not credited
   * with what the agent never did.
   */
  private episodeOutcome(id: string, kind: EpisodeKind, computed: Computed): EpisodeOutcome | null {
    const [, owner = "", start = ""] = id.split(":");
    if (kind === "host") return this.deps.hosts.get(owner) ? "resolved" : "gone";
    const agent = this.deps.identity.findAgent(owner);
    if (!agent || agent.removedAt !== undefined || agent.archivedAt !== undefined || agent.pending) return "gone";
    if (kind === "stalled") {
      if (!agent.online) return "gone";
      const stall = this.deps.activity.stall(agent, computed.at);
      if (stall && String(stall.since) === start)
        return !stall.turnEnded && computed.at - stall.since < computed.settings.stalledAfterMs ? "threshold" : null;
      return this.deps.activity.listenedSince(agent, Number(start)) ? "resolved" : null;
    }
    // Disconnected: seen since (it reconnected), still silent but under the threshold now, or its session ended.
    if (String(agent.lastSeenAt) !== start) return "resolved";
    return computed.at - agent.lastSeenAt < computed.settings.disconnectedAfterMs ? "threshold" : "resolved";
  }

  /**
   * Human records what one click of Wake up on a not-listening item came to (supervision statistics,
   * docs/supervision.md): sent, typed but not sent, unknown, or refused with nothing typed. The item must be one Needs
   * you listed.
   */
  recordWakeUp(actor: Agent, raw: unknown, receivedAt = Date.now()): { ok: true } {
    assertHuman(actor);
    const input = validated(wakeUpRecordSchema, raw);
    // The click came before the record: a time "later" than now is a clock's error, one too old is not a click's.
    const clicked = Math.min(input.at, receivedAt);
    if (receivedAt - clicked > WAKE_UP_REPORT_MAX_AGE_MS) throw new HiveError(400, "This wake-up is too old to record");
    this.deps.storage.transaction(() => {
      const episode = this.db.prepare("SELECT listed_at AS listedAt FROM needs_you_episodes WHERE id = ? AND kind = 'stalled'")
        .get(input.itemId) as { listedAt: number } | undefined;
      if (!episode) throw new HiveError(404, "Needs you never listed this agent as not listening");
      // Nor can a click come before the card it was made on.
      this.db.prepare("INSERT INTO needs_you_wake_ups(episode_id, at, outcome) VALUES (?, ?, ?)")
        .run(input.itemId, Math.max(clicked, Number(episode.listedAt)), input.outcome);
    });
    return { ok: true };
  }

  private compute(at: number): Computed {
    const human = this.deps.identity.getAgent("human");
    return this.deps.storage.transaction(() => {
      const settings = this.settings();
      const projects = this.deps.projects.listProjects();
      const agents = this.deps.identity.listAgents(human);
      const rules = this.deps.authorization.counts();
      const groups = new Map<string, NeedsYouProject>(projects.map(project => [project.id, {
        project: { id: project.id, slug: project.slug, name: project.name },
        running: { tasks: 0, brains: 0, workers: 0, checkpoint: null },
        rules: rules.get(project.id) ?? { revision: 0, count: 0 }, jobs: [], items: [], moreQuestions: 0, moreAuthorizations: 0,
      }]));
      const byWorker = this.tasks(groups, new Map(agents.map(agent => [agent.id, agent.name])), at);
      const roster = new Map(agents.map(agent => [agent.id, agent]));
      // Archived and removed agents are not in the roster; their names keep their label.
      for (const job of this.deps.jobStatus.open({ agents: id => roster.get(id) ?? this.deps.identity.findAgent(id) }))
        groups.get(job.projectId)?.jobs.push(job);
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
      const unjoined = this.unjoined(live, groups, at, match);
      this.disconnected(live, groups, settings, at, match, byWorker, unjoined);
      const bound = new Set<string>();
      const prompted = this.prompts(live, groups, at, match, bound);
      this.stalled(live, groups, settings, at, match, prompted, bound);
      for (const id of this.boundSessions.keys()) if (!bound.has(id)) this.boundSessions.delete(id);
      const hosts = this.hostProblems(at);
      const backup = this.backupProblem();
      const finished = this.finishedJobs(groups);
      const list = [...groups.values()];
      for (const group of list) group.items.sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
      // A finished job waits for nothing: it is listed apart and not counted.
      const count = list.reduce((sum, group) => sum + group.items.length + group.moreQuestions, 0) + hosts.length + (backup ? 1 : 0);
      return { count, projects: list, hosts, backup, finished, settings, sessionsKnown: this.deps.terminalSessions.known, at, digest };
    }, { immediate: false });
  }

  /**
   * Open tasks: the running counts, the newest checkpoint, and each blocked task with what its worker needs. A
   * checkpoint is shown with the worker that saved it and the objective it was saved for, never the task's current
   * ones: after a reassignment or revision the old checkpoint stays, marked stale (checkpointFreshness).
   */
  private tasks(groups: Map<string, NeedsYouProject>, names: Map<string, string>, at: number): TasksByWorker {
    // Read through an open-task index (task_open, newest first), then taken in the order the tasks were stored: of two
    // checkpoints saved at the same time, the older task's is shown, as before the index.
    const rows = (this.db.prepare(`SELECT t.rowid AS row_order, t.id, t.channel_id, c.project_id, t.snapshot,
        CASE WHEN json_extract(t.snapshot,'$.state')='blocked' THEN (SELECT json_object('at', m.created_at, 'envelope', json(e.envelope))
          FROM task_events e JOIN messages m ON m.id = e.message_id
          WHERE e.task_id=t.id AND json_extract(e.envelope,'$.action.type')='block' ORDER BY e.rowid DESC LIMIT 1) END AS block
      FROM task_records t JOIN channels c ON c.id = t.channel_id
      WHERE ${OPEN_TASK_SQL}`).all() as OpenTaskRow[]).sort((a, b) => a.row_order - b.row_order);
    const byWorker: TasksByWorker = new Map();
    for (const row of rows) {
      const group = groups.get(row.project_id);
      if (!group) continue;
      const task = JSON.parse(row.snapshot) as TaskSnapshot, running = group.running;
      const entry = { id: task.id, channelId: row.channel_id, objective: task.contract.objective, state: task.state, updatedAt: task.updatedAt };
      const own = byWorker.get(task.workerId) ?? [];
      own.push({ ...entry, as: "worker" });
      byWorker.set(task.workerId, own);
      if (task.assignerId !== task.workerId) {
        const delegated = byWorker.get(task.assignerId) ?? [];
        delegated.push({ ...entry, as: "assigner" });
        byWorker.set(task.assignerId, delegated);
      }
      running.tasks++;
      const checkpoint = task.checkpoint;
      if (checkpoint && (!running.checkpoint || checkpoint.savedAt > running.checkpoint.savedAt)) {
        const workerName = checkpoint.workerId === task.workerId ? task.workerName : names.get(checkpoint.workerId) ?? "a former worker";
        running.checkpoint = { taskId: task.id, channelId: row.channel_id, workerName, objective: checkpoint.objective,
          nextAction: checkpoint.data.nextAction, savedAt: checkpoint.savedAt,
          stale: checkpointFreshness(task, at).freshness !== "current", task: task.contract.objective };
      }
      if (task.state !== "blocked") continue;
      const block = row.block ? JSON.parse(row.block) as { at: number; envelope: TaskEnvelope } : null;
      const action = block?.envelope.action;
      const needed = action?.type === "block" ? action.needed : "";
      const reason = action?.type === "block" ? action.reason : undefined;
      group.items.push({ kind: "blocked", id: `blocked:${task.id}:${block?.envelope.revision ?? task.revision}`,
        since: block?.at ?? task.updatedAt,
        task: { id: task.id, channelId: row.channel_id, objective: task.contract.objective, revision: task.revision },
        worker: { id: task.workerId, name: task.workerName }, brain: { id: task.assignerId, name: task.assignerName }, needed,
        ...(reason ? { reason } : {}) });
    }
    for (const own of byWorker.values()) own.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return byWorker;
  }

  /**
   * The question sets that wait for an answer: each project lists its oldest NEEDS_YOU_QUESTION_LIMIT inline; the rest
   * count, and the view loads them on demand.
   */
  private questions(human: Agent, groups: Map<string, NeedsYouProject>, digest: QuestionDigest[]): void {
    const counts = new Map<string, { all: number; authorizations: number }>();
    for (const set of digest) {
      const count = counts.get(set.projectId) ?? { all: 0, authorizations: 0 };
      count.all++;
      if (set.authorization) count.authorizations++;
      counts.set(set.projectId, count);
    }
    for (const [projectId, count] of counts) {
      const group = groups.get(projectId);
      if (!group) continue;
      const page = this.deps.questions.open(human, { projectId, limit: NEEDS_YOU_QUESTION_LIMIT }).items;
      for (const { message, task } of page) group.items.push({ kind: "question", id: `question:${message.id}`, since: message.createdAt,
        message, ...(task ? { task } : {}) });
      group.moreQuestions = Math.max(0, count.all - page.length);
      // The unlisted sets by kind, so the view can offer the Authorizations chip for sets it has not loaded yet.
      const listedAuthorizations = page.filter(({ message }) => message.questionSet?.authorization).length;
      group.moreAuthorizations = Math.min(group.moreQuestions, Math.max(0, count.authorizations - listedAuthorizations));
    }
  }

  /**
   * Sessions the broker lists whose agent has not been seen for the threshold. An agent's session is the one its
   * last join reported (agent.terminalSession), but only when the broker's own record agrees: the same project, no
   * other agent's name, created before the agent was last seen, and on one host only. Without a label, the only
   * unclaimed session launched for its project and name stands in for it, as in the Sessions sheet. A label the broker
   * contradicts claims nothing, so it never hides the session from the agent it was launched for. The card names the
   * open tasks the agent works on, those a brain delegated and reviews, and the mail queued for it (as exactly as the
   * inbox counts it), to decide whether to resume it. A session listed as not joined (`unjoined`, by sessionIdentity)
   * is that, not a disconnected agent's: it started after the agent was last heard from.
   */
  private disconnected(live: Agent[], groups: Map<string, NeedsYouProject>, settings: NeedsYouSettings, at: number,
    match: SessionMatch | null, byWorker: TasksByWorker, unjoined: Set<string>): void {
    if (!match) return;
    for (const agent of live) {
      if ((agent.role !== "brain" && agent.role !== "worker") || agent.pending || !agent.projectId ||
        at - agent.lastSeenAt < settings.disconnectedAfterMs) continue;
      const group = groups.get(agent.projectId);
      const session = agentSession(agent, match);
      if (!group || !session || unjoined.has(sessionIdentity(session))) continue;
      const own = byWorker.get(agent.id) ?? [];
      group.items.push({ kind: "disconnected", id: `disconnected:${agent.id}:${agent.lastSeenAt}`, since: agent.lastSeenAt, agent,
        session: shownSession(session, match),
        tasks: own.slice(0, NEEDS_YOU_AGENT_TASK_LIMIT).map(({ updatedAt: _updatedAt, ...task }) => task),
        moreTasks: Math.max(0, own.length - NEEDS_YOU_AGENT_TASK_LIMIT), queued: this.deps.delivery.queuedEstimate(agent.id) });
    }
  }

  /**
   * Sessions whose launch no agent has joined from (docs/needs-you.md#not-joined), UNJOINED_AFTER_MS after tmux created
   * them: the CLI stopped before its first call (not logged in, a prompt, an exit), so its agent was never online and
   * nothing else lists it. Each is an item of its own (`unjoined:<host>/<name>@<created>`), with the agent its launch was
   * for and what the broker last read on its screen. Gives the sessions listed, by sessionIdentity.
   */
  private unjoined(live: Agent[], groups: Map<string, NeedsYouProject>, at: number, match: SessionMatch | null): Set<string> {
    const listed = new Set<string>();
    if (!match) return listed;
    const projects = new Map([...groups.values()].map(group => [group.project.slug, group.project.id]));
    for (const { session, projectId, agent } of this.unjoinedSessions(live, match, projects, at, UNJOINED_AFTER_MS)) {
      const group = groups.get(projectId);
      if (!group) continue;
      const identity = sessionIdentity(session);
      listed.add(identity);
      group.items.push({ kind: "unjoined", id: `unjoined:${sessionKey(session)}@${session.createdAt}`, since: session.createdAt, agent,
        session: shownSession(session, match), reason: this.launchReads.get(identity)?.reason ?? null });
    }
    return listed;
  }

  /**
   * The broker's sessions of a project of this hive (by their launch's project label) that no agent has joined from
   * (`joinEvidence`), at least `age` old, each with the agent its launch recorded (null for a new agent). A session
   * recorded for an agent the project does not have (removed, archived, unknown) is left out: nobody is to join from
   * it. Remembers the sessions certainly joined, and forgets what it kept of the sessions that no longer run (`forgets`).
   */
  private unjoinedSessions(live: Agent[], match: SessionMatch, projects: Map<string, string>, at: number, age: number):
    Array<{ session: ReportedSession; projectId: string; agent: Agent | null }> {
    const found: Array<{ session: ReportedSession; projectId: string; agent: Agent | null }> = [];
    const byProject = new Map<string, Agent[]>();
    for (const agent of live) {
      if (!agent.projectId || (agent.role !== "brain" && agent.role !== "worker")) continue;
      const own = byProject.get(agent.projectId);
      if (own) own.push(agent); else byProject.set(agent.projectId, [agent]);
    }
    // The agents a listed session's launch was for, per project: each is that launch's, not a new agent's.
    const named = new Map<string, Set<string>>();
    for (const session of match.sessions) {
      const projectId = session.project === null ? undefined : projects.get(session.project);
      if (projectId === undefined || session.agent === null) continue;
      const labels = named.get(projectId);
      if (labels) labels.add(session.agent.toLowerCase()); else named.set(projectId, new Set([session.agent.toLowerCase()]));
    }
    const joins = this.deps.identity.joinTimes();
    const present = new Set<string>(), names = new Set<string>();
    for (const session of match.sessions) {
      const identity = sessionIdentity(session);
      present.add(identity);
      names.add(sessionKey(session));
      const kept = this.joinedSessions.get(identity);
      if (kept) { kept.listedAt = at; continue; }
      const read = this.launchReads.get(identity);
      if (read) read.listedAt = at;
      const projectId = session.project === null ? undefined : projects.get(session.project);
      if (projectId === undefined) continue;
      const own = byProject.get(projectId) ?? [];
      const label = session.agent?.toLowerCase();
      const agent = label === undefined ? null : own.find(entry => entry.name.toLowerCase() === label);
      if (agent === undefined) continue;
      const evidence = joinEvidence(session, match.sessions, own, agent, joins, named.get(projectId) ?? new Set());
      if (evidence === "certain") {
        this.joinedSessions.set(identity, { host: session.host ?? null, name: session.name, createdAt: session.createdAt, listedAt: at });
        continue;
      }
      if (evidence === null && at - session.createdAt >= age) found.push({ session, projectId, agent });
    }
    for (const [identity, kept] of this.joinedSessions) if (forgets(identity, kept, present, names, at)) this.joinedSessions.delete(identity);
    for (const [identity, read] of this.launchReads)
      if (this.joinedSessions.has(identity) || forgets(identity, read, present, names, at)) this.launchReads.delete(identity);
    bound(this.joinedSessions);
    bound(this.launchReads);
    return found;
  }

  /**
   * Agents that are not listening: online, with mail queued and no wait in flight (their activity `stalled`), for at
   * least the threshold, or at once when their last activity was a finished turn (`turnEnded`). Each stall is an item of its own (`stalled:<agent>:<since>`): an agent that listens again and
   * stops again is a new one. The stall is what this server observed, so a restart starts it again.
   *
   * The card names the session the stalled CLI runs in, which Wake up types into and Resume stops: the agent's session,
   * matched as for a disconnected agent, but only one created before the agent last did anything (`quietSince`, with no
   * allowance for a host's clock: a doubt names no session). A session made since, under the same name or another, is
   * a replacement that never answered for the agent; it takes over only once the agent acts from it, which ends this
   * stall. And a stall stays bound to the session it first named for as long as it lasts, hidden under a threshold
   * meanwhile or not: should another match later, the card names none.
   */
  private stalled(live: Agent[], groups: Map<string, NeedsYouProject>, settings: NeedsYouSettings, at: number,
    match: SessionMatch | null, prompted: Set<string>, bound: Set<string>): void {
    for (const agent of live) {
      if ((agent.role !== "brain" && agent.role !== "worker") || agent.pending || !agent.projectId) continue;
      const group = groups.get(agent.projectId);
      const stall = group ? this.deps.activity.stall(agent, at) : null;
      if (!group || !stall) continue;
      const id = `stalled:${agent.id}:${stall.since}`;
      // A stall after a finished turn is no agent busy without calling a tool: it is listed at once. One the threshold
      // hides (not yet, or a threshold raised) keeps the session it was bound to.
      if (!stall.turnEnded && at - stall.since < settings.stalledAfterMs) { bound.add(id); continue; }
      // An agent the broker saw waiting at a prompt is listed as such: that is why it does not listen, and Wake up would
      // refuse. The hook's word alone is the agent session's own, so it hides nothing.
      if (prompted.has(agent.id)) { bound.add(id); continue; }
      const found = match ? agentSession(agent, match) : undefined;
      group.items.push({ kind: "stalled", id, since: stall.since, agent, queued: stall.queued,
        session: this.bind(id, found && found.createdAt <= stall.quietSince ? found : undefined, match, bound) });
    }
  }

  /**
   * Agents waiting at a prompt in their terminal (docs/needs-you.md#waiting-at-its-terminal): a permission prompt
   * Claude Code's hook reported, or a prompt the broker read on the agent's pane, since the agent last did anything
   * Hivemind saw, while it looks busy (online, no wait in flight). Listed at once, one item per wait
   * (`prompt:<agent>:<since>`); the session is matched and bound as a stalled agent's is, and once the broker read a
   * prompt on one session, no other is the card's. Gives the agents the broker saw at a prompt.
   */
  private prompts(live: Agent[], groups: Map<string, NeedsYouProject>, at: number, match: SessionMatch | null,
    bound: Set<string>): Set<string> {
    const prompted = new Set<string>();
    for (const agent of live) {
      if ((agent.role !== "brain" && agent.role !== "worker") || agent.pending || !agent.projectId) continue;
      const group = groups.get(agent.projectId);
      const prompt = group ? this.deps.activity.prompt(agent, at) : null;
      if (!group || !prompt) continue;
      if (prompt.session !== null) prompted.add(agent.id);
      const id = `prompt:${agent.id}:${prompt.since}`;
      const found = match ? agentSession(agent, match) : undefined;
      const own = found && found.createdAt <= prompt.quietSince && (prompt.session === null || prompt.session === sessionIdentity(found));
      group.items.push({ kind: "prompt", id, since: prompt.since, agent, text: prompt.text, source: prompt.source, queued: prompt.queued,
        session: this.bind(id, own ? found : undefined, match, bound) });
    }
    return prompted;
  }

  /**
   * The session item `id` names: the one it first named stays its own, and when another matches later the card names
   * none (Wake up, Resume and Open terminal are then off).
   */
  private bind(id: string, session: ReportedSession | undefined, match: SessionMatch | null, bound: Set<string>) {
    bound.add(id);
    const identity = session && sessionIdentity(session);
    const first = this.boundSessions.get(id);
    if (identity && first === undefined) this.boundSessions.set(id, identity);
    return session && match && (first === undefined || first === identity) ? shownSession(session, match) : null;
  }

  /**
   * The agents whose panes Server.app's broker should read for a prompt (docs/needs-you.md#waiting-at-its-terminal):
   * those that look busy (online, no wait in flight) and either have done nothing Hivemind saw for
   * PROMPT_CHECK_QUIET_MS, or have a prompt Claude Code's hook reported PROMPT_HOOK_CONFIRM_MS ago that no read has
   * seen since; none read in the last PROMPT_CHECK_EVERY_MS. Each with its session (`checkedSession`, created before the
   * agent went quiet; none, no check). The hook's prompts to confirm first, then those never read, then the least
   * recently read, the quietest first among equals: at most PROMPT_CHECK_LIMIT, so every agent's turn comes. None
   * before Server.app reported its sessions.
   *
   * Apart (`unjoined`), the sessions no agent has joined from once they are PROMPT_CHECK_QUIET_MS old, so a card listed
   * at UNJOINED_AFTER_MS says why already (docs/needs-you.md#not-joined): none read in the last PROMPT_CHECK_EVERY_MS,
   * those never read first, then the least recently read, the oldest first among equals; at most PROMPT_CHECK_LIMIT.
   */
  promptChecks(at = Date.now()): PromptChecks {
    const live = this.liveAgents();
    const match = this.matchSessions(live);
    if (!match) return { checks: [], unjoined: [] };
    const due = live.flatMap(agent => {
      const quiet = agent.projectId ? this.deps.activity.quiet(agent, at) : null;
      if (!quiet || (quiet.checkedAt !== null && at - quiet.checkedAt < PROMPT_CHECK_EVERY_MS)) return [];
      const confirm = quiet.hookPromptAt !== null && at - quiet.hookPromptAt >= PROMPT_HOOK_CONFIRM_MS &&
        (quiet.checkedAt === null || quiet.checkedAt < quiet.hookPromptAt);
      if (!confirm && at - quiet.quietSince < PROMPT_CHECK_QUIET_MS) return [];
      const session = this.checkedSession(agent, match, at);
      if (!session || session.createdAt > quiet.quietSince) return [];
      return [{ confirm, checkedAt: quiet.checkedAt ?? -1, quietSince: quiet.quietSince, check: { agentId: agent.id,
        session: { name: session.name, ...(session.host ? { host: session.host } : {}), createdAt: session.createdAt } } }];
    });
    due.sort((a, b) => Number(b.confirm) - Number(a.confirm) || a.checkedAt - b.checkedAt || a.quietSince - b.quietSince ||
      a.check.agentId.localeCompare(b.check.agentId));
    const unjoined = this.unjoinedSessions(live, match, this.projectIds(), at, PROMPT_CHECK_QUIET_MS).flatMap(({ session }) => {
      const read = this.launchReads.get(sessionIdentity(session));
      if (read && at - read.at < PROMPT_CHECK_EVERY_MS) return [];
      const check: UnjoinedCheck = { session: { name: session.name, ...(session.host ? { host: session.host } : {}), createdAt: session.createdAt } };
      return [{ checkedAt: read?.at ?? -1, key: sessionIdentity(session), check }];
    }).sort((a, b) => a.checkedAt - b.checkedAt || a.check.session.createdAt - b.check.session.createdAt || a.key.localeCompare(b.key));
    return { checks: due.slice(0, PROMPT_CHECK_LIMIT).map(entry => entry.check),
      unjoined: unjoined.slice(0, PROMPT_CHECK_LIMIT).map(entry => entry.check) };
  }

  /** Each project's id by its slug, as the broker's launch labels name projects. */
  private projectIds(): Map<string, string> {
    return new Map(this.deps.projects.listProjects().map(project => [project.slug, project.id]));
  }

  /**
   * What the broker read on the panes it was asked about (`PUT /api/launcher/prompts`). A read counts only for the
   * session `checkedSession` gives now (its host, name and creation time): one of another session, made since, another
   * agent's, or another than the one a listed prompt is bound to, says nothing about this agent. Each read is dated
   * when it began, at the latest now. A read of the CLI waiting at its composer (`idleComposer`) is also news of the
   * agent's turn, whose end its CLI may not have reported (docs/agent-connection.md#codex-turn-ends). Refused whole when
   * it does not validate.
   *
   * The reads of sessions no agent has joined from (`unjoined`) count only for such a session, the very one (its host,
   * name and creation time), and not before a read already taken (`recordLaunchRead`).
   */
  recordPromptChecks(raw: unknown, at = Date.now()): void {
    const { results, unjoined = [] } = validated(promptCheckResultsSchema, raw);
    const live = this.liveAgents();
    const match = this.matchSessions(live);
    if (!match) return;
    if (unjoined.length) {
      const sessions = new Set(this.unjoinedSessions(live, match, this.projectIds(), at, 0).map(({ session }) => sessionIdentity(session)));
      for (const read of unjoined) if (sessions.has(sessionIdentity(read.session))) this.recordLaunchRead(read, at);
    }
    const agents = new Map(live.map(agent => [agent.id, agent]));
    for (const result of results) {
      const agent = agents.get(result.agentId);
      const session = agent && this.checkedSession(agent, match, at);
      if (!agent || !session || session.name !== result.session.name || (session.host ?? undefined) !== result.session.host ||
        session.createdAt !== result.session.createdAt) continue;
      const text = result.state === "prompt" ? promptWords(result.text ?? "") : "";
      this.deps.activity.screenChecked(agent.id, result.state === "prompt" && !text ? "unknown" : result.state, text || undefined,
        Math.min(result.at, at), sessionIdentity(session), idleComposer(result));
    }
    this.refresh(at);
  }

  /**
   * One read of a session no agent has joined from, dated when it began (at the latest `at`); one that began before the
   * read already kept is dropped. A login problem or a prompt with its words, or a CLI that exited, says why; a read
   * that found none (`clear`) says there is none now; one that could not tell (`unknown`, or a login or prompt without
   * words) keeps what an earlier read said, and counts only as the session's latest read.
   */
  private recordLaunchRead(read: UnjoinedCheckResult, at: number): void {
    const identity = sessionIdentity(read.session), began = Math.min(read.at, at), last = this.launchReads.get(identity);
    if (last && began < last.at) return;
    const text = read.state === "login" || read.state === "prompt" ? promptWords(read.text ?? "") : "";
    const reason: UnjoinedReason | null = read.state === "exited" ? { state: "exited", text: null }
      : (read.state === "login" || read.state === "prompt") && text ? { state: read.state, text }
        : read.state === "clear" ? null : last?.reason ?? null;
    this.launchReads.set(identity, { host: read.session.host ?? null, name: read.session.name, createdAt: read.session.createdAt,
      listedAt: at, at: began, reason });
  }

  /**
   * The session whose pane the prompt check reads for `agent`, and whose reads count: the agent's session (matched as a
   * stalled agent's is), and, while a stall or a prompt of it is listed, only the session that item is bound to (and for
   * a prompt, the one the broker read it on). A session that took the name or the match meanwhile is never read in that
   * one's place, so its screen never tells of the agent's turn either.
   */
  private checkedSession(agent: Agent, match: SessionMatch, at: number): ReportedSession | undefined {
    const session = agentSession(agent, match);
    if (!session) return undefined;
    const identity = sessionIdentity(session);
    const stall = this.deps.activity.stall(agent, at);
    const stallBound = stall ? this.boundSessions.get(`stalled:${agent.id}:${stall.since}`) : undefined;
    if (stallBound !== undefined && stallBound !== identity) return undefined;
    const prompt = this.deps.activity.prompt(agent, at);
    if (!prompt) return session;
    const bound = this.boundSessions.get(`prompt:${agent.id}:${prompt.since}`);
    return (bound === undefined || bound === identity) && (prompt.session === null || prompt.session === identity) ? session : undefined;
  }

  private liveAgents(): Agent[] {
    return this.deps.identity.listAgents(this.deps.identity.getAgent("human"))
      .filter(agent => agent.removedAt === undefined && agent.archivedAt === undefined);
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
      WHERE j.finished_revision IS NOT NULL AND j.seen_revision IS NOT j.finished_revision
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

  /**
   * The daily backups, while Server.app reports that they fail: listed at once, since a failed run is tried again only an
   * hour later, and a backups folder in use fails every run until Human acts.
   */
  private backupProblem(): NeedsYouBackup | null {
    const problem = this.deps.backupStatus.problem;
    if (!problem) return null;
    const { since, ...rest } = problem;
    return { kind: "backup", id: `backup:${since}`, since, problem: rest, lastBackupAt: this.deps.backupStatus.lastBackupAt };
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

/** A session as an item binds it, and as a read of its pane counts: its host, name and creation time. */
function sessionIdentity(session: { name: string; host?: string | null; createdAt: number }): string {
  return `${sessionKey(session)}@${session.createdAt}`;
}

/**
 * What says that an agent of the session's project joined from `session` (docs/needs-you.md#not-joined), `agent` being
 * the agent its launch recorded (null for a new agent) and `joins` when each agent last joined, as the join itself
 * recorded it (the server's clock, whatever the heartbeat's throttle left of its last contact):
 *
 * - `certain`: an agent whose last join reported the session's name, when this is the only session of that name the
 *   broker lists that its record allows to be that agent's (its project, no other agent's name) and that tmux created
 *   before that join; or the agent the launch recorded, reporting no session (a CLI that does not pass the label on),
 *   when this is the only session recorded for it that tmux created before its last join. A heartbeat proves nothing:
 *   an agent heard from on one host says nothing of a session made since on another under the same name.
 * - `likely`, a guess: the agent the launch recorded, reporting no session, joined after several of its sessions
 *   started; or, for a new agent's launch, an agent new to the project since tmux created the session, reporting no
 *   session, that no listed session's launch was for (`named`) and no template reserved: it may be the one it started.
 * - null: nothing does.
 *
 * A session of this Mac's tmux reads the server's clock; a host's is allowed SESSION_CLOCK_SKEW_MS for its own, as the
 * disconnected match allows it. None for a local session: a relaunch made just after its agent was last heard from is
 * no join.
 */
function joinEvidence(session: ReportedSession, sessions: ReportedSession[], own: Agent[], agent: Agent | null,
  joins: Map<string, number>, named: Set<string>): "certain" | "likely" | null {
  const before = (entry: ReportedSession, time: number) => entry.createdAt <= time + (entry.host ? SESSION_CLOCK_SKEW_MS : 0);
  for (const entry of own) {
    const joined = joins.get(entry.id);
    if (entry.pending || entry.terminalSession !== session.name || joined === undefined) continue;
    const candidates = sessions.filter(other => other.name === session.name && other.project === session.project &&
      (other.agent === null || other.agent.toLowerCase() === entry.name.toLowerCase()) && before(other, joined));
    if (candidates.length === 1 && candidates[0] === session) return "certain";
  }
  const joined = agent && !agent.pending && !agent.terminalSession ? joins.get(agent.id) : undefined;
  if (agent && joined !== undefined) {
    const candidates = sessions.filter(other => other.project === session.project && other.agent?.toLowerCase() === agent.name.toLowerCase() &&
      before(other, joined));
    if (candidates.includes(session)) return candidates.length === 1 ? "certain" : "likely";
  }
  return agent === null && own.some(entry => !entry.pending && !entry.terminalSession && !entry.templateId &&
    !named.has(entry.name.toLowerCase()) && before(session, entry.createdAt)) ? "likely" : null;
}

/** How long Not joined keeps what it knows of a host's session its host no longer lists, and how much it keeps at most. */
const KEPT_SESSION_MS = 7 * 24 * 60 * 60_000;
const KEPT_SESSION_LIMIT = 4096;

/**
 * Whether what Not joined keeps of a session (`kept`) can go: not when the broker lists it (`present`, by
 * sessionIdentity). A session of this Mac's tmux that is not listed has ended. A host lists none of its sessions while it
 * cannot be reached, so a host's session goes only once the host lists another session under its name (`names`, by
 * sessionKey: it was replaced), or once it has not been listed for KEPT_SESSION_MS.
 */
function forgets(identity: string, kept: KeptSession, present: Set<string>, names: Set<string>, at: number): boolean {
  if (present.has(identity)) return false;
  return kept.host === null || names.has(sessionKey(kept)) || at - kept.listedAt > KEPT_SESSION_MS;
}

/** At most KEPT_SESSION_LIMIT kept: the ones listed longest ago go first. */
function bound(kept: Map<string, { listedAt: number }>): void {
  if (kept.size <= KEPT_SESSION_LIMIT) return;
  const oldest = [...kept].sort((a, b) => a[1].listedAt - b[1].listedAt).slice(0, kept.size - KEPT_SESSION_LIMIT);
  for (const [identity] of oldest) kept.delete(identity);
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

/**
 * A failing backup's notice: what went wrong, then the command's reason (a folder in use is said in fixed words) and
 * what to do.
 */
function backupNotice(item: NeedsYouBackup): NeedsYouNotice {
  const message = item.problem.message;
  const reason = item.problem.kind === "folder-in-use" ? "" : `${message}${/[.!?…]$/.test(message) ? "" : "."} `;
  return { id: item.id, title: noticeText(backupHeadline(item.problem), 120),
    body: noticeText(`${reason}${backupRemedy(item.problem)}`, 240) };
}

function questionNotice(set: QuestionDigest, project: string): NeedsYouNotice {
  const first = set.questions[0] ?? set.body;
  // An authorization request's one question is the action and what the agent wants to do with it. One the rules left to
  // a brain says first why it came to Human instead, so the words that may be cut are the agent's.
  const escalated = set.escalated ? `${set.escalated.from} ${set.escalated.reason === "offline" ? "is offline or out of the conversation" : "did not answer"} · ` : "";
  return { id: `question:${set.id}`, title: noticeText(`${set.authorName} ${set.authorization ? "asks for authorization" : "asks"} · ${project}`, 120),
    body: noticeText(`${escalated}${first}${set.questions.length > 1 ? ` (+${set.questions.length - 1} more)` : ""}`, 240) };
}

function itemNotice(item: Exclude<NeedsYouItem, { kind: "question" }>, project: string): NeedsYouNotice {
  const title = (text: string) => noticeText(`${text} · ${project}`, 120);
  if (item.kind === "blocked")
    return { id: item.id, title: title(`${item.worker.name} is blocked`), body: noticeText(item.needed || item.task.objective, 240) };
  if (item.kind === "prompt") {
    // The hook's words reach the server as the agent session's own report: said as such until the screen shows them.
    return { id: item.id, title: title(`${item.agent.name} is waiting at its terminal`),
      body: noticeText(item.source === "hook" ? `Its session reports: ${item.text}` : item.text, 240) };
  }
  if (item.kind === "stalled") {
    const mail = `${item.queued} message${item.queued === 1 ? " waits" : "s wait"} for it`;
    return { id: item.id, title: title(`${item.agent.name} is not listening`),
      body: noticeText(`${mail}, and it is not waiting for mail. Wake it up or resume it in Needs you.`, 240) };
  }
  const where = item.session.host ? ` on ${item.session.host.label}` : "";
  if (item.kind === "unjoined") {
    const reason = item.reason;
    return { id: item.id, title: title(`${item.agent?.name ?? "A new agent"} has not joined`),
      body: noticeText(reason?.state === "login" ? `Its terminal shows a login problem: ${reason.text}`
        : reason?.state === "prompt" ? `Its terminal shows a prompt: ${reason.text}`
          : reason?.state === "exited" ? `Its CLI exited in ${item.session.name}${where}: only a shell is left. Open its terminal in Needs you.`
            : `Its session ${item.session.name}${where} started, but nothing joined from it. Open its terminal in Needs you.`, 240) };
  }
  return { id: item.id, title: title(`${item.agent.name} is disconnected`),
    body: noticeText(`Its session ${item.session.name}${where} is still open. Resume or stop it in Needs you.`, 240) };
}
