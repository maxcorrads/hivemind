import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive } from "./hive.ts";
import {
  BUSY_EXIT, FOLDER_MARKER, MANIFEST, backupCommand, backupName, backupsFolder, canBackUp, listBackups, parseBackupArgs,
  readBackup, runBackup, writePrivateFile, type BackupFailure, type BackupManifest,
} from "./backup.ts";
import { Storage } from "./storage.ts";
import { countRows, updateRows } from "./test-fixtures.ts";

// `hivemind backup` (docs/storage-and-backup.md#automatic-backups), each test in a temporary home: a live hive, its
// sibling backups folder, nothing outside them.
const skip = canBackUp ? false : "this Node.js has no node:sqlite backup()";
const MINUTE = 60_000;

function fixture(t: TestContext) {
  // The real path: a backup reports the real path of its folder (/var is /private/var on macOS).
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hive-backup-")));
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

test("no file of the data folder but the database is copied: credentials in any form stay out", { skip }, async t => {
  const f = fixture(t);
  const put = (name: string, value: unknown) => writeFileSync(path.join(f.home, name), JSON.stringify(value));
  // Files Hivemind does not read, which older releases or other tools may leave: none of them is copied.
  put("auth.json", { headers: { Authorization: "Bearer EXAMPLE" } });
  put("credential.json", "EXAMPLE-bare-credential");
  put("service.json", { "api key": "EXAMPLE" });
  put("ui.json", { theme: "dark" });
  // A manifest at the top of the data folder (someone restored by copying a whole backup) changes nothing either.
  put(MANIFEST, { format: 1 });
  writeFileSync(path.join(f.home, "notes.txt"), "not JSON");
  const result = await runBackup({ home: f.home, pauseMs: 0 });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(readdirSync(result.folder).sort(), [MANIFEST, "hive.db"]);
  assert.equal(manifestOf(result.folder).format, 1);
  assert.doesNotMatch(readFileSync(path.join(result.folder, MANIFEST), "utf8"), /EXAMPLE|auth\.json|ui\.json/);
  assert.ok(existsSync(path.join(f.home, "launcher-queue.key")), "the launcher queue key the hive made stays where it is");
  // The next run, with that manifest still in the data folder, works as well.
  assert.equal((await runBackup({ home: f.home, pauseMs: 0, now: () => Date.now() + 1000 })).status, "ok");
});

test("only the newest backups are kept, and nothing else in the folder is touched", { skip }, async t => {
  const f = fixture(t);
  mkdirSync(f.folder, { recursive: true });
  writeFileSync(path.join(f.folder, FOLDER_MARKER), "");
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
  assert.deepEqual(readdirSync(f.folder).sort(), [FOLDER_MARKER, "2020-01-01T00-00-00Z", names[2], names[3], "README.txt"]);
});

test("a damaged backup counts for nothing: not the newest, not one of those kept", { skip }, async t => {
  const f = fixture(t);
  const day = 86_400_000;
  let at = Date.parse("2026-01-01T03:00:00Z");
  const good = await runBackup({ home: f.home, keep: 2, now: () => at, pauseMs: 0 });
  assert.equal(good.status, "ok");
  if (good.status !== "ok") return;
  // Newer folders named like backups, each damaged another way.
  const damaged = (offset: number, make: (folder: string) => void) => {
    const folder = path.join(f.folder, backupName(at + offset));
    mkdirSync(folder);
    make(folder);
    return path.basename(folder);
  };
  const copy = readFileSync(path.join(good.folder, "hive.db"));
  const manifest = readFileSync(path.join(good.folder, MANIFEST), "utf8");
  const broken = [
    damaged(1000, folder => writeFileSync(path.join(folder, MANIFEST), "")),
    damaged(2000, folder => writeFileSync(path.join(folder, MANIFEST), "{}")),
    damaged(3000, folder => writeFileSync(path.join(folder, MANIFEST), manifest)),
    damaged(4000, folder => { writeFileSync(path.join(folder, MANIFEST), manifest); writeFileSync(path.join(folder, "hive.db"), copy.subarray(0, 4096)); }),
    damaged(5000, folder => { writeFileSync(path.join(folder, MANIFEST), manifest); symlinkSync(path.join(good.folder, "hive.db"), path.join(folder, "hive.db")); }),
    damaged(6000, folder => { writeFileSync(path.join(folder, MANIFEST), manifest.replace('"format": 1', '"format": 2')); writeFileSync(path.join(folder, "hive.db"), copy); }),
  ];
  for (const name of broken) assert.equal(typeof readBackup(path.join(f.folder, name)), "string", name);
  assert.deepEqual(listBackups(f.folder), [good.name]);
  at += day;
  const next = await runBackup({ home: f.home, keep: 2, now: () => at, pauseMs: 0 });
  assert.equal(next.status, "ok");
  if (next.status !== "ok") return;
  // The usable older backup is one of the two kept; the damaged ones are left alone.
  assert.deepEqual(next.removed, []);
  assert.deepEqual(listBackups(f.folder), [next.name, good.name]);
  for (const name of broken) assert.ok(existsSync(path.join(f.folder, name)));
});

test("an older backup that cannot be removed is reported, and removed by a later run", { skip }, async t => {
  const f = fixture(t);
  let at = Date.parse("2026-01-01T03:00:00Z");
  const first = await runBackup({ home: f.home, keep: 1, now: () => at, pauseMs: 0 });
  assert.equal(first.status, "ok");
  if (first.status !== "ok") return;
  chmodSync(first.folder, 0o500);
  t.after(() => { if (existsSync(first.folder)) chmodSync(first.folder, 0o700); });
  at += 86_400_000;
  const out: string[] = [];
  const io = { home: f.home, out: (line: string) => out.push(line), signals: new EventEmitter(), now: () => at };
  assert.equal(await backupCommand(["--keep", "1"], io), 0);
  assert.match(out.join("\n"), new RegExp(`Warning: could not remove 1 older backup \\(${first.name}\\)`));
  assert.ok(existsSync(first.folder));
  chmodSync(first.folder, 0o700);
  at += 86_400_000;
  await backupCommand(["--keep", "1", "--json"], io);
  const result = JSON.parse(out.at(-1)!) as { removed: string[]; notRemoved: string[] };
  assert.equal(result.removed.length, 2);
  assert.ok(result.removed.includes(first.name));
  assert.deepEqual(result.notRemoved, []);
});

test("a run removes what a dead run left half-written, never a live one's", { skip }, async t => {
  const f = fixture(t);
  mkdirSync(f.folder, { recursive: true });
  writeFileSync(path.join(f.folder, FOLDER_MARKER), "");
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
  assert.deepEqual(readdirSync(f.folder).filter(name => name !== FOLDER_MARKER), []);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
});

test("a SIGTERM that lands while the copy is checked cancels it before it is published", { skip }, async t => {
  const f = fixture(t);
  const signals = new EventEmitter();
  let calls = 0;
  // The second reading of the clock comes once the copy is checked, synchronously: a signal that arrived meanwhile
  // reaches its handler only when the event loop turns, as a real one does.
  const now = () => {
    calls += 1;
    if (calls === 2) setImmediate(() => signals.emit("SIGTERM"));
    return Date.now();
  };
  await assert.rejects(backupCommand(["--json"], { home: f.home, out: () => {}, signals, now }), /Backup cancelled/);
  assert.equal(calls, 2);
  assert.deepEqual(readdirSync(f.folder).filter(name => name !== FOLDER_MARKER), []);
  assert.deepEqual(listBackups(f.folder), []);
});

test("every byte of a file is written, or the write fails", t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-backup-write-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const text = `${JSON.stringify({ format: 1, padding: "x".repeat(10_000) })}\n`;
  // A file system that takes a few bytes at a time.
  const short = (fd: number, buffer: Buffer, offset: number, length: number) => writeSync(fd, buffer, offset, Math.min(length, 7));
  writePrivateFile(path.join(dir, "short.json"), text, short as never);
  assert.equal(readFileSync(path.join(dir, "short.json"), "utf8"), text);
  assert.throws(() => writePrivateFile(path.join(dir, "full.json"), text, (() => 0) as never), /Could not write/);
  const full = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  assert.throws(() => writePrivateFile(path.join(dir, "nospace.json"), text, (() => { throw full; }) as never), /ENOSPC/);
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
  assert.match(out.pop()!, /^Backup saved to .*elsewhere.* MiB database, \d+\.\d s\)\.$/);
});

