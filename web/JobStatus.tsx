import { ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  JOB_SEEN_LIMIT, JOB_TASK_PHASE_LABELS, jobBaseline, jobChanges, type JobBaseline, type JobStatus, type JobTaskPhase,
  type JobTaskStatus,
} from "../src/shared/job-status.ts";
import { api } from "./api.ts";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const PHASE_TONE: Record<JobTaskPhase, string> = {
  launching: "muted", assigned: "muted", working: "accent", blocked: "warn", review: "ok", paused: "warn",
};
/** The phases a one-line summary counts, the ones that need Human's eye first. */
const LINE_ORDER: JobTaskPhase[] = ["blocked", "review", "working", "launching", "assigned", "paused"];

/** How long a task has been in its phase: "under a minute", "12m", "3h", "2d". */
export function phaseAge(since: number, now = Date.now()): string {
  const distance = Math.max(0, now - since);
  if (distance < 60_000) return "under a minute";
  const [size, unit] = ([[86_400_000, "d"], [3_600_000, "h"], [60_000, "m"]] as const).find(([ms]) => distance >= ms)!;
  return `${Math.floor(distance / size)}${unit}`;
}

/** A job's progress: "2 of 5 accepted", and the cancelled ones when there are. */
export function jobProgress(job: JobStatus): string {
  return `${job.counts.accepted} of ${job.counts.total} accepted${job.counts.cancelled ? ` · ${job.counts.cancelled} cancelled` : ""}`;
}

/**
 * A brain's open jobs on one line, for its DM while the summary is closed: the job (or how many), how many tasks were
 * accepted out of all, and the open tasks per phase, blocked first.
 */
export function jobsLine(jobs: readonly JobStatus[]): string {
  const accepted = jobs.reduce((sum, job) => sum + job.counts.accepted, 0), total = jobs.reduce((sum, job) => sum + job.counts.total, 0);
  const phases = new Map<JobTaskPhase, number>();
  for (const task of jobs.flatMap(job => job.tasks)) phases.set(task.phase, (phases.get(task.phase) ?? 0) + 1);
  const head = jobs.length === 1 ? `${jobs[0]!.title} · ${accepted} of ${total} accepted`
    : `${plural(jobs.length, "open job")} · ${accepted} of ${plural(total, "task")} accepted`;
  return [head, ...LINE_ORDER.filter(phase => phases.has(phase)).map(phase => `${phases.get(phase)} ${JOB_TASK_PHASE_LABELS[phase]}`)].join(" · ");
}

/** Re-renders every half minute, so the time in each phase moves on while nothing else changes. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/**
 * The jobs a view shows to Human, opened. What Human had seen of each job when the view first showed it is the view's
 * baseline: what changed since stays marked while the view stays open, live changes included. The jobs' seen markers
 * move to what is shown, so the next view marks only what comes after. `active` false (a closed summary) shows
 * nothing as seen and forgets the baselines: opening it again starts from the markers as they are then.
 */
export function useJobsSeen(jobs: readonly JobStatus[], active: boolean): ReadonlyMap<string, JobBaseline> {
  const baselines = useRef(new Map<string, JobBaseline>());
  if (!active) baselines.current.clear();
  else for (const job of jobs) if (!baselines.current.has(job.id)) baselines.current.set(job.id, jobBaseline(job));
  const unseen = active ? jobs.filter(job => job.seenSeq === null || job.seq > job.seenSeq).map(job => ({ id: job.id, seq: job.seq })) : [];
  const key = JSON.stringify(unseen);
  useEffect(() => {
    const marks = JSON.parse(key) as Array<{ id: string; seq: number }>;
    // A failed mark is retried by the next load that still shows the job unseen.
    for (let i = 0; i < marks.length; i += JOB_SEEN_LIMIT) api.markJobsSeen(marks.slice(i, i + JOB_SEEN_LIMIT)).catch(() => undefined);
  }, [key]);
  return baselines.current;
}

