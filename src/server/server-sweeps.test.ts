import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Hive } from "./hive.ts";
import { startServer, SWEEP_INTERVAL_MS, SWEEP_STAGGER_MS } from "./serve.ts";
import { setAgentPresence, updateRows } from "./test-fixtures.ts";
import { PRESENCE_IDLE_MS } from "../shared/types.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";

// #540: the sweeps of one round blocked the event loop together; each now runs in its own turn, in the same order.

/** The pause between the round's last sweep and the next round's first. */
const BETWEEN_ROUNDS_MS = SWEEP_INTERVAL_MS - 2 * SWEEP_STAGGER_MS;

/**
 * A served hive whose sweeps `ran` records by name, on mocked timers (and a mocked clock from `now`, when given).
 * `prepare` sets the hive up before the server starts.
 */
async function served(t: TestContext, options: { now?: number; prepare?: (hive: Hive) => void } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-sweeps-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  options.prepare?.(hive);
  const ran: string[] = [];
  const record = (target: object, method: string, name: string) => {
    const methods = target as Record<string, (...args: unknown[]) => unknown>;
    const original = methods[method]!.bind(target);
    t.mock.method(methods, method, (...args: unknown[]) => { ran.push(name); return original(...args); });
  };
  record(hive.identity, "sweepPresence", "presence");
  record(hive.launcherQueue, "sweepExpired", "launch queue");
  record(hive.activity, "sweep", "activity");
  record(hive.questions, "escalate", "escalation");
  record(hive.needsYou, "refresh", "needs you");
  t.mock.timers.enable(options.now === undefined ? { apis: ["setInterval", "setTimeout"] }
    : { apis: ["setInterval", "setTimeout", "Date"], now: options.now });
  const service = startServer({ hive, port: 0 });
  t.after(() => service.shutdown());
  await service.ready;
  ran.length = 0; // The start escalates what passed its deadline while the server was stopped.
  return { hive, service, ran };
}

test("#540: the server's sweeps run one per turn, SWEEP_STAGGER_MS apart, in order, and a stop cancels the rest of a round", async t => {
  const { service, ran } = await served(t);
  for (let round = 0; round < 2; round++) {
    t.mock.timers.tick(round ? BETWEEN_ROUNDS_MS : SWEEP_INTERVAL_MS);
    assert.deepEqual(ran.splice(0), ["presence"], "the presence sweep alone");
    t.mock.timers.tick(SWEEP_STAGGER_MS - 1);
    assert.deepEqual(ran, [], "nothing else in its turn");
    t.mock.timers.tick(1);
    assert.deepEqual(ran.splice(0), ["launch queue"]);
    t.mock.timers.tick(SWEEP_STAGGER_MS);
    // Escalation and Needs you read what the activity sweep found.
    assert.deepEqual(ran.splice(0), ["activity", "escalation", "needs you"]);
  }
  t.mock.timers.tick(BETWEEN_ROUNDS_MS);
  assert.deepEqual(ran.splice(0), ["presence"]);
  await service.shutdown();
  t.mock.timers.tick(SWEEP_INTERVAL_MS);
  assert.deepEqual(ran, [], "a stopped server sweeps nothing more, not even the rest of its round");
});

test("#540: a sweep whose timer fires late (a blocked event loop) runs alone; the next waits its full pause from its end", async t => {
  const { ran } = await served(t);
  t.mock.timers.tick(SWEEP_INTERVAL_MS);
  t.mock.timers.tick(SWEEP_STAGGER_MS);
  assert.deepEqual(ran.splice(0), ["presence", "launch queue"]);
  // The loop is blocked from just before the activity sweep is due until after the next round was due (one tick runs
  // every timer due by its end, as the loop would in one turn): the activity sweep runs, and the next presence sweep
  // does not follow it.
  t.mock.timers.tick(SWEEP_INTERVAL_MS);
  assert.deepEqual(ran.splice(0), ["activity", "escalation", "needs you"]);
  t.mock.timers.tick(BETWEEN_ROUNDS_MS - 1);
  assert.deepEqual(ran, []);
  t.mock.timers.tick(1);
  assert.deepEqual(ran.splice(0), ["presence"]);
});