test("#533: with --json, a run that makes no backup first says why: a folder in use, a folder that cannot be one, or another failure", { skip }, async t => {
  const f = fixture(t);
  const out: string[] = [];
  const io = { home: f.home, out: (line: string) => out.push(line), signals: new EventEmitter() };
  const failure = async (argv: string[], error: RegExp) => {
    await assert.rejects(backupCommand(argv, io), error, "the command still fails, its error on stderr");
    return JSON.parse(out.pop()!) as BackupFailure;
  };
  // The default folder already holds files of another tool: every run is refused, before the hive is even looked at.
  mkdirSync(f.folder);
  writeFileSync(path.join(f.folder, "notes.txt"), "not a backup");
  for (const argv of [["--json"], ["--json", "--quiet", "10"]]) {
    const inUse = await failure(argv, /holds other files and is not a Hivemind backups folder/);
    assert.deepEqual([inUse.status, inUse.problem], ["failed", "folder-in-use"]);
    assert.ok(inUse.error.startsWith(`${f.folder} holds other files`), inUse.error);
  }
  assert.deepEqual(readdirSync(f.folder), ["notes.txt"], "nothing was written there");
  // A link, a file, a folder overlapping the data folder: none can be a backups folder.
  symlinkSync(f.root, path.join(f.root, "link"));
  writeFileSync(path.join(f.root, "file"), "");
  for (const to of [path.join(f.root, "link"), path.join(f.root, "file"), path.join(f.home, "backups")])
    assert.equal((await failure(["--json", "--to", to], /symbolic link|is not a folder|inside the data folder/)).problem, "folder");
  // Anything else: bad arguments, no database.
  rmSync(f.folder, { recursive: true });
  assert.deepEqual(await failure(["--json", "--keep", "0"], /--keep takes a whole number/),
    { status: "failed", problem: "failed", error: `--keep takes a whole number from 1 to 366. Usage: hivemind backup [--to FOLDER] [--keep N] [--quiet MINUTES] [--json]` });
  const noDatabase = { ...io, home: path.join(f.root, "empty") };
  await assert.rejects(backupCommand(["--json"], noDatabase), /No database at/);
  assert.equal((JSON.parse(out.pop()!) as BackupFailure).problem, "failed");
  // Without --json, nothing but the error.
  await assert.rejects(backupCommand(["--to", path.join(f.root, "link")], io), /symbolic link/);
  assert.deepEqual(out, []);
});

