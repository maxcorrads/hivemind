import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { applyMigrations, MIGRATIONS } from "./index.ts";

test("question_sets_escalated adds a partial index of the escalated requests, which the statistics' read uses", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  db.exec(readFileSync(new URL("../fixtures/storage/main-populated-v2.sql", import.meta.url), "utf8"));
  const version = MIGRATIONS.find(m => m.name === "question_sets_escalated")!.version;
  applyMigrations(db, { target: version - 1 });
  const before = db.prepare("SELECT * FROM question_sets ORDER BY rowid").all();
  assert.deepEqual(applyMigrations(db, { target: version }).map(m => m.name), ["question_sets_escalated"]);
  assert.deepEqual(db.prepare("SELECT * FROM question_sets ORDER BY rowid").all(), before);
  assert.match(String((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_question_sets_escalated'").get() as { sql: string }).sql),
    /ON question_sets\(escalated_at\) WHERE escalated_at IS NOT NULL$/);
  const plan = (db.prepare("EXPLAIN QUERY PLAN SELECT message_id FROM question_sets WHERE created_at >= 1 OR escalated_at >= 1")
    .all() as { detail: string }[]).map(row => row.detail).join("\n");
  assert.match(plan, /USING INDEX idx_question_sets_escalated \(escalated_at>\?\)/);
  assert.deepEqual(applyMigrations(db, { target: version }), []);
});