test("#540: a stop from a listener of what a sweep published sweeps nothing more, not even the rest of that sweep's step", async t => {
  await t.test("during the presence sweep", async t => {
    let silent = "";
    const { hive, service, ran } = await served(t, { prepare: hive => {
      silent = hive.identity.join({ role: "worker", seniority: "mid" }).agent.id;
      setAgentPresence(hive, silent, { lastSeenAt: Date.now() - PRESENCE_IDLE_MS - 60_000 });
    } });
    let stopped: Promise<void> | null = null;
    hive.bus.on("agent", agent => { if (agent.id === silent && !agent.online) stopped ??= service.shutdown(); });
    t.mock.timers.tick(SWEEP_INTERVAL_MS);
    assert.ok(stopped, "the presence sweep marked the silent worker offline");
    await stopped;
    for (let step = 0; step < 6; step++) t.mock.timers.tick(SWEEP_INTERVAL_MS);
    assert.deepEqual(ran, ["presence"]);
  });
  await t.test("during the activity sweep", async t => {
    const { hive, service, ran } = await served(t, { prepare: hive => { hive.identity.join({ role: "worker", seniority: "mid" }); } });
    let stopped: Promise<void> | null = null;
    // The first activity sweep publishes every worker it observes for the first time.
    hive.bus.on("agent", () => { if (ran.at(-1) === "activity") stopped ??= service.shutdown(); });
    for (const delay of [SWEEP_INTERVAL_MS, SWEEP_STAGGER_MS, SWEEP_STAGGER_MS]) t.mock.timers.tick(delay);
    assert.ok(stopped);
    await stopped;
    for (let step = 0; step < 6; step++) t.mock.timers.tick(SWEEP_INTERVAL_MS);
    assert.deepEqual(ran, ["presence", "launch queue", "activity"], "neither escalation nor Needs you after it");
  });
});

test("#540: a reservation that runs out between the presence and launch-queue sweeps is the next round's presence sweep's", async t => {
  const start = Date.now();
  let worker = "", task = "", request = "";
  const { hive } = await served(t, { now: start, prepare: hive => {
    const human = hive.identity.getAgent("human");
    const project = hive.projects.createProject(human, { name: "Project", slug: "project", worktree: os.tmpdir() });
    const brain = hive.identity.join({ role: "brain", project: project.slug }).agent;
    const spec: WorkerTemplateSpec = { label: "Codex", description: "Implement a task", software: "codex2", model: "", effort: "",
      extraFlags: "", seniority: "mid", focus: "implementation", maxConcurrent: 1, enabled: true };
    hive.workerTemplates.create(human, project.id, { slug: "codex", spec });
    const requested = hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: "codex",
      contract: { objective: "Build a settings view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], evidenceSeqs: [] } });
    [worker, task, request] = [requested.worker.id, requested.task.id, requested.request.id];
    // It runs out half a stagger after the first round's presence sweep.
    updateRows(hive, "agents", { pending_until: start + SWEEP_INTERVAL_MS + SWEEP_STAGGER_MS / 2 }, { id: worker });
  } });
  const human = hive.identity.getAgent("human");
  t.mock.timers.tick(SWEEP_INTERVAL_MS);
  t.mock.timers.tick(SWEEP_STAGGER_MS);
  assert.equal(hive.launcherQueue.get(request).state, "approved", "the launch-queue sweep expires by the round's time, as presence did");
  assert.ok(hive.identity.getAgent(worker).pending);
  t.mock.timers.tick(SWEEP_STAGGER_MS);
  t.mock.timers.tick(BETWEEN_ROUNDS_MS);
  const withdrawn = hive.identity.getAgent(worker);
  assert.deepEqual([withdrawn.removedAt !== undefined, withdrawn.archivedAt], [true, undefined], "withdrawn, as when both ran in one turn");
  assert.equal(hive.launcherQueue.get(request).state, "expired");
  assert.equal(hive.tasks.get(human, task).cancellation?.reason, `${withdrawn.name} was removed from the hive`);
});
