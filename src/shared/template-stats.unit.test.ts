import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateBlockReason } from "./template-stats.ts";
import { taskActionSchema, taskBody, type TaskEnvelope } from "./tasks.ts";

test("a block without a reason is estimated from its text, conservatively", () => {
  const cases: Array<[string, ReturnType<typeof estimateBlockReason>]> = [
    ["Permission denied when writing to /usr/local/lib", "permission"],
    ["The sandbox refuses writes outside the worktree", "permission"],
    ["EACCES when writing node_modules", "permission"],
    ["The CLI approval prompt is waiting for an answer", "permission"],
    ["Need Human approval to merge into main", "authorization"],
    ["Am I allowed to deploy to staging?", "authorization"],
    ["Waiting for sign-off on the release", "authorization"],
    ["Docker is not installed on this machine", "environment"],
    ["npm registry times out behind the VPN", "environment"],
    ["The API key for the test account is missing", "environment"],
    ["Which approach should we take for caching?", "decision"],
    ["The acceptance criteria are ambiguous about empty input", "decision"],
    ["Tests fail on main", "other"],
    ["", "other"],
  ];
  for (const [needed, reason] of cases) assert.equal(estimateBlockReason(needed), reason, needed);
});

test("a block may name its reason, which the task message shows; an unknown reason is refused", () => {
  assert.ok(taskActionSchema.safeParse({ type: "block", needed: "Allow pushing to the release branch", reason: "authorization" }).success);
  assert.ok(taskActionSchema.safeParse({ type: "block", needed: "Old shape" }).success);
  assert.equal(taskActionSchema.safeParse({ type: "block", needed: "Bad", reason: "hunch" }).success, false);
  const envelope = (reason?: "permission"): TaskEnvelope => ({ taskId: "t", channelId: "c", revision: 2, contractVersion: 1, actorId: "w",
    actorRole: "worker", assignerId: "b", workerId: "w", action: { type: "block", needed: "Allow writes", ...(reason ? { reason } : {}) } });
  assert.match(taskBody(envelope("permission")), /Decision\/input needed: Allow writes\nBlock reason: Permissions$/);
  assert.match(taskBody(envelope()), /Decision\/input needed: Allow writes$/);
});
