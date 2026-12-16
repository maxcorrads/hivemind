import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import workerThreads from "node:worker_threads";
import { Hive } from "./hive.ts";
import { InstanceLockError, acquireInstanceLock } from "./instance-lock.ts";
import { startServer } from "./serve.ts";
import { JOURNAL_SIZE_LIMIT_BYTES } from "./sqlite-settings.ts";
import { pragmaValue } from "./test-fixtures.ts";
import { hasWalResetFix, startWalCheckpointer, WAL_AUTOCHECKPOINT_BYTES, WAL_CHECKPOINT_INTERVAL_MS } from "./wal-checkpointer.ts";

/** SQLite's own checkpoint threshold, in pages. */
const SQLITE_AUTOCHECKPOINT = 1000;
/** The first release with the WAL-reset fix: the worker runs in these tests whatever the runtime's SQLite (22.13.0 has 3.47.2). */
const FIXED = "3.51.3";
/** The SQLite this runtime bundles. */
const RUNTIME_SQLITE = process.versions.sqlite ?? "";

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
  hive.walCheckpoints.start({ intervalMs: 10, sqliteVersion: FIXED, onCheckpoint: report => seen.onCheckpoint(report) });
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
  hive.walCheckpoints.start({ intervalMs: 10, sqliteVersion: FIXED, onCheckpoint: report => seen.onCheckpoint(report) });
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
  const checkpointer = startWalCheckpointer(hive.db, path.join(dir, "missing", "hive.db"), { intervalMs: 10, sqliteVersion: FIXED });
  await until(() => pragmaValue(hive, "wal_autocheckpoint") === SQLITE_AUTOCHECKPOINT, "the threshold to come back");
  await until(() => errors.mock.callCount() >= 2, "the failure to be logged");
  await checkpointer.stop();
  const lines = errors.mock.calls.map(call => String(call.arguments[0]));
  assert.equal(lines.length, 2);
  assert.ok(lines.every(line => line.startsWith("hivemind WAL checkpointer: ")), lines.join("\n"));
  assert.match(lines[1]!, /stopped; SQLite checkpoints inside commits again/);
});

test("a checkpointer whose checkpoints keep failing says so once, stops and leaves checkpoints to SQLite", { skip: process.getuid?.() === 0 && "root opens a read-only file for writing" }, async t => {
  const { hive, file, human } = tempHive(t);
  const errors = t.mock.method(console, "error", () => {});
  hive.messages.postMessage(human, { channel: "general", body: "to checkpoint" });
  // The worker's connection opens a file it may not write: every checkpoint fails with an I/O error, not contention.
  // The hive's connection opened it before, for writing: it keeps writing (and removing the directory needs no mode).
  chmodSync(file, 0o400);
  const checkpointer = startWalCheckpointer(hive.db, file, { intervalMs: 10, sqliteVersion: FIXED });
  assert.equal(pragmaValue(hive, "wal_autocheckpoint"), 10_240);
  await until(() => pragmaValue(hive, "wal_autocheckpoint") === SQLITE_AUTOCHECKPOINT, "the threshold to come back");
  await checkpointer.stop();
  const lines = errors.mock.calls.map(call => String(call.arguments[0]));
  assert.deepEqual(lines, ["hivemind WAL checkpointer: disk I/O error", "hivemind WAL checkpointer: stopped; SQLite checkpoints inside commits again"]);
  chmodSync(file, 0o600);
  // The server's own connection still writes and checkpoints.
  assert.equal(hive.messageQueries.getMessageById(hive.messages.postMessage(human, { channel: "general", body: "after" }).id).body, "after");
});

test("a worker thread that cannot be created leaves checkpoints to SQLite and the server running", async t => {
  const { hive, dir } = tempHive(t);
  const errors = t.mock.method(console, "error", () => {});
  const { Worker } = workerThreads;
  // Replaces the Worker this module imported: new Worker throws, as it does when a thread cannot start.
  workerThreads.Worker = class { constructor() { throw new Error("no thread for you"); } } as unknown as typeof Worker;
  syncBuiltinESMExports();
  let checkpointer: ReturnType<typeof startWalCheckpointer>;
  try {
    checkpointer = startWalCheckpointer(hive.db, path.join(dir, "hive.db"), { intervalMs: 10, sqliteVersion: FIXED });
  } finally {
    workerThreads.Worker = Worker;
    syncBuiltinESMExports();
  }
  assert.equal(pragmaValue(hive, "wal_autocheckpoint"), SQLITE_AUTOCHECKPOINT);
  await checkpointer.stop();
  assert.deepEqual(errors.mock.calls.map(call => String(call.arguments[0])),
    ["hivemind WAL checkpointer: no thread for you", "hivemind WAL checkpointer: not started; SQLite checkpoints inside commits"]);
});

