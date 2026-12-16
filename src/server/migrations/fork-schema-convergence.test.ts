import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { botCapabilities } from "./bot-capabilities.ts";
import { applyMigrations, LATEST_VERSION, MIGRATIONS, schemaVersion } from "./index.ts";
import { hasColumn } from "./schema.ts";
import { allRows } from "../test-fixtures.ts";

// Migration 39 converges two shipped fork schemas (Bot preview 31 and Bot+terminal 32) with upstream 31–38.
// Every path must still reach the current schema; drop_project_bots later retires the bot identity.

function previousSchema(t: TestContext): DatabaseSync {
  const sql = readFileSync(new URL("../fixtures/storage/main-populated-v2.sql", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["Date"], now: Number(/^-- generated at (\d+)/.exec(sql)![1]) + 60_000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(sql);
  applyMigrations(db, { target: 30 });
  db.exec(`INSERT INTO agents (id, name, role, token_hash, online, last_seen_at, created_at, inbox_cursor, project_id)
    SELECT 'fixture-bot', 'Fixture Bot', 'bot', 'synthetic-bot-token-hash', 0, 1, 1, 0, id FROM projects LIMIT 1`);
  return db;
}

function rowsOf(db: DatabaseSync): Record<string, unknown[]> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  return Object.fromEntries(tables.map(({ name }) =>
    [String(name), allRows(db, String(name))]));
}

// drop_jev, drop_telegram, drop_unused_coordination, drop_project_bots, drop_launch_approval_and_name_aliases and
// drop_thread_status and drop_unused_configuration remove these tables later in the chain, with their rows (the
// fixture's read cursor covers only Human's own messages, so it leaves no receipt).
const DROPPED_LATER = new Set(["jev_calls", "adaptive_topology_executions", "adaptive_topology_events",
  "adaptive_evidence_runs", "adaptive_evidence_attempts", "telegram_state", "telegram_bot_state", "telegram_bot_identities",
  "telegram_routing_migrations", "telegram_topics", "telegram_out", "telegram_in", "telegram_hold", "telegram_pending",
  "telegram_delivery_parts", "telegram_failures", "telegram_update_failures",
  "rooms", "room_acks", "room_events", "room_tasks", "source_links", "notification_subscriptions", "routing_outcomes",
  "worker_capabilities", "bot_events", "bot_credentials", "bot_access", "agent_name_aliases", "threads", "reads", "task_request_aliases"]);
// drop_launch_approval_and_name_aliases and drop_unused_configuration remove these columns later in the chain.
const DROPPED_COLUMNS: Record<string, string[]> = { agents: ["launch_mode", "identity_revision", "seniority_overridden", "focus_overridden"],
  launch_requests: ["decided_by", "decided_at"], jobs: ["closed_at"] };

/** Every earlier row keeps its values, except the bot identity, which ends as a signed-out tombstone. */
function assertPreviousRowsPreserved(db: DatabaseSync, before: Record<string, unknown[]>): void {
  const after = rowsOf(db);
  for (const [table, rows] of Object.entries(before)) {
    if (DROPPED_LATER.has(table)) {
      assert.equal(after[table], undefined, `${table}: dropped`);
      continue;
    }
    const kept = table === "agents" ? rows.filter(row => (row as { id: string }).id !== "fixture-bot") : rows;
    const current = table === "agents" ? after[table]!.filter(row => (row as { id: string }).id !== "fixture-bot") : after[table];
    assert.equal(current?.length, kept.length, `${table}: no rows lost or added`);
    if (!kept.length) continue;
    const columns = Object.keys(kept[0] as object).filter(column => !DROPPED_COLUMNS[table]?.includes(column));
    const values = (row: unknown) => Object.fromEntries(columns.map(column => [column, (row as Record<string, unknown>)[column]]));
    // permission_profiles gives a template saved before profiles the unmanaged one, and changes nothing else of it;
    // drop_task_pause_and_dependencies drops the removed dependencies from a task's contract.
    const expected = table === "worker_templates" ? kept.map(row => {
      const template = values(row);
      return { ...template, spec: JSON.stringify({ ...JSON.parse(String(template.spec)), permissionProfile: "unmanaged" }) };
    }) : table === "task_records" ? kept.map(row => {
      const task = values(row), snapshot = JSON.parse(String(task.snapshot)) as { contract: Record<string, unknown> };
      delete snapshot.contract.dependencies;
      return { ...task, snapshot: JSON.stringify(snapshot) };
    }) : kept.map(values);
    assert.deepEqual(current!.map(values), expected, `${table}: existing values preserved`);
  }
  const bot = db.prepare("SELECT removed_at, token_hash FROM agents WHERE id = 'fixture-bot'").get()!;
  assert.notEqual(bot.removed_at, null, "the bot identity is a tombstone");
  assert.notEqual(bot.token_hash, "synthetic-bot-token-hash", "its credential no longer authenticates");
}

test("upstream terminal schema 31 upgrades without changing existing rows or terminal labels", t => {
  const db = previousSchema(t);
  applyMigrations(db, { target: 31 });
  db.prepare("UPDATE agents SET terminal_session = ? WHERE role = 'worker'").run("hm-fixture-worker");
  const before = rowsOf(db);
  assert.deepEqual(applyMigrations(db).map(m => m.name), MIGRATIONS.filter(m => m.version > 31).map(m => m.name));
  assert.equal(schemaVersion(db), LATEST_VERSION);
  assertPreviousRowsPreserved(db, before);
  assert.deepEqual(applyMigrations(db), []);
});

test("local Bot preview schema 31 gains terminal labels and loses its bot grants", t => {
  const db = previousSchema(t);
  // Reproduce the already-deployed preview, independently of the new migration ordering.
  botCapabilities(db);
  db.exec("PRAGMA user_version = 31");
  assert.equal(hasColumn(db, "agents", "terminal_session"), false);
  const channel = String(db.prepare("SELECT id FROM channels ORDER BY id LIMIT 1").get()!.id);
  db.prepare("UPDATE bot_access SET capabilities = ?, receive_channels = ?, definition_id = ?, revision = ?")
    .run('["receive","tools"]', JSON.stringify([channel]), "fixture-service", 7);
  const before = rowsOf(db);
  assert.deepEqual(applyMigrations(db).map(m => m.name), MIGRATIONS.filter(m => m.version > 31).map(m => m.name));
  assert.equal(schemaVersion(db), LATEST_VERSION);
  assertPreviousRowsPreserved(db, before);
  assert.ok(db.prepare("SELECT terminal_session FROM agents").all().every(row => row.terminal_session === null));
  const migrated = rowsOf(db);
  assert.deepEqual(applyMigrations(db), []);
  assert.deepEqual(rowsOf(db), migrated);
});

test("deployed fork schema 32 converges keeping terminal labels", t => {
  const db = previousSchema(t);
  applyMigrations(db, { target: 31 });
  botCapabilities(db);
  db.exec("PRAGMA user_version = 32");
  db.prepare("UPDATE agents SET terminal_session = ? WHERE role = 'worker'").run("hm-fixture-worker");
  db.prepare("UPDATE bot_access SET capabilities = '[]', revision = 11").run();
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'worker_templates'").get(), undefined);
  const before = rowsOf(db);
  applyMigrations(db);
  assert.equal(schemaVersion(db), LATEST_VERSION);
  assertPreviousRowsPreserved(db, before);
  assert.deepEqual(db.prepare("SELECT * FROM worker_templates").all(), []);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  const migrated = rowsOf(db);
  assert.deepEqual(applyMigrations(db), []);
  assert.deepEqual(rowsOf(db), migrated);
});

for (const version of [32, 33, 34, 35, 36, 37, 38]) {
  test(`upstream schema ${version} upgrades and preserves existing data`, t => {
    const db = previousSchema(t);
    applyMigrations(db, { target: version });
    const project = String(db.prepare("SELECT id FROM projects ORDER BY id LIMIT 1").get()!.id);
    db.prepare("INSERT INTO worker_templates VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("fixture-template", project, "fixture", 4, '{"label":"Existing template"}', 1, 2);
    const before = rowsOf(db);
    applyMigrations(db);
    assert.equal(schemaVersion(db), LATEST_VERSION);
    assertPreviousRowsPreserved(db, before);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.deepEqual(applyMigrations(db), []);
  });
}
