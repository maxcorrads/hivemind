import { z } from "zod";
import type { BackupProblem } from "./backups.ts";
import { hostIdSchema, type HostProblemKind } from "./hosts.ts";
import type { QuestionTask } from "./questions.ts";
import type { BlockReason } from "./tasks.ts";
import type { JobStatus } from "./job-status.ts";
import { TERMINAL_SESSION_PATTERN } from "./terminal-session.ts";
import type { TaskState } from "./tasks.ts";
import type { Agent, Message, QueueEstimate } from "./types.ts";

/**
 * Needs you (docs/needs-you.md): one view of what waits for Human, per project, with what is running there. The
 * server computes it from task, agent and message state and from what Hivemind Server.app reports (its hosts, the
 * terminal broker's sessions and its daily backups); no model is called.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** An open session is listed once its agent has been disconnected from Hivemind this long, unless Human set another. */
export const DEFAULT_DISCONNECTED_AFTER_MS = 6 * HOUR_MS;
/** The thresholds Human may choose, in whole hours. */
export const DISCONNECTED_AFTER_HOURS = [1, 2, 3, 6, 12, 24, 48] as const;
/**
 * An agent that is not listening (its activity `stalled`: mail queued, no wait in flight) is listed once it has been so
 * this long, unless Human set another; at once when its last activity was a finished turn (docs/needs-you.md).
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

/**
 * A blocked task: its worker said what it needs, and why it is blocked when it named a reason (`permission`: its CLI
 * refused an action; `authorization`: Human must allow one), so the card offers the matching fix.
 */
export type NeedsYouBlocked = {
  kind: "blocked"; id: string; since: number;
  task: { id: string; channelId: string; objective: string; revision: number };
  worker: { id: string; name: string };
  brain: { id: string; name: string };
  needed: string;
  reason?: BlockReason;
};
/**
 * A question set that waits for Human's answer (docs/questions.md), answerable inline; `task` when it was asked in a
 * task thread.
 */
export type NeedsYouQuestion = { kind: "question"; id: string; since: number; message: Message; task?: QuestionTask };
/**
 * A tmux session still open whose agent has not been seen for longer than the threshold. `session` names the exact
 * session the broker listed (host, name and creation time), so a Stop can insist on that one and no other.
 */
export type NeedsYouDisconnected = {
  kind: "disconnected"; id: string; since: number;
  agent: Agent;
  session: { name: string; host: { id: string; label: string } | null; createdAt: number };
  /**
   * What the agent leaves behind, to decide whether to resume it: the open tasks it works on and, for a brain, those it
   * delegated and reviews (most recently updated first, at most NEEDS_YOU_AGENT_TASK_LIMIT, with `moreTasks` the rest),
   * and the mail queued for it: exact, or a lower bound when the inbox could not count it all.
   */
  tasks: NeedsYouAgentTask[];
  moreTasks: number;
  queued: QueueEstimate;
};
/**
 * An open task of an agent a card names: enough to recognize it and open its thread, and the agent's part in it (`worker`:
 * it does the task; `assigner`: it delegated it and reviews its result).
 */
export type NeedsYouAgentTask = { id: string; channelId: string; objective: string; state: TaskState; as?: "worker" | "assigner" };
/** The most open tasks a Disconnected card lists by name; the rest are counted. */
export const NEEDS_YOU_AGENT_TASK_LIMIT = 3;
/**
 * An agent that is not listening: online, with mail queued and no wait in flight (its activity `stalled`), for longer
 * than the threshold, or since its turn ended. `since` is when the server saw it stop listening; `queued` how much mail waits for it. `session`
 * is the exact session the broker lists as the agent's (host, name and creation time), null when none is known: Open
 * terminal, Wake up and Resume act on that session only.
 */
export type NeedsYouStalled = {
  kind: "stalled"; id: string; since: number;
  agent: Agent;
  queued: number;
  session: { name: string; host: { id: string; label: string } | null; createdAt: number } | null;
};
/**
 * An agent waiting at a prompt in its terminal (docs/needs-you.md#waiting-at-its-terminal): a permission, trust or update
 * question, a menu, that its CLI shows and nobody answers. `text` is the prompt's words, plain text, one line of the
 * screen per line; `source` says where they come from: Claude Code's Notification hook, reported by the agent's MCP
 * process (`hook`), or the broker's read of the agent's pane (`screen`). `since` is when Hivemind first learned of the
 * prompt; `queued` how much mail waits meanwhile. `session` is the agent's session as a stalled agent's is, or null.
 */