test("the worker runs only on a SQLite with the WAL-reset fix: 3.51.3 and later, and the 3.50.7 and 3.44.6 backports", async t => {
  const fixed = ["3.51.3", "3.51.10", "3.52.0", "3.53.3", "3.50.7", "3.50.9", "3.44.6", "3.44.7", "4.0.0"];
  const affected = ["3.47.2", "3.51.2", "3.51.0", "3.50.6", "3.50.0", "3.49.1", "3.45.3", "3.44.5", "3.43.9", "2.8.17", "", "unknown"];
  assert.deepEqual(fixed.filter(version => !hasWalResetFix(version)), []);
  assert.deepEqual(affected.filter(version => hasWalResetFix(version)), []);

  const { hive, file } = tempHive(t);
  const lines = t.mock.method(console, "log", () => {});
  const checkpointer = startWalCheckpointer(hive.db, file, { intervalMs: 10, sqliteVersion: "3.47.2" });
  assert.equal(pragmaValue(hive, "wal_autocheckpoint"), SQLITE_AUTOCHECKPOINT, "SQLite's own checkpoints, as before");
  await checkpointer.stop();
  assert.deepEqual(lines.mock.calls.map(call => String(call.arguments[0])), [
    "hivemind WAL checkpointer: off; SQLite 3.47.2 predates the WAL-reset fix (3.51.3), so commits checkpoint as SQLite does by default"]);
  // Without a version given, the connection's own decides.
  const runtime = startWalCheckpointer(hive.db, file, { intervalMs: 10 });
  assert.equal(pragmaValue(hive, "wal_autocheckpoint"), hasWalResetFix(RUNTIME_SQLITE) ? 10_240 : SQLITE_AUTOCHECKPOINT);
  await runtime.stop();
  assert.equal(pragmaValue(hive, "wal_autocheckpoint"), SQLITE_AUTOCHECKPOINT);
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

/** A home of its own, served by the test as `hivemind serve` would. */
function servedHome(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-wal-serve-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.HIVEMIND_HOME;
  process.env.HIVEMIND_HOME = dir;
  t.after(() => { if (previous === undefined) delete process.env.HIVEMIND_HOME; else process.env.HIVEMIND_HOME = previous; });
  return dir;
}

test("a server checkpoints the WAL of the hive it owns on a worker and stops it before closing the hive", async t => {
  const dir = servedHome(t);
  const owned = startServer({ port: 0 });
  await owned.ready;
  // On a runtime whose SQLite has the WAL-reset bug, commits checkpoint as SQLite does by default.
  assert.equal(pragmaValue(owned.hive, "wal_autocheckpoint"), hasWalResetFix(RUNTIME_SQLITE) ? 10_240 : SQLITE_AUTOCHECKPOINT);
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

for (const stalled of [false, true]) {
  test(`a server keeps its home locked until its checkpoint worker stopped and its hive closed${stalled ? ", past the drain deadline" : ""}`, async t => {
    const dir = servedHome(t);
    const owned = startServer({ port: 0, shutdownGraceMs: 50 });
    const port = await owned.ready;
    // A worker slow to close its connection, held until the test lets it go.
    const stop = owned.hive.walCheckpoints.stop.bind(owned.hive.walCheckpoints);
    let letGo!: () => void;
    const held = new Promise<void>(resolve => { letGo = resolve; });
    t.after(() => letGo());
    t.mock.method(owned.hive.walCheckpoints, "stop", async () => { await held; await stop(); });
    // A request whose body never ends: answered, but its connection is busy until the drain deadline ends it.
    const socket = stalled ? connect(port, "127.0.0.1") : null;
    if (socket) {
      socket.on("error", () => {});
      t.after(() => socket.destroy());
      await once(socket, "connect");
      const answered = once(socket, "data");
      socket.write(`POST /api/ui/session HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\n` +
        "Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{");
      assert.match(String((await answered)[0]), /^HTTP\/1\.1 /);
    }
    let outcome: string | null = null;
    const shutdown = owned.shutdown().then(() => "drained", (error: Error) => error.message).then(result => { outcome = result; return result; });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(outcome, null, "past the 50 ms deadline, shutdown still waits for the worker");
    assert.throws(() => acquireInstanceLock(dir), InstanceLockError, "no other server or compaction takes the home meanwhile");
    assert.equal(pragmaValue(owned.hive, "journal_mode"), "wal", "the hive is still open");
    letGo();
    assert.equal(await shutdown, stalled ? "Shutdown drain deadline exceeded; connections terminated" : "drained");
    assert.throws(() => pragmaValue(owned.hive, "journal_mode"), /not open/);
    assert.equal(existsSync(path.join(dir, "hive.db-wal")), false);
    acquireInstanceLock(dir).release();
  });
}
