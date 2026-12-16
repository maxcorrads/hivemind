import assert from "node:assert/strict";
import { test } from "node:test";
import { median, summarizeRuns, type TemplateRun } from "./template-stats.ts";

const run = (patch: Partial<TemplateRun> = {}): TemplateRun => ({ requestedAt: 1_000, outcome: "closed", acceptedAt: null, reviews: 0,
  changesRequested: 0, blocks: [], ...patch });

test("metrics of a set of runs: rework over reviewed tasks, median time to acceptance, blocks per task", () => {
  assert.equal(median([]), null);
  assert.equal(median([5]), 5);
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  const empty = summarizeRuns([]);
  assert.deepEqual([empty.tasks, empty.reworkShare, empty.reviewRounds, empty.medianAcceptMs, empty.blocks.perTask], [0, null, null, null, null]);
  const metrics = summarizeRuns([
    run({ outcome: "accepted", acceptedAt: 4_000, reviews: 3, changesRequested: 2,
      blocks: [{ reason: "permission", estimated: false }, { reason: "environment", estimated: true }] }),
    run({ outcome: "accepted", acceptedAt: 2_000, reviews: 1 }),
    // Accepted, but its acceptance message is gone: it counts as accepted without a time.
    run({ outcome: "accepted", acceptedAt: null, reviews: 1 }),
    run({ outcome: "open", blocks: [{ reason: "decision", estimated: true }] }),
    run(),
  ]);
  assert.deepEqual({ tasks: metrics.tasks, accepted: metrics.accepted, open: metrics.open, closed: metrics.closed,
    reviewed: metrics.reviewed, reworked: metrics.reworked, reworkShare: metrics.reworkShare, reviewRounds: metrics.reviewRounds,
    medianAcceptMs: metrics.medianAcceptMs },
  { tasks: 5, accepted: 3, open: 1, closed: 1, reviewed: 3, reworked: 1, reworkShare: 1 / 3, reviewRounds: 5 / 3, medianAcceptMs: 2_000 });
  assert.deepEqual(metrics.blocks, { total: 3, perTask: 0.6, estimated: 2,
    byReason: { authorization: 0, permission: 1, environment: 1, decision: 1, other: 0 } });
});
