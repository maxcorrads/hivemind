import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive } from "./hive.ts";
import {
  BUSY_EXIT, MANIFEST, backupCommand, backupName, backupsFolder, canBackUp, listBackups, parseBackupArgs, runBackup,
  type BackupManifest,
} from "./backup.ts";
import { Storage } from "./storage.ts";
import { countRows, insertRow, updateRows } from "./test-fixtures.ts";

// `hivemind backup` (docs/storage-and-backup.md#automatic-backups), each test in a temporary home: a live hive, its
// sibling backups folder, nothing outside them.
const skip = canBackUp ? false : "this Node.js has no node:sqlite backup()";
const MINUTE = 60_000;

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "hive-backup-"));
  const home = path.join(root, ".hivemind");
  const hive = new Hive(path.join(home, "hive.db"));
  t.after(() => { hive.close(); rmSync(root, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const channel = hive.channels.listChannels(human)[0]!;
  const post = (body: string) => hive.messages.postMessage(human, { channel: channel.id, body });
  for (let i = 0; i < 20; i += 1) post(`message ${i}`);
  return { root, home, hive, human, post, folder: backupsFolder(home) };
}

/** Byte 18 of a SQLite header: 1 for a rollback journal, 2 for WAL. */
const journalVersion = (file: string) => readFileSync(file).subarray(18, 19)[0];
const mode = (file: string) => statSync(file).mode & 0o777;
const manifestOf = (folder: string) => JSON.parse(readFileSync(path.join(folder, MANIFEST), "utf8")) as BackupManifest;

test("a backup of a running hive is one checked, private database file and a manifest", { skip }, async t => {
  const f = fixture(t);
  const result = await runBackup({ home: f.home, pauseMs: 0 });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.folder, path.join(`${f.home}-backups`, result.name));
  assert.match(result.name, /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/);
  assert.deepEqual(readdirSync(result.folder).sort(), [MANIFEST, "hive.db"]);
  assert.equal(mode(f.folder), 0o700);
  assert.equal(mode(result.folder), 0o700);
  assert.equal(mode(path.join(result.folder, "hive.db")), 0o600);
  assert.equal(mode(path.join(result.folder, MANIFEST)), 0o600);
  // One self-contained file: rollback journal mode, no -wal or -shm beside it.
  assert.equal(journalVersion(path.join(result.folder, "hive.db")), 1);
  const manifest = manifestOf(result.folder);
  assert.equal(manifest.format, 1);
  assert.equal(manifest.createdAt, result.createdAt);
  assert.equal(manifest.schemaVersion, result.schemaVersion);
  assert.ok(result.schemaVersion > 50);
  assert.equal(manifest.database.bytes, statSync(path.join(result.folder, "hive.db")).size);
  assert.equal(manifest.dataFolder, f.home);
  const copy = new DatabaseSync(path.join(result.folder, "hive.db"), { readOnly: true });
  t.after(() => copy.close());
  assert.equal(countRows(copy, "messages"), countRows(f.hive, "messages"));
  // The hive is untouched and keeps working.
  f.post("after the backup");
  assert.equal(countRows(f.hive, "messages"), countRows(copy, "messages") + 1);
});

test("writes during the copy neither restart it nor end up in it", { skip }, async t => {
  const f = fixture(t);
  const before = countRows(f.hive, "messages");
  let writes = 0;
  let writing = true;
  const write = () => {
    if (!writing) return;
    // The server's own connection, as a busy hive commits while the copy runs.
    f.post(`during ${writes}`);
    updateRows(f.hive, "agents", { last_seen_at: Date.now() }, { id: f.human.id });
    writes += 1;
    setImmediate(write);
  };
  setImmediate(write);
  const result = await runBackup({ home: f.home, pagesPerStep: 1, pauseMs: 0 });
  writing = false;
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.ok(writes > 10, `the hive committed ${writes} times during the copy`);
  const copy = new DatabaseSync(path.join(result.folder, "hive.db"), { readOnly: true });
  t.after(() => copy.close());
  // The snapshot is the moment the copy began.
  assert.equal(countRows(copy, "messages"), before);
});

test("--quiet copies nothing while the hive had a message recently", { skip }, async t => {
  const f = fixture(t);
  const last = Date.now();
  const busy = await runBackup({ home: f.home, quietMinutes: 10, now: () => last + 9 * MINUTE, pauseMs: 0 });
  assert.equal(busy.status, "busy");
  if (busy.status === "busy") assert.equal(busy.quietMinutes, 10);
  assert.deepEqual(listBackups(f.folder), []);
  const quiet = await runBackup({ home: f.home, quietMinutes: 10, now: () => last + 11 * MINUTE, pauseMs: 0 });
  assert.equal(quiet.status, "ok");
  assert.equal(listBackups(f.folder).length, 1);
});

test("small config files come along; secrets, the lock and folders never do", { skip }, async t => {
  const f = fixture(t);
  const put = (name: string, value: unknown) => writeFileSync(path.join(f.home, name), JSON.stringify(value));
  put("ui.json", { theme: "dark", panels: [{ width: 320 }] });
  put("hosts-cache.json", { hosts: [{ label: "mini", ssh: "user@mini.local" }] });
  put("integration.json", { services: [{ name: "ci", apiKey: "secret-value" }] });
  put("deploy.json", { accessKey: "abc" });
  put("github-token.json", { value: "abc" });
  put("telegram.json", { chat: 1 });
  put("big.json", { pad: "x".repeat(300 * 1024) });
  writeFileSync(path.join(f.home, "broken.json"), "{");
  writeFileSync(path.join(f.home, "notes.txt"), "not JSON");
  writeFileSync(path.join(f.home, ".hidden.json"), "{}");
  symlinkSync(path.join(f.home, "ui.json"), path.join(f.home, "linked.json"));
  mkdirSync(path.join(f.home, "nested.json"));
  mkdirSync(path.join(f.home, "clients"), { recursive: true });
  writeFileSync(path.join(f.home, "clients", "inner.json"), "{}");
  const result = await runBackup({ home: f.home, pauseMs: 0 });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(result.files, ["hosts-cache.json", "ui.json"]);
  assert.deepEqual(readdirSync(result.folder).sort(), [MANIFEST, "hive.db", "hosts-cache.json", "ui.json"]);
  assert.equal(readFileSync(path.join(result.folder, "ui.json"), "utf8"), readFileSync(path.join(f.home, "ui.json"), "utf8"));
  assert.equal(mode(path.join(result.folder, "ui.json")), 0o600);
  assert.deepEqual(result.skipped, [
    { name: "big.json", reason: "too large" },
    { name: "broken.json", reason: "unreadable" },
    { name: "deploy.json", reason: "secret" },
    { name: "github-token.json", reason: "secret" },
    { name: "integration.json", reason: "secret" },
    { name: "linked.json", reason: "not a regular file" },
    { name: "nested.json", reason: "not a regular file" },
  ]);
  assert.deepEqual(manifestOf(result.folder).files, result.files);
  // The launcher queue key the hive created is never copied, nor anything else that is not JSON.
  assert.ok(existsSync(path.join(f.home, "launcher-queue.key")));
});

test("only the newest backups are kept, and nothing else in the folder is touched", { skip }, async t => {
  const f = fixture(t);
  mkdirSync(f.folder, { recursive: true });
  writeFileSync(path.join(f.folder, "README.txt"), "mine");
  mkdirSync(path.join(f.folder, "2020-01-01T00-00-00Z"));
  let at = Date.parse("2026-01-01T03:00:00Z");
  const names: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const result = await runBackup({ home: f.home, keep: 2, now: () => at, pauseMs: 0 });
    assert.equal(result.status, "ok");
    if (result.status === "ok") {
      names.push(result.name);
      assert.deepEqual(result.removed, i < 2 ? [] : [names[i - 2]]);
    }
    at += 86_400_000;
  }
  assert.deepEqual(listBackups(f.folder), [names[3], names[2]]);
  // A folder without a manifest is not a backup: neither counted nor removed.
  assert.deepEqual(readdirSync(f.folder).sort(), ["2020-01-01T00-00-00Z", names[2], names[3], "README.txt"]);
});

