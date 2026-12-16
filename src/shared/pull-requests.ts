import { z } from "zod";

/**
 * Pull request watches (docs/pull-requests.md). An agent asks Hivemind to watch a pull request of its task
 * (`watch_pr`); Hivemind Server.app reads it with the user's own `gh` every two minutes and reports what it saw; the
 * server compares that with what it saw before and posts what changed in the task thread, to the task's worker and
 * brain. Nothing here runs a command: the server never does (docs/terminal-broker.md).
 */

/** How often Hivemind Server.app reads each watched pull request. */
export const PULL_REQUEST_POLL_MS = 2 * 60_000;
export const PULL_REQUEST_LIMITS = {
  /** Watches one task may have at a time, and the whole hive: Server.app runs `gh` once per watch per round. */
  activePerTask: 4, active: 64,
  /** Failed check names one report and one message carry, and the length of a name, a login and an error. */
  failedNames: 20, name: 100, error: 200,
  /** Reviews one report carries (the newest), and review ids a watch remembers. */
  reviews: 30, seenReviews: 100,
  /** Failed reads in a row before the task thread is told (about six minutes): one blip wakes nobody. */
  failuresBeforeNotice: 3,
} as const;

/**
 * `OWNER/REPO`, or `HOST/OWNER/REPO` for a GitHub Enterprise host, as `gh --repo` takes it. Never starts with `-`, so
 * it can never read as an option of `gh`.
 */
