import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive } from "../hive.ts";
import { hasRow, insertRows, listRows, rerunMigration, tableNames } from "../test-fixtures.ts";
import { applyMigrations, LATEST_VERSION, MIGRATIONS, schemaVersion } from "./index.ts";
import { hasTable } from "./schema.ts";

const VERSION = MIGRATIONS.find(migration => migration.name === "drop_thread_status")!.version;
const FIXTURE = readFileSync(new URL("../fixtures/storage/main-populated-v2.sql", import.meta.url), "utf8");
const ROOM = "149f1a26-aacf-496c-8e0e-1f4f9403727c", BRAIN = "24e0e763-966b-4951-80af-0cc8a1d7dbc6";
/** The fixture's thread with a reply, marked done, and its task thread, registered without a status. */
const HELLO = "d60b3265-eeac-4d87-9ec5-ddd1e1fe12cb", TASK = "aedb368f-948a-4960-bab0-99ea8099e863";

/** The populated fixture at the last version with thread status, with a thread in every status and one cleared. */
function previousHome(t: TestContext) {
  // Retention pruning is time based: upgrade as if shortly after the fixture was taken.
  t.mock.timers.enable({ apis: ["Date"], now: Number(/^-- generated at (\d+)/.exec(FIXTURE)![1]) + 60_000 });
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-drop-thread-status-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.db");
  const db = new DatabaseSync(file);
  t.after(() => { try { db.close(); } catch { /* already closed by the test */ } });
  db.exec(FIXTURE);
  applyMigrations(db, { target: VERSION - 1 });
  insertRows(db, "threads", [
    { id: "740a0927-d1ad-4e69-b2e9-91cd3f126946", channel_id: ROOM, status: "in_progress" },
    { id: "5ef86404-e85d-4c4f-885b-8be43bea484a", channel_id: "general", status: "blocked" },
    { id: "ff5983ac-e03f-4558-bf90-8e1e235c1fc0", channel_id: "general", status: "open" },
  ]);
  return { db, file };
}

const others = (db: DatabaseSync) => Object.fromEntries(tableNames(db).filter(table => table !== "threads")
  .map(table => [table, listRows(db, table)]));

test("drop_thread_status drops the thread statuses and keeps every message, reply and task", t => {
  const { db, file } = previousHome(t);
  assert.deepEqual(listRows(db, "threads", { columns: ["status"], orderBy: "status" }).map(row => row.status),
    [null, "blocked", "done", "in_progress", "open"], "a thread in every status, and one without");
  const before = others(db);

  assert.deepEqual(applyMigrations(db, { target: VERSION }).map(migration => migration.name), ["drop_thread_status"]);
  assert.equal(hasTable(db, "threads"), false);
  assert.equal(hasRow(db, "sqlite_master", { name: "idx_threads_channel" }), false, "its index goes with it");
  assert.deepEqual(others(db), before, "every other table keeps its rows");

  // Running it again changes nothing.
  rerunMigration(db, "drop_thread_status");
  assert.deepEqual(others(db), before);
  db.close();

  // The upgraded hive opens and its threads work as before: read, answered, and the task in its thread unchanged.
  const hive = new Hive(file);
  t.after(() => hive.db.close());
  assert.equal(schemaVersion(hive.db), LATEST_VERSION);
  const human = hive.identity.getAgent("human");
  const thread = hive.messageQueries.listMessages(human, "general", { threadId: HELLO, limit: 10 }).messages;
  assert.deepEqual(thread.map(message => message.body), ["Hello @Datum", "Reply"]);
  const reply = hive.messages.postMessage(hive.identity.getAgent(BRAIN), { channel: "general", threadId: HELLO, body: "After the upgrade" });
  assert.equal(reply.threadId, HELLO);
  assert.equal(hive.messageQueries.replyCounts("general", [HELLO])[HELLO], 2);
  assert.equal(hive.tasks.view(human, TASK).id, TASK);
  assert.equal(hasTable(hive.db, "threads"), false, "nothing creates the table again");
});

test("a legacy hive whose thread statuses lack a column is refused before any migration writes", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(FIXTURE);
  // schema-level assertion: the populated v2 hive with a lookalike threads table that has no channel_id.
  db.exec("DROP TABLE threads; CREATE TABLE threads (id TEXT PRIMARY KEY, status TEXT)");
  const before = Object.fromEntries(tableNames(db).map(table => [table, listRows(db, table)]));
  assert.throws(() => applyMigrations(db), /Invalid storage schema: threads\.channel_id is missing/);
  assert.equal(schemaVersion(db), 2);
  assert.deepEqual(Object.fromEntries(tableNames(db).map(table => [table, listRows(db, table)])), before);
});
