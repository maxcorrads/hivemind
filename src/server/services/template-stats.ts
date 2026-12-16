import { z } from 'zod';
import { HiveError, type Agent } from '../../shared/types.ts';
import { BLOCK_REASONS, type BlockReason } from '../../shared/tasks.ts';
import {
  ACCOUNT_USAGE_UNAVAILABLE, emptyBlockStats, estimateBlockReason, recordedLaunch, TEMPLATE_STATS_WINDOW_DAYS, TEMPLATE_STATS_WINDOWS,
  type TemplateLaunchSnapshot, type TemplateRevisionStats, type TemplateStats, type TemplateStatsMetrics, type TemplateStatsView,
} from '../../shared/template-stats.ts';
import type { WorkerTemplate } from '../../shared/worker-templates.ts';
import type { WorkerTemplateStore } from '../worker-templates.ts';
import type { Core } from './ports.ts';

type Deps = Core & { workerTemplates: Pick<WorkerTemplateStore, 'list'> };
/** One assign or revise event that gave a task to a worker of one of the templates. */
type AssignmentRow = { template_id: string; agent_id: string; agent_snapshot: string | null; claim_snapshot: string | null;
  task_id: string; assigned_at: number | null; task_worker_id: string | null; task_state: string | null };
/** A task event that statistics read: a worker's own event, a review, or a launch outcome with what that launch ran. */
type EventRow = { task_id: string; actor_id: string; worker_id: string | null; type: string; decision: string | null;
  reason: string | null; needed: string | null; launch_state: string | null; launch_kind: string | null; launch_agent: string | null;
  launch_snapshot: string | null; created_at: number | null };
type Settings = Pick<TemplateLaunchSnapshot, 'revision' | 'software' | 'model' | 'effort'>;

const DAY_MS = 24 * 60 * 60 * 1000;
const FINISHED = new Set(['accepted_complete', 'cancelled', 'rejected']);
const blockReasonSchema = z.enum(BLOCK_REASONS);

/**
 * One task as the workers of one template had it (docs/worker-templates.md#statistics): from the first time one of them
 * was given it until it was accepted, or until it ended or moved to a worker of another template or a fixed worker.
 */
export type TemplateTask = {
  assignedAt: number;
  outcome: 'accepted' | 'open' | 'closed';
  /** When the assigning brain accepted it; null if it was not accepted (or the acceptance message is gone). */
  acceptedAt: number | null;
  reviews: number;
  changesRequested: number;
  blocks: Array<{ reason: BlockReason; estimated: boolean }>;
};

