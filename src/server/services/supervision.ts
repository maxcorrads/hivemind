import { authorizationOutcome } from "../../shared/authorization.ts";
import type { QuestionChoice } from "../../shared/questions.ts";
import {
  ALLOWED_BY_RULE_UNAVAILABLE, SUPERVISION_KINDS, SUPERVISION_WINDOW_DAYS, SUPERVISION_WINDOWS,
  STATUS_CHECK_MAX_CHARS, WAKE_UP_EFFECT_MS, WAKE_UP_OUTCOMES, isStatusCheck, percentile, type EpisodeKind, type EpisodeOutcome,
  type SupervisionKind, type SupervisionMetrics, type SupervisionStats, type SupervisionView, type Timing, type WakeUpOutcome,
} from "../../shared/supervision.ts";
import { emptyBlockStats, estimateBlockReason } from "../../shared/template-stats.ts";
import { BLOCK_REASONS, LEGACY_CLAIM_ACTIONS, type BlockReason } from "../../shared/tasks.ts";
import { HUMAN_ID, HiveError, type Agent } from "../../shared/types.ts";
import type { Core, ProjectDirectory } from "./ports.ts";
import { REACHABLE } from "./questions.ts";
import { median } from "./template-stats.ts";

export type SupervisionDeps = Core & { readonly projects: Pick<ProjectDirectory, "listProjects"> };

const DAY_MS = 24 * 60 * 60 * 1000;
const LONGEST_DAYS = Math.max(...Object.values(SUPERVISION_WINDOW_DAYS));
/**
 * Task events that change nothing for a blocked task (or one paused before #474), as SQL: another block, a checkpoint and
 * the advisory claims of old history. The walk from a block (`blocks`) reads the others.
 */
const UNCHANGED = ["block", "checkpoint", ...LEGACY_CLAIM_ACTIONS].map(type => `'${type}'`).join(", ");
/** The steps of a hard pause before #474: Human's pause asked the worker's session to stop, then saw it closed. */
const HARD_STOP = new Set(["hard_stop_requested", "hard_stopped"]);
/**
 * The task events that could follow a pause before #474, until a resume or Human's cancel ended it (`UNCHANGED` apart).
 * A brain's cancel (#541) came after the upgrade had ended every pause, so it is not one of them (`whilePaused`).
 */
const WHILE_PAUSED = new Set(["pause", "resume", "cancel", "launch", ...HARD_STOP]);
/** The walk from a block reads a task's events this many at a time: most waits end within the first. */
const WALK_PAGE = 16;
/**
 * The task events by which Human, not an agent, takes a task out of blocked: its task controls (a pause in history from
 * before #474), when Human sent them (`humanControl`). The assigning brain cancels with the same event (#541).
 */
const HUMAN_CONTROLS = new Set(["pause", "cancel"]);
/** Channels whose untargeted mail reaches their members (notificationRoute): there it is to agents if an agent is there. */
const MEMBER_MAIL = new Set(["dm", "private", "brains"]);

/** A task event the walk from a block reads, and who sent it. */
type WalkEvent = { position: number; messageId: string; requestId: string; actorId: string; type: string; mode: string | null;
  state: string | null; of: string | null };
const humanControl = (event: WalkEvent) => HUMAN_CONTROLS.has(event.type) && event.actorId === HUMAN_ID;
const whilePaused = (event: WalkEvent) => WHILE_PAUSED.has(event.type) && (event.type !== "cancel" || event.actorId === HUMAN_ID);
/** A short message's body is read for the status-check words; longer ones only count. */
const STATUS_CHECK_READ_CHARS = STATUS_CHECK_MAX_CHARS * 4;

/** One window of one scope while it is being counted: durations are kept until the medians are taken. */
type Tally = Omit<SupervisionMetrics, "resolution"> & {
  resolution: Record<SupervisionKind, { appeared: number; waiting: number; untimed: number; byYou: number[]; otherwise: number[] }>;
};
/** What became of one item: still waiting, resolved by Human or otherwise after `ms`, or ended without a time. */
type Fate = "waiting" | "untimed" | { by: "byYou" | "otherwise"; ms: number };
/** Counts an item of `projectId` that appeared at `at` in every window and scope it belongs to. */
type Count = (projectId: string | null, at: number, count: (tally: Tally) => void) => void;

