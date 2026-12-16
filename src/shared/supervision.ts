import { z } from "zod";
import type { BlockReason } from "./tasks.ts";

/**
 * Supervision statistics (docs/supervision.md): whether Human's supervision is getting lighter, per project and over all
 * projects, for the last 7, 30 and 90 days. The server computes them on request from task, question and message history
 * and from the episodes Needs you records of what it keeps no other history of; no model is called.
 *
 * Every item counts in the window it appeared in: a question when it was asked, a block when the worker blocked, a task
 * when it was assigned, a not-listening episode when Needs you listed it, a click of Wake up when it was clicked.
 * Durations are those of the items that appeared in the window and were resolved since.
 */
export const SUPERVISION_WINDOWS = ["7d", "30d", "90d"] as const;
export type SupervisionWindow = (typeof SUPERVISION_WINDOWS)[number];
export const SUPERVISION_WINDOW_DAYS: Record<SupervisionWindow, number> = { "7d": 7, "30d": 30, "90d": 90 };
export const SUPERVISION_WINDOW_LABELS: Record<SupervisionWindow, string> = {
  "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days",
};

/** The kinds of Needs you item whose time to resolution is measured, in the order the view shows them. */
export const SUPERVISION_KINDS = ["question", "authorization", "blocked", "stalled", "disconnected", "host"] as const;
export type SupervisionKind = (typeof SUPERVISION_KINDS)[number];
export const SUPERVISION_KIND_LABELS: Record<SupervisionKind, string> = {
  question: "Questions", authorization: "Authorization requests", blocked: "Blocked tasks", stalled: "Not listening",
  disconnected: "Disconnected sessions", host: "Host problems",
};
/**
 * The kinds an action of Human's that Hivemind records can resolve (ResolutionStats.byYou): an answer, a task control, a
 * wake-up. Disconnected sessions and host problems are resolved outside Hivemind (a session stopped in its terminal, a
 * host repaired), so nothing attributes them to Human.
 */
export const BY_YOU_KINDS = ["question", "authorization", "blocked", "stalled"] as const satisfies readonly SupervisionKind[];
/** The kinds that also leave Needs you without such an action (ResolutionStats.otherwise); questions wait for Human only. */
export const OTHERWISE_KINDS = ["blocked", "stalled", "disconnected", "host"] as const satisfies readonly SupervisionKind[];

/**
 * The Needs you items Hivemind keeps no other history of: their evidence lives in the server's memory (an agent's
 * activity) or in what Hivemind Server.app reports (sessions, hosts). Needs you records when each was listed, when it
 * left and how (`needs_you_episodes`). Questions and blocks are measured from the question sets and the task events
 * themselves.
 */
export const EPISODE_KINDS = ["stalled", "disconnected", "host"] as const;
export type EpisodeKind = (typeof EPISODE_KINDS)[number];

/**
 * How an episode left Needs you, as the server saw it then:
 * - `resolved`: its problem is over. The agent listens again (or its mail was read), the disconnected agent reconnected or
 *   its session ended, the host is fine again (or has another problem, a new item).
 * - `gone`: the agent went offline or was archived or removed; the host was removed from Hivemind Server.app.
 * - `threshold`: it is still there, under the threshold Human set since.
 * - `interrupted`: an earlier server listed it and this one never did. It ended while no server watched it, or with the
 *   evidence a restart forgot (a stall), and when is not known.
 * Only `resolved` is timed.
 */
export const EPISODE_OUTCOMES = ["resolved", "gone", "threshold", "interrupted"] as const;
export type EpisodeOutcome = (typeof EPISODE_OUTCOMES)[number];

/** How long the items of one group took from appearing in Needs you to leaving it: median and nearest-rank p90. */
export type Timing = { count: number; medianMs: number | null; p90Ms: number | null };

/**
 * What became of the items of one kind that appeared in the window. Each is in exactly one group: waiting, resolved by
 * Human, resolved otherwise, or untimed.
 */
export type ResolutionStats = {
  appeared: number;
  /** Still in Needs you; a question set while an answer can still reach its agent. */
  waiting: number;
  /**
   * Resolved by an action of Human's that Hivemind records, timed to it: an answer to a question or authorization
   * request (from when it escalated, for one the rules left to a brain), a cancellation of a blocked task (or, in history
   * from before #474, its pause), a Wake up whose line was sent at most WAKE_UP_EFFECT_MS before the agent listened again.
   */
  byYou: Timing;
  /**
   * Left Needs you with its problem over, without such an action, timed to when it left: how long it was listed, not who
   * helped. The worker took the blocked task up again or the brain revised it, the agent listened again, the session
   * reconnected or ended, the host is fine again.
   */
  otherwise: Timing;
  /**
   * Left without a resolution to time: a question set closed unanswered, an agent gone offline or removed, a threshold
   * raised, a host removed, an episode a restart could not see end, a block older history cannot end.
   */
  untimed: number;
};

