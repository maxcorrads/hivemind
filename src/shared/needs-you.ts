import { z } from "zod";
import { hostIdSchema, type HostProblemKind } from "./hosts.ts";
import { TERMINAL_SESSION_PATTERN } from "./terminal-session.ts";
import type { Agent, Message } from "./types.ts";

/**
 * Needs you (docs/needs-you.md): one view of what waits for Human, per project, with what is running there. The
 * server computes it from task, agent and message state and from what Hivemind Server.app reports (its hosts and the
 * terminal broker's sessions); no model is called.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** An open session is listed once its agent has been disconnected from Hivemind this long, unless Human set another. */
export const DEFAULT_DISCONNECTED_AFTER_MS = 6 * HOUR_MS;
/** The thresholds Human may choose, in whole hours. */
export const DISCONNECTED_AFTER_HOURS = [1, 2, 3, 6, 12, 24, 48] as const;
/**
 * An agent that is not listening (its activity `stalled`: mail queued, no wait in flight) is listed once it has been so
 * this long, unless Human set another.
 */
export const DEFAULT_STALLED_AFTER_MS = 10 * MINUTE_MS;
/** The thresholds Human may choose for agents that are not listening, in whole minutes. */
export const STALLED_AFTER_MINUTES = [2, 5, 10, 30, 60] as const;
/** A host problem is listed once it has lasted this long, so a reconnect after a short drop raises nothing. */
export const HOST_PROBLEM_GRACE_MS = 2 * 60_000;
/**
 * The most notices (with their text) one answer to Hivemind Server.app carries of what waits, oldest dropped first; it
 * carries as many finished jobs at most, apart.
 */
export const NEEDS_YOU_NOTICE_LIMIT = 100;
/**
 * The most ids one answer lists as still waiting, newest kept. Server.app withdraws a notification only when its item
 * leaves this list, and withdraws nothing from an answer that had to cut it.
 */
export const NEEDS_YOU_ACTIVE_LIMIT = 4096;
/** The most question sets each project lists inline at first; the view loads the next ones on demand. The count stays exact. */
export const NEEDS_YOU_QUESTION_LIMIT = 20;

/** Human's thresholds (`PUT /api/ui/needs-you/settings`): either or both, each one of its choices; the other stays as it was. */
export const needsYouSettingsSchema = z.object({
  disconnectedAfterMs: z.number().int().refine(ms => (DISCONNECTED_AFTER_HOURS as readonly number[]).includes(ms / HOUR_MS)).optional(),
  stalledAfterMs: z.number().int().refine(ms => (STALLED_AFTER_MINUTES as readonly number[]).includes(ms / MINUTE_MS)).optional(),
}).strict().refine(input => input.disconnectedAfterMs !== undefined || input.stalledAfterMs !== undefined,
  { message: "Set disconnectedAfterMs, stalledAfterMs or both" });
export type NeedsYouSettingsInput = z.infer<typeof needsYouSettingsSchema>;
export type NeedsYouSettings = { disconnectedAfterMs: number; stalledAfterMs: number };

/**
 * One tmux session the terminal broker lists, as Server.app reports it: its name, its host, its launch labels and when
 * tmux created it. A name is unique on one host only: this Mac and a remote host may each have a session of the same
 * name, so a session is known by its host and name, and its creation time tells a reused name apart.
 */
const label = z.string().min(1).max(100).nullable();
export const terminalSessionReportSchema = z.object({
  sessions: z.array(z.object({
    name: z.string().regex(TERMINAL_SESSION_PATTERN),
    /** The remote host it runs on; absent on this Mac. */
    host: hostIdSchema.optional(),
    /** The project slug and agent name recorded at launch (labels only, as in the Sessions sheet). */
    project: label,
    agent: label,
    /** When tmux created it, Unix ms (whole seconds). */
    createdAt: z.number().int().nonnegative().safe(),
  }).strict()).max(512).refine(sessions => new Set(sessions.map(sessionKey)).size === sessions.length),
}).strict();
export type ReportedSession = z.infer<typeof terminalSessionReportSchema>["sessions"][number];

/** A session's identity among the broker's: its host ("" for this Mac) and its name. */
export function sessionKey(session: { name: string; host?: string | null }): string {
  return `${session.host ?? ""}/${session.name}`;
}