test("refusals: no database, a folder inside the data folder, bad arguments", { skip }, async t => {
  const f = fixture(t);
  await assert.rejects(runBackup({ home: path.join(f.root, "empty") }), /No database at/);
  await assert.rejects(runBackup({ home: f.home, to: path.join(f.home, "backups") }), /cannot go inside the data folder/);
  // Through a symlink too.
  symlinkSync(f.home, path.join(f.root, "alias"));
  await assert.rejects(runBackup({ home: f.home, to: path.join(f.root, "alias", "backups") }), /cannot go inside the data folder/);
  await assert.rejects(runBackup({ home: f.home, to: f.root }), /cannot hold the data folder/);
  assert.throws(() => parseBackupArgs(["--keep", "0"], f.home), /--keep takes a whole number from 1/);
  assert.throws(() => parseBackupArgs(["--quiet", "-1"], f.home), /--quiet takes a whole number/);
  assert.throws(() => parseBackupArgs(["--to"], f.home), /--to takes a folder/);
  assert.throws(() => parseBackupArgs(["--force"], f.home), /Unknown option --force/);
  assert.deepEqual(parseBackupArgs(["--to", "x", "--keep", "3", "--quiet", "10", "--json"], f.home),
    { home: f.home, to: "x", keep: 3, quietMinutes: 10 });
});

test("--to never changes or empties a folder that is not a backups folder", { skip }, async t => {
  const f = fixture(t);
  const mine = path.join(f.root, "Documents");
  mkdirSync(mine, { mode: 0o755 });
  chmodSync(mine, 0o755);
  writeFileSync(path.join(mine, "report.txt"), "mine");
  mkdirSync(path.join(mine, "2020-01-01T00-00-00Z.99999999.partial"));
  await assert.rejects(runBackup({ home: f.home, to: mine, pauseMs: 0 }), /holds other files and is not a Hivemind backups folder/);
  // A busy run refuses it just the same, before looking at the hive.
  await assert.rejects(runBackup({ home: f.home, to: mine, quietMinutes: 10, pauseMs: 0 }), /holds other files/);
  assert.equal(mode(mine), 0o755);
  assert.deepEqual(readdirSync(mine).sort(), ["2020-01-01T00-00-00Z.99999999.partial", "report.txt"]);
  // A link to a folder is refused, whatever it points at.
  const target = path.join(f.root, "target");
  mkdirSync(target);
  symlinkSync(target, path.join(f.root, "link"));
  await assert.rejects(runBackup({ home: f.home, to: path.join(f.root, "link"), pauseMs: 0 }), /is a symbolic link/);
  writeFileSync(path.join(f.root, "file"), "");
  await assert.rejects(runBackup({ home: f.home, to: path.join(f.root, "file"), pauseMs: 0 }), /is not a folder/);
  // A busy run with a new folder creates nothing.
  f.post("just now");
  assert.equal((await runBackup({ home: f.home, to: path.join(f.root, "fresh"), quietMinutes: 10, pauseMs: 0 })).status, "busy");
  assert.equal(existsSync(path.join(f.root, "fresh")), false);
  // An empty folder becomes a backups folder: marked, private, and from then on its own.
  const empty = path.join(f.root, "empty-backups");
  mkdirSync(empty, { mode: 0o755 });
  writeFileSync(path.join(empty, ".DS_Store"), "");
  assert.equal((await runBackup({ home: f.home, to: empty, pauseMs: 0 })).status, "ok");
  assert.equal(mode(empty), 0o700);
  assert.ok(existsSync(path.join(empty, FOLDER_MARKER)));
  assert.equal((await runBackup({ home: f.home, to: empty, pauseMs: 0, now: () => Date.now() + 1000 })).status, "ok");
  assert.equal(listBackups(empty).length, 2);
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
