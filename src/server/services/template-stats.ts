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
/** One task as the workers of one template had it, and the settings they ran on it: everything but the window. */
type TaskRead = { task: TemplateTask; ran: Array<Settings | null> };
/** Each template's tasks, by template id, then task id. */
type TemplateTasks = Map<string, Map<string, TaskRead>>;
/**
 * One project's tasks as last read: for the templates it was read for, as of the database's data version then (which
 * moves when another connection commits), with the tasks that changed since.
 */
type Kept = { templateIds: string; dataVersion: number; tasks: TemplateTasks; changed: Set<string> };

const DAY_MS = 24 * 60 * 60 * 1000;
const FINISHED = new Set(['accepted_complete', 'cancelled', 'rejected']);
const blockReasonSchema = z.enum(BLOCK_REASONS);
/** Past this many changed tasks, a project's kept tasks are dropped and read whole at its next request. */
const MAX_CHANGED = 1_000;

/**
 * An assignment of a task to a worker of one of the templates, with the revision the worker recorded: the worker's
 * claim launch, when a brain requested it, holds what Server.app started; a worker Human started from the template
 * recorded it when it was reserved.
 */
const ASSIGNMENT_COLUMNS = `a.template_id, a.id AS agent_id, a.template_snapshot AS agent_snapshot,
  c.template_snapshot AS claim_snapshot, e.task_id, m.created_at AS assigned_at, t.worker_id AS task_worker_id,
  json_extract(t.snapshot,'$.state') AS task_state`;
const ASSIGNMENT_JOINS = `LEFT JOIN messages m ON m.id=e.message_id
  LEFT JOIN task_records t ON t.id=e.task_id
  LEFT JOIN launch_requests c ON c.task_id=e.task_id AND c.agent_id=a.id AND c.launch_kind='claim'`;
/**
 * Every assignment to a worker of the templates (`?`: their ids), whatever its time: a task is in the window when the
 * template's workers were first given it. `+a.id` drops the column's text affinity, which the indexed expression lacks:
 * with it, SQLite would scan idx_task_events_assignee instead of searching it.
 */
const ALL_ASSIGNMENTS = `SELECT ${ASSIGNMENT_COLUMNS}
  FROM agents a
  CROSS JOIN task_events e ON json_extract(e.envelope,'$.workerId')=+a.id
    AND json_extract(e.envelope,'$.action.type') IN ('assign','revise')
  ${ASSIGNMENT_JOINS}
  WHERE a.template_id IN (SELECT value FROM json_each(?))`;
/** The same, of some tasks only (`?`: the templates' ids, then the tasks'): from each task's events, then the worker each names. */
const TASK_ASSIGNMENTS = `SELECT ${ASSIGNMENT_COLUMNS}
  FROM task_events e
  CROSS JOIN agents a ON a.id=json_extract(e.envelope,'$.workerId') AND a.template_id IN (SELECT value FROM json_each(?))
  ${ASSIGNMENT_JOINS}
  WHERE e.task_id IN (SELECT value FROM json_each(?)) AND json_extract(e.envelope,'$.action.type') IN ('assign','revise')`;
