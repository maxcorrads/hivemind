import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyBlockStats, type TemplateRevisionStats, type TemplateStatsMetrics } from "../src/shared/template-stats.ts";
import type { TaskEnvelope } from "../src/shared/tasks.ts";
import { taskEventLabel } from "./StreamCards.tsx";
import { blockSummary, formatDuration, formatRate, formatShare, revisionLabel, statsSummary } from "./template-stats.ts";

const metrics = (patch: Partial<TemplateStatsMetrics> = {}): TemplateStatsMetrics => ({ tasks: 0, accepted: 0, open: 0, closed: 0,
  reviewed: 0, reworked: 0, reworkShare: null, reviewRounds: null, medianAcceptMs: null, blocks: emptyBlockStats(), ...patch });

test("durations keep their two largest units", () => {
  assert.equal(formatDuration(0), "0 s");
  assert.equal(formatDuration(42_400), "42 s");
  assert.equal(formatDuration(12 * 60_000 + 20_000), "12 min");
  assert.equal(formatDuration(3 * 3_600_000 + 20 * 60_000), "3 h 20 min");
  assert.equal(formatDuration(2 * 3_600_000), "2 h");
  assert.equal(formatDuration(3_600_000 * 2 - 10_000), "2 h");
  assert.equal(formatDuration(2 * 86_400_000 + 4 * 3_600_000), "2 d 4 h");
  assert.equal(formatDuration(86_400_000 * 3 - 60_000), "3 d");
  assert.equal(formatShare(1 / 3), "33%");
  assert.deepEqual([formatRate(1.25), formatRate(2), formatRate(0.04)], ["1.3", "2", "0"]);
});

test("the list's line names tasks, acceptance, rework, time to acceptance and blocks; an empty window says so", () => {
  assert.equal(statsSummary(metrics(), "30d"), "No tasks in the last 30 days.");
  assert.equal(statsSummary(metrics(), "all"), "No tasks yet.");
  const blocks = { ...emptyBlockStats(), total: 1, perTask: 0.25 };
  assert.equal(statsSummary(metrics({ tasks: 4, accepted: 3, reworkShare: 0.5, medianAcceptMs: 90 * 60_000, blocks }), "7d"),
    "4 tasks · 3 accepted · rework 50% · median 1 h 30 min to acceptance · 0.3 blocks per task.");
  assert.equal(statsSummary(metrics({ tasks: 1, open: 1, blocks: { ...emptyBlockStats(), total: 1, perTask: 1 } }), "90d"),
    "1 task · 0 accepted · 1 block per task.", "no rework or time without reviews and acceptances");
});

test("blocks by reason, largest first, name the estimated ones", () => {
  assert.equal(blockSummary(metrics()), "No blocks.");
  const blocks = { ...emptyBlockStats(), total: 3, perTask: 1, estimated: 2 };
  blocks.byReason.environment = 2;
  blocks.byReason.authorization = 1;
  assert.equal(blockSummary(metrics({ tasks: 3, blocks })), "Environment 2 · Human authorization 1 (2 estimated from their text).");
});

test("a revision row names its settings, the current revision, and the launches that recorded none", () => {
  const group = (patch: Partial<TemplateRevisionStats>): TemplateRevisionStats => ({ ...metrics(), revision: 2, recorded: true,
    software: "codex", model: "gpt-6-sol", effort: "high", ...patch });
  assert.equal(revisionLabel(group({}), 2), "Revision 2 (current) · codex · gpt-6-sol · high");
  assert.equal(revisionLabel(group({ revision: 1, model: "", effort: "" }), 2), "Revision 1 · codex");
  assert.equal(revisionLabel(group({ revision: null, recorded: false }), 2), "Earlier launches · current settings: codex · gpt-6-sol · high");
});

test("a block card names its reason when the worker gave one", () => {
  const envelope = (action: TaskEnvelope["action"]): TaskEnvelope => ({ taskId: "t", channelId: "c", revision: 2,
    contractVersion: 1, actorId: "w", actorRole: "worker", assignerId: "b", workerId: "w", action });
  assert.equal(taskEventLabel(envelope({ type: "block", needed: "Allow writes", reason: "permission" })), "Blocked · Permissions");
  assert.equal(taskEventLabel(envelope({ type: "block", needed: "Allow writes" })), "Blocked");
});