export type NeedsYouPrompt = {
  kind: "prompt"; id: string; since: number;
  agent: Agent;
  text: string;
  source: PromptSource;
  queued: number;
  session: { name: string; host: { id: string; label: string } | null; createdAt: number } | null;
};
/**
 * A session the broker lists for a project whose launch no agent has joined from (docs/needs-you.md#not-joined): its
 * CLI stopped before it joined (not logged in, a prompt, an exit), so the agent was never online and nothing else says
 * so. `since` is when tmux created the session; `agent` the agent its launch was for (a reserved worker, or an agent
 * resumed), null for a new agent; `session` the exact session, as a stalled agent's is; `reason` what the broker last
 * read on its screen that says why, or null when it read nothing telling yet.
 */
export type NeedsYouUnjoined = {
  kind: "unjoined"; id: string; since: number;
  agent: Agent | null;
  session: { name: string; host: { id: string; label: string } | null; createdAt: number };
  reason: UnjoinedReason | null;
};
/**
 * Why a launch has not joined, as the broker read it on its screen: a login problem (`login`, the CLI's own words), a
 * prompt (`prompt`, its words), or a CLI that exited and left its shell (`exited`, no words).
 */
export type UnjoinedReason = { state: "login" | "prompt"; text: string } | { state: "exited"; text: null };
/** A session no agent has joined from is listed once it is this old. */
export const UNJOINED_AFTER_MS = 5 * MINUTE_MS;
/**
 * The item kinds added since pages were first served (Not joined, #536): `GET /api/ui/needs-you` lists them only to a
 * page that names them in NEEDS_YOU_KINDS_HEADER (a comma list). A page opened before the upgrade runs the old bundle,
 * which takes a kind it does not know for a disconnected agent's and throws on it: it gets the view without them.
 */
export const NEEDS_YOU_NEWER_KINDS = ["unjoined"] as const;
export const NEEDS_YOU_KINDS_HEADER = "x-hivemind-needs-you-kinds";
export type NeedsYouItem = NeedsYouBlocked | NeedsYouQuestion | NeedsYouDisconnected | NeedsYouStalled | NeedsYouPrompt | NeedsYouUnjoined;

/** Where a prompt's words come from: Claude Code's hook through the MCP process, or the broker's read of the screen. */
export type PromptSource = "hook" | "screen";
/**
 * The broker reads the pane of an agent that looks busy (online, no wait in flight) once Hivemind has seen nothing from
 * it for this long, and again at most this often while it stays so.
 */
export const PROMPT_CHECK_QUIET_MS = 3 * MINUTE_MS;
export const PROMPT_CHECK_EVERY_MS = 2 * MINUTE_MS;
/** A prompt Claude Code's hook reported is read on the screen this long after, to see it is still there. */
export const PROMPT_HOOK_CONFIRM_MS = MINUTE_MS;
/** The most agents one list of checks names. */
export const PROMPT_CHECK_LIMIT = 16;
/** A prompt's words, at most: lines and characters (the broker's PromptCheck bounds). */
export const PROMPT_TEXT_LINES = 12;
export const PROMPT_TEXT_MAX = 1000;

/**
 * A key or ticket a screen may show, as the broker's redaction knows them (macos ScreenRedaction.keys): Hivemind's
 * session keys (`hm_`) and launch tickets (`hmc_`), and the common API keys and tokens. One a dialog wrapped at the
 * screen's edge goes on at the start of the next line: that part, when it holds a digit, goes too.
 */
const SCREEN_KEY = /\b(?:hmc?_|sk-|ghp_|gho_|github_pat_|xox[abp]-|AKIA)[A-Za-z0-9_-]{6,}(?:\n(?=[A-Za-z_-]*[0-9])[A-Za-z0-9_-]+)?/g;

