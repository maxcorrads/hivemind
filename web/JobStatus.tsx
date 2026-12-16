import { ChevronRight } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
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

/**
 * What a task's checkpoint line adds to its next action: who saved it when that was another worker, and how it stands.
 * Saved before a revision or reassignment (and for which objective, when it was another) is a warning: its next action
 * may no longer hold. Saved before the task's latest update is only said.
 */
export function checkpointNote(task: Pick<JobTaskStatus, "objective" | "worker" | "checkpoint">): { text: string; stale: boolean } | null {
  const checkpoint = task.checkpoint;
  if (!checkpoint) return null;
  const by = checkpoint.worker.id === task.worker.id ? "" : ` by ${checkpoint.worker.name}`;
  if (checkpoint.freshness === "contract_changed") {
    const objective = checkpoint.objective === task.objective ? "" : ` for “${checkpoint.objective}”`;
    return { text: `saved${by}${objective} before the task was revised or reassigned`, stale: true };
  }
  if (checkpoint.freshness === "task_changed") return { text: `saved${by} before the task's latest update`, stale: false };
  return by ? { text: `saved${by}`, stale: false } : null;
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

/** Whether the page shows (not a background tab, not a hidden window). */
function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/** A failed post of seen markers is tried again this many times, after 1 s, then twice as long each time up to 30 s. */
const MARK_RETRIES = 6;
/**
 * Seen markers on their way to the server, shared by every view of this window: the newest seq marked per job, and
 * those not yet saved. A failed post is retried with a growing delay, and at once after the next load that reaches the
 * server. A view that opens before the server's answer starts from what this window marked.
 */
const marks = { marked: new Map<string, number>(), queued: new Map<string, number>(), sending: false, timer: 0, failures: 0 };

/** The newest seq this window marked seen for a job (sent or still waiting), if any. */
export function markedSeq(jobId: string): number | undefined {
  return marks.marked.get(jobId);
}

function markJobsSeen(jobs: ReadonlyArray<{ id: string; seq: number }>): void {
  for (const { id, seq } of jobs) {
    if (seq <= (marks.marked.get(id) ?? -1)) continue;
    marks.marked.set(id, seq);
    marks.queued.set(id, seq);
  }
  sendMarks();
}

function sendMarks(): void {
  if (marks.sending || marks.timer || marks.queued.size === 0) return;
  const batch = [...marks.queued].slice(0, JOB_SEEN_LIMIT).map(([id, seq]) => ({ id, seq }));
  marks.sending = true;
  api.markJobsSeen(batch).then(() => {
    for (const { id, seq } of batch) if (marks.queued.get(id) === seq) marks.queued.delete(id);
    marks.failures = 0;
  }, () => {
    marks.failures++;
    if (marks.failures <= MARK_RETRIES) marks.timer = window.setTimeout(() => {
      marks.timer = 0;
      sendMarks();
    }, Math.min(30_000, 1_000 * 2 ** (marks.failures - 1)));
  }).finally(() => {
    marks.sending = false;
    if (marks.failures === 0) sendMarks();
  });
}

/** A load reached the server: the seen markers still waiting are sent now. */
export function retryJobMarks(): void {
  if (marks.timer) window.clearTimeout(marks.timer);
  marks.timer = 0;
  marks.failures = 0;
  sendMarks();
}

/**
 * The jobs a view shows to Human while `active` (an open summary on the shown tab, a loaded view) and the page is
 * visible. What Human had seen of each job when the view first showed it is the view's baseline (for a job never seen,
 * what it showed first): what changed since stays marked while the view stays shown, live changes included. The jobs'
 * seen markers move to what is shown, so the next view marks only what comes after. A hidden view marks nothing seen
 * and forgets its baselines: shown again, it starts from the markers as they are then.
 */
export function useJobsSeen(jobs: readonly JobStatus[], active: boolean): ReadonlyMap<string, JobBaseline> {
  const shown = usePageVisible() && active;
  const baselines = useRef(new Map<string, JobBaseline>());
  if (!shown) baselines.current.clear();
  else for (const job of jobs) if (!baselines.current.has(job.id)) baselines.current.set(job.id, jobBaseline(job, markedSeq(job.id)));
  const unseen = shown ? jobs.filter(job => job.seq > Math.max(job.seenSeq ?? -1, markedSeq(job.id) ?? -1)) : [];
  const key = JSON.stringify(unseen.map(job => ({ id: job.id, seq: job.seq })));
  useEffect(() => {
    const list = JSON.parse(key) as Array<{ id: string; seq: number }>;
    if (list.length > 0) markJobsSeen(list);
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
      const changes = jobChanges(job, baselines.get(job.id) ?? jobBaseline(job, markedSeq(job.id)));
      const finished = [changes.accepted ? `${changes.accepted} accepted` : "", changes.cancelled ? `${changes.cancelled} cancelled` : ""]
        .filter(Boolean).join(" and ");
      return <li key={job.id} className="job-status-job" aria-label={`Job: ${job.title}`}>
        <div className="job-status-head">
          <h3>{job.title}</h3>
          {changes.isNew ? <span className="tone-chip accent">New</span> : changes.any ? <span className="tone-chip accent">Updated</span> : null}
        </div>
        <p className="job-status-meta">
          {jobProgress(job)}{job.state === "paused" ? " · paused" : ""}{showBrain ? ` · ${job.brain.name}` : ""}
          {finished && <strong className="job-status-since">
            {" "}· {finished}{changes.more ? " (and more)" : ""} since you {changes.isNew ? "opened it" : "last looked"}</strong>}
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
  const label = JOB_TASK_PHASE_LABELS[task.phase], note = checkpointNote(task);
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
      {note && <span className={note.stale ? "needs-you-stale" : "job-status-aside"}> · {note.text}</span>}</p>}
    {task.checkpoint?.lastStep && <p className="job-status-line"><strong>Last:</strong> {task.checkpoint.lastStep}</p>}
  </li>;
}

/** How far above its newest message a stream may sit and still be live (isReadingHistory's margin). */
const LIVE_GAP = 48;

/**
 * The stream lost `delta` pixels of height to what sits above it (gained them when negative): a stream that was at its
 * newest message stays there, so a live message that arrives next does not find it reading history. Answers whether it
 * moved.
 */
export function keepAtBottom(stream: Pick<HTMLElement, "scrollHeight" | "clientHeight" | "scrollTop">, delta: number): boolean {
  if (delta === 0 || stream.scrollHeight - stream.clientHeight - stream.scrollTop - delta > LIVE_GAP) return false;
  stream.scrollTop = stream.scrollHeight;
  return true;
}

/** Keeps `stream` at its newest message while `section` above it appears, opens, closes or grows with live changes. */
function useStreamBottom(section: RefObject<HTMLElement | null>, stream: RefObject<HTMLElement | null> | undefined, present: boolean) {
  useLayoutEffect(() => {
    const box = section.current;
    if (!present || !box || !stream || typeof ResizeObserver === "undefined") return;
    // From nothing: the section's first size is the height the stream just lost.
    let height = 0;
    const observer = new ResizeObserver(() => {
      const next = box.getBoundingClientRect().height, delta = next - height;
      height = next;
      if (stream.current) keepAtBottom(stream.current, delta);
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [present, section, stream]);
}

/**
 * The top of a brain's DM: its open jobs on one line (what changed since Human last opened them marked), which opens
 * the same summary Needs you shows. Opening it marks those jobs seen while the Messages tab and the page show. A load
 * that fails says so, with Retry.
 */
export function BrainJobs({ brainId, revision, reconnect, visible = true, stream, onOpenThread }: {
  brainId: string;
  /** Needs you's revision: it moves whenever a job's status does, and the summary reloads. */
  revision: string | undefined;
  /** Moves when the live connection comes back: the summary reloads, whatever the revision. */
  reconnect?: number;
  /** Whether the DM's messages show (not another of its tabs). */
  visible?: boolean;
  /** The DM's message stream below the summary, kept at its newest message as the summary opens and grows. */
  stream?: RefObject<HTMLElement | null>;
  onOpenThread: (channelId: string, threadId: string | null) => void;
}) {
  const [jobs, setJobs] = useState<JobStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    api.brainJobs(brainId, controller.signal).then(answer => {
      setJobs(answer.jobs);
      setError(null);
      retryJobMarks();
    }, (failure: Error) => {
      if (failure?.name !== "AbortError") setError(failure?.message || String(failure));
    });
    return () => controller.abort();
  }, [brainId, revision, reconnect, attempt]);
  const listed = error === null && jobs !== null && jobs.length > 0 ? jobs : null;
  const baselines = useJobsSeen(listed ?? [], open && visible);
  const section = useRef<HTMLElement>(null);
  useStreamBottom(section, stream, listed !== null || error !== null);
  if (error !== null) return <section ref={section} className="brain-jobs" aria-label="Open jobs of this brain">
    <p className="brain-jobs-line brain-jobs-error" role="alert">
      <span className="brain-jobs-text">Couldn’t load this brain’s open jobs: {error}</span>
      <button type="button" className="btn" onClick={() => setAttempt(value => value + 1)}>Retry</button>
    </p>
  </section>;
  if (!listed) return null;
  const changed = listed.some(job => jobChanges(job, jobBaseline(job, markedSeq(job.id))).any);
  return <section ref={section} className={open ? "brain-jobs open" : "brain-jobs"} aria-label="Open jobs of this brain">
    <button type="button" className="brain-jobs-line" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <ChevronRight size={14} aria-hidden="true" />
      <span className="brain-jobs-text">{jobsLine(listed)}</span>
      {changed && !open && <span className="tone-chip accent">Updated</span>}
    </button>
    {open && <JobList jobs={listed} baselines={baselines} onOpenThread={onOpenThread} />}
  </section>;
}
