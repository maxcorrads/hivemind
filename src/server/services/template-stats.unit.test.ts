import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyBlockStats } from "../../shared/template-stats.ts";
import type { BlockReason } from "../../shared/tasks.ts";
import { median, summarizeTasks, type TaskBlocks, type TemplateTask } from "./template-stats.ts";

/** A task's blocks, counted by reason: each one with its reason, or estimated from its text. */
const blocks = (...raised: Array<{ reason: BlockReason; estimated: boolean }>): TaskBlocks => {
  const counted: TaskBlocks = { total: 0, estimated: 0, byReason: emptyBlockStats().byReason };
  for (const block of raised) { counted.total++; counted.byReason[block.reason]++; if (block.estimated) counted.estimated++; }
  return counted;
};
const task = (patch: Partial<TemplateTask> = {}): TemplateTask => ({ assignedAt: 1_000, outcome: "closed", acceptedAt: null, reviews: 0,
  changesRequested: 0, blocks: blocks(), ...patch });

test("metrics of a set of tasks: rework over every task, review rounds over reviewed ones, median time to acceptance, blocks per task", () => {
  assert.equal(median([]), null);
  assert.equal(median([5]), 5);
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  const empty = summarizeTasks([]);
  assert.deepEqual([empty.tasks, empty.reworkShare, empty.reviewRounds, empty.medianAcceptMs, empty.blocks.perTask], [0, null, null, null, null]);
  const metrics = summarizeTasks([
    task({ outcome: "accepted", acceptedAt: 4_000, reviews: 3, changesRequested: 2,
      blocks: blocks({ reason: "permission", estimated: false }, { reason: "environment", estimated: true }) }),
    task({ outcome: "accepted", acceptedAt: 2_000, reviews: 1 }),
    // Accepted, but its acceptance message is gone: it counts as accepted without a time.
    task({ outcome: "accepted", acceptedAt: null, reviews: 1 }),
    task({ outcome: "open", blocks: blocks({ reason: "decision", estimated: true }) }),
    task(),
  ]);
  assert.deepEqual({ tasks: metrics.tasks, accepted: metrics.accepted, open: metrics.open, closed: metrics.closed,
    reviewed: metrics.reviewed, reworked: metrics.reworked, reworkShare: metrics.reworkShare, reviewRounds: metrics.reviewRounds,
    medianAcceptMs: metrics.medianAcceptMs },
  { tasks: 5, accepted: 3, open: 1, closed: 1, reviewed: 3, reworked: 1, reworkShare: 1 / 5, reviewRounds: 5 / 3, medianAcceptMs: 2_000 });
  assert.deepEqual(metrics.blocks, { total: 3, perTask: 0.6, estimated: 2,
    byReason: { authorization: 0, permission: 1, environment: 1, decision: 1, other: 0 } });
  // Tasks without a change request: zero rework, not unknown; without reviews there are no rounds.
  const clean = summarizeTasks([task({ outcome: "open" }), task()]);
  assert.deepEqual([clean.reworkShare, clean.reviewRounds], [0, null]);
});
