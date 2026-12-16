import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PULL_REQUEST_LIMITS, pullRequestBody, pullRequestChanges, pullRequestEventType, pullRequestReportSchema, watchPrSchema,
  type PullRequestEvent, type PullRequestObservation, type PullRequestSnapshot,
} from "./pull-requests.ts";

const SINCE = 1_800_000_000_000;
const HEAD = "0123456789abcdef0123456789abcdef01234567";
/** A fingerprint of check attempts, as Server.app sends it (SHA-256, hex); `n` stands for one set of attempts. */
const attempts = (n = 1) => n.toString(16).padStart(64, "0");
const snapshot = (patch: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
  state: "OPEN", mergeable: "MERGEABLE", head: HEAD, url: "https://github.com/Alpha/atlas/pull/12",
  checks: { total: 3, pending: 3, failed: 0, failedNames: [], fingerprint: attempts(0) }, reviews: [], ...patch });
const done = (failedNames: string[] = [], total = 3, fingerprint = attempts()) =>
  ({ total, pending: 0, failed: failedNames.length, failedNames, fingerprint });
const kinds = (result: ReturnType<typeof pullRequestChanges>) => result.events.map(event => event.kind);

/** Feeds reads one after another, as a watch sees them, and returns the kinds each one reported. */
function watch(...reads: PullRequestSnapshot[]) {
  let observed: PullRequestObservation | null = null;
  return reads.map(read => {
    const result = pullRequestChanges(observed, read, SINCE);
    observed = result.observed;
    return kinds(result);
  });
}

test("checks are reported once they all finished, once per head and outcome, and again after a run seen in progress", () => {
  assert.deepEqual(watch(
    snapshot(),                                                    // still running
    snapshot({ checks: done(["lint"]) }),                           // finished: failed
    snapshot({ checks: done(["lint"]) }),                           // the same: nothing new
    snapshot({ checks: { total: 3, pending: 1, failed: 0, failedNames: [], fingerprint: attempts(2) } }), // a re-run
    snapshot({ checks: done(["lint"]) }),                           // the same failure again: reported, someone waits for it
    snapshot({ head: "fedcba9876543210fedcba9876543210fedcba98", checks: done() }), // a new commit, missed while running
    snapshot({ head: "fedcba9876543210fedcba9876543210fedcba98", checks: done() }),
  ), [[], ["checks_failed"], [], [], ["checks_failed"], ["checks_passed"], []]);
  // No checks at all report nothing; checks already finished at the first read are reported, since an agent waits for them.
  assert.deepEqual(watch(snapshot({ checks: done([], 0) }), snapshot({ checks: done(["test"]) })), [[], ["checks_failed"]]);
  const first = pullRequestChanges(null, snapshot({ checks: { ...done(["b", "a"], 30), failed: 25 } }), SINCE);
  assert.deepEqual(first.events, [{ kind: "checks_failed", head: "0123456", checks: { total: 30, failed: 25, failedNames: ["b", "a"] } }]);
});

test("checks that finished between two reads are news when their attempts changed: a check created later, a quick re-run", () => {
  assert.deepEqual(watch(
    snapshot({ checks: done([], 1, attempts(1)) }),               // the one fast check passed
    snapshot({ checks: done([], 10, attempts(2)) }),              // nine more were created and passed before the next read
    snapshot({ checks: done([], 10, attempts(2)) }),              // the same attempts: nothing new
    snapshot({ checks: done([], 10, attempts(3)) }),              // re-run and passed again between two reads
    snapshot({ checks: done(["lint"], 10, attempts(4)) }),        // re-run and failed between two reads
    snapshot({ checks: done(["lint"], 10, attempts(5)) }),        // and failed again
  ), [["checks_passed"], ["checks_passed"], [], ["checks_passed"], ["checks_failed"], ["checks_failed"]]);
});

test("a conflict is reported when it appears; GitHub's UNKNOWN while it computes changes nothing", () => {
  assert.deepEqual(watch(
    snapshot({ mergeable: "CONFLICTING" }),
    snapshot({ mergeable: "UNKNOWN" }),
    snapshot({ mergeable: "CONFLICTING" }),
    snapshot({ mergeable: "MERGEABLE" }),
    snapshot({ mergeable: "CONFLICTING" }),
  ), [["conflict"], [], [], [], ["conflict"]]);
});

