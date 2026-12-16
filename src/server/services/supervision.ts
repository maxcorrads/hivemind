import { authorizationOutcome } from "../../shared/authorization.ts";
import type { QuestionChoice } from "../../shared/questions.ts";
import {
  ALLOWED_BY_RULE_UNAVAILABLE, APPROVED_BY_BRAIN_UNAVAILABLE, SUPERVISION_KINDS, SUPERVISION_WINDOW_DAYS, SUPERVISION_WINDOWS,
  STATUS_CHECK_MAX_CHARS, WAKE_UP_EFFECT_MS, WAKE_UP_OUTCOMES, isStatusCheck, percentile, type EpisodeKind,
  type SupervisionKind, type SupervisionMetrics, type SupervisionStats, type SupervisionView, type WakeUpOutcome,
} from "../../shared/supervision.ts";
import { emptyBlockStats, estimateBlockReason } from "../../shared/template-stats.ts";
import { BLOCK_REASONS, LEGACY_CLAIM_ACTIONS, type BlockReason } from "../../shared/tasks.ts";
import { HiveError, type Agent } from "../../shared/types.ts";
import type { Core, ProjectDirectory } from "./ports.ts";
import { REACHABLE } from "./questions.ts";
import { median } from "./template-stats.ts";

export type SupervisionDeps = Core & { readonly projects: Pick<ProjectDirectory, "listProjects"> };

const DAY_MS = 24 * 60 * 60 * 1000;
const LONGEST_DAYS = Math.max(...Object.values(SUPERVISION_WINDOW_DAYS));
/**
 * Task events that leave a blocked task blocked, as SQL: another block, a checkpoint, a launch outcome (a relaunch with a
 * wider profile) and the advisory claims of old history. Any other event (accept, result, revise, pause, cancel…) ends it.
 */
const KEEPS_BLOCKED = ["block", "checkpoint", "launch", ...LEGACY_CLAIM_ACTIONS].map(type => `'${type}'`).join(", ");
/** A short message's body is read for the status-check words; longer ones only count. */
const STATUS_CHECK_READ_CHARS = STATUS_CHECK_MAX_CHARS * 4;

/** One window of one scope while it is being counted: durations are kept until the medians are taken. */
type Tally = Omit<SupervisionMetrics, "resolution"> & {
  resolution: Record<SupervisionKind, { appeared: number; waiting: number; durations: number[] }>;
};
/** Counts an item of `projectId` that appeared at `at` in every window and scope it belongs to. */
type Count = (projectId: string | null, at: number, count: (tally: Tally) => void) => void;

const blockReason = (reason: unknown): BlockReason | null =>
  typeof reason === "string" && (BLOCK_REASONS as readonly string[]).includes(reason) ? reason as BlockReason : null;

function emptyTally(): Tally {
  return {
    resolution: Object.fromEntries(SUPERVISION_KINDS.map(kind => [kind, { appeared: 0, waiting: 0, durations: [] as number[] }])) as
      Tally["resolution"],
    authorizations: { asked: 0, approved: 0, denied: 0, inWords: 0, waiting: 0, closed: 0 },
    questions: { asked: 0, answered: 0, waiting: 0, closed: 0 },
    statusChecks: { messages: 0, statusChecks: 0, share: null },
    tasks: { tasks: 0, reviewed: 0, reworked: 0, reworkShare: null, blocks: { total: 0, estimated: 0, byReason: emptyBlockStats().byReason } },
    notListening: { episodes: 0, wokenEpisodes: 0, endedAfterWakeUp: 0,
      wakeUps: { total: 0, ...Object.fromEntries(WAKE_UP_OUTCOMES.map(outcome => [outcome, 0])) as Record<WakeUpOutcome, number> } },
  };
}

function finish(tally: Tally): SupervisionMetrics {
  return {
    ...tally,
    resolution: Object.fromEntries(SUPERVISION_KINDS.map(kind => {
      const entry = tally.resolution[kind];
      return [kind, { appeared: entry.appeared, resolved: entry.durations.length, waiting: entry.waiting,
        medianMs: median(entry.durations), p90Ms: percentile(entry.durations, 0.9) }];
    })) as SupervisionMetrics["resolution"],
    statusChecks: { ...tally.statusChecks,
      share: tally.statusChecks.messages ? tally.statusChecks.statusChecks / tally.statusChecks.messages : null },
    tasks: { ...tally.tasks, reworkShare: tally.tasks.tasks ? tally.tasks.reworked / tally.tasks.tasks : null },
  };
}

