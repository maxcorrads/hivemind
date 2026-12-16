import { validated } from "../../shared/api-contract.ts";
import { checkpointFreshness } from "../../shared/handoffs.ts";
import { jobSeenSchema, jobTaskPhase, type JobStatus, type JobTaskStatus } from "../../shared/job-status.ts";
import type { TaskSnapshot } from "../../shared/tasks.ts";
import { agentLabel, HiveError, type Agent } from "../../shared/types.ts";
import type { AgentDirectory, Core } from "./ports.ts";

export type JobStatusDeps = Core & { readonly identity: Pick<AgentDirectory, "findAgent"> };
/** An agent by id, archived and removed ones included (null when it does not exist). */
export type AgentLookup = (id: string) => Agent | null;

type JobRow = { id: string; project_id: string; brain_id: string; title: string; state: JobStatus["state"];
  created_at: number; seen: number | null };
type TaskRow = { id: string; job_id: string; channel_id: string; received_at: number | null; state: string; seq: number | null;
  snapshot: string | null; since: number | null; needed: string | null };

// The partial indexes' own expressions (migration 58), so SQLite reads them instead of every job, task or event.
const OPEN_JOB = "j.closed_at IS NULL AND j.state IN ('active','paused')";
const OPEN_TASK = "json_extract(t.snapshot,'$.state') NOT IN ('accepted_complete','rejected','cancelled')";
const NOT_CHECKPOINT = "json_extract(e.envelope,'$.action.type') <> 'checkpoint'";
/**
 * The events that set a task's state: every one but a checkpoint, a hard pause's stop, and a launch outcome that keeps
 * the state (a claim launch, a relaunch), unless it is the resume launch that ends a hard pause.
 */
const STATE_EVENT = `${NOT_CHECKPOINT} AND (json_extract(e.envelope,'$.action.type') NOT IN ('launch','hard_stop_requested','hard_stopped')
  OR e.request_id LIKE '%.resume.launched')`;

/**
 * Each open job's status (docs/needs-you.md#jobs), from tasks, task events and checkpoints only, and Human's seen
 * marker per job. The reads stay on open work: open jobs and their tasks by index, each open task's latest
 * state-changing event (and, when blocked, its block) by the event index that skips checkpoints.
 */
export class JobStatusService {
  constructor(private readonly deps: JobStatusDeps) {}

  private get db() { return this.deps.storage.db; }

  /** Human's read (`GET /api/ui/jobs/status`): the open jobs of one brain (its DM's summary), or of every brain. */
  view(actor: Agent, brainId?: string): JobStatus[] {
    if (actor.role !== "human") throw new HiveError(403, "Only Human reads the jobs' status");
    if (brainId !== undefined && !/^[A-Za-z0-9-]{1,100}$/.test(brainId)) throw new HiveError(400, "Invalid brain id");
    return this.deps.storage.transaction(() => this.open({ brainId }), { immediate: false });
  }

