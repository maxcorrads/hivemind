import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
import { FOLDER_MARKER, MANIFEST, backupsFolder, canBackUp, runBackup } from "./backup.ts";
import { Hive } from "./hive.ts";
import { InstanceLockError, acquireInstanceLock } from "./instance-lock.ts";
import { LATEST_VERSION } from "./migrations/index.ts";
import { moveAll, restoreCommand, runRestore } from "./restore.ts";
import { countRows, findRow, listRows } from "./test-fixtures.ts";

// `hivemind restore` (docs/storage-and-backup.md#restoring-an-automatic-backup), each test in a temporary home.
const skip = canBackUp ? false : "this Node.js has no node:sqlite backup()";
const mode = (file: string) => statSync(file).mode & 0o777;

async function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hive-restore-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, ".hivemind");
  const hive = new Hive(path.join(home, "hive.db"));
  const human = hive.identity.getAgent("human");
  const channel = hive.channels.listChannels(human)[0]!;
  const post = (body: string) => hive.messages.postMessage(human, { channel: channel.id, body });
  for (let i = 0; i < 5; i += 1) post(`message ${i}`);
  const backup = await runBackup({ home, pauseMs: 0 });
  assert.equal(backup.status, "ok");
  if (backup.status !== "ok") throw new Error("no backup");
  const messages = countRows(hive, "messages");
  post("after the backup");
  hive.close();
  return { root, home, backup: backup.folder, messages };
}

test("a restore puts the backup's database in place and sets the replaced one aside in a folder of its own", { skip }, async t => {
  const f = await fixture(t);
  writeFileSync(path.join(f.home, "hive.db-journal"), "a leftover of another database");
  let at = Date.parse("2026-12-16T09:00:00Z");
  const first = runRestore({ home: f.home, backup: f.backup, now: () => at });
  assert.ok(first.setAside?.startsWith(path.join(backupsFolder(f.home), "before-restore-")));
  assert.deepEqual(first.moved.sort(), ["hive.db", "hive.db-journal"]);
  assert.equal(mode(path.join(f.home, "hive.db")), 0o600);
  assert.equal(mode(first.setAside!), 0o700);
  assert.deepEqual(readdirSync(f.home).filter(name => name.startsWith("hive.db")), ["hive.db"]);
  const restored = new Hive(path.join(f.home, "hive.db"));
  assert.equal(countRows(restored, "messages"), f.messages);
  restored.close();
  const aside = new DatabaseSync(path.join(first.setAside!, "hive.db"));
  assert.equal(countRows(aside, "messages"), f.messages + 1, "the replaced database, with the message after the backup");
  aside.close();

  // Restored again, the same second: refused before anything moves; the first restore's folder is untouched.
  const before = readdirSync(first.setAside!).sort();
  assert.throws(() => runRestore({ home: f.home, backup: f.backup, now: () => at }), /EEXIST/);
  assert.ok(existsSync(path.join(f.home, "hive.db")));
  assert.deepEqual(readdirSync(first.setAside!).sort(), before);
  // A second later: a new folder of its own.
  at += 1000;
  const second = runRestore({ home: f.home, backup: f.backup, now: () => at });
  assert.notEqual(second.setAside, first.setAside);
  assert.deepEqual(readdirSync(first.setAside!).sort(), before);
  assert.ok(existsSync(path.join(second.setAside!, "hive.db")));
  // The set-aside folders live in the backups folder, which no run prunes them from.
  assert.ok(existsSync(path.join(backupsFolder(f.home), FOLDER_MARKER)));
});

test("a move that fails puts back what was moved and restores nothing", t => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hive-restore-move-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home"), aside = path.join(dir, "aside");
  mkdirSync(home);
  mkdirSync(aside);
  for (const name of ["hive.db", "hive.db-wal", "hive.db-shm"]) writeFileSync(path.join(home, name), name);
  // The second file cannot go: one of that name is already there.
  writeFileSync(path.join(aside, "hive.db-wal"), "another database's");
  assert.throws(() => moveAll(["hive.db", "hive.db-wal", "hive.db-shm"], home, aside), /Could not move .*hive\.db-wal.*Nothing was restored/);
  for (const name of ["hive.db", "hive.db-wal", "hive.db-shm"]) assert.equal(readFileSync(path.join(home, name), "utf8"), name);
  assert.deepEqual(readdirSync(aside), ["hive.db-wal"]);
});