/** `text` with every key or ticket it shows (SCREEN_KEY) written `[key]`. */
export function redactKeys(text: string): string {
  return text.replace(SCREEN_KEY, "[key]");
}

/**
 * A prompt's words as Needs you keeps them: plain text, control and format characters dropped, each line trimmed with
 * its runs of spaces made one, empty lines dropped, every key or ticket written `[key]` (redactKeys: a launch's screen
 * shows its ticket before the launch joins), at most PROMPT_TEXT_LINES lines and PROMPT_TEXT_MAX code points.
 */
export function promptWords(text: string): string {
  const lines = redactKeys(text.replace(/\r\n?/g, "\n").split(/[\n\u2028\u2029]/)
    .map(line => line.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean).join("\n")).split("\n").slice(0, PROMPT_TEXT_LINES);
  const points = Array.from(lines.join("\n"));
  return points.length > PROMPT_TEXT_MAX ? `${points.slice(0, PROMPT_TEXT_MAX - 1).join("").trimEnd()}…` : points.join("");
}

/** What an agent's MCP process reports when Claude Code's Notification hook saw a permission prompt (`POST /api/agent/prompt`). */
export const promptReportSchema = z.object({
  text: z.string().max(8 * PROMPT_TEXT_MAX).transform(promptWords).refine(text => text.length > 0, { message: "Expected the prompt's words" }),
}).strict();

const checkedSession = z.object({
  name: z.string().regex(TERMINAL_SESSION_PATTERN),
  host: hostIdSchema.optional(),
  createdAt: z.number().int().nonnegative().safe(),
}).strict();

/** One agent whose pane Server.app's broker should read (`GET /api/launcher/prompt-checks`). */
export type PromptCheck = { agentId: string; session: z.infer<typeof checkedSession> };
/**
 * One session no agent has joined from, whose pane the broker should read for why (`GET /api/launcher/prompt-checks`,
 * `unjoined`; docs/needs-you.md#not-joined).
 */
export type UnjoinedCheck = { session: z.infer<typeof checkedSession> };
/** The answer of `GET /api/launcher/prompt-checks`: at most PROMPT_CHECK_LIMIT of each. */
export type PromptChecks = { checks: PromptCheck[]; unjoined: UnjoinedCheck[] };

const ruleId = z.string().regex(/^[a-z0-9.-]{1,64}$/);
const readAt = z.number().int().nonnegative().safe();

/**
 * What the broker found (`PUT /api/launcher/prompts`): per agent and the exact session it read, `prompt` with its words,
 * `clear` (no prompt: the CLI waits at its composer, runs a turn, or exited) or `unknown`; the rule of the screen
 * patterns that decided; and when it read the pane (Unix ms). `unjoined`, only when the server asked for such reads:
 * per session no agent has joined from, `login` (a login problem, with its words), `prompt` (with its words), `exited`
 * (only a shell is left), `clear` or `unknown`.
 */
export const promptCheckResultsSchema = z.object({
  results: z.array(z.object({
    agentId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    session: checkedSession,
    state: z.enum(["prompt", "clear", "unknown"]),
    rule: ruleId,
    text: z.string().max(8 * PROMPT_TEXT_MAX).optional(),
    at: readAt,
  }).strict()).max(PROMPT_CHECK_LIMIT * 2),
  unjoined: z.array(z.object({
    session: checkedSession,
    state: z.enum(["login", "prompt", "exited", "clear", "unknown"]),
    rule: ruleId,
    text: z.string().max(8 * PROMPT_TEXT_MAX).optional(),
    at: readAt,
  }).strict()).max(PROMPT_CHECK_LIMIT * 2).optional(),
}).strict();
export type PromptCheckResult = z.infer<typeof promptCheckResultsSchema>["results"][number];
export type UnjoinedCheckResult = NonNullable<z.infer<typeof promptCheckResultsSchema>["unjoined"]>[number];

/**
 * Whether a read shows the agent's CLI waiting at its composer, by the rule that decided it
 * (docs/needs-you.md#screen-patterns): a `clear` read of an idle composer's footer (`footer.*`) or of Claude Code's input
 * box (`composer.box`), the patterns' readiness `ready`. Not a running turn (`busy.*`), an exited CLI (`pane.shell`), a
 * pane too small to show a running turn's status (`pane.small`), nor any other state.
 */
