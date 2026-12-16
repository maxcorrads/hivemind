import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive } from "../hive.ts";
import { insertRow, rerunMigration } from "../test-fixtures.ts";
import { applyMigrations, LATEST_VERSION, MIGRATIONS, schemaVersion } from "./index.ts";
import { columns } from "./schema.ts";

// Migration launch_session_created_at (#481): a launch from before the upgrade has no known session creation time, so
// its close names the session alone, exactly as before; nothing else changes.

const VERSION = MIGRATIONS.find(migration => migration.name === "launch_session_created_at")!.version;
const SERVER = "http://127.0.0.1:7520";

function rowsOf(db: DatabaseSync): Record<string, Array<Record<string, unknown>>> {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(row => row.name);
  return Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map(row => ({ ...row }))]));
}

/** A home the previous release left: one worker on this Mac and one on a host, both launched, their sessions open. */
function previousHome(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-launch-session-created-at-migration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.db");
  const db = new DatabaseSync(file);
  applyMigrations(db, { target: VERSION - 1, validate: false });
  const at = Date.now() - 60_000;
  insertRow(db, "projects", { id: "p1", slug: "project", name: "Project", worktree: dir, created_at: at });
  insertRow(db, "agents", { id: "b1", name: "Atlas", role: "brain", token_hash: "hash-b1", online: 0, last_seen_at: at, created_at: at,
    inbox_cursor: 0, project_id: "p1" });
  for (const [n, host] of [[1, null], [2, "20000000-0000-4000-8000-000000000001"]] as const) {
    insertRow(db, "agents", { id: `w${n}`, name: `Forge${n}`, role: "worker", token_hash: `hash-w${n}`, online: 1, last_seen_at: at,
      created_at: at, inbox_cursor: 0, project_id: "p1", seniority: "mid", template_id: null });
    insertRow(db, "launch_requests", { id: `r${n}`, project_id: "p1", brain_id: "b1", template_id: null,
      template_snapshot: JSON.stringify({ id: "t1", label: "Worker" }), agent_id: `w${n}`, ticket_hash: `ticket-${n}`, state: "launched",
      reason: "Test task", requested_at: at + n, session: `hm-project-forge${n}`, host_id: host, launched_profile: "unmanaged" });
    insertRow(db, "launcher_commands", { id: `c${n}`, request_id: `r${n}`, kind: "launch", state: "done", payload: "", created_at: at + n,
      updated_at: at + n });
  }
  return { db, file };
}

test("launch_session_created_at adds an unknown creation time to every launch request and changes nothing else", t => {
  const { db } = previousHome(t);
  const before = rowsOf(db);
  assert.deepEqual(applyMigrations(db, { target: VERSION }).map(migration => migration.name), ["launch_session_created_at"]);
  assert.equal(schemaVersion(db), VERSION);
  const { launch_requests: requests, ...rest } = rowsOf(db), { launch_requests: requestsBefore, ...restBefore } = before;
  assert.deepEqual(rest, restBefore, "every other row is kept");
  assert.deepEqual(requests, requestsBefore!.map(row => ({ ...row, session_created_at: null })), "no launch before the upgrade reported one");
  const column = columns(db, "launch_requests").find(candidate => candidate.name === "session_created_at")!;
  assert.deepEqual([column.type, column.notnull], ["INTEGER", 0]);
  assert.throws(() => db.prepare("UPDATE launch_requests SET session_created_at = -1 WHERE id = 'r1'").run(), /CHECK constraint failed/);

  // Running it again keeps a time already recorded.
  db.prepare("UPDATE launch_requests SET session_created_at = 1765000000000 WHERE id = 'r1'").run();
  const recorded = rowsOf(db);
  rerunMigration(db, "launch_session_created_at");
  assert.deepEqual(rowsOf(db), recorded);
  applyMigrations(db);
  assert.equal(schemaVersion(db), LATEST_VERSION);
});

test("a session launched before the upgrade is closed by its name alone, on this Mac and on a host", t => {
  const { db, file } = previousHome(t);
  applyMigrations(db, { target: VERSION });
  db.close();
  const hive = new Hive(file);
  t.after(() => hive.db.close());
  hive.hosts.replace({ hosts: [{ id: "20000000-0000-4000-8000-000000000001", label: "Build Mac", online: true }] });
  const kills = ["r1", "r2"].map(id => {
    hive.launcherQueue.kill(id);
    const kill = hive.launcherQueue.next(SERVER);
    hive.launcherQueue.result(kill!.id, { status: "killed" });
    return kill;
  });
  assert.deepEqual(kills, [{ id: kills[0]?.id, kind: "kill", session: "hm-project-forge1" },
    { id: kills[1]?.id, kind: "kill", session: "hm-project-forge2" }], "the host's kill names no host without a creation time");
});
