import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { COMPACT_PAGE_SIZE, compactHive } from "./compact.ts";
import { Hive } from "./hive.ts";
import { InstanceLockError, acquireInstanceLock } from "./instance-lock.ts";
import { pragmaValue, snapshotTables } from "./test-fixtures.ts";

const TABLES = ["messages", "channels", "agents", "task_records", "task_events", "attachments"] as const;

/** A home with a hive whose long messages and task snapshots overflow 4 KiB pages; returns its rows. */
function home(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-compact-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.db");
  const hive = new Hive(file);
  try {
    const human = hive.identity.getAgent("human"), brain = hive.identity.join({ role: "brain" }).agent;
    const worker = hive.identity.join({ role: "worker", seniority: "mid" }).agent;
    for (let i = 0; i < 40; i++) hive.messages.postMessage(i % 2 ? human : brain, { channel: "general", body: `${i} ${"long body ".repeat(300 + i)}` });
    hive.tasks.assign(brain, { requestId: "compact-task", worker: worker.name, channel: "general",
      contract: { objective: "Keep every row", scope: ["src"], nonGoals: [], acceptanceCriteria: ["Same rows"], dependencies: [], evidenceSeqs: [] } });
    return { dir, file, rows: snapshotTables(hive, TABLES) };
  } finally {
    hive.close();
  }
}

const backups = (dir: string) => readdirSync(dir).filter(name => name.startsWith("hive-before-compact-"));

test("compaction backs the database up, then rebuilds it at 16 KiB pages with every row kept", t => {
  const { dir, file, rows } = home(t);
  const result = compactHive(dir, { now: new Date(2026, 11, 16, 20, 15, 30) });

  assert.deepEqual(result.gc, { attachments: 0, blobs: 0 });
  assert.equal(result.backup, path.join(dir, "hive-before-compact-20261216-201530.db"));
  assert.equal(result.before.pageSize, 4096);
  assert.equal(result.after.pageSize, COMPACT_PAGE_SIZE);
  assert.equal(COMPACT_PAGE_SIZE, 16_384);
  assert.equal(result.after.freePages, 0);
  assert.ok(result.after.pages * result.after.pageSize === result.after.bytes);
  assert.ok(result.vacuumMs >= 0);
  assert.equal(statSync(result.backup).mode & 0o777, 0o600, "the backup holds private messages");
  assert.equal(statSync(result.backup).size, result.before.bytes);
  assert.equal(existsSync(`${file}-wal`), false);
  assert.deepEqual(backups(dir), [path.basename(result.backup)]);

  const backup = new DatabaseSync(result.backup, { readOnly: true });
  t.after(() => backup.close());
  assert.equal(pragmaValue(backup, "page_size"), 4096, "the backup is the database as it was");
  assert.deepEqual(snapshotTables(backup, TABLES), rows);

  const hive = new Hive(file);
  t.after(() => hive.close());
  assert.equal(pragmaValue(hive, "page_size"), COMPACT_PAGE_SIZE);
  assert.equal(pragmaValue(hive, "journal_mode"), "wal");
  assert.equal(pragmaValue(hive, "integrity_check"), "ok");
  assert.deepEqual(snapshotTables(hive, TABLES), rows);
  // The lock was released: a server can start.
  acquireInstanceLock(dir).release();
});

test("compaction refuses while a server holds the home and changes nothing", t => {
  const { dir, file, rows } = home(t);
  const server = acquireInstanceLock(dir);
  t.after(() => server.release());
  assert.throws(() => compactHive(dir), (error: unknown) => error instanceof InstanceLockError &&
    /needs it to itself; nothing was changed/.test(error.message) && error.message.includes(`pid ${process.pid}`));
  assert.deepEqual(backups(dir), [], "no backup");
  const hive = new Hive(file);
  t.after(() => hive.close());
  assert.equal(pragmaValue(hive, "page_size"), 4096);
  assert.deepEqual(snapshotTables(hive, TABLES), rows);
});

test("compaction stops before changing anything while another process has the database open", t => {
  const { dir, file, rows } = home(t);
  const other = new Hive(file);
  let closed = false;
  t.after(() => { if (!closed) other.close(); });
  assert.throws(() => compactHive(dir), /another process has the database open; nothing was changed/);
  assert.deepEqual(backups(dir), [], "no backup");
  assert.equal(pragmaValue(other, "page_size"), 4096);
  assert.equal(pragmaValue(other, "journal_mode"), "wal");
  assert.deepEqual(snapshotTables(other, TABLES), rows);
  other.close();
  closed = true;
  acquireInstanceLock(dir).release();
});
