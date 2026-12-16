import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OPEN_TASK_SQL } from "../services/rows.ts";
import { applyMigrations, MIGRATIONS } from "./index.ts";

const indexes = (db: DatabaseSync) => new Map((db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
  .all() as { name: string; sql: string }[]).map(row => [row.name, row.sql]));
const plan = (db: DatabaseSync, sql: string) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(row => row.detail).join("\n");

test("hot query indexes keep every row, replace the redundant indexes and match the statements that need them", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  db.exec(readFileSync(new URL("../fixtures/storage/main-populated-v2.sql", import.meta.url), "utf8"));
  const version = MIGRATIONS.find(m => m.name === "hot_query_indexes")!.version;
  applyMigrations(db, { target: version - 1 });
  const tables = ["task_records", "agents", "launcher_commands", "messages"];
  const before = tables.map(name => db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all());
  assert.deepEqual(applyMigrations(db, { target: version }).map(m => m.name), ["hot_query_indexes"]);
  assert.deepEqual(tables.map(name => db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()), before);

  const after = indexes(db);
  for (const name of ["task_open", "idx_task_updated_page", "idx_launcher_commands_request", "idx_agents_token", "idx_agents_live",
    "idx_agents_lname", "idx_tasks_job_state"]) assert.ok(after.has(name), name);
  for (const name of ["idx_tasks_job", "idx_messages_thread", "idx_messages_channel_seq"]) assert.ok(!after.has(name), name);
  // SQLite uses a partial index only in a query that contains its WHERE term: the services write it as OPEN_TASK_SQL.
  assert.ok(after.get("task_open")!.replace(/\s+/g, " ").endsWith(`WHERE ${OPEN_TASK_SQL}`));
  assert.match(plan(db, `SELECT id FROM task_records WHERE ${OPEN_TASK_SQL} ORDER BY CAST(json_extract(snapshot,'$.updatedAt') AS INTEGER) DESC`),
    /^SCAN task_records USING INDEX task_open$/);

  // The wider message indexes serve what the dropped ones did: a thread's replies and a channel's messages after a seq.
  assert.match(plan(db, "SELECT seq FROM messages WHERE thread_id = 'root' ORDER BY seq"),
    /SEARCH messages USING (?:COVERING )?INDEX idx_messages_thread_author_seq \(thread_id=\?\)/);
  assert.match(plan(db, "SELECT seq, author_id FROM messages WHERE channel_id = 'general' AND seq > 0 ORDER BY seq"),
    /SEARCH messages USING COVERING INDEX idx_messages_unread_cover \(channel_id=\? AND seq>\?\)/);
  assert.match(plan(db, "SELECT state FROM launcher_commands WHERE request_id = 'r' AND kind = 'kill' ORDER BY rowid DESC LIMIT 1"),
    /SEARCH launcher_commands USING INDEX idx_launcher_commands_request \(request_id=\? AND kind=\?\)/);
  assert.deepEqual(applyMigrations(db, { target: version }), []);
});