/**
 * Supervision statistics for Human (docs/supervision.md): per project and over all projects, for the last 7, 30 and 90
 * days, from one read of the last 90 days. Every item counts in the windows it appeared in. The reads are indexed and,
 * but for the block events (every one, through `idx_task_events_block`: they are few), bounded by the window: question
 * sets, the events of each blocked task from its block to its end, the tasks assigned and their reviews
 * (`idx_task_events_review`, which holds each decision), Human's chat messages (`idx_messages_human_chat`), and the
 * episodes Needs you recorded with their wake-ups. Nothing is stored.
 */
export class SupervisionStatistics {
  constructor(private readonly deps: SupervisionDeps) {}
  private get db() { return this.deps.storage.db; }

  view(actor: Agent, now = Date.now()): SupervisionView {
    if (actor.role !== "human") throw new HiveError(403, "Only Human reads supervision statistics");
    const start = now - LONGEST_DAYS * DAY_MS;
    return this.deps.storage.transaction(() => {
      const projects = this.deps.projects.listProjects();
      const scopes = new Map<string | null, Record<string, Tally>>([null, ...projects.map(project => project.id)]
        .map(id => [id, Object.fromEntries(SUPERVISION_WINDOWS.map(window => [window, emptyTally()]))]));
      /** Applies `count` to every window `at` falls in, over all projects and in its project's own. */
      const tally: Count = (projectId, at, count) => {
        for (const window of SUPERVISION_WINDOWS) {
          if (at < now - SUPERVISION_WINDOW_DAYS[window] * DAY_MS) continue;
          count(scopes.get(null)![window]!);
          const own = projectId === null ? undefined : scopes.get(projectId)?.[window];
          if (own) count(own);
        }
      };
      this.questions(start, tally);
      this.blocks(start, tally);
      this.tasks(start, tally);
      this.statusChecks(start, tally);
      this.episodes(start, tally);
      const stats = (id: string | null): SupervisionStats =>
        Object.fromEntries(SUPERVISION_WINDOWS.map(window => [window, finish(scopes.get(id)![window]!)])) as SupervisionStats;
      const first = this.db.prepare("SELECT MIN(listed_at) AS at FROM needs_you_episodes").get() as { at: number | null };
      return {
        computedAt: now, overall: stats(null),
        projects: projects.map(project => ({ project: { id: project.id, slug: project.slug, name: project.name }, stats: stats(project.id) })),
        episodesSince: first.at === null ? null : Number(first.at),
        unavailable: { allowedByRule: ALLOWED_BY_RULE_UNAVAILABLE, approvedByBrain: APPROVED_BY_BRAIN_UNAVAILABLE },
      };
    }, { immediate: false });
  }

  /**
   * Question sets and authorization requests asked since `start`: answered by Human (with the time it took), still
   * waiting (an answer can reach the agent), or closed unanswered.
   */
  private questions(start: number, tally: Count): void {
    const rows = this.db.prepare(`SELECT q.created_at AS createdAt, q.answered_at AS answeredAt, q.answer, c.project_id AS projectId,
        q.authorization IS NOT NULL AS authorization,
        CASE WHEN q.answered_at IS NULL AND a.id IS NOT NULL AND ${REACHABLE} THEN 1 ELSE 0 END AS waiting
      FROM question_sets q CROSS JOIN messages m ON m.id = q.message_id JOIN channels c ON c.id = m.channel_id
        LEFT JOIN agents a ON a.id = q.asker_id
      WHERE q.created_at >= ?`).all(start) as Array<{ createdAt: number; answeredAt: number | null; answer: string | null;
        projectId: string | null; authorization: number; waiting: number }>;
    for (const row of rows) {
      const kind: SupervisionKind = row.authorization ? "authorization" : "question";
      const answers = row.answer === null ? null : JSON.parse(row.answer) as QuestionChoice[];
      tally(row.projectId, Number(row.createdAt), entry => {
        const resolution = entry.resolution[kind];
        resolution.appeared++;
        if (row.answeredAt !== null) resolution.durations.push(Math.max(0, Number(row.answeredAt) - Number(row.createdAt)));
        else if (row.waiting) resolution.waiting++;
        if (kind === "question") {
          entry.questions.asked++;
          if (answers) entry.questions.answered++; else if (row.waiting) entry.questions.waiting++; else entry.questions.closed++;
          return;
        }
        entry.authorizations.asked++;
        if (!answers) { if (row.waiting) entry.authorizations.waiting++; else entry.authorizations.closed++; return; }
        const outcome = authorizationOutcome(answers[0]!);
        if (outcome === "approved") entry.authorizations.approved++;
        else if (outcome === "denied") entry.authorizations.denied++;
        else entry.authorizations.inWords++;
      });
    }
  }

