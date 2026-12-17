import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Hive } from "./hive.ts";
import { startServer, SWEEP_INTERVAL_MS, SWEEP_STAGGER_MS } from "./serve.ts";

// #540: the sweeps of one round blocked the event loop together; each now runs in its own turn, in the same order.
test("#540: the server's sweeps run one per turn, SWEEP_STAGGER_MS apart, in order, and a stop cancels the rest of a round", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-sweeps-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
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
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const service = startServer({ hive, port: 0 });
  t.after(() => service.shutdown());
  await service.ready;
  ran.length = 0; // The start escalates what passed its deadline while the server was stopped.

  for (let round = 0; round < 2; round++) {
    t.mock.timers.tick(SWEEP_INTERVAL_MS - (round ? 2 * SWEEP_STAGGER_MS : 0));
    assert.deepEqual(ran.splice(0), ["presence"], "the presence sweep alone");
    t.mock.timers.tick(SWEEP_STAGGER_MS - 1);
    assert.deepEqual(ran, [], "nothing else in its turn");
    t.mock.timers.tick(1);
    assert.deepEqual(ran.splice(0), ["launch queue"]);
    t.mock.timers.tick(SWEEP_STAGGER_MS);
    // Escalation and Needs you read what the activity sweep found.
    assert.deepEqual(ran.splice(0), ["activity", "escalation", "needs you"]);
  }
  t.mock.timers.tick(SWEEP_INTERVAL_MS - 2 * SWEEP_STAGGER_MS);
  assert.deepEqual(ran.splice(0), ["presence"]);
  await service.shutdown();
  t.mock.timers.tick(SWEEP_INTERVAL_MS);
  assert.deepEqual(ran, [], "a stopped server sweeps nothing more, not even the rest of its round");
});