/**
 * Authorization requests asked in the window, and what became of them, by who decided each. `asked` is Human's
 * decisions (`approved`, `denied`, `inWords`), `waiting`, `closed`, and the brains' decisions and waits
 * (`brain.approved`, `brain.denied`, `brain.waiting`).
 */
export type AuthorizationStats = {
  asked: number;
  /**
   * Decided by Human: approved, denied or answered in words. A request the rules left to a brain counts here when Human
   * decided it: once it escalated, or before that brain did.
   */
  approved: number;
  denied: number;
  inWords: number;
  /** Still waiting for Human: asked of Human, or escalated to Human from a brain. */
  waiting: number;
  /** Closed unanswered: the agent left, or its task went to another agent or ended. */
  closed: number;
  brain: BrainApprovalStats;
};

/**
 * The authorization requests of the window that the rules left to the brain that assigned the task (Brain approves,
 * docs/authorization-rules.md). Those the brain decided never reached Needs you: they are not in the time to resolution.
 */
export type BrainApprovalStats = {
  /** Left to a brain when asked. */
  asked: number;
  /** Decided by that brain. */
  approved: number;
  denied: number;
  /** Still waiting for that brain: neither decided nor escalated. */
  waiting: number;
  /** Went to Human, as the brain did not decide in time or was offline: Human's figures count them from then on. */
  escalated: number;
};

/** Multiple-choice question sets (not authorization requests) asked in the window. */
export type QuestionStats = { asked: number; answered: number; waiting: number; closed: number };

/**
 * Human's chat messages to agents in the window, and how many were short status checks (isStatusCheck). A message is to
 * agents when delivery takes it to one (notificationRoute): it mentions or targets an agent, or it is untargeted in a DM,
 * a private channel or #brains that an agent is or was part of. Untargeted chat in a public channel wakes nobody.
 */
export type StatusCheckStats = { messages: number; statusChecks: number; share: number | null };

/** Tasks assigned in the window (rework), and the blocks workers raised in it, by reason. */
export type SupervisionTaskStats = {
  tasks: number;
  /** Tasks with at least one review. */
  reviewed: number;
  /** Tasks with at least one review that requested changes. */
  reworked: number;
  /** reworked / tasks, as in worker template statistics; null without tasks. */
  reworkShare: number | null;
  blocks: { total: number; byReason: Record<BlockReason, number>; estimated: number };
};

/** What a click of Wake up came to (docs/needs-you.md#wake-up): `refused` when nothing was typed. */
export const WAKE_UP_OUTCOMES = ["sent", "not-sent", "unknown", "refused"] as const;
export type WakeUpOutcome = (typeof WAKE_UP_OUTCOMES)[number];
/**
 * A not-listening episode ended by a wake-up: the agent listened again (outcome `resolved`) at most this long after a line
 * was sent.
 */
export const WAKE_UP_EFFECT_MS = 5 * 60_000;
/**
 * The oldest click a wake-up record may report, from when the server receives it: the page waits WAKE_TIMEOUT_MS
 * (75 seconds) for the broker, then sends the record at once.
 */
export const WAKE_UP_REPORT_MAX_AGE_MS = 5 * 60_000;

export type NotListeningStats = {
  /** Not-listening episodes Needs you listed in the window. */
  episodes: number;
  /** Of those, the episodes with at least one wake-up whose line was sent. */
  wokenEpisodes: number;
  /** Of those, the episodes whose agent listened again within WAKE_UP_EFFECT_MS of a wake-up whose line was sent. */
  endedAfterWakeUp: number;
  /** Human's clicks of Wake up in the window, by when each was clicked, by outcome. */
  wakeUps: Record<WakeUpOutcome, number> & { total: number };
};

export type SupervisionMetrics = {
  resolution: Record<SupervisionKind, ResolutionStats>;
  authorizations: AuthorizationStats;
  questions: QuestionStats;
  statusChecks: StatusCheckStats;
  tasks: SupervisionTaskStats;
  notListening: NotListeningStats;
};

export type SupervisionStats = Record<SupervisionWindow, SupervisionMetrics>;

export type SupervisionView = {
  computedAt: number;
  overall: SupervisionStats;
  /** Every project, in the sidebar's order. Host problems belong to no project: they count only over all projects. */
  projects: Array<{ project: { id: string; slug: string; name: string }; stats: SupervisionStats }>;
  /** When Needs you listed its first recorded episode (not listening, disconnected, host); null before the first. */
  episodesSince: number | null;
  /** What Hivemind does not record, and why. */
  unavailable: { allowedByRule: string };
};

export const ALLOWED_BY_RULE_UNAVAILABLE = "Not recorded: an agent that a rule allows goes ahead without asking, so Hivemind " +
  "sees no request and no decision to count.";

