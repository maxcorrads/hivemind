import { validated } from "../../shared/api-contract.ts";
import { checkpointFreshness } from "../../shared/handoffs.ts";
import {
  JOB_FINISHED_LIMIT, jobSeenSchema, jobTaskOutcome, jobTaskPhase, type JobCheckpointFreshness, type JobStatus,
  type JobTaskOutcome, type JobTaskPhase, type JobTaskStatus,
} from "../../shared/job-status.ts";
import type { TaskSnapshot, TaskState } from "../../shared/tasks.ts";
import { agentLabel, HiveError, type Agent } from "../../shared/types.ts";
import type { AgentDirectory, Core } from "./ports.ts";

export type JobStatusDeps = Core & { readonly identity: Pick<AgentDirectory, "findAgent"> };
/** An agent by id, archived and removed ones included (null when it does not exist). */
export type AgentLookup = (id: string) => Agent | null;

type JobRow = { id: string; project_id: string; brain_id: string; title: string; state: JobStatus["state"];
  created_at: number; seen: number | null };
type TotalsRow = { job_id: string; total: number; accepted: number; cancelled: number; seq: number };
type TaskRow = { id: string; job_id: string; channel_id: string; snapshot: string; phase: string | null; since: number | null;
  seq: number | null; needed: string | null };
type StatusRow = { shown: string; phase: string; since: number };
/** What the status says a task is doing: an open task's phase, or how a finished one ended. */
type Phase = JobTaskPhase | JobTaskOutcome;

// The partial indexes' own expressions (migration 64), so SQLite reads them instead of every job, task or event.
const OPEN_JOB = "j.closed_at IS NULL AND j.state IN ('active','paused')";
const OPEN_TASK = "json_extract(t.snapshot,'$.state') NOT IN ('accepted_complete','rejected','cancelled')";
const NOT_CHECKPOINT = "json_extract(e.envelope,'$.action.type') <> 'checkpoint'";
/** What a blocked task's worker needs: its latest block, by the index of the events other than checkpoints. */
const NEEDED = `CASE WHEN json_extract(t.snapshot,'$.state') = 'blocked' THEN (SELECT json_extract(e.envelope,'$.action.needed')
  FROM task_events e WHERE e.task_id = t.id AND ${NOT_CHECKPOINT} AND json_extract(e.envelope,'$.action.type') = 'block'
  ORDER BY e.rowid DESC LIMIT 1) END`;