test("a run removes what a dead run left half-written, never a live one's", { skip }, async t => {
  const f = fixture(t);
  mkdirSync(f.folder, { recursive: true });
  // A pid far beyond any the system hands out: that run is gone.
  const dead = path.join(f.folder, "2026-01-01T00-00-00Z.99999999.partial");
  const live = path.join(f.folder, `2026-01-01T00-00-01Z.${process.pid}.partial`);
  mkdirSync(dead);
  mkdirSync(live);
  writeFileSync(path.join(dead, "hive.db"), "half");
  await runBackup({ home: f.home, pauseMs: 0 });
  assert.equal(existsSync(dead), false);
  assert.equal(existsSync(live), true);
});

test("a cancelled run leaves nothing behind", { skip }, async t => {
  const f = fixture(t);
  const signals = new EventEmitter();
  const out: string[] = [];
  const running = backupCommand(["--json"], { home: f.home, out: line => out.push(line), signals });
  // SIGTERM lands while the copy runs (SQLite's backup steps run off the main thread).
  setImmediate(() => signals.emit("SIGTERM"));
  await assert.rejects(running, /Backup cancelled/);
  assert.deepEqual(out, []);
  assert.deepEqual(existsSync(f.folder) ? readdirSync(f.folder) : [], []);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
});