/** Human records what one click of Wake up came to (`POST /api/ui/needs-you/wake-ups`). */
export const wakeUpRecordSchema = z.object({
  /** The not-listening item, as Needs you listed it: `stalled:<agent id>:<since ms>`. */
  itemId: z.string().max(160).regex(/^stalled:[^:\s]+:\d+$/),
  outcome: z.enum(WAKE_UP_OUTCOMES),
  /**
   * When Human clicked (ms), before the page asked the broker: the record goes once the broker answered, up to
   * WAKE_TIMEOUT_MS later, and the agent may have listened again meanwhile. At most WAKE_UP_REPORT_MAX_AGE_MS old; a
   * click "later" than the server's clock counts as now.
   */
  at: z.number().int().nonnegative(),
}).strict();
export type WakeUpRecord = z.infer<typeof wakeUpRecordSchema>;

/** The longest message that can be a status check, in characters after mentions are dropped. */
export const STATUS_CHECK_MAX_CHARS = 120;

/**
 * Words that ask an agent where its work stands rather than say anything new, in English and Italian. Conservative on
 * purpose: a short message that matches none is not a status check.
 */
const STATUS_CHECK_PATTERNS: readonly RegExp[] = [
  // English: "status?", "any update?", "how is it going?", "are you still there?", "ETA?", "done yet?". An instruction
  // that merely names one of these words ("update the README", "fix the status bar") is not one.
  /^(?:(?:the|your|what(?:'s| is)(?: the| your)?) )?status\b/i, /\bstatus(?: update| report| check)?\s*\?/i,
  /\b(?:any|a|quick) status (?:update|report|check)\b/i,
  /\bany (?:news|updates?|progress|luck)\b/i,
  /\b(?:update|progress|eta)\s*\?/i, /^(?:update|progress|eta|ping)\s*[?!.]*$/i,
  /\bhow(?:'s|s| is| are)\b.*\b(?:going|coming along|progressing)\s*(?:so far\s*)?(?:\?|$)/i,
  /\bwhere (?:are|do) (?:you|we|things) (?:at|stand)\b/i, /\bwhere are (?:you|we) with\b/i,
  /\b(?:are you|you) (?:still )?(?:there|alive|awake|stuck|done|working)\b/i,
  /\bstill (?:working|there|on it|alive|busy)\b/i,
  /\b(?:done|finished|ready) yet\b/i, /^(?:done|finished|ready)\s*\?+$/i,
  /\bwhat are you (?:doing|working on|up to)\b/i, /\bwhat(?:'s| is) (?:happening|going on)\b/i,
  // Italian: "a che punto sei?", "come va?", "aggiornamenti?", "novità?", "ci sei?", "hai finito?", "quanto manca?". Not
  // "come va fatto…" (how it should be done) nor "fai un aggiornamento del README" (an instruction).
  /\ba che punto\b/i,
  /\bcome (?:va|procede|procedi)\s*(?:\?|$|con\b|il lavoro|la cosa)/i,
  /\bcome (?:stai andando|sta andando|siamo messi|sei messo|siete messi)\b/i,
  /\baggiornament[oi]\s*\?/i, /\b(?:qualche|nessun|ci sono|hai|avete|dammi(?: un)?|mi dai(?: un)?) aggiornament/i,
  /\bnovit[àa]\s*(?:\?|$|su\b|sul)/i, /\b(?:ci sono|qualche|nessuna) novit[àa]/i,
  /\bci (?:sei|siete)\s*\?/i, /\b(?:hai|avete) finito\b/i, /\bquanto manca\b/i,
  /\b(?:che|cosa) stai facendo\b/i, /\bsei bloccat[oa]\b/i, /^stato\b/i, /\bstato\s*\?/i, /\btutto (?:ok|bene)\s*\?/i,
  /^(?:fatto|finito|pronto)\s*\?+$/i,
];
/** The patterns as one expression: Human's messages of 90 days are read in one pass each. */
const STATUS_CHECK = new RegExp(STATUS_CHECK_PATTERNS.map(pattern => `(?:${pattern.source})`).join("|"), "i");

/**
 * Whether Human's message to an agent is a short status check (docs/supervision.md#status-checks): at most
 * STATUS_CHECK_MAX_CHARS characters once mentions are dropped, and asking where the work stands ("status?", "any
 * update?", "a che punto sei?"). A heuristic: it reads no context, only the words.
 */
export function isStatusCheck(body: string): boolean {
  if (body.length > STATUS_CHECK_MAX_CHARS * 4) return false;
  const text = body.replace(/@[\p{L}\p{N}._-]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!text || (text.length > STATUS_CHECK_MAX_CHARS && Array.from(text).length > STATUS_CHECK_MAX_CHARS)) return false;
  return STATUS_CHECK.test(text);
}

/** The nearest-rank percentile `p` (0 < p ≤ 1) of `values`; null without values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length))) - 1]!;
}