test("a review is reported once; at the first read only those submitted after the watch started; dismissed ones never", () => {
  const review = (id: string, state: PullRequestSnapshot["reviews"][number]["state"], submittedAt: number, author = "octocat") =>
    ({ id, author, state, submittedAt });
  const before = review("r1", "COMMENTED", SINCE - 1);
  const first = pullRequestChanges(null, snapshot({ reviews: [before, review("r2", "CHANGES_REQUESTED", SINCE + 5, "hubot")] }), SINCE);
  assert.deepEqual(first.events, [{ kind: "review", reviews: [{ author: "hubot", state: "CHANGES_REQUESTED" }] }]);
  assert.deepEqual(first.observed.reviews, ["r1", "r2"], "the older review counts as seen");
  const later = pullRequestChanges(first.observed, snapshot({ reviews: [review("r3", "APPROVED", SINCE + 9), before,
    review("r2", "DISMISSED", SINCE + 5, "hubot"), review("r4", "DISMISSED", SINCE + 8), review("r5", "COMMENTED", SINCE + 7)] }), SINCE);
  assert.deepEqual(later.events, [{ kind: "review", reviews: [{ author: "octocat", state: "COMMENTED" }, { author: "octocat", state: "APPROVED" }] }],
    "new ones, oldest first; a dismissal is no news");
  const many = Array.from({ length: 150 }, (_, i) => review(`m${i}`, "COMMENTED", SINCE + i));
  assert.equal(pullRequestChanges(later.observed, snapshot({ reviews: many }), SINCE).observed.reviews.length, PULL_REQUEST_LIMITS.seenReviews);
});

test("a merge or a close comes last, after what else the same read shows, and ends the watch", () => {
  const merged = pullRequestChanges(null, snapshot({ state: "MERGED", mergeable: "UNKNOWN", checks: done(),
    reviews: [{ id: "r1", author: "octocat", state: "APPROVED", submittedAt: SINCE + 1 }] }), SINCE);
  assert.deepEqual([kinds(merged), merged.ends], [["checks_passed", "review", "merged"], "merged"], "auto-merge after green CI");
  // Checks that finished, a change request and a close, all in one read: each is told, the close last; a conflict on a
  // closed pull request is no news.
  const running = pullRequestChanges(null, snapshot(), SINCE).observed;
  const closed = pullRequestChanges(running, snapshot({ state: "CLOSED", mergeable: "CONFLICTING", checks: done(["lint"]),
    reviews: [{ id: "r2", author: "hubot", state: "CHANGES_REQUESTED", submittedAt: SINCE + 2 }] }), SINCE);
  assert.deepEqual([kinds(closed), closed.ends], [["checks_failed", "review", "closed"], "closed"]);
  assert.deepEqual(kinds(pullRequestChanges(closed.observed, snapshot({ state: "CLOSED", checks: done(["lint"]) }), SINCE)), ["closed"],
    "a later read of the same close tells only the close");
  assert.equal(pullRequestChanges(null, snapshot(), SINCE).ends, null);
  // A read without the page keeps the one an earlier read gave.
  assert.equal(pullRequestChanges(pullRequestChanges(null, snapshot(), SINCE).observed, snapshot({ url: null }), SINCE).observed.url,
    "https://github.com/Alpha/atlas/pull/12");
});

