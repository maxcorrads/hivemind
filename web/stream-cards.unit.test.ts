import assert from "node:assert/strict";
import { test } from "node:test";
import type { StoredTaskEnvelope } from "../src/shared/tasks.ts";
import { taskEventHeadline, taskEventLabel } from "./StreamCards.tsx";

// A worker's block names its reason when it gave one (#426): `permission` is what a brain may answer with a relaunch.

const block = (reason?: string): StoredTaskEnvelope => ({ taskId: "t1", channelId: "c1", revision: 3, contractVersion: 1,
  actorId: "w1", actorRole: "worker", assignerId: "b1", workerId: "w1",
  action: { type: "block", needed: "git push was refused by the sandbox", ...(reason ? { reason } : {}) } } as StoredTaskEnvelope);

test("a block's headline says what it needs, and why when the worker said", () => {
  // The card's label names the reason too (#427), as the statistics count it.
  assert.equal(taskEventLabel(block("permission")), "Blocked · Permissions");
  assert.equal(taskEventLabel(block()), "Blocked");
  assert.equal(taskEventHeadline(block("permission")), "Needs (permission): git push was refused by the sandbox");
  assert.equal(taskEventHeadline(block("authorization")), "Needs (human authorization): git push was refused by the sandbox");
  assert.equal(taskEventHeadline(block()), "Needs: git push was refused by the sandbox");
});