test("a folder sync that fails once the database is set aside puts it back, or says where what could not go back is", { skip }, async t => {
  const f = await fixture(t);
  const database = path.join(f.home, "hive.db");
  const original = readFileSync(database);
  const eio = () => Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
  const setAsideFolders = () => readdirSync(backupsFolder(f.home)).filter(name => name.startsWith("before-restore-"));
  // The set-aside folder's sync fails: the database goes back, and the empty folder goes.
  assert.throws(() => runRestore({ home: f.home, backup: f.backup, syncFolder: folder => { if (folder !== f.home) throw eio(); } }),
    /^Error: EIO: i\/o error, fsync\. Nothing was restored; the files are where they were\.$/);
  assert.deepEqual(readFileSync(database), original);
  assert.deepEqual(setAsideFolders(), []);
  // The data folder's sync fails after the copy: the copy goes and the database it would have replaced comes back.
  assert.throws(() => runRestore({ home: f.home, backup: f.backup, syncFolder: folder => { if (folder === f.home) throw eio(); } }),
    /Nothing was restored; the files are where they were\./);
  assert.deepEqual(readFileSync(database), original);
  assert.deepEqual(readdirSync(f.home).filter(name => name.startsWith("hive.db")), ["hive.db"]);
  assert.deepEqual(setAsideFolders(), []);
  // A file of that name appeared meanwhile: it is not overwritten, and the error says where the database is.
  let aside = "";
  const error = (() => {
    try {
      runRestore({ home: f.home, backup: f.backup, syncFolder: folder => {
        if (folder === f.home) return;
        aside = folder;
        writeFileSync(database, "another database");
        throw eio();
      } });
    } catch (failure) { return failure as Error; }
    assert.fail("the restore went on");
  })();
  assert.equal(error.message, `EIO: i/o error, fsync. Nothing was restored; hive.db could not be moved back and is still in ${aside}: `
    + `move it back into ${f.home} before starting Hivemind.`);
  assert.equal(readFileSync(database, "utf8"), "another database");
  assert.deepEqual(readFileSync(path.join(aside, "hive.db")), original);
  // The data folder's lock was released either way.
  acquireInstanceLock(f.home).release();
});

test("a restore refuses a running server, an incomplete backup and a newer schema, changing nothing", { skip }, async t => {
  const f = await fixture(t);
  const original = readFileSync(path.join(f.home, "hive.db"));
  const lock = acquireInstanceLock(f.home);
  assert.throws(() => runRestore({ home: f.home, backup: f.backup }), InstanceLockError);
  lock.release();
  const incomplete = path.join(f.root, "incomplete");
  mkdirSync(incomplete);
  writeFileSync(path.join(incomplete, MANIFEST), "{}");
  assert.throws(() => runRestore({ home: f.home, backup: incomplete }), /is not a complete backup/);
  const db = new DatabaseSync(path.join(f.backup, "hive.db"));
  db.exec(`PRAGMA user_version = ${LATEST_VERSION + 1}`);
  db.close();
  assert.throws(() => runRestore({ home: f.home, backup: f.backup }), /newer than this Hivemind supports/);
  assert.deepEqual(readFileSync(path.join(f.home, "hive.db")), original);
  assert.equal(existsSync(path.join(backupsFolder(f.home), FOLDER_MARKER)) ? readdirSync(backupsFolder(f.home))
    .filter(name => name.startsWith("before-restore-")).length : 0, 0);
  assert.throws(() => restoreCommand([], { home: f.home, out: () => {} }), /Usage: hivemind restore/);
});

// A managed profile, so that a brain can relaunch a worker blocked on a permission with a wider one.
const spec: WorkerTemplateSpec = { label: "Worker", description: "Task worker", software: "codex2", model: "", effort: "",
  extraFlags: "", seniority: "mid", focus: "implementation", maxConcurrent: 3, enabled: true, permissionProfile: "read-only" };