/** A blocked task: its worker said what it needs. */
export type NeedsYouBlocked = {
  kind: "blocked"; id: string; since: number;
  task: { id: string; channelId: string; objective: string; revision: number };
  worker: { id: string; name: string };
  brain: { id: string; name: string };
  needed: string;
};
/** A question set that waits for Human's answer (docs/questions.md), answerable inline. */
export type NeedsYouQuestion = { kind: "question"; id: string; since: number; message: Message };
/**
 * A tmux session still open whose agent has not been seen for longer than the threshold. `session` names the exact
 * session the broker listed (host, name and creation time), so a Stop can insist on that one and no other.
 */
export type NeedsYouDisconnected = {
  kind: "disconnected"; id: string; since: number;
  agent: Agent;
  session: { name: string; host: { id: string; label: string } | null; createdAt: number };
};
/**
 * An agent that is not listening: online, with mail queued and no wait in flight (its activity `stalled`), for longer
 * than the threshold. `since` is when the server saw it stop listening; `queued` how much mail waits for it. `session`
 * is the exact session the broker lists as the agent's (host, name and creation time), null when none is known: Open
 * terminal, Wake up and Resume act on that session only.
 */
export type NeedsYouStalled = {
  kind: "stalled"; id: string; since: number;
  agent: Agent;
  queued: number;
  session: { name: string; host: { id: string; label: string } | null; createdAt: number } | null;
};
export type NeedsYouItem = NeedsYouBlocked | NeedsYouQuestion | NeedsYouDisconnected | NeedsYouStalled;

/**
 * A finished job (docs/needs-you.md#finished-jobs): done or cancelled, not closed by Human, and its finish not seen yet.
 * It waits for nothing, so it is not counted; it is listed apart, under Finished, and notified once like every item.
 * Its id names the finish (`done:<job id>:<the job's revision when it finished>`): a job that is reopened and finishes
 * again is a new item. `job.revision` is the job's current revision, which Close job is fenced by.
 */
export type NeedsYouDone = {
  kind: "done"; id: string; since: number;
  project: { id: string; slug: string; name: string };
  job: { id: string; title: string; state: "done" | "cancelled"; revision: number; finishedRevision: number };
  brain: { id: string; name: string };
  /** Its accepted tasks, oldest assigned first, each with its result's summary: the card links to each one's thread. */
  accepted: Array<{ id: string; channelId: string; objective: string; summary: string }>;
  /** How many of its tasks were cancelled (or rejected by their worker), and how many it has. */
  cancelled: number;
  total: number;
  /**
   * The job's thread, where Open thread goes: the thread of the Human request the job was opened for, else the thread of
   * its task updated last; null when neither is left. Opening it in the app, by any route, is seeing the finish.
   */
  thread: { channelId: string; threadId: string } | null;
};

/**
 * A finished job's thread, as the summary names it (docs/needs-you.md#finished-jobs): once the app shows that thread,
 * however Human opened it, it marks this finish seen (`POST /api/ui/jobs/:id/seen` with `finishedRevision`).
 */
export type NeedsYouFinishedThread = { jobId: string; finishedRevision: number; channelId: string; threadId: string };

/** A finished job's outcome in one line of text, for its notification: what was accepted and what was cancelled. */
export function doneOutcome(item: Pick<NeedsYouDone, "accepted" | "cancelled" | "total">): string {
  const tasks = (n: number) => `${n} task${n === 1 ? "" : "s"}`;
  if (item.accepted.length === 0)
    return item.total === 1 ? "Cancelled: its task was not accepted." : `Cancelled: none of its ${item.total} tasks was accepted.`;
  return `${item.accepted.length} of ${tasks(item.total)} accepted: ${item.accepted.map(task => task.objective).join("; ")}.` +
    (item.cancelled ? ` ${item.cancelled} cancelled.` : "");
}

/**
 * The one line Wake up types into a stalled agent's terminal, followed by Return (docs/needs-you.md): what waits and
 * what to do, in fixed words. It names nothing but the count.
 */
export function wakeUpLine(queued: number): string {
  const count = Math.max(1, Math.floor(queued));
  return `Hivemind: you have ${count} queued message${count === 1 ? "" : "s"} and no wait in flight. ` +
    "Call the Hivemind wait tool now to read them, then keep waiting for mail.";
}

