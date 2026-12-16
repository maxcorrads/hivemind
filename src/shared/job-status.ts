import { z } from "zod";
import type { TaskState } from "./tasks.ts";

/**
 * Each open job's status (docs/needs-you.md#jobs): what Human would ask the brain ("how is it going?"), answered from
 * tasks, task events and checkpoints alone. Needs you shows it per project; the assigning brain's DM shows its own
 * jobs at the top. No model is called.
 */

/** What an open task of a job is doing, as the status names it. */
export const JOB_TASK_PHASES = ["launching", "assigned", "working", "blocked", "review", "paused"] as const;
export type JobTaskPhase = (typeof JOB_TASK_PHASES)[number];
export const JOB_TASK_PHASE_LABELS: Record<JobTaskPhase, string> = {
  launching: "waiting for launch", assigned: "not accepted yet", working: "working", blocked: "blocked",
  review: "in review", paused: "paused",
};
/** How a finished task of a job ended: accepted, or cancelled (rejected ones count as cancelled). */
export type JobTaskOutcome = "accepted" | "cancelled";

/**
 * The phase of an open task, null for a finished one. A task sent to a reserved worker whose launch has not joined
 * yet, or hard-paused with its resume launch under way, waits for a launch; one sent to a joined worker that has not
 * accepted it is not accepted yet; a submitted result waits for the brain's review.
 */
export function jobTaskPhase(state: TaskState, workerPending: boolean, resumePending: boolean): JobTaskPhase | null {
  switch (state) {
    case "sent": case "delivered": return workerPending ? "launching" : "assigned";
    case "accepted": case "changes_requested": return "working";
    case "blocked": return "blocked";
    case "result_submitted": return "review";
    case "paused": return resumePending ? "launching" : "paused";
    default: return null;
  }
}

/** How a finished task ended, null for an open one. */
export function jobTaskOutcome(state: TaskState): JobTaskOutcome | null {
  return state === "accepted_complete" ? "accepted" : state === "cancelled" || state === "rejected" ? "cancelled" : null;
}

/**
 * How a checkpoint stands against its task now: `current` when nothing happened to the task since it was saved,
 * `task_changed` when the task moved on (its next action may be done or moot), `contract_changed` when it was saved
 * before the task was revised or reassigned (checkpointFreshness).
 */
export type JobCheckpointFreshness = "current" | "task_changed" | "contract_changed";

/** One open task of a job. */
export type JobTaskStatus = {
  id: string; channelId: string; objective: string;
  worker: { id: string; name: string };
  phase: JobTaskPhase;
  /**
   * When the task entered its phase (Unix ms): the change that put it there. A change that keeps the phase (a
   * checkpoint, another block, a retried stop) does not move it.
   */
  since: number;
  /** Blocked: what the worker needs, in its words. In review: the result's summary. Otherwise null. */
  note: string | null;
  /**
   * The task's newest checkpoint: its next action and its last completed step (the last progress line), saved by
   * `worker` for `objective`, which are not the task's current ones after a reassignment or revision.
   */
  checkpoint: { nextAction: string; lastStep: string | null; savedAt: number; worker: { id: string; name: string };
    objective: string; freshness: JobCheckpointFreshness } | null;
  /** The job's status seq at the task's last change: newer than the job's seen marker means it changed since. */
  seq: number;
};

/** At most this many of a job's finished tasks are listed, the newest. */
export const JOB_FINISHED_LIMIT = 50;

/** An open job (active or paused, not closed by Human) with its tasks. */
export type JobStatus = {
  id: string; projectId: string; title: string; state: "active" | "paused"; createdAt: number;
  brain: { id: string; name: string };
  /** Every task of the job: accepted, cancelled or rejected (counted as cancelled), and all of them. */
  counts: { accepted: number; cancelled: number; total: number };
  /** The open tasks, in the order they were assigned. */
  tasks: JobTaskStatus[];
  /**
   * The job's finished tasks that changed last, newest first (at most JOB_FINISHED_LIMIT): how each ended and the seq
   * of that change. A task finished since a seq is one listed with a newer one; a reopened task is not listed.
   */
  finished: Array<{ seq: number; outcome: JobTaskOutcome }>;
  /** The job's status seq: its newest change, a finished task's too; 0 before its first task. */
  seq: number;
  /** Human's seen marker for the job: the newest seq Human was shown; null when the job was never shown. */
  seenSeq: number | null;
};

/** `POST /api/ui/jobs/seen`: the jobs Human was shown, each with the newest seq shown. */
export const JOB_SEEN_LIMIT = 200;
export const jobSeenSchema = z.object({
  jobs: z.array(z.object({ id: z.string().uuid(), seq: z.number().int().nonnegative().safe() }).strict())
    .min(1).max(JOB_SEEN_LIMIT),
}).strict();
export type JobSeenInput = z.infer<typeof jobSeenSchema>;

/**
 * What a view compares a job with: the seq Human had seen when the view first showed it, and whether Human had never
 * seen the job (then the seq is the one first shown, so later changes are marked as well).
 */
export type JobBaseline = { isNew: boolean; seq: number };

/** The baseline of a job shown now, given what this window already marked seen (`acked`, not yet in `seenSeq`). */
export function jobBaseline(job: Pick<JobStatus, "seq" | "seenSeq">, acked?: number): JobBaseline {
  const seen = Math.max(job.seenSeq ?? -1, acked ?? -1);
  return seen < 0 ? { isNew: true, seq: job.seq } : { isNew: false, seq: seen };
}

/**
 * What changed in a job since `baseline`, by each task's own change: the open tasks with a newer change, and the tasks
 * that finished since, accepted or cancelled (a task finished before and reopened since is open again, not counted).
 * `more` when every listed finished task is newer, so more may have finished since.
 */
export function jobChanges(job: JobStatus, baseline: JobBaseline) {
  const tasks = new Set(job.tasks.filter(task => task.seq > baseline.seq).map(task => task.id));
  const finished = job.finished.filter(task => task.seq > baseline.seq);
  const accepted = finished.filter(task => task.outcome === "accepted").length, cancelled = finished.length - accepted;
  const more = finished.length >= JOB_FINISHED_LIMIT;
  return { isNew: baseline.isNew, tasks, accepted, cancelled, more, any: baseline.isNew || job.seq > baseline.seq };
}