/** Open jobs, each with its open tasks, what changed since its baseline marked. */
export function JobList({ jobs, baselines, showBrain, onOpenThread }: {
  jobs: readonly JobStatus[];
  baselines: ReadonlyMap<string, JobBaseline>;
  /** Needs you names the brain that runs each job; its own DM does not. */
  showBrain?: boolean;
  onOpenThread: (channelId: string, threadId: string | null) => void;
}) {
  const now = useNow();
  return <ul className="job-status" aria-label="Open jobs">
    {jobs.map(job => {
      const changes = jobChanges(job, baselines.get(job.id) ?? jobBaseline(job));
      const finished = [changes.accepted ? `${changes.accepted} accepted` : "", changes.cancelled ? `${changes.cancelled} cancelled` : ""]
        .filter(Boolean).join(" and ");
      return <li key={job.id} className="job-status-job" aria-label={`Job: ${job.title}`}>
        <div className="job-status-head">
          <h3>{job.title}</h3>
          {changes.isNew ? <span className="tone-chip accent">New</span> : changes.any ? <span className="tone-chip accent">Updated</span> : null}
        </div>
        <p className="job-status-meta">
          {jobProgress(job)}{job.state === "paused" ? " · paused" : ""}{showBrain ? ` · ${job.brain.name}` : ""}
          {finished && <strong className="job-status-since"> · {finished} since you last looked</strong>}
        </p>
        {job.tasks.length === 0 ? <p className="job-status-meta">No open task{job.counts.total === 0 ? " yet" : ""}.</p> : (
          <ul className="job-status-tasks">
            {job.tasks.map(task => <TaskLine key={task.id} task={task} changed={changes.tasks.has(task.id)} now={now} onOpenThread={onOpenThread} />)}
          </ul>
        )}
      </li>;
    })}
  </ul>;
}

function TaskLine({ task, changed, now, onOpenThread }: { task: JobTaskStatus; changed: boolean; now: number } &
  { onOpenThread: (channelId: string, threadId: string | null) => void }) {
  const label = JOB_TASK_PHASE_LABELS[task.phase];
  return <li className={changed ? "job-status-task changed" : "job-status-task"}>
    <div className="job-status-task-top">
      <span className={`tone-chip ${PHASE_TONE[task.phase]}`}>{label}</span>
      <span>{task.worker.name} · <span title={new Date(task.since).toLocaleString()}>for {phaseAge(task.since, now)}</span></span>
      {changed && <span className="job-status-changed">Changed since you last looked</span>}
    </div>
    <button type="button" className="needs-you-link job-status-objective" title="Open the task's thread"
      onClick={() => onOpenThread(task.channelId, task.id)}>{task.objective}</button>
    {task.note && <p className="job-status-line"><strong>{task.phase === "blocked" ? "Needs:" : "Result:"}</strong> {task.note}</p>}
    {task.checkpoint && <p className="job-status-line"><strong>Next:</strong> {task.checkpoint.nextAction}
      {task.checkpoint.stale && <span className="needs-you-stale"> · saved before the task was revised or reassigned</span>}</p>}
    {task.checkpoint?.lastStep && <p className="job-status-line"><strong>Last:</strong> {task.checkpoint.lastStep}</p>}
  </li>;
}

/**
 * The top of a brain's DM: its open jobs on one line (what changed since Human last opened them marked), which opens
 * the same summary Needs you shows. Opening it marks those jobs seen.
 */
export function BrainJobs({ brainId, revision, onOpenThread }: {
  brainId: string;
  /** Needs you's revision: it moves whenever a job's status does, and the summary reloads. */
  revision: string | undefined;
  onOpenThread: (channelId: string, threadId: string | null) => void;
}) {
  const [jobs, setJobs] = useState<JobStatus[] | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    api.brainJobs(brainId, controller.signal).then(answer => setJobs(answer.jobs), () => undefined);
    return () => controller.abort();
  }, [brainId, revision]);
  const baselines = useJobsSeen(jobs ?? [], open);
  if (!jobs || jobs.length === 0) return null;
  const changed = jobs.some(job => jobChanges(job).any);
  return <section className={open ? "brain-jobs open" : "brain-jobs"} aria-label="Open jobs of this brain">
    <button type="button" className="brain-jobs-line" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <ChevronRight size={14} aria-hidden="true" />
      <span className="brain-jobs-text">{jobsLine(jobs)}</span>
      {changed && !open && <span className="tone-chip accent">Updated</span>}
    </button>
    {open && <JobList jobs={jobs} baselines={baselines} onOpenThread={onOpenThread} />}
  </section>;
}