function group<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const list = groups.get(key(item));
    if (list) list.push(item); else groups.set(key(item), [item]);
  }
  return groups;
}

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** The metrics of a set of tasks (docs/worker-templates.md#statistics). */
export function summarizeTasks(tasks: readonly TemplateTask[]): TemplateStatsMetrics {
  const reviewed = tasks.filter(task => task.reviews > 0), blocks = emptyBlockStats();
  for (const block of tasks.flatMap(task => task.blocks)) {
    blocks.total++;
    blocks.byReason[block.reason]++;
    if (block.estimated) blocks.estimated++;
  }
  blocks.perTask = tasks.length ? blocks.total / tasks.length : null;
  const reworked = tasks.filter(task => task.changesRequested > 0).length;
  const reviews = reviewed.reduce((sum, task) => sum + task.reviews, 0);
  return {
    tasks: tasks.length,
    accepted: tasks.filter(task => task.outcome === 'accepted').length,
    open: tasks.filter(task => task.outcome === 'open').length,
    closed: tasks.filter(task => task.outcome === 'closed').length,
    reviewed: reviewed.length, reworked,
    // Over every task: one not reviewed yet has had no change request.
    reworkShare: tasks.length ? reworked / tasks.length : null,
    reviewRounds: reviewed.length ? reviews / reviewed.length : null,
    medianAcceptMs: median(tasks.flatMap(task => task.acceptedAt !== null && task.acceptedAt >= task.assignedAt
      ? [task.acceptedAt - task.assignedAt] : [])),
    blocks,
  };
}

/**
 * Statistics per worker template, for Human (docs/worker-templates.md#statistics). After the project's templates, two
 * indexed reads per request: every assignment of a task to a worker of one of them (`idx_agents_template`, then
 * `idx_task_events_assignee`), with the revision each worker recorded, then the events of those tasks (`task_event_task`)
 * with the time of their message and, for a launch outcome, what that launch ran. Nothing is stored.
 */
export class TemplateStatistics {
  constructor(private readonly deps: Deps) {}
  private get db() { return this.deps.storage.db; }

  forProject(actor: Agent, projectId: string, rawWindow: unknown = '30d', now = Date.now()): TemplateStatsView {
    if (actor.role !== 'human') throw new HiveError(403, 'Only Human reads worker template statistics');
    const parsed = z.enum(TEMPLATE_STATS_WINDOWS).safeParse(rawWindow);
    if (!parsed.success) throw new HiveError(400, `Invalid statistics window: use ${TEMPLATE_STATS_WINDOWS.join(', ')}`);
    const window = parsed.data, days = TEMPLATE_STATS_WINDOW_DAYS[window];
    const since = days === null ? null : now - days * DAY_MS;
    return this.deps.storage.transaction(() => {
      const templates = this.deps.workerTemplates.list(projectId);
      // Every assignment, whatever its time: a task is in the window when the template's workers were first given it.
      // The worker's claim launch, when a brain requested it, holds what Server.app started; a worker Human started
      // from the template recorded it when it was reserved. `+a.id` drops the column's text affinity, which the indexed
      // expression lacks: with it, SQLite would scan idx_task_events_assignee instead of searching it.
      const assignments = templates.length ? this.db.prepare(`SELECT a.template_id, a.id AS agent_id,
          a.template_snapshot AS agent_snapshot, c.template_snapshot AS claim_snapshot, e.task_id, m.created_at AS assigned_at,
          t.worker_id AS task_worker_id, json_extract(t.snapshot,'$.state') AS task_state
        FROM agents a
        CROSS JOIN task_events e ON json_extract(e.envelope,'$.workerId')=+a.id
          AND json_extract(e.envelope,'$.action.type') IN ('assign','revise')
        LEFT JOIN messages m ON m.id=e.message_id
        LEFT JOIN task_records t ON t.id=e.task_id
        LEFT JOIN launch_requests c ON c.task_id=e.task_id AND c.agent_id=a.id AND c.launch_kind='claim'
        WHERE a.template_id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(templates.map(template => template.id))) as AssignmentRow[] : [];
      const taskIds = [...new Set(assignments.map(row => row.task_id))];
      const events = taskIds.length ? this.db.prepare(`SELECT e.task_id, e.actor_id,
          json_extract(e.envelope,'$.workerId') AS worker_id, json_extract(e.envelope,'$.action.type') AS type,
          json_extract(e.envelope,'$.action.decision') AS decision, json_extract(e.envelope,'$.action.reason') AS reason,
          json_extract(e.envelope,'$.action.needed') AS needed, json_extract(e.envelope,'$.action.state') AS launch_state,
          r.launch_kind, r.agent_id AS launch_agent, r.template_snapshot AS launch_snapshot, m.created_at
        FROM task_events e LEFT JOIN messages m ON m.id=e.message_id
        LEFT JOIN launch_requests r ON json_extract(e.envelope,'$.action.type')='launch'
          AND r.id=json_extract(e.envelope,'$.action.requestId')
        WHERE e.task_id IN (SELECT value FROM json_each(?))
          AND (json_extract(e.envelope,'$.actorRole')='worker' OR json_extract(e.envelope,'$.action.type') IN ('review','launch'))
        ORDER BY e.rowid`).all(JSON.stringify(taskIds)) as EventRow[] : [];
      const byTask = group(events, event => event.task_id), byTemplate = group(assignments, row => row.template_id);
      return { projectId, window, since, computedAt: now, accountUsage: { available: false, reason: ACCOUNT_USAGE_UNAVAILABLE },
        templates: templates.map(template => this.template(template, byTemplate.get(template.id) ?? [], byTask, since)) };
    }, { immediate: false });
  }

  private template(template: WorkerTemplate, assignments: AssignmentRow[], byTask: Map<string, EventRow[]>,
    since: number | null): TemplateStats {
    const current = { software: template.spec.software, model: template.spec.model, effort: template.spec.effort };
    const revisions = new Map<number | null, { settings: Omit<Settings, 'revision'>; tasks: TemplateTask[] }>();
    const all: TemplateTask[] = [], mixed: TemplateTask[] = [];
    for (const rows of group(assignments, row => row.task_id).values()) {
      const { task, ran } = this.task(rows, byTask.get(rows[0]!.task_id) ?? []);
      if (since !== null && task.assignedAt < since) continue;
      all.push(task);
      // A task whose workers ran more than one revision belongs to no single revision.
      const keys = new Map(ran.map(settings => [settings?.revision ?? null, settings]));
      if (keys.size > 1) { mixed.push(task); continue; }
      const settings = ran[0] ?? null, revision = settings?.revision ?? null;
      const entry = revisions.get(revision) ?? { settings: settings ?? current, tasks: [] };
      entry.tasks.push(task);
      revisions.set(revision, entry);
    }
    return {
      templateId: template.id, ...summarizeTasks(all),
      revisions: [...revisions.entries()]
        .sort(([a], [b]) => a === null ? 1 : b === null ? -1 : b - a)
        .map(([revision, entry]): TemplateRevisionStats => ({ revision, recorded: revision !== null, ...entry.settings,
          ...summarizeTasks(entry.tasks) })),
      mixed: mixed.length ? summarizeTasks(mixed) : null,
    };
  }

  /**
   * One task as the template's workers had it, and the settings they ran on it. A worker ran what its launch recorded
   * (null: it recorded none), then what each relaunch that launched recorded (before #474, a resume after a hard pause
   * too); a worker that never ran on the task (its launch failed or it never posted an event) adds none. A task none of
   * them ran on belongs to what they were started with.
   */
  private task(rows: AssignmentRow[], events: EventRow[]): { task: TemplateTask; ran: Array<Settings | null> } {
    const first = rows[0]!;
    const workers = new Map(rows.map(row => [row.agent_id, recordedLaunch(row.claim_snapshot) ?? recordedLaunch(row.agent_snapshot)]));
    const own = events.filter(event => event.worker_id !== null && workers.has(event.worker_id));
    const reviews = own.filter(event => event.type === 'review');
    const acceptance = reviews.find(event => event.decision === 'accepted');
    const open = first.task_worker_id !== null && workers.has(first.task_worker_id) && first.task_state !== null &&
      !FINISHED.has(first.task_state);
    const ran: Array<Settings | null> = [];
    for (const [worker, launched] of workers) {
      const resumes = events.filter(event => event.type === 'launch' && event.launch_state === 'launched' &&
        event.launch_kind === 'resume' && event.launch_agent === worker);
      const posted = events.some(event => event.actor_id === worker);
      if (!posted && !resumes.length && !(open && first.task_worker_id === worker)) continue;
      ran.push(launched, ...resumes.map(event => recordedLaunch(event.launch_snapshot)));
    }
    return {
      task: {
        assignedAt: Math.min(...rows.map(row => row.assigned_at ?? 0)),
        outcome: acceptance ? 'accepted' : open ? 'open' : 'closed',
        acceptedAt: acceptance?.created_at ?? null,
        reviews: reviews.length,
        changesRequested: reviews.filter(event => event.decision === 'changes_requested').length,
        blocks: own.filter(event => event.type === 'block').map(event => {
          const explicit = blockReasonSchema.safeParse(event.reason);
          return explicit.success ? { reason: explicit.data, estimated: false }
            : { reason: estimateBlockReason(event.needed ?? ''), estimated: true };
        }),
      },
      ran: ran.length ? ran : [...workers.values()],
    };
  }
}
