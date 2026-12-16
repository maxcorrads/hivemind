import { z } from 'zod';
import { HiveError, type Agent } from '../../shared/types.ts';
import { BLOCK_REASONS, type BlockReason } from '../../shared/tasks.ts';
import {
  ACCOUNT_USAGE_UNAVAILABLE, emptyBlockStats, estimateBlockReason, TEMPLATE_STATS_WINDOW_DAYS, TEMPLATE_STATS_WINDOWS,
  type TemplateRevisionStats, type TemplateStats, type TemplateStatsMetrics, type TemplateStatsView,
} from '../../shared/template-stats.ts';
import type { WorkerTemplate } from '../../shared/worker-templates.ts';
import type { WorkerTemplateStore } from '../worker-templates.ts';
import type { Core } from './ports.ts';

type Deps = Core & { workerTemplates: Pick<WorkerTemplateStore, 'list'> };
type RunRow = { template_id: string; template_snapshot: string; task_id: string; agent_id: string; requested_at: number;
  task_worker_id: string | null; task_state: string | null };
type EventRow = { task_id: string; worker_id: string | null; type: 'review' | 'block'; decision: string | null;
  reason: string | null; needed: string | null; created_at: number | null };

const DAY_MS = 24 * 60 * 60 * 1000;
const FINISHED = new Set(['accepted_complete', 'cancelled', 'rejected']);
/** What a launch recorded of its template (launcher-queue.ts, launchTemplateSnapshot); older launches lack the revision. */
const snapshotSchema = z.object({ revision: z.number().int().positive(), software: z.string(), model: z.string(),
  effort: z.string() }).passthrough();
const blockReasonSchema = z.enum(BLOCK_REASONS);

/** One task as a worker of the template had it: from the request that assigned it until acceptance, or until it ended or moved away. */
export type TemplateRun = {
  requestedAt: number;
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

/** The metrics of a set of runs (docs/worker-templates.md#statistics). */
export function summarizeRuns(runs: readonly TemplateRun[]): TemplateStatsMetrics {
  const reviewed = runs.filter(run => run.reviews > 0), blocks = emptyBlockStats();
  for (const block of runs.flatMap(run => run.blocks)) {
    blocks.total++;
    blocks.byReason[block.reason]++;
    if (block.estimated) blocks.estimated++;
  }
  blocks.perTask = runs.length ? blocks.total / runs.length : null;
  const reworked = reviewed.filter(run => run.changesRequested > 0).length;
  const reviews = reviewed.reduce((sum, run) => sum + run.reviews, 0);
  return {
    tasks: runs.length,
    accepted: runs.filter(run => run.outcome === 'accepted').length,
    open: runs.filter(run => run.outcome === 'open').length,
    closed: runs.filter(run => run.outcome === 'closed').length,
    reviewed: reviewed.length, reworked,
    reworkShare: reviewed.length ? reworked / reviewed.length : null,
    reviewRounds: reviewed.length ? reviews / reviewed.length : null,
    medianAcceptMs: median(runs.flatMap(run => run.acceptedAt !== null && run.acceptedAt >= run.requestedAt
      ? [run.acceptedAt - run.requestedAt] : [])),
    blocks,
  };
}

/**
 * Statistics per worker template, for Human (docs/worker-templates.md#statistics). After the project's templates, two
 * indexed reads per request: their task launches in the window (`idx_launch_requests_template`), then the reviews and
 * blocks of those tasks (`task_event_task`), each with the time of its message. Nothing is stored.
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
      const runs = templates.length ? this.db.prepare(`SELECT r.template_id, r.template_snapshot, r.task_id, r.agent_id, r.requested_at,
          t.worker_id AS task_worker_id, json_extract(t.snapshot,'$.state') AS task_state
        FROM launch_requests r LEFT JOIN task_records t ON t.id=r.task_id
        WHERE r.template_id IN (SELECT value FROM json_each(?)) AND r.requested_at>=?
          AND r.launch_kind='claim' AND r.task_id IS NOT NULL`)
        .all(JSON.stringify(templates.map(template => template.id)), since ?? 0) as RunRow[] : [];
      const taskIds = [...new Set(runs.map(run => run.task_id))];
      const events = taskIds.length ? this.db.prepare(`SELECT e.task_id, json_extract(e.envelope,'$.workerId') AS worker_id,
          json_extract(e.envelope,'$.action.type') AS type, json_extract(e.envelope,'$.action.decision') AS decision,
          json_extract(e.envelope,'$.action.reason') AS reason, json_extract(e.envelope,'$.action.needed') AS needed, m.created_at
        FROM task_events e LEFT JOIN messages m ON m.id=e.message_id
        WHERE e.task_id IN (SELECT value FROM json_each(?)) AND json_extract(e.envelope,'$.action.type') IN ('review','block')
        ORDER BY e.rowid`).all(JSON.stringify(taskIds)) as EventRow[] : [];
      const byTask = group(events, event => event.task_id), byTemplate = group(runs, run => run.template_id);
      return { projectId, window, since, computedAt: now, accountUsage: { available: false, reason: ACCOUNT_USAGE_UNAVAILABLE },
        templates: templates.map(template => this.template(template, byTemplate.get(template.id) ?? [], byTask)) };
    }, { immediate: false });
  }

  private template(template: WorkerTemplate, rows: RunRow[], byTask: Map<string, EventRow[]>): TemplateStats {
    const groups = new Map<number | null, { settings: Pick<TemplateRevisionStats, 'software' | 'model' | 'effort'>; runs: TemplateRun[] }>();
    const all = rows.map(row => {
      const run = this.run(row, byTask.get(row.task_id) ?? []);
      const recorded = this.recorded(row.template_snapshot);
      const key = recorded?.revision ?? null;
      const group = groups.get(key) ?? { runs: [], settings: recorded ?? { software: template.spec.software,
        model: template.spec.model, effort: template.spec.effort } };
      group.runs.push(run);
      groups.set(key, group);
      return run;
    });
    const revisions = [...groups.entries()]
      .sort(([a], [b]) => a === null ? 1 : b === null ? -1 : b - a)
      .map(([revision, group]): TemplateRevisionStats => ({ revision, recorded: revision !== null,
        software: group.settings.software, model: group.settings.model, effort: group.settings.effort, ...summarizeRuns(group.runs) }));
    return { templateId: template.id, ...summarizeRuns(all), revisions };
  }

  private recorded(raw: string): { revision: number; software: string; model: string; effort: string } | null {
    try {
      const parsed = snapshotSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch { return null; }
  }

  /** The events of one task that belong to this worker's time on it: the envelope names the worker it was assigned to. */
  private run(row: RunRow, events: EventRow[]): TemplateRun {
    const own = events.filter(event => event.worker_id === row.agent_id);
    const reviews = own.filter(event => event.type === 'review');
    const acceptance = reviews.find(event => event.decision === 'accepted');
    const open = row.task_worker_id === row.agent_id && row.task_state !== null && !FINISHED.has(row.task_state);
    return {
      requestedAt: row.requested_at,
      outcome: acceptance ? 'accepted' : open ? 'open' : 'closed',
      acceptedAt: acceptance?.created_at ?? null,
      reviews: reviews.length,
      changesRequested: reviews.filter(event => event.decision === 'changes_requested').length,
      blocks: own.filter(event => event.type === 'block').map(event => {
        const explicit = blockReasonSchema.safeParse(event.reason);
        return explicit.success ? { reason: explicit.data, estimated: false }
          : { reason: estimateBlockReason(event.needed ?? ''), estimated: true };
      }),
    };
  }
}