/** A remote host that needs Human; hosts belong to no project. */
export type NeedsYouHost = {
  kind: "host"; id: string; since: number;
  host: { id: string; label: string };
  problem: { kind: HostProblemKind; message: string };
};

/**
 * What runs in a project now: open tasks, online agents and the newest saved checkpoint of an open task. The checkpoint
 * names the worker that saved it and the objective it was saved for; `stale` when the task was revised or reassigned
 * since (checkpointFreshness), so its next action may no longer hold.
 */
export type NeedsYouRunning = {
  tasks: number;
  paused: number;
  brains: number;
  workers: number;
  checkpoint: {
    taskId: string; channelId: string; workerName: string; objective: string; nextAction: string; savedAt: number;
    stale: boolean;
  } | null;
};

export type NeedsYouProject = {
  project: { id: string; slug: string; name: string };
  running: NeedsYouRunning;
  /** Oldest first. */
  items: NeedsYouItem[];
  /**
   * Open question sets not listed in `items` (beyond NEEDS_YOU_QUESTION_LIMIT); they count all the same, and the view
   * loads them after the last listed set's seq (GET /api/ui/questions?project&afterSeq).
   */
  moreQuestions: number;
};

export type NeedsYouView = {
  /** Everything that waits for Human: every project's items, their unlisted questions and the hosts (not `finished`). */
  count: number;
  /** Changes whenever what the view lists changes; a new server starts a new series. */
  revision: string;
  projects: NeedsYouProject[];
  hosts: NeedsYouHost[];
  /** Finished jobs not yet seen, every project's, oldest first. Not part of `count`. */
  finished: NeedsYouDone[];
  settings: NeedsYouSettings;
  /** False until Hivemind Server.app reported the broker's sessions: disconnected sessions cannot be known yet. */
  sessionsKnown: boolean;
  at: number;
};

/** The sidebar's count, in the snapshot and in each `needs-you` event. */
export type NeedsYouSummary = {
  count: number; revision: string;
  /** The thread of every finished job listed that has one (`finished`, not counted), for the app to mark seen when it shows it. */
  finishedThreads?: NeedsYouFinishedThread[];
};

/**
 * Of a snapshot's summary and a `needs-you` event received while that snapshot was being fetched, the current one: in
 * one server's series (`<series>.<generation>`) the later generation; across series (the server restarted) the event,
 * which arrived after the request began.
 */
export function currentNeedsYou(snapshot: NeedsYouSummary | undefined, event: NeedsYouSummary): NeedsYouSummary {
  if (!snapshot) return event;
  const [snapSeries, snapGeneration] = snapshot.revision.split(".");
  const [eventSeries, eventGeneration] = event.revision.split(".");
  if (snapSeries !== eventSeries) return event;
  return Number(snapGeneration) > Number(eventGeneration) ? snapshot : event;
}

/** What Hivemind Server.app notifies of, once per id (docs/needs-you.md#notifications). */
export type NeedsYouNotice = { id: string; title: string; body: string };
export type NeedsYouNotices = {
  revision: string;
  /**
   * The newest items, with their text, oldest first: at most NEEDS_YOU_NOTICE_LIMIT of what waits and, apart, at most
   * as many finished jobs, so a backlog of finished jobs never pushes out an item that waits.
   */
  notices: NeedsYouNotice[];
  /** Every item that waits now, by id, newest kept up to NEEDS_YOU_ACTIVE_LIMIT; `truncated` when some were cut. */
  active: string[];
  truncated: boolean;
  /**
   * Whether the server holds Server.app's session list and host catalog yet. Until it does, disconnected sessions or
   * host problems are missing from the answer for want of evidence, not because they were resolved.
   */
  sessionsKnown: boolean;
  hostsKnown: boolean;
};

/**
 * One line of visible text at most `max` code points long, for a notification: control and format characters, line
 * separators and lone surrogates become spaces (Server.app drops a notice that has any), runs of spaces one, and the
 * cut never splits a character.
 */
export function noticeText(text: string, max: number): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  const points = Array.from(line);
  return points.length > max ? `${points.slice(0, max - 1).join("").trimEnd()}…` : line;
}
