import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ftsMatchExpression, searchIndexComplete, searchIndexStep } from "../services/message-search.ts";
import { allRows } from "../test-fixtures.ts";
import { applyMigrations, MIGRATIONS } from "./index.ts";

test("the search index migration only records the backfill; the steps then index every message and drop the marker", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  db.exec(readFileSync(new URL("../fixtures/storage/main-populated-v2.sql", import.meta.url), "utf8"));
  const version = MIGRATIONS.find(m => m.name === "message_search_index")!.version;
  applyMigrations(db, { target: version - 1 });
  db.prepare("INSERT INTO messages (id, channel_id, author_id, body, mentions, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("legacy-mention", "general", "human", "written before the index", "not json", 1);
  const before = db.prepare("SELECT * FROM messages ORDER BY seq").all();
  assert.ok(before.length > 1, "the fixture has messages to backfill");
  const last = Math.max(...before.map(row => Number(row.seq)));
  assert.deepEqual(applyMigrations(db, { target: version }).map(m => m.name), ["message_search_index"]);
  assert.deepEqual(db.prepare("SELECT * FROM messages ORDER BY seq").all(), before);
  assert.deepEqual(allRows(db, "message_search_backfill"), [{ singleton: 1, indexed_through: 0, last_seq: last }]);
  assert.equal(searchIndexComplete(db), false, "search keeps the index-free path until the backfill is done");

  // A message stored meanwhile is indexed by the trigger; one edited meanwhile is indexed early and not twice.
  db.prepare("INSERT INTO messages (id, channel_id, author_id, body, created_at) VALUES ('after-upgrade', 'general', 'human', 'posted after the upgrade', 2)").run();
  db.prepare("UPDATE messages SET body = 'edited before its batch' WHERE id = 'legacy-mention'").run();
  const indexed = db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?");
  const hits = (term: string) => (indexed.all(ftsMatchExpression([term])) as { rowid: number }[]).map(row => row.rowid);
  assert.equal(hits("posted after the upgrade").length, 1);
  assert.equal(hits("edited before its batch").length, 1);

  let steps = 0;
  while (searchIndexStep(db, 3)) steps++;
  assert.ok(steps > before.length / 3, "the fixture is indexed in several batches, then merged");
  assert.equal(searchIndexComplete(db), true);
  assert.equal(db.prepare("SELECT 1 FROM message_search_backfill").get(), undefined, "the marker is gone");
  assert.equal(hits("edited before its batch").length, 1, "re-indexed once, not twice");
  assert.deepEqual(hits("written before the index"), []);

  const rows = db.prepare(`SELECT m.seq, CAST(m.body AS BLOB) AS body, a.name AS author FROM messages m
    LEFT JOIN agents a ON a.id = m.author_id`).all() as { seq: number; body: Uint8Array; author: string | null }[];
  for (const row of rows) {
    for (const text of [Buffer.from(row.body).toString("utf8"), row.author ?? ""]) {
      const term = [...text].slice(0, 12).join("");
      if (!ftsMatchExpression([term])) continue;
      assert.ok(hits(term).includes(row.seq), `message ${row.seq} is indexed`);
    }
  }
  assert.equal(searchIndexStep(db), false, "nothing left to do");
  assert.deepEqual(applyMigrations(db, { target: version }), []);
});

test("a new hive has the search index and its triggers from the start, with nothing to backfill", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  applyMigrations(db);
  const objects = (db.prepare("SELECT type, name FROM sqlite_master WHERE name LIKE 'messages_fts%' ORDER BY name").all() as
    { type: string; name: string }[]).map(row => `${row.type} ${row.name}`);
  for (const name of ["table messages_fts", "trigger messages_fts_insert", "trigger messages_fts_update", "trigger messages_fts_delete",
    "trigger messages_fts_agent_name", "trigger messages_fts_channel_name"]) assert.ok(objects.includes(name), name);
  assert.equal(db.prepare("SELECT 1 FROM message_search_backfill").get(), undefined);
  assert.equal(searchIndexComplete(db), true);
});