  /**
   * The blocks workers raised since `start`, by reason (estimated from the text when the worker gave none), and how long
   * each blocked task waited: from the block that made it blocked to the first later event that took it out of that
   * state. A block while already blocked starts nothing; a task no longer blocked without such an event (old history)
   * has no duration. Only the events between a block and its end are read: each block's task events are found through
   * `idx_task_events_block`, and each end by its task (`task_event_task`), from the block on.
   */
  private blocks(start: number, tally: Count): void {
    const blocks = this.db.prepare(`SELECT e.task_id AS taskId, e.rowid AS position, m.created_at AS at, c.project_id AS projectId,
        json_extract(e.envelope,'$.action.reason') AS reason, json_extract(e.envelope,'$.action.needed') AS needed
      FROM task_events e INDEXED BY idx_task_events_block JOIN messages m ON m.id = e.message_id
        JOIN task_records t ON t.id = e.task_id JOIN channels c ON c.id = t.channel_id
      WHERE json_extract(e.envelope,'$.action.type') = 'block' AND m.created_at >= ?`).all(start) as Array<{ taskId: string;
        position: number; at: number; projectId: string | null; reason: unknown; needed: string | null }>;
    for (const block of blocks) {
      const explicit = blockReason(block.reason);
      const reason = explicit ?? estimateBlockReason(block.needed ?? "");
      tally(block.projectId, Number(block.at), entry => {
        entry.tasks.blocks.total++;
        entry.tasks.blocks.byReason[reason]++;
        if (!explicit) entry.tasks.blocks.estimated++;
      });
    }
    if (!blocks.length) return;
    const inWindow = new Map(blocks.map(block => [Number(block.position), block]));
    const list = JSON.stringify([...new Set(blocks.map(block => block.taskId))]);
    // Every block of those tasks, earlier ones included: a block in the window may continue an earlier one's episode.
    const all = this.db.prepare(`SELECT task_id AS taskId, rowid AS position FROM task_events INDEXED BY idx_task_events_block
      WHERE json_extract(envelope,'$.action.type') = 'block' AND task_id IN (SELECT value FROM json_each(?))
      ORDER BY task_id, rowid`).all(list) as Array<{ taskId: string; position: number }>;
    const end = this.db.prepare(`SELECT rowid AS position, message_id AS messageId FROM task_events
      WHERE task_id = ? AND rowid > ? AND json_extract(envelope,'$.action.type') NOT IN (${KEEPS_BLOCKED}) ORDER BY rowid LIMIT 1`);
    const states = new Map((this.db.prepare(`SELECT id, json_extract(snapshot,'$.state') AS state FROM task_records
      WHERE id IN (SELECT value FROM json_each(?))`).all(list) as Array<{ id: string; state: string }>).map(row => [row.id, row.state]));
    // Each episode that began with a block in the window, and the message of the event that ended it (null: none yet).
    const episodes: Array<{ block: (typeof blocks)[number]; endedBy: string | null; waiting: boolean }> = [];
    let task: string | null = null, until = -Infinity;
    for (const block of all) {
      const position = Number(block.position);
      if (block.taskId !== task) { task = block.taskId; until = -Infinity; }
      if (position < until) continue;
      const found = end.get(block.taskId, position) as { position: number; messageId: string } | undefined;
      until = found ? Number(found.position) : Infinity;
      const started = inWindow.get(position);
      if (started) episodes.push({ block: started, endedBy: found?.messageId ?? null,
        waiting: !found && states.get(block.taskId) === "blocked" });
    }
    const ends = episodes.flatMap(episode => episode.endedBy ? [episode.endedBy] : []);
    const times = new Map((ends.length ? this.db.prepare(`SELECT id, created_at AS at FROM messages
      WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ends)) as Array<{ id: string; at: number }> : [])
      .map(row => [row.id, Number(row.at)]));
    for (const episode of episodes) {
      const ended = episode.endedBy ? times.get(episode.endedBy) : undefined;
      tally(episode.block.projectId, Number(episode.block.at), entry => {
        const resolution = entry.resolution.blocked;
        resolution.appeared++;
        if (ended !== undefined) resolution.durations.push(Math.max(0, ended - Number(episode.block.at)));
        else if (episode.waiting) resolution.waiting++;
      });
    }
  }

  /**
   * Tasks assigned since `start` (the assignment is the task's own message), and how many were reworked after a review.
   * A task assigned in the window was updated in it too, so `idx_task_updated_page` bounds the read to the window; the
   * reviews come from `idx_task_events_review`, which holds each decision.
   */
  private tasks(start: number, tally: Count): void {
    const tasks = this.db.prepare(`SELECT t.id, c.project_id AS projectId, m.created_at AS at
      FROM task_records t INDEXED BY idx_task_updated_page JOIN channels c ON c.id = t.channel_id JOIN messages m ON m.id = t.id
      WHERE COALESCE(CAST(json_extract(t.snapshot,'$.updatedAt') AS INTEGER),0) >= ? AND m.created_at >= ?`)
      .all(start, start) as Array<{ id: string; projectId: string | null; at: number }>;
    if (!tasks.length) return;
    const reviews = new Map<string, { reviews: number; changes: number }>();
    for (const row of this.db.prepare(`SELECT task_id AS taskId, json_extract(envelope,'$.action.decision') AS decision
      FROM task_events INDEXED BY idx_task_events_review
      WHERE json_extract(envelope,'$.action.type') = 'review' AND task_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(tasks.map(task => task.id))) as Array<{ taskId: string; decision: string }>) {
      const entry = reviews.get(row.taskId) ?? { reviews: 0, changes: 0 };
      entry.reviews++;
      if (row.decision === "changes_requested") entry.changes++;
      reviews.set(row.taskId, entry);
    }
    for (const task of tasks) {
      const reviewed = reviews.get(task.id);
      tally(task.projectId, Number(task.at), entry => {
        entry.tasks.tasks++;
        if (reviewed) entry.tasks.reviewed++;
        if (reviewed?.changes) entry.tasks.reworked++;
      });
    }
  }

  /**
   * Human's chat messages since `start` (not join notices, answers, task controls or launches), through
   * `idx_messages_human_chat`, and the short status checks among them.
   */
  private statusChecks(start: number, tally: Count): void {
    const rows = this.db.prepare(`SELECT c.project_id AS projectId, m.created_at AS at,
        CASE WHEN length(m.body) <= ? THEN m.body END AS body
      FROM messages m JOIN channels c ON c.id = m.channel_id
      WHERE m.author_id = 'human' AND m.kind = 'chat' AND m.created_at >= ? AND m.event_type IS NULL`).all(STATUS_CHECK_READ_CHARS, start) as
      Array<{ projectId: string | null; at: number; body: string | null }>;
    for (const row of rows) {
      const check = row.body !== null && isStatusCheck(row.body);
      tally(row.projectId, Number(row.at), entry => {
        entry.statusChecks.messages++;
        if (check) entry.statusChecks.statusChecks++;
      });
    }
  }

  /**
   * The episodes Needs you listed since `start` (not listening, disconnected sessions, host problems): from when it
   * listed each to when it left, unless the server could not see it end. Not-listening ones with their wake-ups.
   */
  private episodes(start: number, tally: Count): void {
    const episodes = this.db.prepare(`SELECT id, kind, project_id AS projectId, listed_at AS listedAt, resolved_at AS resolvedAt, interrupted
      FROM needs_you_episodes WHERE listed_at >= ?`).all(start) as Array<{ id: string; kind: EpisodeKind; projectId: string | null;
        listedAt: number; resolvedAt: number | null; interrupted: number }>;
    const wakeUps = new Map<string, Array<{ at: number; outcome: WakeUpOutcome }>>();
    for (const row of this.db.prepare(`SELECT w.episode_id AS episodeId, w.at, w.outcome FROM needs_you_episodes e
      CROSS JOIN needs_you_wake_ups w ON w.episode_id = e.id WHERE e.listed_at >= ?`).all(start) as
      Array<{ episodeId: string; at: number; outcome: WakeUpOutcome }>) {
      const list = wakeUps.get(row.episodeId) ?? [];
      list.push({ at: Number(row.at), outcome: row.outcome });
      wakeUps.set(row.episodeId, list);
    }
    for (const episode of episodes) {
      const resolvedAt = episode.resolvedAt === null || episode.interrupted ? null : Number(episode.resolvedAt);
      const clicks = wakeUps.get(episode.id) ?? [];
      const sent = clicks.filter(click => click.outcome === "sent");
      tally(episode.projectId, Number(episode.listedAt), entry => {
        const resolution = entry.resolution[episode.kind];
        resolution.appeared++;
        if (resolvedAt !== null) resolution.durations.push(Math.max(0, resolvedAt - Number(episode.listedAt)));
        else if (episode.resolvedAt === null) resolution.waiting++;
        if (episode.kind !== "stalled") return;
        const notListening = entry.notListening;
        notListening.episodes++;
        if (sent.length) notListening.wokenEpisodes++;
        if (resolvedAt !== null && sent.some(click => click.at <= resolvedAt && resolvedAt - click.at <= WAKE_UP_EFFECT_MS))
          notListening.endedAfterWakeUp++;
        for (const click of clicks) { notListening.wakeUps.total++; notListening.wakeUps[click.outcome]++; }
      });
    }
  }
}