const blockReason = (reason: unknown): BlockReason | null =>
  typeof reason === "string" && (BLOCK_REASONS as readonly string[]).includes(reason) ? reason as BlockReason : null;

function emptyTally(): Tally {
  return {
    resolution: Object.fromEntries(SUPERVISION_KINDS.map(kind => [kind, { appeared: 0, waiting: 0, untimed: 0, byYou: [] as number[],
      otherwise: [] as number[] }])) as Tally["resolution"],
    authorizations: { asked: 0, approved: 0, denied: 0, inWords: 0, waiting: 0, closed: 0,
      brain: { asked: 0, approved: 0, denied: 0, waiting: 0, escalated: 0 } },
    questions: { asked: 0, answered: 0, waiting: 0, closed: 0 },
    statusChecks: { messages: 0, statusChecks: 0, share: null },
    tasks: { tasks: 0, reviewed: 0, reworked: 0, reworkShare: null, blocks: { total: 0, estimated: 0, byReason: emptyBlockStats().byReason } },
    notListening: { episodes: 0, wokenEpisodes: 0, endedAfterWakeUp: 0,
      wakeUps: { total: 0, ...Object.fromEntries(WAKE_UP_OUTCOMES.map(outcome => [outcome, 0])) as Record<WakeUpOutcome, number> } },
  };
}

/** Counts one item of `kind` that appeared, and what became of it. */
function appeared(tally: Tally, kind: SupervisionKind, fate: Fate): void {
  const entry = tally.resolution[kind];
  entry.appeared++;
  if (fate === "waiting") entry.waiting++;
  else if (fate === "untimed") entry.untimed++;
  else entry[fate.by].push(Math.max(0, fate.ms));
}

const timing = (durations: number[]): Timing =>
  ({ count: durations.length, medianMs: median(durations), p90Ms: percentile(durations, 0.9) });

