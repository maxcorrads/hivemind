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

/** One open task of a job. */
export type JobTaskStatus = {
  id: string; channelId: string; objective: string;
  worker: { id: string; name: string };
  phase: JobTaskPhase;
  /** When the task entered its current state (Unix ms): the time of its latest task event that changed it. */
  since: number;
  /** Blocked: what the worker needs, in its words. In review: the result's summary. Otherwise null. */
  note: string | null;
  /**
   * The task's newest checkpoint: its next action and its last completed step (the last progress line). `stale` when
   * it was saved before the task was revised or reassigned, so its next action may no longer hold.
   */
  checkpoint: { nextAction: string; lastStep: string | null; savedAt: number; stale: boolean } | null;
  /** The seq of the task's latest event: newer than the job's seen marker means it changed since Human last looked. */
  seq: number;
};

/** An open job (active or paused, not closed by Human) with its tasks. */
export type JobStatus = {
  id: string; projectId: string; title: string; state: "active" | "paused"; createdAt: number;
  brain: { id: string; name: string };
  /** Every task of the job: accepted, cancelled or rejected (counted as cancelled), and all of them. */
  counts: { accepted: number; cancelled: number; total: number };
  /** The open tasks, in the order they were assigned. */
  tasks: JobTaskStatus[];
  /** The seq of the newest task event of the job, its finished tasks' too; 0 before its first task. */
  seq: number;
  /** Human's seen marker for the job: the newest seq Human was shown; null when the job was never shown. */
  seenSeq: number | null;
  /** Of the finished tasks, those finished since the seen marker (all of them when it is null). */
  finishedSinceSeen: { accepted: number; cancelled: number };
};

/** `POST /api/ui/jobs/seen`: the jobs Human was shown, each with the newest seq shown. */
export const JOB_SEEN_LIMIT = 200;
export const jobSeenSchema = z.object({
  jobs: z.array(z.object({ id: z.string().uuid(), seq: z.number().int().nonnegative().safe() }).strict())
    .min(1).max(JOB_SEEN_LIMIT),
}).strict();
export type JobSeenInput = z.infer<typeof jobSeenSchema>;

/** What Human had seen of a job when a view first showed it: what that view marks as changed is measured from here. */
export type JobBaseline = { seenSeq: number | null; accepted: number; cancelled: number };

export function jobBaseline(job: JobStatus): JobBaseline {
  return { seenSeq: job.seenSeq, accepted: job.counts.accepted - job.finishedSinceSeen.accepted,
    cancelled: job.counts.cancelled - job.finishedSinceSeen.cancelled };
}

/**
 * What changed in a job since `baseline`: a job never shown is new as a whole; otherwise the open tasks with a newer
 * event, and how many tasks were accepted or cancelled since.
 */
export function jobChanges(job: JobStatus, baseline: JobBaseline = jobBaseline(job)) {
  const seen = baseline.seenSeq;
  const tasks = new Set(seen === null ? [] : job.tasks.filter(task => task.seq > seen).map(task => task.id));
  const accepted = seen === null ? 0 : Math.max(0, job.counts.accepted - baseline.accepted);
  const cancelled = seen === null ? 0 : Math.max(0, job.counts.cancelled - baseline.cancelled);
  return { isNew: seen === null, tasks, accepted, cancelled, any: seen === null || tasks.size + accepted + cancelled > 0 };
}