test("the command prints one JSON line and exits 75 when the hive is busy", { skip }, async t => {
  const f = fixture(t);
  const out: string[] = [];
  const io = { home: f.home, out: (line: string) => out.push(line), signals: new EventEmitter() };
  assert.equal(await backupCommand(["--json", "--quiet", "10"], io), BUSY_EXIT);
  assert.equal(JSON.parse(out.pop()!).status, "busy");
  assert.equal(await backupCommand(["--json", "--keep", "3"], io), 0);
  const saved = JSON.parse(out.pop()!) as { status: string; folder: string };
  assert.equal(saved.status, "ok");
  assert.ok(existsSync(path.join(saved.folder, MANIFEST)));
  assert.equal(await backupCommand(["--to", path.join(f.root, "elsewhere")], io), 0);
  assert.match(out.pop()!, /^Backup saved to .*elsewhere.* MiB database, 0 config files/);
});

test("a backup restores into an empty data folder", { skip }, async t => {
  const f = fixture(t);
  const result = await runBackup({ home: f.home, pauseMs: 0 });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const restored = path.join(f.root, "restored");
  mkdirSync(restored, { mode: 0o700 });
  copyFileSync(path.join(result.folder, "hive.db"), path.join(restored, "hive.db"));
  const hive = new Hive(path.join(restored, "hive.db"));
  t.after(() => hive.close());
  assert.equal(countRows(hive, "messages"), countRows(f.hive, "messages"));
  const human = hive.identity.getAgent("human");
  const channel = hive.channels.listChannels(human)[0]!;
  assert.ok(hive.messages.postMessage(human, { channel: channel.id, body: "after the restore" }).seq > 0);
});

test("into an empty data folder, launches waiting at backup time block the start until cancelled as documented", { skip }, async t => {
  const f = fixture(t);
  // A command sealed with this data folder's launcher-queue.key, which no backup holds.
  insertRow(f.hive, "launcher_commands", { id: randomUUID(), request_id: null, kind: "kill", state: "queued",
    payload: "v1:sealed-with-the-old-key", created_at: Date.now(), updated_at: Date.now() });
  const result = await runBackup({ home: f.home, pauseMs: 0 });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const restored = path.join(f.root, "elsewhere", ".hivemind");
  mkdirSync(restored, { recursive: true, mode: 0o700 });
  copyFileSync(path.join(result.folder, "hive.db"), path.join(restored, "hive.db"));
  assert.throws(() => new Hive(path.join(restored, "hive.db")), /Launcher queue key is missing while commands are pending/);
  // docs/storage-and-backup.md#restoring-an-automatic-backup, step 5.
  const db = new DatabaseSync(path.join(restored, "hive.db"));
  updateRows(db, "launcher_commands", { state: "cancelled", payload: "" }, { state: "queued" });
  db.close();
  const hive = new Hive(path.join(restored, "hive.db"));
  t.after(() => hive.close());
  assert.equal(countRows(hive, "messages"), countRows(f.hive, "messages"));
  assert.ok(existsSync(path.join(restored, "launcher-queue.key")), "the server made a new key");
});

test("refusals: no database, a folder inside the data folder, bad arguments", { skip }, async t => {
  const f = fixture(t);
  await assert.rejects(runBackup({ home: path.join(f.root, "empty") }), /No database at/);
  await assert.rejects(runBackup({ home: f.home, to: path.join(f.home, "backups") }), /cannot go inside the data folder/);
  assert.throws(() => parseBackupArgs(["--keep", "0"], f.home), /--keep takes a whole number from 1/);
  assert.throws(() => parseBackupArgs(["--quiet", "-1"], f.home), /--quiet takes a whole number/);
  assert.throws(() => parseBackupArgs(["--to"], f.home), /--to takes a folder/);
  assert.throws(() => parseBackupArgs(["--force"], f.home), /Unknown option --force/);
  assert.deepEqual(parseBackupArgs(["--to", "x", "--keep", "3", "--quiet", "10", "--json"], f.home),
    { home: f.home, to: "x", keep: 3, quietMinutes: 10 });
});

test("names and the default folder", () => {
  assert.equal(backupName(Date.parse("2026-12-16T03:12:45.678Z")), "2026-12-16T03-12-45Z");
  assert.equal(backupsFolder("/Users/me/.hivemind/"), "/Users/me/.hivemind-backups");
});

test("a read snapshot holds its connection: no transaction inside it, none around it", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(dir, "x.db"));
  t.after(() => db.close());
  const storage = Storage.for(db);
  await storage.readSnapshot(async () => {
    assert.throws(() => storage.transaction(() => 1), /A read snapshot is open/);
    await assert.rejects(storage.readSnapshot(async () => 1), /no open transaction/);
  });
  assert.equal(storage.transaction(() => 2), 2);
  await assert.rejects(storage.readSnapshot(async () => { throw new Error("inner"); }), /inner/);
  assert.equal(storage.transaction(() => 3), 3, "a failed snapshot ends its read transaction");
});
