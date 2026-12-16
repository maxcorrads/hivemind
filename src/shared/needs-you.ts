import { z } from "zod";
import { hostIdSchema, type HostProblemKind } from "./hosts.ts";
import { TERMINAL_SESSION_PATTERN } from "./terminal-session.ts";
import type { Agent, Message } from "./types.ts";

/**
 * Needs you (docs/needs-you.md): one view of what waits for Human, per project, with what is running there. The
 * server computes it from task, agent and message state and from what Hivemind Server.app reports (its hosts and the
 * terminal broker's sessions); no model is called.
 */

const HOUR_MS = 60 * 60_000;

/** An open session is listed once its agent has been disconnected from Hivemind this long, unless Human set another. */
export const DEFAULT_DISCONNECTED_AFTER_MS = 6 * HOUR_MS;
/** The thresholds Human may choose, in whole hours. */
export const DISCONNECTED_AFTER_HOURS = [1, 2, 3, 6, 12, 24, 48] as const;
/** A host problem is listed once it has lasted this long, so a reconnect after a short drop raises nothing. */
export const HOST_PROBLEM_GRACE_MS = 2 * 60_000;
/** The most notices one answer to Hivemind Server.app carries, oldest dropped first. */
export const NEEDS_YOU_NOTICE_LIMIT = 100;
/** The most question sets the view lists inline; the rest wait in For you. The count stays exact. */
export const NEEDS_YOU_QUESTION_LIMIT = 100;

export const needsYouSettingsSchema = z.object({
  disconnectedAfterMs: z.number().int().refine(ms => (DISCONNECTED_AFTER_HOURS as readonly number[]).includes(ms / HOUR_MS)),
}).strict();
export type NeedsYouSettings = z.infer<typeof needsYouSettingsSchema>;

/** One tmux session the terminal broker lists, as Server.app reports it: its name, its host, and its launch labels. */
const label = z.string().min(1).max(100).nullable();
export const terminalSessionReportSchema = z.object({
  sessions: z.array(z.object({
    name: z.string().regex(TERMINAL_SESSION_PATTERN),
    /** The remote host it runs on; absent on this Mac. */
    host: hostIdSchema.optional(),
    /** The project slug and agent name recorded at launch (labels only, as in the Sessions sheet). */
    project: label,
    agent: label,
  }).strict()).max(512).refine(sessions => new Set(sessions.map(session => session.name)).size === sessions.length),
}).strict();
export type ReportedSession = z.infer<typeof terminalSessionReportSchema>["sessions"][number];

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
/** A tmux session still open whose agent has not been seen for longer than the threshold. */
export type NeedsYouDisconnected = {
  kind: "disconnected"; id: string; since: number;
  agent: Agent;
  session: { name: string; host: { id: string; label: string } | null };
};
export type NeedsYouItem = NeedsYouBlocked | NeedsYouQuestion | NeedsYouDisconnected;

/** A remote host that needs Human; hosts belong to no project. */
export type NeedsYouHost = {
  kind: "host"; id: string; since: number;
  host: { id: string; label: string };
  problem: { kind: HostProblemKind; message: string };
};

/** What runs in a project now: open tasks, online agents and the newest saved checkpoint of an open task. */
export type NeedsYouRunning = {
  tasks: number;
  paused: number;
  brains: number;
  workers: number;
  checkpoint: {
    taskId: string; channelId: string; workerName: string; objective: string; nextAction: string; savedAt: number;
  } | null;
};

export type NeedsYouProject = {
  project: { id: string; slug: string; name: string };
  running: NeedsYouRunning;
  /** Oldest first. */
  items: NeedsYouItem[];
  /** Open question sets not listed in `items` (beyond NEEDS_YOU_QUESTION_LIMIT); they count all the same. */
  moreQuestions: number;
};

export type NeedsYouView = {
  /** Everything that waits for Human: every project's items, their unlisted questions and the hosts. */
  count: number;
  /** Changes whenever what the view lists changes; a new server starts a new series. */
  revision: string;
  projects: NeedsYouProject[];
  hosts: NeedsYouHost[];
  settings: NeedsYouSettings;
  /** False until Hivemind Server.app reported the broker's sessions: disconnected sessions cannot be known yet. */
  sessionsKnown: boolean;
  at: number;
};

/** The sidebar's count, in the snapshot and in each `needs-you` event. */
export type NeedsYouSummary = { count: number; revision: string };

/** What Hivemind Server.app notifies of, once per id (docs/needs-you.md#notifications). */
export type NeedsYouNotice = { id: string; title: string; body: string };
export type NeedsYouNotices = { revision: string; notices: NeedsYouNotice[] };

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