export function idleComposer(result: Pick<PromptCheckResult, "state" | "rule">): boolean {
  return result.state === "clear" && (result.rule.startsWith("footer.") || result.rule === "composer.box");
}

/**
 * A finished job (docs/needs-you.md#finished-jobs): done or cancelled, and its finish not seen yet.
 * It waits for nothing, so it is not counted; it is listed apart, under Finished, and notified once like every item.
 * Its id names the finish (`done:<job id>:<the job's revision when it finished>`): a job that is reopened and finishes
 * again is a new item. `job.revision` is the job's current revision.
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
 * Hivemind Server.app's daily backups failing (docs/needs-you.md#backup); like the hosts, they belong to no project. The
 * id names the first failure since the last success (`backup:<since>`): a backup that keeps failing stays one item, and
 * one that fails again after a success is a new one. `lastBackupAt` is when the newest backup was made, null for none.
 */
export type NeedsYouBackup = {
  kind: "backup"; id: string; since: number;
  problem: Omit<BackupProblem, "since">;
  lastBackupAt: number | null;
};

/**
 * What runs in a project now: open tasks, online agents and the newest saved checkpoint of an open task. The checkpoint
 * names the worker that saved it and the objective it was saved for, and `task` the task's objective now; `stale` when
 * the task was revised or reassigned since (checkpointFreshness), so its next action may no longer hold.
 */
export type NeedsYouRunning = {
  tasks: number;
  brains: number;
  workers: number;
  checkpoint: {
    taskId: string; channelId: string; workerName: string; objective: string; nextAction: string; savedAt: number;
    stale: boolean;
    /** The task's objective now, which a revision may have changed since the checkpoint was saved. */
    task: string;
  } | null;
};

export type NeedsYouProject = {
  project: { id: string; slug: string; name: string };
  running: NeedsYouRunning;
  /** The project's authorization rules in brief: with none, every merge, push and PR comes to Human. */
  rules: { revision: number; count: number };
  /** The project's open jobs, oldest first, each with its open tasks' status (docs/needs-you.md#jobs). */
  jobs: JobStatus[];
  /** Oldest first. */
  items: NeedsYouItem[];
  /**
   * Open question sets not listed in `items` (beyond NEEDS_YOU_QUESTION_LIMIT); they count all the same, and the view
   * loads them after the last listed set's seq (GET /api/ui/questions?project&afterSeq).
   */
  moreQuestions: number;
  /** Of `moreQuestions`, the authorization requests: the view's Authorizations chip counts them before they are loaded. */
  moreAuthorizations: number;
};

export type NeedsYouView = {
  /**
   * Everything that waits for Human: every project's items, their unlisted questions, the hosts and a failing backup
   * (not `finished`).
   */
  count: number;
  /** Changes whenever what the view lists changes; a new server starts a new series. */
  revision: string;
  projects: NeedsYouProject[];
  hosts: NeedsYouHost[];
  /** The daily backups, while they fail; null while they work, and until Server.app reported them. */
  backup: NeedsYouBackup | null;
  /** Finished jobs not yet seen, every project's, oldest first. Not part of `count`. */
  finished: NeedsYouDone[];
  settings: NeedsYouSettings;
  /** False until Hivemind Server.app reported the broker's sessions: disconnected sessions cannot be known yet. */
  sessionsKnown: boolean;
  at: number;
};

/**
 * The sidebar's count, in the snapshot and in each `needs-you` event, with each project's share by project id (a project
 * with nothing waiting is absent): picking a project with something waiting opens Needs you (docs/needs-you.md#the-view).
 */
export type NeedsYouSummary = {
  count: number; revision: string; projects?: Record<string, number>;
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
   * Whether the server holds Server.app's session list, host catalog and backup state yet. Until it does, disconnected
   * sessions, host problems or a failing backup are missing from the answer for want of evidence, not because they were
   * resolved.
   */
  sessionsKnown: boolean;
  hostsKnown: boolean;
  backupKnown: boolean;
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