  /** Open jobs, oldest first: every brain's, or `brainId`'s only. Run it inside a read transaction for one snapshot. */
  open(options: { brainId?: string; agents?: AgentLookup } = {}): JobStatus[] {
    // Each agent is read once per call: a job's tasks often share workers, and every job has its brain.
    const known = new Map<string, Agent | null>(), find = options.agents ?? (id => this.deps.identity.findAgent(id));
    const lookup: AgentLookup = id => {
      if (!known.has(id)) known.set(id, find(id));
      return known.get(id)!;
    };
    const brain = options.brainId;
    const jobs = this.db.prepare(`SELECT j.id, j.project_id, j.brain_id, j.title, j.state, j.created_at, s.seq AS seen
      FROM jobs j LEFT JOIN job_seen s ON s.job_id = j.id
      WHERE ${brain === undefined ? "" : "j.brain_id = ? AND "}${OPEN_JOB}
      ORDER BY j.created_at, j.id`).all(...(brain === undefined ? [] : [brain])) as JobRow[];
    if (jobs.length === 0) return [];
    const rows = this.db.prepare(`SELECT t.id, t.job_id, t.channel_id, t.received_at,
        json_extract(t.snapshot,'$.state') AS state, CAST(json_extract(t.snapshot,'$.lastEventSeq') AS INTEGER) AS seq,
        CASE WHEN ${OPEN_TASK} THEN t.snapshot END AS snapshot,
        CASE WHEN ${OPEN_TASK} THEN (SELECT m.created_at FROM task_events e JOIN messages m ON m.id = e.message_id
          WHERE e.task_id = t.id AND ${STATE_EVENT} ORDER BY e.rowid DESC LIMIT 1) END AS since,
        CASE WHEN json_extract(t.snapshot,'$.state') = 'blocked' THEN (SELECT json_extract(e.envelope,'$.action.needed')
          FROM task_events e WHERE e.task_id = t.id AND ${NOT_CHECKPOINT} AND json_extract(e.envelope,'$.action.type') = 'block'
          ORDER BY e.rowid DESC LIMIT 1) END AS needed
      FROM task_records t WHERE t.job_id IN (SELECT value FROM json_each(?))
      ORDER BY t.job_id, t.rowid`).all(JSON.stringify(jobs.map(job => job.id))) as TaskRow[];
    const byJob = new Map<string, TaskRow[]>();
    for (const row of rows) byJob.set(row.job_id, [...(byJob.get(row.job_id) ?? []), row]);
    const name = (id: string, fallback: string) => {
      const agent = lookup(id);
      return agent ? agentLabel(agent) : fallback;
    };
    return jobs.map(job => {
      const status: JobStatus = { id: job.id, projectId: job.project_id, title: job.title, state: job.state, createdAt: job.created_at,
        brain: { id: job.brain_id, name: name(job.brain_id, "a former brain") },
        counts: { accepted: 0, cancelled: 0, total: 0 }, tasks: [], seq: 0, seenSeq: job.seen,
        finishedSinceSeen: { accepted: 0, cancelled: 0 } };
      for (const row of byJob.get(job.id) ?? []) {
        const seq = Number(row.seq ?? 0), unseen = job.seen === null || seq > job.seen;
        status.counts.total++;
        status.seq = Math.max(status.seq, seq);
        if (row.state === "accepted_complete") {
          status.counts.accepted++;
          if (unseen) status.finishedSinceSeen.accepted++;
        } else if (row.state === "cancelled" || row.state === "rejected") {
          status.counts.cancelled++;
          if (unseen) status.finishedSinceSeen.cancelled++;
        } else if (row.snapshot) {
          const task = this.openTask(row, lookup, name);
          if (task) status.tasks.push(task);
        }
      }
      return status;
    });
  }

  private openTask(row: TaskRow, lookup: AgentLookup, name: (id: string, fallback: string) => string): JobTaskStatus | null {
    const task = JSON.parse(row.snapshot!) as TaskSnapshot;
    const state = task.state === "sent" && row.received_at !== null ? "delivered" : task.state;
    const phase = jobTaskPhase(state, Boolean(lookup(task.workerId)?.pending), Boolean(task.pause?.resumeRequestId));
    if (!phase) return null;
    const checkpoint = task.checkpoint;
    return { id: task.id, channelId: row.channel_id, objective: task.contract.objective,
      worker: { id: task.workerId, name: name(task.workerId, task.workerName) }, phase,
      since: row.since ?? task.updatedAt,
      note: phase === "blocked" ? row.needed ?? null : phase === "review" ? task.result?.summary ?? null : null,
      checkpoint: checkpoint ? { nextAction: checkpoint.data.nextAction, lastStep: checkpoint.data.completedSteps.at(-1) ?? null,
        savedAt: checkpoint.savedAt, stale: checkpointFreshness(task).freshness !== "current" } : null,
      seq: Number(row.seq ?? 0) };
  }

  /**
   * Human was shown these jobs, each up to `seq`: the seen marker moves there and never back, and never past the job's
   * newest task event. A job that no longer exists is skipped (its project went meanwhile). Answers whether a marker
   * moved.
   */
  markSeen(actor: Agent, raw: unknown, at = Date.now()): boolean {
    if (actor.role !== "human") throw new HiveError(403, "Only Human marks jobs seen");
    const input = validated(jobSeenSchema, raw);
    return this.deps.storage.transaction(() => {
      let moved = false;
      const newest = this.db.prepare(`SELECT EXISTS(SELECT 1 FROM jobs WHERE id = ?) AS found,
          (SELECT COALESCE(MAX(CAST(json_extract(snapshot,'$.lastEventSeq') AS INTEGER)), 0) FROM task_records WHERE job_id = ?) AS seq`);
      const seen = this.db.prepare("SELECT seq FROM job_seen WHERE job_id = ?");
      const save = this.db.prepare(`INSERT INTO job_seen(job_id, seq, seen_at) VALUES (?, ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET seq = excluded.seq, seen_at = excluded.seen_at`);
      for (const job of input.jobs) {
        const current = newest.get(job.id, job.id) as { found: number; seq: number };
        if (!current.found) continue;
        const before = seen.get(job.id) as { seq: number } | undefined;
        const next = Math.min(job.seq, Number(current.seq));
        if (before && before.seq >= next) continue;
        save.run(job.id, next, at);
        moved = true;
      }
      return moved;
    });
  }
}