const REPO = /^(?:[A-Za-z0-9][A-Za-z0-9.-]{0,252}\/)?[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
export const repoSchema = z.string().max(400).regex(REPO).refine(repo => !/\/\.{1,2}$/.test(repo), "Not a repository name");
export const pullRequestNumberSchema = z.number().int().min(1).max(2_147_483_647);

/** `POST /api/agent/tasks/:id/pull-requests`: the task is in the path. */
export const watchPrSchema = z.object({ repo: repoSchema, number: pullRequestNumberSchema }).strict();
export type WatchPrInput = z.infer<typeof watchPrSchema>;

export const PULL_REQUEST_STATES = ["OPEN", "CLOSED", "MERGED"] as const;
export const MERGEABLE_STATES = ["MERGEABLE", "CONFLICTING", "UNKNOWN"] as const;
export const REVIEW_STATES = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

const label = z.string().min(1).max(PULL_REQUEST_LIMITS.name);

/**
 * What Hivemind Server.app read of one pull request with `gh pr view --json` (macos/Sources/HivemindKit/
 * PullRequestWatch.swift). `checks` counts the head commit's checks and statuses, the newest attempt of each:
 * `pending` the ones not finished (or with an outcome that is not known to pass or fail), `failed` the ones that
 * failed, were cancelled or timed out, with up to 20 of their names. `fingerprint` (SHA-256, hex) tells one set of
 * attempts from another: a new check or a re-run changes it, a read of the same attempts does not. `reviews` are the
 * newest submitted reviews, without their text; `submittedAt` is Unix ms.
 */
export const pullRequestSnapshotSchema = z.object({
  state: z.enum(PULL_REQUEST_STATES),
  mergeable: z.enum(MERGEABLE_STATES),
  head: z.string().regex(/^[0-9a-f]{7,64}$/).nullable(),
  url: z.string().max(400).regex(/^https:\/\/[^\s]+$/).nullable(),
  checks: z.object({
    total: z.number().int().min(0).max(100_000),
    pending: z.number().int().min(0).max(100_000),
    failed: z.number().int().min(0).max(100_000),
    failedNames: z.array(label).max(PULL_REQUEST_LIMITS.failedNames),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  }).strict().refine(checks => checks.pending + checks.failed <= checks.total && checks.failedNames.length <= checks.failed),
  reviews: z.array(z.object({
    id: label, author: label, state: z.enum(REVIEW_STATES), submittedAt: z.number().int().min(0),
  }).strict()).max(PULL_REQUEST_LIMITS.reviews),
}).strict();
export type PullRequestSnapshot = z.infer<typeof pullRequestSnapshotSchema>;

/**
 * `POST /api/launcher/pull-requests/:id`: what Server.app read, why it could not (one of its fixed messages), or that
 * it refused to: the repository is not a git remote of the project's worktree.
 */
export const pullRequestReportSchema = z.union([
  z.object({ snapshot: pullRequestSnapshotSchema }).strict(),
  z.object({ error: z.string().min(1).max(PULL_REQUEST_LIMITS.error) }).strict(),
  z.object({ refused: z.literal("repository") }).strict(),
]);
export type PullRequestReport = z.infer<typeof pullRequestReportSchema>;

/** What a message in the task thread says happened, by kind. */
export const PULL_REQUEST_EVENT_KINDS = ["checks_passed", "checks_failed", "conflict", "review", "merged", "closed", "unreadable", "refused"] as const;
export type PullRequestEventKind = (typeof PULL_REQUEST_EVENT_KINDS)[number];

/** The typed part of a pull request message (`Message.pullRequest`): what happened, on which pull request. */
export type PullRequestEvent = {
  watchId: string;
  repo: string;
  number: number;
  url: string | null;
  kind: PullRequestEventKind;
  /** checks_passed, checks_failed: the head commit they ran on (short) and their counts. */
  head?: string;
  checks?: { total: number; failed: number; failedNames: string[] };
  /** review: the reviews submitted since the last report, oldest first. */
  reviews?: Array<{ author: string; state: Exclude<ReviewState, "DISMISSED"> }>;
  /** unreadable: why Server.app could not read it. */
  error?: string;
  /** False on the message after which Hivemind no longer watches it: merged, closed or refused. */
  watching: boolean;
};

/** What a watch remembers between two reads, to report each change once. */
export type PullRequestObservation = {
  /** The completed checks last reported (head, attempts and outcome), null while they run or before any completed. */
  checks: string | null;
  /** The last mergeable state GitHub knew; UNKNOWN (still computing) keeps the previous one. */
  mergeable: "MERGEABLE" | "CONFLICTING" | null;
  /** Reviews already reported, or already there when the watch started. */
  reviews: string[];
  /** The pull request's page, for a later message that has no read of its own (unreadable). */
  url: string | null;
};

type Change = Omit<PullRequestEvent, "watchId" | "repo" | "number" | "url" | "watching">;

/**
 * What changed between the last observation of a watch (null before its first read) and a new read: the events to
 * post, in order, what to remember, and whether the watch ends. Checks are reported once they all finished, once per
 * head commit, set of attempts and outcome: a new check or a re-run that finished is news, even when it finished
 * between two reads; a run seen in progress is reported again when it finishes, whatever its outcome. A conflict is
 * reported when it appears on an open pull request. A review is reported once; at the first read only the reviews
 * submitted after the watch started (`since`, Unix ms). A merge or a close comes last, after what else the same read
 * shows, and ends the watch.
 */
export function pullRequestChanges(previous: PullRequestObservation | null, snapshot: PullRequestSnapshot, since: number):
  { events: Change[]; observed: PullRequestObservation; ends: "merged" | "closed" | null } {
  const ids = snapshot.reviews.map(review => review.id);
  const seen = new Set(previous?.reviews ?? []);
  const reviews = [...new Set([...ids, ...(previous?.reviews ?? [])])].slice(0, PULL_REQUEST_LIMITS.seenReviews);
  const mergeable = snapshot.mergeable === "UNKNOWN" ? previous?.mergeable ?? null : snapshot.mergeable;
  const url = snapshot.url ?? previous?.url ?? null;
  const open = snapshot.state === "OPEN";
  const events: Change[] = [];
  if (open && snapshot.mergeable === "CONFLICTING" && previous?.mergeable !== "CONFLICTING") events.push({ kind: "conflict" });

  const { checks } = snapshot;
  let reported = checks.pending > 0 ? null : previous?.checks ?? null;
  if (checks.total > 0 && checks.pending === 0) {
    const names = [...checks.failedNames].sort();
    const outcome = checks.failed ? `failed:${checks.failed}:${names.join("\n")}` : "passed";
    const key = `${snapshot.head ?? ""}:${checks.fingerprint}:${outcome}`;
    if (key !== previous?.checks) {
      events.push({ kind: checks.failed ? "checks_failed" : "checks_passed",
        ...(snapshot.head ? { head: snapshot.head.slice(0, 7) } : {}),
        checks: { total: checks.total, failed: checks.failed, failedNames: checks.failedNames } });
    }
    reported = key;
  }

  const fresh = snapshot.reviews
    .filter(review => review.state !== "DISMISSED" && !seen.has(review.id) && (previous !== null || review.submittedAt >= since))
    .sort((a, b) => a.submittedAt - b.submittedAt)
    .map(review => ({ author: review.author, state: review.state as Exclude<ReviewState, "DISMISSED"> }));
  if (fresh.length) events.push({ kind: "review", reviews: fresh });
  const ends = open ? null : snapshot.state === "MERGED" ? "merged" as const : "closed" as const;
  if (ends) events.push({ kind: ends });
  return { events, observed: { checks: reported, mergeable, reviews, url }, ends };
}

const REVIEW_WORDS: Record<Exclude<ReviewState, "DISMISSED">, string> = {
  APPROVED: "approved", CHANGES_REQUESTED: "requested changes", COMMENTED: "commented",
};

/** One line of visible text: GitHub's names are data, never a second line of the message. */
const plain = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();

/** The message's text, for history, search and the page; agents read the same in `pullRequest`. */
export function pullRequestBody(event: PullRequestEvent): string {
  const name = `Pull request ${event.repo}#${event.number}`;
  switch (event.kind) {
    case "checks_passed":
      return `${name}: checks passed (${event.checks!.total} of ${event.checks!.total})${event.head ? ` on ${event.head}` : ""}.`;
    case "checks_failed": {
      const { total, failed, failedNames } = event.checks!;
      const names = failedNames.map(plain).join(", ");
      const more = failed > failedNames.length ? ` and ${failed - failedNames.length} more` : "";
      return `${name}: checks failed (${failed} of ${total})${event.head ? ` on ${event.head}` : ""}${names ? `: ${names}${more}` : ""}.`;
    }
    case "conflict": return `${name} has a merge conflict with its base branch.`;
    case "review": return `${name}: ${event.reviews!.map(review => `${plain(review.author)} ${REVIEW_WORDS[review.state]}`).join("; ")}.`;
    case "merged": return `${name} was merged. Hivemind no longer watches it.`;
    case "closed": return `${name} was closed without merging. Hivemind no longer watches it.`;
    case "unreadable": return `Hivemind cannot read pull request ${event.repo}#${event.number}: ${plain(event.error ?? "")}. It keeps trying every 2 minutes.`;
    case "refused": return `Hivemind does not read pull request ${event.repo}#${event.number}: ${event.repo} is not a git remote of this project's worktree. Hivemind no longer watches it.`;
  }
}

/** Failed checks, a conflict, a change request, an unreadable or a refused pull request ask for action; the rest is news. */
export function pullRequestEventType(event: Pick<PullRequestEvent, "kind" | "reviews">): "action_required" | "progress" {
  if (event.kind === "checks_failed" || event.kind === "conflict" || event.kind === "unreadable" || event.kind === "refused")
    return "action_required";
  if (event.kind === "review" && event.reviews?.some(review => review.state === "CHANGES_REQUESTED")) return "action_required";
  return "progress";
}

/** One watch as `watch_pr` answers it. */
export type PullRequestWatchView = {
  id: string; taskId: string; repo: string; number: number;
  /** Unix ms: since when it is watched (reviews before it are not reported). */
  since: number;
  /** Unix ms of Server.app's last read, and its error when it failed. */
  checkedAt: number | null; error: string | null;
  watching: boolean;
  /** Why it is no longer watched: refused when its repository is not a git remote of the project's worktree. */
  ended?: "merged" | "closed" | "task_ended" | "refused";
};
export type WatchPrResult = { ok: true; watch: PullRequestWatchView; duplicate?: true; next: string; warning?: string };