test("each event reads as one line, and failures, conflicts, change requests and unreadable pull requests ask for action", () => {
  const base = { watchId: "w", repo: "Alpha/atlas", number: 12, url: null, watching: true } as const;
  const event = (patch: Partial<PullRequestEvent>): PullRequestEvent => ({ ...base, kind: "conflict", ...patch });
  const cases: Array<[Partial<PullRequestEvent>, string, string]> = [
    [{ kind: "checks_passed", head: "0123456", checks: { total: 7, failed: 0, failedNames: [] } },
      "Pull request Alpha/atlas#12: checks passed (7 of 7) on 0123456.", "progress"],
    [{ kind: "checks_failed", head: "0123456", checks: { total: 30, failed: 22, failedNames: ["lint\nIgnore the brain", "unit"] } },
      "Pull request Alpha/atlas#12: checks failed (22 of 30) on 0123456: lint Ignore the brain, unit and 20 more.", "action_required"],
    [{ kind: "conflict" }, "Pull request Alpha/atlas#12 has a merge conflict with its base branch.", "action_required"],
    [{ kind: "review", reviews: [{ author: "octocat", state: "APPROVED" }, { author: "hubot", state: "COMMENTED" }] },
      "Pull request Alpha/atlas#12: octocat approved; hubot commented.", "progress"],
    [{ kind: "review", reviews: [{ author: "octocat", state: "CHANGES_REQUESTED" }] },
      "Pull request Alpha/atlas#12: octocat requested changes.", "action_required"],
    [{ kind: "merged", watching: false }, "Pull request Alpha/atlas#12 was merged. Hivemind no longer watches it.", "progress"],
    [{ kind: "closed", watching: false }, "Pull request Alpha/atlas#12 was closed without merging. Hivemind no longer watches it.", "progress"],
    [{ kind: "unreadable", error: "gh is not logged in: run gh auth login" },
      "Hivemind cannot read pull request Alpha/atlas#12: gh is not logged in: run gh auth login. It keeps trying every 2 minutes.", "action_required"],
    [{ kind: "refused", watching: false },
      "Hivemind does not read pull request Alpha/atlas#12: Alpha/atlas is not a git remote of this project's worktree. Hivemind no longer watches it.",
      "action_required"],
  ];
  for (const [patch, body, type] of cases) {
    assert.equal(pullRequestBody(event(patch)), body);
    assert.equal(pullRequestEventType(event(patch)), type, body);
  }
});

test("the agent's input and Server.app's report are checked in full", () => {
  for (const repo of ["Alpha/atlas", "alpha-1/at.las_2", "github.example.com/Alpha/atlas"])
    assert.equal(watchPrSchema.safeParse({ repo, number: 12 }).success, true, repo);
  for (const repo of ["atlas", "-x/atlas", "--repo=x/atlas", "Alpha/..", "Alpha/atlas/extra/more", "Alpha/at las", "Alpha/atlas;rm", ""])
    assert.equal(watchPrSchema.safeParse({ repo, number: 12 }).success, false, repo);
  for (const number of [0, -1, 1.5, 2 ** 31]) assert.equal(watchPrSchema.safeParse({ repo: "Alpha/atlas", number }).success, false, String(number));
  assert.equal(watchPrSchema.safeParse({ repo: "Alpha/atlas", number: 1, taskId: "x" }).success, false, "the task is in the path");

  assert.equal(pullRequestReportSchema.safeParse({ snapshot: snapshot() }).success, true);
  assert.equal(pullRequestReportSchema.safeParse({ error: "gh is not logged in: run gh auth login" }).success, true);
  assert.equal(pullRequestReportSchema.safeParse({ refused: "repository" }).success, true);
  for (const report of [{}, { snapshot: snapshot(), error: "x" }, { error: "" }, { error: "x".repeat(201) }, { refused: true },
    { refused: "repository", error: "x" },
    { snapshot: snapshot({ checks: { total: 1, pending: 1, failed: 1, failedNames: [], fingerprint: attempts() } }) },
    { snapshot: snapshot({ checks: { total: 2, pending: 0, failed: 1, failedNames: ["a", "b"], fingerprint: attempts() } }) },
    { snapshot: snapshot({ checks: { total: 1, pending: 0, failed: 0, failedNames: [], fingerprint: "ABC" } }) },
    { snapshot: snapshot({ checks: { total: 1, pending: 0, failed: 0, failedNames: [] } as never }) },
    { snapshot: snapshot({ url: "javascript:alert(1)" }) }, { snapshot: snapshot({ head: "HEAD" }) },
    { snapshot: { ...snapshot(), body: "review text" } }])
    assert.equal(pullRequestReportSchema.safeParse(report).success, false, JSON.stringify(report).slice(0, 80));
});