function finish(tally: Tally): SupervisionMetrics {
  return {
    ...tally,
    resolution: Object.fromEntries(SUPERVISION_KINDS.map(kind => {
      const entry = tally.resolution[kind];
      return [kind, { appeared: entry.appeared, waiting: entry.waiting, byYou: timing(entry.byYou), otherwise: timing(entry.otherwise),
        untimed: entry.untimed }];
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
        unavailable: { allowedByRule: ALLOWED_BY_RULE_UNAVAILABLE },
      };
    }, { immediate: false });
  }

  /**
   * Question sets and authorization requests asked since `start`: answered by Human (with the time it took), still
   * waiting (an answer can reach the agent), or closed unanswered. Each decision is its author's (the answer's message):
   * an authorization request the rules left to a brain (`approver_id`) that the brain decided, or that still waits for
   * it, never reached Needs you, so it counts among the brains' figures and not in the time to resolution. One that
   * escalated is Human's from then on: it appeared in Needs you when it escalated, so its time to resolution counts in
   * the windows of its escalation, timed from it (a request asked before `start` included, through
   * `idx_question_sets_escalated`), while the request counts in the windows it was asked in. One Human decided before
   * the brain did appeared when it was asked, and is timed from then.
   */
  private questions(start: number, tally: Count): void {
    const rows = this.db.prepare(`SELECT q.created_at AS createdAt, q.answered_at AS answeredAt, q.answer, c.project_id AS projectId,
        q.authorization IS NOT NULL AS authorization, q.approver_id IS NOT NULL AS leftToBrain, q.escalated_at AS escalatedAt,
        am.author_id AS answeredBy,
        CASE WHEN q.answered_at IS NULL AND a.id IS NOT NULL AND ${REACHABLE} THEN 1 ELSE 0 END AS waiting
      FROM question_sets q CROSS JOIN messages m ON m.id = q.message_id JOIN channels c ON c.id = m.channel_id
        LEFT JOIN agents a ON a.id = q.asker_id LEFT JOIN messages am ON am.id = q.answer_message_id
      WHERE q.created_at >= ? OR q.escalated_at >= ?`).all(start, start) as Array<{ createdAt: number; answeredAt: number | null;
        answer: string | null; projectId: string | null; authorization: number; leftToBrain: number; escalatedAt: number | null;
        answeredBy: string | null; waiting: number }>;
    for (const row of rows) {
      const kind: SupervisionKind = row.authorization ? "authorization" : "question";
      const answers = row.answer === null ? null : JSON.parse(row.answer) as QuestionChoice[];
      // A brain's decision is posted by that brain; Human's by Human.
      const byBrain = answers !== null && row.answeredBy !== null && row.answeredBy !== HUMAN_ID;
      // Left to a brain and neither escalated nor decided by Human: it is the brain's, and never reached Needs you.
      const withBrain = Boolean(row.leftToBrain) && row.escalatedAt === null && (answers === null || byBrain);
      // When it reached Needs you: its escalation, else when it was asked.
      const reached = Number(row.escalatedAt ?? row.createdAt);
      const fate: Fate = row.answeredAt !== null ? { by: "byYou", ms: Number(row.answeredAt) - reached }
        : row.waiting ? "waiting" : "untimed";
      if (!withBrain) tally(row.projectId, reached, entry => appeared(entry, kind, fate));
      tally(row.projectId, Number(row.createdAt), entry => {
        if (kind === "question") {
          entry.questions.asked++;
          if (answers) entry.questions.answered++; else if (row.waiting) entry.questions.waiting++; else entry.questions.closed++;
          return;
        }
        const brain = entry.authorizations.brain;
        entry.authorizations.asked++;
        if (row.leftToBrain) brain.asked++;
        if (row.escalatedAt !== null) brain.escalated++;
        if (!answers) {
          if (!row.waiting) entry.authorizations.closed++;
          else if (withBrain) brain.waiting++;
          else entry.authorizations.waiting++;
          return;
        }
        const outcome = authorizationOutcome(answers[0]!);
        const decided = byBrain ? brain : entry.authorizations;
        if (outcome === "approved") decided.approved++;
        else if (outcome === "denied") decided.denied++;
        else entry.authorizations.inWords++;
      });
    }
  }

  /**
   * The blocks workers raised since `start`, by reason (estimated from the text when the worker gave none), and how long
   * each blocked task waited in Needs you: from the block that made it blocked to the event that took it out of Needs you
   * for good. A block while already blocked starts nothing, and neither does a relaunch of its worker (a `launch` event,
   * a wider profile or another model): the task stays blocked. The wait is Human's own resolution when Human's task
   * control ended it (a cancel), otherwise the worker's or the brain's (accept, result, revise, the brain's own cancel,
   * #541). A task no longer blocked without such an event (old history) has no duration.
   *
   * History from before #474 may hold Human's pauses: a pause took the task out, but a resume that put it back to blocked
   * (at once when the pause was soft, once the worker relaunched when it was hard) continued the same wait, as Needs you
   * listed it again under the same block, and a cancel ended it as Human's at the pause. A pause neither ended was one
   * migration 72 (drop_task_pause_and_dependencies) ended without an event: it cancelled a hard pause whose stop was
   * asked and that no resume was relaunching, which ended the wait as Human's at the pause, and put any other back to
   * blocked, like a resume: the same wait goes on, to the next event that takes the task out (its task's state when
   * there is none). A resume relaunching then settled after the upgrade, as a relaunch (`relaunchOutcome`): even one
   * that failed had found the task blocked again.
   *
   * Only the events between a block and its end are read: each block's task events are found through
   * `idx_task_events_block`, and the walk from it by its task (`task_event_task`), a page at a time.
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
    const page = this.db.prepare(`SELECT rowid AS position, message_id AS messageId, request_id AS requestId, actor_id AS actorId,
        json_extract(envelope,'$.action.type') AS type, json_extract(envelope,'$.action.mode') AS mode,
        json_extract(envelope,'$.action.state') AS state, json_extract(envelope,'$.action.requestId') AS "of"
      FROM task_events WHERE task_id = ? AND rowid > ? AND json_extract(envelope,'$.action.type') NOT IN (${UNCHANGED})
      ORDER BY rowid LIMIT ${WALK_PAGE}`);
    const states = new Map((this.db.prepare(`SELECT id, json_extract(snapshot,'$.state') AS state FROM task_records
      WHERE id IN (SELECT value FROM json_each(?))`).all(list) as Array<{ id: string; state: string }>).map(row => [row.id, row.state]));
    /**
     * The wait that begins with the block at `position`: the event that took the task out of Needs you for good (null
     * while it is still blocked, or for old history), whether the task is blocked at the end of its events, and the
     * position past which another block starts a new wait.
     */
    const walk = (taskId: string, position: number): { left: WalkEvent | null; blocked: boolean; until: number } => {
      let left: WalkEvent | null = null;
      /** While the task is paused: how, whether its hard stop was asked, and the hard resume that waits for its relaunch. */
      let paused: { mode: string | null; stopped: boolean; resume: string | null } | null = null;
      for (let cursor = position; ;) {
        const events = page.all(taskId, cursor) as WalkEvent[];
        for (const event of events) {
          cursor = Number(event.position);
          if (paused && !whilePaused(event)) {
            // Migration 72 had ended the pause: Human's when it cancelled the task, else blocked again under this block.
            if (paused.mode === "hard" && paused.stopped && paused.resume === null) return { left, blocked: false, until: cursor };
            paused = null;
            left = null;
          }
          if (!paused) {
            // A relaunch with a wider profile, or a hard stop's step: still blocked.
            if (event.type === "launch" || HARD_STOP.has(event.type)) continue;
            left = event;
            if (event.type !== "pause") return { left, blocked: false, until: cursor };
            paused = { mode: event.mode, stopped: false, resume: null };
          } else if (event.type === "cancel") return { left, blocked: false, until: cursor };
          else if (HARD_STOP.has(event.type)) paused.stopped = true;
          else if (event.type === "resume") {
            if (paused.mode === "soft") { paused = null; left = null; } else paused.resume = event.requestId;
          } else if (event.type === "launch" && paused.resume !== null && event.of === paused.resume) {
            // Its outcome came after migration 72 when the relaunch wrote it (`relaunchOutcome`, as `resumeOutcome` no
            // longer could): the migration had found the resume starting and put the task back to blocked, failed or not.
            if (event.state === "launched" || event.requestId === `${paused.resume}.relaunch.${event.state}`) { paused = null; left = null; }
            else paused.resume = null;
          }
          // Anything else while paused (a hard stop retried, another launch's outcome) leaves it paused.
        }
        if (events.length < WALK_PAGE) {
          // A pause migration 72 ended with nothing after it: blocked again (the wait goes on), else cancelled (Human's).
          if (paused && states.get(taskId) === "blocked") return { left: null, blocked: true, until: Infinity };
          return { left, blocked: !paused, until: Infinity };
        }
      }
    };
    // Each wait that began with a block in the window, and the event that ended it (null: none yet).
    const episodes: Array<{ block: (typeof blocks)[number]; left: WalkEvent | null; waiting: boolean }> = [];
    let task: string | null = null, until = -Infinity;
    for (const block of all) {
      const position = Number(block.position);
      if (block.taskId !== task) { task = block.taskId; until = -Infinity; }
      if (position < until) continue;
      const end = walk(block.taskId, position);
      until = end.until;
      const started = inWindow.get(position);
      if (started) episodes.push({ block: started, left: end.left, waiting: end.blocked && states.get(block.taskId) === "blocked" });
    }
    const ends = episodes.flatMap(episode => episode.left ? [episode.left.messageId] : []);
    const times = new Map((ends.length ? this.db.prepare(`SELECT id, created_at AS at FROM messages
      WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ends)) as Array<{ id: string; at: number }> : [])
      .map(row => [row.id, Number(row.at)]));
    for (const episode of episodes) {
      const ended = episode.left ? times.get(episode.left.messageId) : undefined;
      const fate: Fate = ended !== undefined
        ? { by: humanControl(episode.left!) ? "byYou" : "otherwise", ms: ended - Number(episode.block.at) }
        : episode.waiting ? "waiting" : "untimed";
      tally(episode.block.projectId, Number(episode.block.at), entry => appeared(entry, "blocked", fate));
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
   * Human's chat messages to agents since `start` (not join notices, answers, task controls or launches), through
   * `idx_messages_human_chat`, and the short status checks among them. A message is to agents when delivery takes it to
   * one (notificationRoute): it mentions or targets an agent, or it is untargeted in a DM, or in a private channel or
   * #brains that an agent is a member of or has written in. Untargeted chat in a public channel wakes nobody.
   */
  private statusChecks(start: number, tally: Count): void {
    const rows = this.db.prepare(`SELECT c.project_id AS projectId, m.channel_id AS channelId, c.type, m.created_at AS at,
        m.mentions, m.recipients, CASE WHEN length(m.body) <= ? THEN m.body END AS body
      FROM messages m JOIN channels c ON c.id = m.channel_id
      WHERE m.author_id = 'human' AND m.kind = 'chat' AND m.created_at >= ? AND m.event_type IS NULL`).all(STATUS_CHECK_READ_CHARS, start) as
      Array<{ projectId: string | null; channelId: string; type: string; at: number; mentions: string; recipients: string;
        body: string | null }>;
    const audience = new Map<string, boolean>();
    const withAgents = this.db.prepare(`SELECT EXISTS (SELECT 1 FROM channel_members WHERE channel_id = ?1 AND agent_id != '${HUMAN_ID}')
      OR EXISTS (SELECT 1 FROM messages WHERE channel_id = ?1 AND author_id != '${HUMAN_ID}') AS agents`);
    /** Whether untargeted mail in the channel reaches an agent: always in a DM (Human's are with agents), else if one is there. */
    const reaches = (channelId: string, type: string): boolean => {
      if (!MEMBER_MAIL.has(type)) return false;
      if (type === "dm") return true;
      let found = audience.get(channelId);
      if (found === undefined) audience.set(channelId, found = Boolean((withAgents.get(channelId) as { agents: number }).agents));
      return found;
    };
    const names = (ids: string) => (JSON.parse(ids) as unknown[]).some(id => typeof id === "string" && id !== HUMAN_ID);
    for (const row of rows) {
      if (!names(row.mentions) && !names(row.recipients) && (row.recipients !== "[]" || !reaches(row.channelId, row.type))) continue;
      const check = row.body !== null && isStatusCheck(row.body);
      tally(row.projectId, Number(row.at), entry => {
        entry.statusChecks.messages++;
        if (check) entry.statusChecks.statusChecks++;
      });
    }
  }

  /**
   * The episodes Needs you listed since `start` (not listening, disconnected sessions, host problems): from when it
   * listed each to when it left with its problem over (outcome `resolved`). A not-listening one is Human's resolution when
   * the agent listened again within WAKE_UP_EFFECT_MS of a wake-up whose line was sent; any other is not attributed. One
   * that left otherwise (its agent or host gone, a threshold raised, a restart) is counted, not timed. The clicks of Wake
   * up count by when each was made, through `idx_needs_you_wake_ups_at`.
   */
  private episodes(start: number, tally: Count): void {
    const episodes = this.db.prepare(`SELECT id, kind, project_id AS projectId, listed_at AS listedAt, resolved_at AS resolvedAt, outcome
      FROM needs_you_episodes WHERE listed_at >= ?`).all(start) as Array<{ id: string; kind: EpisodeKind; projectId: string | null;
        listedAt: number; resolvedAt: number | null; outcome: EpisodeOutcome | null }>;
    const sent = new Map<string, number[]>();
    for (const row of this.db.prepare(`SELECT w.episode_id AS episodeId, w.at FROM needs_you_episodes e
      CROSS JOIN needs_you_wake_ups w ON w.episode_id = e.id WHERE e.listed_at >= ? AND w.outcome = 'sent'`).all(start) as
      Array<{ episodeId: string; at: number }>) {
      sent.set(row.episodeId, [...sent.get(row.episodeId) ?? [], Number(row.at)]);
    }
    for (const episode of episodes) {
      const listedAt = Number(episode.listedAt);
      const ended = episode.outcome === "resolved" ? Number(episode.resolvedAt) : null;
      const lines = sent.get(episode.id) ?? [];
      const woken = episode.kind === "stalled" && ended !== null && lines.some(at => at <= ended && ended - at <= WAKE_UP_EFFECT_MS);
      const fate: Fate = episode.resolvedAt === null ? "waiting" : ended === null ? "untimed"
        : { by: woken ? "byYou" : "otherwise", ms: ended - listedAt };
      tally(episode.projectId, listedAt, entry => {
        appeared(entry, episode.kind, fate);
        if (episode.kind !== "stalled") return;
        entry.notListening.episodes++;
        if (lines.length) entry.notListening.wokenEpisodes++;
        if (woken) entry.notListening.endedAfterWakeUp++;
      });
    }
    for (const click of this.db.prepare(`SELECT w.at, w.outcome, e.project_id AS projectId
      FROM needs_you_wake_ups w INDEXED BY idx_needs_you_wake_ups_at JOIN needs_you_episodes e ON e.id = w.episode_id
      WHERE w.at >= ?`).all(start) as Array<{ at: number; outcome: WakeUpOutcome; projectId: string | null }>) {
      tally(click.projectId, Number(click.at), entry => {
        entry.notListening.wakeUps.total++;
        entry.notListening.wakeUps[click.outcome]++;
      });
    }
  }
}
