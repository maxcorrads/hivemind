import type { JobView } from '../src/shared/jobs.ts';
import type { TaskControlInput } from '../src/shared/task-control.ts';
import type { TaskOverview, TaskViewsPage } from '../src/shared/task-views.ts';
import type { TaskSnapshot } from '../src/shared/tasks.ts';
import type { Agent, AgentTrafficView, Channel } from '../src/shared/types.ts';
import { channelTitle } from './labels.ts';

export type TaskGroup = { job: JobView | null; items: TaskOverview[] };

/** The channel filter's choices: a project's channels by name, then its DMs, archived ones last in each and marked. */
export function channelFilterOptions(channels: readonly Channel[], archivedIds: readonly string[] = []) {
  const archived = new Set(archivedIds);
  const rank = (channel: Channel) => (channel.type === 'dm' ? 2 : 0) + (archived.has(channel.id) ? 1 : 0);
  return [...channels].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    .map(channel => ({ id: channel.id, label: `${channelTitle(channel)}${archived.has(channel.id) ? ' (archived)' : ''}` }));
}

/** A later page can repeat a moved task or refreshed job; keep its newer server projection. */
export function mergeTaskPages(previous: TaskViewsPage, incoming: TaskViewsPage): TaskViewsPage {
  const items = new Map(previous.items.map(item => [item.task.id, item]));
  for (const item of incoming.items) items.set(item.task.id, item);
  const jobs = new Map(previous.jobs.map(job => [job.id, job]));
  for (const job of incoming.jobs) jobs.set(job.id, job);
  return { ...incoming, items: [...items.values()], jobs: [...jobs.values()] };
}

/**
 * The loaded pages after a background refresh of the first one: its items as the server lists them now, then the older
 * items loaded earlier that it did not reach, so the cards already shown stay (with what Human typed in them) and Load
 * older goes on from where the loaded ones end. Tasks list newest update first, by id on a tie, as the server orders
 * them.
 */
export function refreshTaskPages(loaded: TaskViewsPage, fresh: TaskViewsPage): TaskViewsPage {
  const last = fresh.items.at(-1);
  // A first page that reaches the end is the whole list.
  if (!fresh.hasMore || !last) return fresh;
  const listed = new Set(fresh.items.map(item => item.task.id));
  const older = loaded.items.filter(({ task }) => !listed.has(task.id) &&
    (task.updatedAt < last.task.updatedAt || (task.updatedAt === last.task.updatedAt && task.id < last.task.id)));
  if (!older.length) return fresh;
  const jobIds = new Set(older.map(item => item.task.jobId));
  const jobs = [...fresh.jobs, ...loaded.jobs.filter(job => jobIds.has(job.id) && !fresh.jobs.some(other => other.id === job.id))];
  return { items: [...fresh.items, ...older], jobs, hasMore: loaded.hasMore, nextCursor: loaded.nextCursor };
}

/**
 * Whether an `agent` event can change what the Tasks view (and an open agent panel, on the same tick) shows. One that
 * only moves when the agent was last active, which #453 publishes periodically, or its presence time does not; a change
 * of its activity's state still does.
 */
export function agentEventChangesTasks(previous: Agent | undefined, next: Agent): boolean {
  if (!previous) return true;
  const shown = ({ lastSeenAt: _seen, activity, ...rest }: Agent) => {
    const { lastActiveAt: _active, ...state } = activity ?? {};
    return JSON.stringify(Object.entries({ ...rest, activity: state }).sort(([a], [b]) => a.localeCompare(b)));
  };
  return shown(previous) !== shown(next);
}

/** Jobs on this page, including empty active jobs, followed by work without a job. */
export function groupTaskViews(page: Pick<TaskViewsPage, 'items' | 'jobs'>): TaskGroup[] {
  const byJob = new Map(page.jobs.map(job => [job.id, { job, items: [] as TaskOverview[] }]));
  const loose: TaskOverview[] = [];
  for (const item of page.items) {
    const group = item.task.jobId ? byJob.get(item.task.jobId) : null;
    if (group) group.items.push(item);
    else loose.push(item);
  }
  return [...byJob.values(), ...(loose.length ? [{ job: null, items: loose }] : [])];
}

export function taskControls(item: TaskOverview) {
  const { task, worker } = item;
  const done = ['accepted_complete', 'cancelled', 'rejected'].includes(task.state);
  const paused = task.state === 'paused' && Boolean(task.pause);
  const hard = paused && task.pause?.mode === 'hard';
  return {
    pauseSoft: !done && !paused,
    pauseHard: !done && !paused && Boolean(worker.templateId) && !worker.pending && worker.archivedAt === undefined,
    retryClose: hard && item.controls.retryClose,
    resume: paused && item.controls.resume,
    cancel: !done,
  };
}

/** This is an agent-wide API counter, never task-specific usage or a model token count. */
export function workerTrafficLabel(traffic: AgentTrafficView | undefined): string {
  if (!traffic) return 'Agent API traffic unavailable';
  const n = traffic.bytes;
  const bytes = n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${bytes} returned across ${traffic.calls} calls since server start`;
}

export function controlBody(task: TaskSnapshot, action: TaskControlInput['action'], requestId: string): TaskControlInput {
  return { requestId, expectedRevision: task.revision, action };
}
