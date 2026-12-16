import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive } from "./hive.ts";
import { startServer } from "./serve.ts";
import { JOURNAL_SIZE_LIMIT_BYTES } from "./sqlite-settings.ts";
import { pragmaValue } from "./test-fixtures.ts";
import { startWalCheckpointer, WAL_AUTOCHECKPOINT_BYTES, WAL_CHECKPOINT_INTERVAL_MS } from "./wal-checkpointer.ts";

/** SQLite's own checkpoint threshold, in pages. */
const SQLITE_AUTOCHECKPOINT = 1000;

function tempHive(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-wal-"));
  const file = path.join(dir, "hive.db");
  const hive = new Hive(file);
  t.after(() => { try { hive.close(); } catch { /* closed by the test */ } rmSync(dir, { recursive: true, force: true }); });
  return { hive, dir, file, human: hive.identity.getAgent("human") };
}

type Report = { log: number; checkpointed: number };

/** Collects the worker's checkpoint reports; `next` waits for the first one after now that matches. */
function reports() {
  const seen: Report[] = [];
  const waiting = new Set<{ match: (report: Report) => boolean; resolve: (report: Report) => void }>();
  return {
    seen,
    onCheckpoint(report: Report) {
      seen.push(report);
      for (const waiter of waiting) if (waiter.match(report)) { waiting.delete(waiter); waiter.resolve(report); }
    },
    next(match: (report: Report) => boolean = () => true): Promise<Report> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no matching checkpoint report; seen ${JSON.stringify(seen.slice(-3))}`)), 10_000);
        waiting.add({ match, resolve: report => { clearTimeout(timer); resolve(report); } });
      });
    },
  };
}

async function until(condition: () => boolean, what: string) {
  for (const started = Date.now(); !condition(); await new Promise(resolve => setTimeout(resolve, 10)))
    if (Date.now() - started > 10_000) throw new Error(`timed out waiting for ${what}`);
}

test("every hive connection cuts its WAL back to 64 MB when it starts over", t => {
  const { hive } = tempHive(t);
  assert.equal(pragmaValue(hive, "journal_size_limit"), JOURNAL_SIZE_LIMIT_BYTES);
  assert.equal(JOURNAL_SIZE_LIMIT_BYTES, 64 * 1024 * 1024);
  assert.equal(pragmaValue(hive, "wal_autocheckpoint"), SQLITE_AUTOCHECKPOINT, "SQLite's own checkpoints until a checkpointer starts");
});

test("the checkpointer copies the WAL into the database file on its own thread, and the next commit starts the WAL over", async t => {
  const { hive, human } = tempHive(t);
  for (let i = 0; i < 20; i++) hive.messages.postMessage(human, { channel: "general", body: `before ${i}` });
  const seen = reports();
  const first = seen.next();
  hive.walCheckpoints.start({ intervalMs: 10, onCheckpoint: report => seen.onCheckpoint(report) });
  t.after(() => hive.walCheckpoints.stop());
  // Commits on the server's connection checkpoint only past 40 MiB of WAL: the worker does it.
  assert.equal(pragmaValue(hive, "wal_autocheckpoint"), Math.ceil(WAL_AUTOCHECKPOINT_BYTES / Number(pragmaValue(hive, "page_size"))));
  assert.equal(pragmaValue(hive, "wal_autocheckpoint"), 10_240, "10,240 pages of 4 KiB");
  const full = await first;
  assert.ok(full.log > 20, "the WAL holds every send");
  assert.equal(full.checkpointed, full.log, "nothing wrote meanwhile: the worker copied all of it");

  hive.messages.postMessage(human, { channel: "general", body: "after" });
  const restarted = await seen.next(report => report.log !== full.log);
  assert.ok(restarted.log < full.log, "a WAL fully copied starts over at the next commit instead of growing");
  assert.equal(restarted.checkpointed, restarted.log);
  assert.equal(hive.messageQueries.getMessageById(hive.messages.postMessage(human, { channel: "general", body: "read back" }).id).body, "read back");
});

test("stop closes the worker's connection before the hive's, so closing the hive removes the WAL", async t => {
  const { hive, file, human } = tempHive(t);
  const seen = reports();
  hive.walCheckpoints.start({ intervalMs: 10, onCheckpoint: report => seen.onCheckpoint(report) });
  const kept = hive.messages.postMessage(human, { channel: "general", body: "kept" });
  await seen.next();
  await hive.walCheckpoints.stop();
  await hive.walCheckpoints.stop();
  assert.equal(pragmaValue(hive, "wal_autocheckpoint"), SQLITE_AUTOCHECKPOINT, "commits checkpoint by themselves again");
  hive.close();
  assert.equal(existsSync(`${file}-wal`), false, "the hive's connection was the last one: it checkpointed and removed the WAL");
  const reopened = new Hive(file);
  t.after(() => reopened.close());
  assert.equal(reopened.messageQueries.getMessageById(kept.id).body, "kept");
});

test("a checkpointer that cannot open the database says so once and leaves checkpoints to SQLite", async t => {
  const { hive, dir } = tempHive(t);
  const errors = t.mock.method(console, "error", () => {});
  const checkpointer = startWalCheckpointer(hive.db, path.join(dir, "missing", "hive.db"), { intervalMs: 10 });
  await until(() => pragmaValue(hive, "wal_autocheckpoint") === SQLITE_AUTOCHECKPOINT, "the threshold to come back");
  await until(() => errors.mock.callCount() >= 2, "the failure to be logged");
  await checkpointer.stop();
  const lines = errors.mock.calls.map(call => String(call.arguments[0]));
  assert.equal(lines.length, 2);
  assert.ok(lines.every(line => line.startsWith("hivemind WAL checkpointer: ")), lines.join("\n"));
  assert.match(lines[1]!, /stopped; SQLite checkpoints inside commits again/);
});

test("an in-memory database has no WAL to checkpoint", async () => {
  const db = new DatabaseSync(":memory:");
  const before = pragmaValue(db, "wal_autocheckpoint");
  const checkpointer = startWalCheckpointer(db, ":memory:");
  assert.equal(pragmaValue(db, "wal_autocheckpoint"), before);
  await checkpointer.stop();
  db.close();
  assert.equal(WAL_CHECKPOINT_INTERVAL_MS, 500);
});

test("a server checkpoints the WAL of the hive it owns on a worker and stops it before closing the hive", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-wal-serve-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.HIVEMIND_HOME;
  process.env.HIVEMIND_HOME = dir;
  t.after(() => { if (previous === undefined) delete process.env.HIVEMIND_HOME; else process.env.HIVEMIND_HOME = previous; });
  const owned = startServer({ port: 0 });
  await owned.ready;
  assert.equal(pragmaValue(owned.hive, "wal_autocheckpoint"), 10_240);
  owned.hive.messages.postMessage(owned.hive.identity.getAgent("human"), { channel: "general", body: "served" });
  await owned.shutdown();
  assert.equal(existsSync(path.join(dir, "hive.db-wal")), false, "the worker closed first; the hive's close removed the WAL");

  // A Hive the caller injects keeps SQLite's own checkpoints: the server does not own it.
  const injected = new Hive(path.join(dir, "hive.db"));
  t.after(() => injected.close());
  const server = startServer({ port: 0, hive: injected });
  await server.ready;
  assert.equal(pragmaValue(injected, "wal_autocheckpoint"), SQLITE_AUTOCHECKPOINT);
  await server.shutdown();
});