/** The events statistics read of some tasks (`?`: their ids), with the time of their message and what a launch ran. */
const TASK_EVENTS = `SELECT e.task_id, e.actor_id,
    json_extract(e.envelope,'$.workerId') AS worker_id, json_extract(e.envelope,'$.action.type') AS type,
    json_extract(e.envelope,'$.action.decision') AS decision, json_extract(e.envelope,'$.action.reason') AS reason,
    json_extract(e.envelope,'$.action.needed') AS needed, json_extract(e.envelope,'$.action.state') AS launch_state,
    r.launch_kind, r.agent_id AS launch_agent, r.template_snapshot AS launch_snapshot, m.created_at
  FROM task_events e LEFT JOIN messages m ON m.id=e.message_id
  LEFT JOIN launch_requests r ON json_extract(e.envelope,'$.action.type')='launch'
    AND r.id=json_extract(e.envelope,'$.action.requestId')
  WHERE e.task_id IN (SELECT value FROM json_each(?))
    AND (json_extract(e.envelope,'$.actorRole')='worker' OR json_extract(e.envelope,'$.action.type') IN ('review','launch'))
  ORDER BY e.rowid`;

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
 * Statistics per worker template, for Human (docs/worker-templates.md#statistics). The first request for a project reads
 * every assignment of a task to a worker of its templates (`idx_agents_template`, then `idx_task_events_assignee`), with
 * the revision each worker recorded, then the events of those tasks (`task_event_task`) with the time of their message
 * and, for a launch outcome, what that launch ran. What it read of each task is kept in memory, without the window,
 * until the task changes: a later request reads again only the tasks that changed since (from their events,
 * `task_event_task`), and none when nothing did. Nothing is written.
 */
export class TemplateStatistics {
  /** Each project's tasks as last read, by project id. */
  private readonly kept = new Map<string, Kept>();
  private following = false;

  constructor(private readonly deps: Deps) {}
  private get db() { return this.deps.storage.db; }

  forProject(actor: Agent, projectId: string, rawWindow: unknown = '30d', now = Date.now()): TemplateStatsView {
    if (actor.role !== 'human') throw new HiveError(403, 'Only Human reads worker template statistics');
    const parsed = z.enum(TEMPLATE_STATS_WINDOWS).safeParse(rawWindow);
    if (!parsed.success) throw new HiveError(400, `Invalid statistics window: use ${TEMPLATE_STATS_WINDOWS.join(', ')}`);
    const window = parsed.data, days = TEMPLATE_STATS_WINDOW_DAYS[window];
    const since = days === null ? null : now - days * DAY_MS;
    // Inside another transaction, what it changed is published only when it commits: read everything, keep nothing.
    const keep = !this.deps.storage.active;
    return this.deps.storage.transaction(() => {
      const templates = this.deps.workerTemplates.list(projectId);
      const tasks = keep ? this.tasks(projectId, templates) : this.read(templates, null);
      return { projectId, window, since, computedAt: now, accountUsage: { available: false, reason: ACCOUNT_USAGE_UNAVAILABLE },
        templates: templates.map(template => this.template(template, tasks.get(template.id), since)) };
    }, { immediate: false });
  }

  /**
   * The project's tasks: those kept, after reading again the ones that changed since. They are read whole the first
   * time, when the project's templates are no longer the same ones, and when another connection wrote to the database.
   */
  private tasks(projectId: string, templates: WorkerTemplate[]): TemplateTasks {
    if (!templates.length) { this.kept.delete(projectId); return new Map(); }
    this.follow();
    const templateIds = JSON.stringify(templates.map(template => template.id));
    const dataVersion = Number(Object.values(this.db.prepare('PRAGMA data_version').get() ?? {})[0]);
    const kept = this.kept.get(projectId);
    if (!kept || kept.templateIds !== templateIds || kept.dataVersion !== dataVersion) {
      const tasks = this.read(templates, null);
      this.kept.set(projectId, { templateIds, dataVersion, tasks, changed: new Set() });
      return tasks;
    }
    if (kept.changed.size) {
      const changed = [...kept.changed], read = this.read(templates, changed);
      for (const template of templates) {
        let tasks = kept.tasks.get(template.id);
        if (!tasks) kept.tasks.set(template.id, tasks = new Map());
        // A task read again keeps its place: only a new one is added at the end.
        for (const taskId of changed) {
          const task = read.get(template.id)?.get(taskId);
          if (task) tasks.set(taskId, task); else tasks.delete(taskId);
        }
      }
      kept.changed.clear();
    }
    return kept.tasks;
  }

  /**
   * Every change to what statistics read is published once committed: a task's events and state as `task` (also when
   * its worker is removed from the hive), a launch request's recorded template as `launch-requests` (at request and at
   * dispatch), and a project's deletion, which takes its tasks without publishing them, as `project`. A task event or
   * launch of another project marks the task in every project: reading it again finds no worker of that project's
   * templates. A write on this connection that publishes none of these (a test's raw update) is not seen until its
   * task changes again. Subscribed on first use, before anything is kept, so constructing the service has no side
   * effects.
   */
  private follow(): void {
    if (this.following) return;
    this.following = true;
    const changed = (taskId: string | null) => {
      if (taskId === null) return;
      for (const [projectId, kept] of this.kept) {
        kept.changed.add(taskId);
        if (kept.changed.size > MAX_CHANGED) this.kept.delete(projectId);
      }
    };
    this.deps.bus.on('task', task => changed(task.id));
    this.deps.bus.on('launch-requests', ({ request }) => changed(request.taskId));
    this.deps.bus.on('project', change => { if ('deleted' in change) this.kept.clear(); });
  }

  /** The templates' tasks: all of them (`taskIds` null), or only those of `taskIds`. Two indexed reads. */
  private read(templates: WorkerTemplate[], taskIds: string[] | null): TemplateTasks {
    if (!templates.length || taskIds?.length === 0) return new Map();
    const templateIds = JSON.stringify(templates.map(template => template.id));
    const assignments = (taskIds === null ? this.db.prepare(ALL_ASSIGNMENTS).all(templateIds)
      : this.db.prepare(TASK_ASSIGNMENTS).all(templateIds, JSON.stringify(taskIds))) as AssignmentRow[];
    const assigned = [...new Set(assignments.map(row => row.task_id))];
    const events = assigned.length ? this.db.prepare(TASK_EVENTS).all(JSON.stringify(assigned)) as EventRow[] : [];
    const byTask = group(events, event => event.task_id), tasks: TemplateTasks = new Map();
    for (const [templateId, rows] of group(assignments, row => row.template_id)) {
      tasks.set(templateId, new Map([...group(rows, row => row.task_id)].map(([taskId, taskRows]) =>
        [taskId, this.task(taskRows, byTask.get(taskId) ?? [])])));
    }
    return tasks;
  }

  private template(template: WorkerTemplate, tasks: Map<string, TaskRead> | undefined, since: number | null): TemplateStats {
    const current = { software: template.spec.software, model: template.spec.model, effort: template.spec.effort };
    const revisions = new Map<number | null, { settings: Omit<Settings, 'revision'>; tasks: TemplateTask[] }>();
    const all: TemplateTask[] = [], mixed: TemplateTask[] = [];
    for (const { task, ran } of tasks?.values() ?? []) {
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
  private task(rows: AssignmentRow[], events: EventRow[]): TaskRead {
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