/**
 * Each open job's status (docs/needs-you.md#jobs), from tasks, task events and checkpoints only, and Human's seen
 * marker per job.
 *
 * Each task of a job has a status row (`job_task_status`): what the status shows of it, its phase (or how it finished)
 * and since when, and the job's status seq at its last change. Every change of the task records it in the change's own
 * transaction (a task event, a reserved worker joining, a removed worker's task cancelled), so the seq orders every
 * change of the job and the time in a phase starts at the change that entered it. The view reads open jobs, their open
 * tasks and the counts of the finished ones, all by index.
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
    const ids = JSON.stringify(jobs.map(job => job.id));
    // Every task of each job counted by how it ended, and the job's newest change: aggregated by the status rows' index.
    const totals = new Map((this.db.prepare(`SELECT job_id, COUNT(*) AS total, SUM(phase = 'accepted') AS accepted,
        SUM(phase = 'cancelled') AS cancelled, MAX(seq) AS seq
      FROM job_task_status WHERE job_id IN (SELECT value FROM json_each(?)) GROUP BY job_id`).all(ids) as TotalsRow[])
      .map(row => [row.job_id, row]));
    // The open tasks only, with their status rows (none yet for a task opened before migration 64).
    const rows = this.db.prepare(`SELECT t.id, t.job_id, t.channel_id, t.snapshot, s.phase, s.since, s.seq, ${NEEDED} AS needed
      FROM task_records t LEFT JOIN job_task_status s ON s.task_id = t.id
      WHERE t.job_id IN (SELECT value FROM json_each(?)) AND ${OPEN_TASK}
      ORDER BY t.job_id, t.rowid`).all(ids) as TaskRow[];
    const finished = this.db.prepare(`SELECT seq, phase FROM job_task_status
      WHERE job_id = ? AND phase IN ('accepted','cancelled') ORDER BY seq DESC LIMIT ${JOB_FINISHED_LIMIT}`);
    const byJob = new Map<string, TaskRow[]>();
    for (const row of rows) {
      const list = byJob.get(row.job_id);
      if (list) list.push(row); else byJob.set(row.job_id, [row]);
    }
    const name = (id: string, fallback: string) => {
      const agent = lookup(id);
      return agent ? agentLabel(agent) : fallback;
    };
    return jobs.map(job => {
      const sum = totals.get(job.id);
      const status: JobStatus = { id: job.id, projectId: job.project_id, title: job.title, state: job.state, createdAt: job.created_at,
        brain: { id: job.brain_id, name: name(job.brain_id, "a former brain") },
        counts: { accepted: Number(sum?.accepted ?? 0), cancelled: Number(sum?.cancelled ?? 0), total: Number(sum?.total ?? 0) },
        tasks: [], seq: Number(sum?.seq ?? 0), seenSeq: job.seen,
        finished: sum && sum.accepted + sum.cancelled > 0 ? (finished.all(job.id) as Array<{ seq: number; phase: JobTaskOutcome }>)
          .map(row => ({ seq: Number(row.seq), outcome: row.phase })) : [] };
      for (const row of byJob.get(job.id) ?? []) {
        if (row.phase === null) status.counts.total++;
        const task = this.openTask(row, lookup, name);
        if (task) status.tasks.push(task);
      }
      return status;
    });
  }

  private openTask(row: TaskRow, lookup: AgentLookup, name: (id: string, fallback: string) => string): JobTaskStatus | null {
    const task = JSON.parse(row.snapshot) as TaskSnapshot;
    const phase = jobTaskPhase(task.state, Boolean(lookup(task.workerId)?.pending), Boolean(task.pause?.resumeRequestId));
    if (!phase) return null;
    const checkpoint = task.checkpoint, worker = { id: task.workerId, name: name(task.workerId, task.workerName) };
    return { id: task.id, channelId: row.channel_id, objective: task.contract.objective, worker, phase,
      since: row.phase === phase && row.since !== null ? row.since : this.enteredAt(task, phase),
      note: phase === "blocked" ? row.needed ?? null : phase === "review" ? task.result?.summary ?? null : null,
      // Who saved it and for what, which a reassignment or revision since leaves behind (as Needs you's checkpoint line).
      checkpoint: checkpoint ? { nextAction: checkpoint.data.nextAction, lastStep: checkpoint.data.completedSteps.at(-1) ?? null,
        savedAt: checkpoint.savedAt, objective: checkpoint.objective,
        worker: checkpoint.workerId === task.workerId ? worker : { id: checkpoint.workerId, name: name(checkpoint.workerId, "a former worker") },
        freshness: checkpointFreshness(task).freshness as JobCheckpointFreshness } : null,
      seq: Number(row.seq ?? 0) };
  }

  /**
   * Follows a task of a job after a change, inside the change's transaction: when what the status shows of it changed,
   * the job's status seq moves on and the task takes it; when its phase changed, it is in the new one since `at` (by
   * default the task's latest update: the event just written, or its cancellation when its worker was removed). A task
   * the status had not followed yet gets its phase's start from its history. A task outside a job is left alone.
   */
  record(taskId: string, at?: number): void {
    const row = this.db.prepare(`SELECT t.job_id, t.snapshot, ${NEEDED} AS needed FROM task_records t WHERE t.id = ?`)
      .get(taskId) as { job_id: string | null; snapshot: string; needed: string | null } | undefined;
    if (!row?.job_id) return;
    const task = JSON.parse(row.snapshot) as TaskSnapshot;
    // Whether the worker still waits for its launch matters only to a task sent to it.
    const pending = (task.state === "sent" || task.state === "delivered") && Boolean(this.deps.identity.findAgent(task.workerId)?.pending);
    const open = jobTaskPhase(task.state, pending, Boolean(task.pause?.resumeRequestId));
    const phase: Phase | null = jobTaskOutcome(task.state) ?? open;
    if (!phase) return;
    const shown = JSON.stringify(open === null ? [phase] : [phase, task.workerId, task.contractVersion, task.checkpoint?.version ?? 0,
      open === "blocked" ? row.needed ?? null : open === "review" ? task.result?.summary ?? null : null]);
    const stored = this.db.prepare("SELECT shown, phase, since FROM job_task_status WHERE task_id = ?").get(taskId) as StatusRow | undefined;
    if (stored?.shown === shown) return;
    const since = stored?.phase === phase ? stored.since : stored || open === null ? at ?? task.updatedAt : this.enteredAt(task, open);
    this.db.prepare(`INSERT INTO job_task_status(task_id, job_id, shown, phase, since, seq)
      VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM job_task_status WHERE job_id = ?))
      ON CONFLICT(task_id) DO UPDATE SET job_id = excluded.job_id, shown = excluded.shown, phase = excluded.phase,
        since = excluded.since, seq = excluded.seq`).run(taskId, row.job_id, shown, phase, since, row.job_id);
  }

  /** A reserved worker joined (inside its claim's transaction): its open tasks of a job no longer wait for its launch. */
  workerJoined(workerId: string, at = Date.now()): void {
    const tasks = this.db.prepare(`SELECT t.id FROM task_records t WHERE t.worker_id = ? AND t.job_id IS NOT NULL AND ${OPEN_TASK}`)
      .all(workerId) as Array<{ id: string }>;
    for (const task of tasks) this.record(task.id, at);
  }

  /**
   * When an open task entered `phase`, from its history, for a task the status has not followed yet (opened before
   * migration 64, or linked to its job later): its events other than checkpoints replayed, keeping the first of those
   * that leave the phase as it was (another block, a retried stop, a relaunch). A pause with no event (migrated from a
   * room) counts from its own time; a task sent to a worker that joined later, from that join.
   */
  private enteredAt(task: TaskSnapshot, phase: JobTaskPhase): number {
    const events = this.db.prepare(`SELECT e.request_id, json_extract(e.envelope,'$.action') AS action, m.created_at AS at
      FROM task_events e JOIN messages m ON m.id = e.message_id
      WHERE e.task_id = ? AND ${NOT_CHECKPOINT} ORDER BY e.rowid`).all(task.id) as Array<{ request_id: string; action: string; at: number }>;
    let state: TaskState | null = null, previous: TaskState | null = null, soft = false, resuming = false;
    let current: Phase | null = null, since: number | null = null;
    for (const event of events) {
      const action = JSON.parse(event.action) as { type: string; decision?: string; mode?: string; state?: string };
      switch (action.type) {
        case "assign": case "revise": state = "sent"; resuming = false; break;
        case "accept": state = "accepted"; break;
        case "reject": state = "rejected"; break;
        case "block": state = "blocked"; break;
        case "result": state = "result_submitted"; break;
        case "review": state = action.decision === "accepted" ? "accepted_complete" : "changes_requested"; break;
        case "cancel": state = "cancelled"; resuming = false; break;
        case "pause":
          // A retried stop of a hard pause writes another pause: the task stays paused since the first.
          if (state !== "paused") { previous = state; state = "paused"; soft = action.mode === "soft"; resuming = false; }
          break;
        case "resume":
          if (state === "paused") { if (soft) state = previous; else resuming = true; }
          break;
        case "launch":
          if (event.request_id.endsWith(".resume.launched")) { if (state === "paused") state = previous; resuming = false; }
          else if (/\.resume\.(?:failed|expired)$/.test(event.request_id)) resuming = false;
          else if (!event.request_id.includes(".relaunch.") && action.state !== "launched" && state && !jobTaskOutcome(state)) state = "cancelled";
          break;
      }
      const next = state && (jobTaskOutcome(state) ?? jobTaskPhase(state, false, resuming));
      if (next !== current) { current = next; since = event.at; }
    }
    // Whether the worker had joined is not in the events: a task sent to it replays as not accepted yet.
    const replayed = phase === "launching" && task.state !== "paused" ? "assigned" : phase;
    if (since === null || current !== replayed) return phase === "paused" && task.pause ? task.pause.requestedAt : task.updatedAt;
    if (phase !== "assigned") return since;
    const joined = this.db.prepare("SELECT MAX(at) AS at FROM agent_lifecycle_events WHERE agent_id = ? AND kind = 'joined'")
      .get(task.workerId) as { at: number | null };
    return Math.max(since, joined.at ?? 0);
  }

  /**
   * Human was shown these jobs, each up to `seq`: the seen marker moves there and never back, and never past the job's
   * newest change. A job that no longer exists is skipped (its project went meanwhile). Answers whether a marker moved.
   */
  markSeen(actor: Agent, raw: unknown, at = Date.now()): boolean {
    if (actor.role !== "human") throw new HiveError(403, "Only Human marks jobs seen");
    const input = validated(jobSeenSchema, raw);
    return this.deps.storage.transaction(() => {
      let moved = false;
      const newest = this.db.prepare(`SELECT EXISTS(SELECT 1 FROM jobs WHERE id = ?) AS found,
          (SELECT COALESCE(MAX(seq), 0) FROM job_task_status WHERE job_id = ?) AS seq`);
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
