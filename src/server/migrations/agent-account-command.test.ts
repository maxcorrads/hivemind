import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { applyMigrations, LATEST_VERSION, MIGRATIONS, schemaVersion } from "./index.ts";
import { columns, hasColumn } from "./schema.ts";

// agent_account_command on a populated previous-release hive: the fixture (every table has rows) is brought to the
// previous release's schema and given accounts, then only the new step runs.
const fixtures = path.join(path.dirname(new URL(import.meta.url).pathname), "../fixtures/storage");
const VERSION = MIGRATIONS.find(m => m.name === "agent_account_command")!.version;

function rowsOf(db: DatabaseSync): Record<string, Array<Record<string, unknown>>> {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(row => row.name);
  return Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map(row => ({ ...row }))]));
}

function previousRelease(t: TestContext) {
  const sql = readFileSync(path.join(fixtures, "main-populated-v2.sql"), "utf8");
  t.mock.timers.enable({ apis: ["Date"], now: Number(/^-- generated at (\d+)/.exec(sql)![1]) + 60_000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(sql);
  applyMigrations(db, { target: VERSION - 1 });
  db.exec(`INSERT INTO agent_accounts (id, driver, label, position, home_path, shadow_path, revision, last_selected_at, created_at, updated_at) VALUES
    ('a1', 'codex', 'Codex work', 0, '~/.codex-work', '', 3, 77, 1, 2),
    ('a2', 'claude', 'Claude personal', 0, '', '~/.claude-personal', 1, NULL, 1, 1);
    INSERT INTO agent_account_policies (driver, policy, revision, updated_at) VALUES ('codex', 'balanced', 2, 5);
    INSERT INTO agent_account_usage (account_id, plan, windows, last_attempt_at) VALUES ('a1', 'subscription', '[]', 9);`);
  return db;
}

test("agent_account_command adds an empty command to every account and keeps every row", t => {
  const db = previousRelease(t);
  assert.equal(hasColumn(db, "agent_accounts", "command"), false);
  const before = rowsOf(db);

  assert.deepEqual(applyMigrations(db, { target: VERSION }).map(m => m.name), ["agent_account_command"]);
  assert.equal(schemaVersion(db), VERSION);
  const { agent_accounts: accounts, ...rest } = rowsOf(db), { agent_accounts: accountsBefore, ...restBefore } = before;
  assert.deepEqual(rest, restBefore, "every other row is kept, the policies and the usage among them");
  assert.equal(accounts!.length, 2);
  // '' is the driver's own command: an account runs codex or claude exactly as it did before the column.
  assert.deepEqual(accounts, accountsBefore!.map(row => ({ ...row, command: "" })));
  const column = columns(db, "agent_accounts").find(candidate => candidate.name === "command")!;
  assert.deepEqual([column.type, column.notnull], ["TEXT", 1]);
  applyMigrations(db);
  assert.equal(schemaVersion(db), LATEST_VERSION);
});

test("agent_account_command runs again without touching a command Human set", t => {
  const db = previousRelease(t);
  applyMigrations(db, { target: VERSION });
  db.exec("UPDATE agent_accounts SET command = 'codex-work' WHERE id = 'a1'");
  const before = rowsOf(db);
  MIGRATIONS.find(m => m.name === "agent_account_command")!.up(db);
  assert.deepEqual(rowsOf(db), before);
  // A new account without the column in its INSERT gets the driver's own.
  db.exec("INSERT INTO agent_accounts (id, driver, label, position, created_at, updated_at) VALUES ('a3', 'codex', 'Codex new', 1, 1, 1)");
  assert.equal(db.prepare("SELECT command FROM agent_accounts WHERE id = 'a3'").get()!.command, "");
});