const contract = { objective: "Build a view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], evidenceSeqs: [] };
const URL = "http://127.0.0.1:7480";
/** Queued or dispatched launcher commands; `sealed: false`, those with no payload. */
const pendingCommands = (hive: Hive, sealed = true) => listRows(hive, "launcher_commands")
  .filter(row => (row.state === "queued" || row.state === "dispatched") && (row.payload !== "") === sealed).length;

test("into an empty data folder, the launches and closes waiting at backup time are settled and the hive works on", { skip }, async t => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hive-restore-launches-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "old", ".hivemind");
  const hive = new Hive(path.join(home, "hive.db"), { routineBatchMs: 0 });
  const human = hive.identity.getAgent("human");
  const project = hive.projects.createProject(human, { name: "Project", slug: "project", worktree: root });
  hive.projects.updateProject(human, project.slug, { maxPermissionProfile: "development" });
  const brain = hive.identity.join({ role: "brain", project: project.slug }).agent;
  hive.workerTemplates.create(human, project.id, { slug: "worker", spec });
  const launched = () => {
    const requested = hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: "worker", contract });
    const launch = hive.launcherQueue.next(URL);
    assert.ok(launch && launch.kind === "launch");
    hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
    const worker = hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(launch.command)![0] }).agent;
    return { task: requested.task.id, worker };
  };
  const event = (worker: { id: string }, task: string, action: unknown) => hive.tasks.event(hive.identity.getAgent(worker.id), task,
    { requestId: randomUUID(), expectedRevision: hive.tasks.get(human, task).revision, action });
  /** The brain relaunches `worker` with a wider profile, in `on`. */
  const relaunch = (on: Hive, worker: { name: string }) => on.workerOrchestration.relaunch(on.identity.getAgent(brain.id),
    { requestId: randomUUID(), worker: worker.name, permissionProfile: "development" }, async () => ({}));
  const a = launched();
  const b = launched();
  // A: blocked on a permission and relaunched; its old session closed, the relaunch handed to Server.app (dispatched)
  // when the backup is taken.
  event(a.worker, a.task, { type: "accept" });
  event(a.worker, a.task, { type: "block", needed: "git push was refused by the sandbox", reason: "permission" });
  const relaunched = (await relaunch(hive, a.worker)).request.id;
  const close = hive.launcherQueue.next(URL);
  assert.ok(close && close.kind === "kill");
  hive.launcherQueue.result(close.id, { status: "killed" });
  const relaunching = hive.launcherQueue.next(URL);
  assert.ok(relaunching && relaunching.kind === "launch" && relaunching.requestId === relaunched);
  // B: cancelled by Human, its session close queued. C: a new worker's launch queued.
  hive.tasks.control(human, b.task, { requestId: randomUUID(), expectedRevision: hive.tasks.get(human, b.task).revision,
    action: { type: "cancel", reason: "Not needed" } });
  const c = hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: "worker", contract });
  assert.equal(pendingCommands(hive), 3);
  const bSession = findRow(hive, "launch_requests", { agent_id: b.worker.id })!.session as string;
  const backup = await runBackup({ home, pauseMs: 0 });
  assert.equal(backup.status, "ok");
  if (backup.status !== "ok") return;
  hive.close();

  // Another Mac: an empty data folder, with no launcher-queue.key.
  const restoredHome = path.join(root, "new", ".hivemind");
  const out: string[] = [];
  assert.equal(restoreCommand([backup.folder], { home: restoredHome, out: line => out.push(line) }), 0);
  assert.match(out.join("\n"), /3 launch or close commands waiting at backup time/);
  assert.ok(existsSync(path.join(restoredHome, "launcher-queue.key")), "a new key");
  // The server starts on it.
  const restored = new Hive(path.join(restoredHome, "hive.db"), { routineBatchMs: 0 });
  t.after(() => restored.close());
  const rhuman = restored.identity.getAgent("human");
  // C failed where its brain sees it, and its reserved worker is gone.
  assert.equal(findRow(restored, "launch_requests", { task_id: c.task.id })?.state, "failed");
  assert.notEqual(restored.identity.getAgent(c.worker.id).archivedAt, undefined);
  // A's relaunch failed, recorded on its task, which stays blocked with its worker; the session the relaunch may have
  // started gets a close, as a failed launch's does.
  assert.equal(restored.launcherQueue.get(relaunched).state, "failed");
  assert.equal(restored.tasks.get(rhuman, a.task).state, "blocked");
  assert.ok(findRow(restored, "task_events", { task_id: a.task, request_id: `${relaunched}.relaunch.failed` }), "the failure is in the task thread");
  assert.equal(restored.identity.getAgent(a.worker.id).archivedAt, undefined);
  // That close and B's are queued under the new key, and go out to Hivemind Server.app as before.
  const kills: string[] = [];
  for (let command = restored.launcherQueue.next(URL); command?.kind === "kill"; command = restored.launcherQueue.next(URL)) {
    kills.push(command.session);
    restored.launcherQueue.result(command.id, { status: "killed" });
  }
  assert.deepEqual(kills.sort(), [relaunching.session, bSession].sort());
  assert.equal(restored.tasks.get(rhuman, b.task).state, "cancelled");
  // The brain can relaunch A again; the new launch goes out sealed with the new key.
  const again = (await relaunch(restored, a.worker)).request.id;
  assert.notEqual(again, relaunched);
  const fresh = restored.launcherQueue.next(URL);
  assert.ok(fresh && fresh.kind === "launch" && fresh.requestId === again);
  assert.equal(pendingCommands(restored, false), 0);
  const channel = restored.channels.listChannels(rhuman)[0]!;
  assert.ok(restored.messages.postMessage(rhuman, { channel: channel.id, body: "after the restore" }).seq > 0);
});
