import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { childEnv } from "../test-support/child-process.ts";
import { COMPACT_PAGE_SIZE, compactHive, type CompactStage } from "./compact.ts";
import { filePathForHash } from "./files.ts";
import { Hive } from "./hive.ts";
import { InstanceLockError, acquireInstanceLock } from "./instance-lock.ts";
import { applyMigrations, LATEST_VERSION } from "./migrations/index.ts";
import { backdate, countRows, pragmaValue, snapshotTables } from "./test-fixtures.ts";

const TABLES = ["messages", "channels", "agents", "task_records", "task_events", "attachments"] as const;
const KEPT = TABLES.filter(table => table !== "attachments");

/**
 * A home with a hive whose long messages and task snapshots overflow 4 KiB pages, and an upload abandoned two
 * days ago with its blob on disk, which `hivemind gc` collects; returns its rows and the blob's path.
 */
async function home(t: TestContext) {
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
    const upload = await hive.files.createFileFromBytes(human, { name: "abandoned.txt", mime: "text/plain", bytes: Buffer.from("never sent") });
    backdate(hive, "attachments", "created_at");
    const blob = filePathForHash(hive.files.getAttachment(human, upload.id).sha256, dir);
    assert.equal(existsSync(blob), true);
    return { dir, file, blob, rows: snapshotTables(hive, TABLES) };
  } finally {
    hive.close();
  }
}

const backups = (dir: string) => readdirSync(dir).filter(name => name.startsWith("hive-before-compact-"));

/** What another process gets when it reads the database without waiting: its row count, or SQLite's refusal. */
function readFromAnotherProcess(file: string): string {
  const source = `const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(${JSON.stringify(file)});
db.exec("PRAGMA busy_timeout = 0");
try { console.log("read " + db.prepare("SELECT count(*) AS n FROM messages").get().n); } catch (error) { console.log(error.message); }`;
  const child = spawnSync(process.execPath, ["-e", source], { encoding: "utf8", env: childEnv() });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.trim();
}

test("compaction backs the database up, rebuilds it at 16 KiB pages with every row kept, then collects abandoned uploads", async t => {
  const { dir, file, blob, rows } = await home(t);
  const result = compactHive(dir, { now: new Date(2026, 11, 16, 20, 15, 30) });

  assert.deepEqual(result.gc, { attachments: 1, blobs: 1 });
  assert.equal(existsSync(blob), false);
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
  assert.deepEqual(snapshotTables(backup, TABLES), rows, "the abandoned upload included");

  const hive = new Hive(file);
  t.after(() => hive.close());
  assert.equal(pragmaValue(hive, "page_size"), COMPACT_PAGE_SIZE);
  assert.equal(pragmaValue(hive, "journal_mode"), "wal");
  assert.equal(pragmaValue(hive, "integrity_check"), "ok");
  assert.deepEqual(snapshotTables(hive, KEPT), Object.fromEntries(KEPT.map(table => [table, rows[table]])));
  assert.equal(countRows(hive, "attachments"), 0);
  // The lock was released: a server can start.
  acquireInstanceLock(dir).release();
});

test("no other process reads or writes the database from the backup to the end of the rebuild", async t => {
  const { dir, file, rows } = await home(t);
  assert.equal(readFromAnotherProcess(file), `read ${rows.messages!.length}`);
  const seen: Array<[CompactStage, string]> = [];
  // Copying hive.db from this process would have released SQLite's exclusive lock: the reads would succeed.
  compactHive(dir, { onStage: stage => seen.push([stage, readFromAnotherProcess(file)]) });
  assert.deepEqual(seen, [["backed-up", "database is locked"], ["rebuilt", "database is locked"]]);
  assert.equal(readFromAnotherProcess(file), `read ${rows.messages!.length}`, "released at the end");
});

/** What a refusal must leave as it was: the rows, the abandoned upload and its blob, no backup, the page size. */
function assertUnchanged(dir: string, file: string, blob: string, rows: Awaited<ReturnType<typeof home>>["rows"]) {
  assert.deepEqual(backups(dir), [], "no backup");
  assert.equal(existsSync(blob), true, "the abandoned upload's blob is kept");
  const db = new DatabaseSync(file);
  try {
    assert.equal(pragmaValue(db, "page_size"), 4096);
    assert.equal(pragmaValue(db, "journal_mode"), "wal");
    assert.deepEqual(snapshotTables(db, TABLES), rows, "the abandoned upload included");
  } finally {
    db.close();
  }
}

test("compaction refuses while a server holds the home and changes nothing", async t => {
  const { dir, file, blob, rows } = await home(t);
  const server = acquireInstanceLock(dir);
  t.after(() => server.release());
  assert.throws(() => compactHive(dir), (error: unknown) => error instanceof InstanceLockError &&
    /needs it to itself; nothing was changed/.test(error.message) && error.message.includes(`pid ${process.pid}`));
  assertUnchanged(dir, file, blob, rows);
});

test("compaction stops before changing anything while another process has the database open", async t => {
  const { dir, file, blob, rows } = await home(t);
  const other = new Hive(file);
  let closed = false;
  t.after(() => { if (!closed) other.close(); });
  assert.throws(() => compactHive(dir), /another process has the database open; nothing was changed/);
  assert.equal(pragmaValue(other, "journal_mode"), "wal");
  other.close();
  closed = true;
  assertUnchanged(dir, file, blob, rows);
  acquireInstanceLock(dir).release();
});

test("compaction refuses a database this build would migrate first, before any change", t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-compact-legacy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.db");
  const legacy = new DatabaseSync(file);
  applyMigrations(legacy, { target: LATEST_VERSION - 1, validate: false });
  legacy.close();
  const bytes = () => createHash("sha256").update(readFileSync(file)).digest("hex");
  const before = bytes();
  assert.throws(() => compactHive(dir), new RegExp(`at schema ${LATEST_VERSION - 1} and this Hivemind upgrades it to ${LATEST_VERSION}\\. ` +
    "Start the server once so it upgrades the database, stop it, then compact; nothing was changed\\."));
  assert.equal(bytes(), before, "not migrated, not rebuilt");
  assert.deepEqual(backups(dir), []);
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith("hive.db")), ["hive.db"]);
  acquireInstanceLock(dir).release();
});
