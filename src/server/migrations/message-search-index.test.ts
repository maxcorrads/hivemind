import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ftsMatchExpression, SEARCH_BACKFILL_BYTES, SEARCH_MERGE_MAX_STEPS, searchIndexComplete, searchIndexStep } from "../services/message-search.ts";
import { allRows } from "../test-fixtures.ts";
import { applyMigrations, MIGRATIONS } from "./index.ts";
import { FTS5_REQUIRED, fts5Available, requireFts5 } from "./message-search-index.ts";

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
  assert.deepEqual(allRows(db, "message_search_backfill"), [{ singleton: 1, indexed_through: 0, last_seq: last, merge_steps: null }]);
  assert.equal(searchIndexComplete(db), false, "search keeps the index-free path until the backfill is done");

  // A message stored meanwhile is indexed by the trigger; one edited meanwhile is indexed early and not twice.
  db.prepare("INSERT INTO messages (id, channel_id, author_id, body, created_at) VALUES ('after-upgrade', 'general', 'human', 'posted after the upgrade', 2)").run();
  db.prepare("UPDATE messages SET body = 'edited before its batch' WHERE id = 'legacy-mention'").run();
  const indexed = db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?");
  const hits = (term: string) => (indexed.all(ftsMatchExpression([term])) as { rowid: number }[]).map(row => row.rowid);
  assert.equal(hits("posted after the upgrade").length, 1);
  assert.equal(hits("edited before its batch").length, 1);

  let steps = 0;
  while (searchIndexStep(db)) steps++;
  assert.ok(steps >= 2, "the fixture is indexed, then merged");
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

test("a backfill batch is bounded by text, not by a number of messages", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  applyMigrations(db);
  db.exec("INSERT INTO agents (id, name, role, token_hash, last_seen_at, created_at) VALUES ('author', 'Author', 'worker', 'x', 1, 1)");
  db.exec("INSERT INTO channels (id, name, type, created_by, created_at) VALUES ('room', 'room', 'public', 'author', 1)");
  const insert = db.prepare("INSERT INTO messages (id, channel_id, author_id, body, created_at) VALUES (?, 'room', 'author', ?, 1)");
  const long = 60_000;
  for (let i = 0; i < 20; i++) insert.run(`long-${i}`, `${i} ${"x".repeat(long)}`);
  // The marker an upgrade leaves: every message waits for the backfill.
  db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('delete-all')");
  db.exec("INSERT INTO message_search_backfill (singleton, indexed_through, last_seq) SELECT 1, 0, MAX(seq) FROM messages");
  const through: number[] = [];
  while (searchIndexStep(db)) {
    const row = db.prepare("SELECT indexed_through, merge_steps FROM message_search_backfill").get() as { indexed_through: number; merge_steps: number | null };
    if (row.merge_steps === null) through.push(row.indexed_through);
  }
  const perBatch = Math.ceil(SEARCH_BACKFILL_BYTES / long);
  assert.equal(through.length, Math.ceil(20 / perBatch), "each batch stops once it holds the byte budget");
  assert.deepEqual(through.map((seq, i) => seq - (through[i - 1] ?? 0)).slice(0, -1).every(n => n === perBatch), true);
});

test("the merge keeps its phase across steps and ends while messages keep arriving", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  applyMigrations(db);
  db.exec("INSERT INTO agents (id, name, role, token_hash, last_seen_at, created_at) VALUES ('author', 'Author', 'worker', 'x', 1, 1)");
  db.exec("INSERT INTO channels (id, name, type, created_by, created_at) VALUES ('room', 'room', 'public', 'author', 1)");
  const insert = db.prepare("INSERT INTO messages (id, channel_id, author_id, body, created_at) VALUES (?, 'room', 'author', ?, 1)");
  let n = 0;
  // Many small segments, as messages stored one transaction at a time leave them.
  for (let i = 0; i < 300; i++) insert.run(`m-${n++}`, `message ${n} about deploy number ${n % 17}`);
  db.exec("INSERT INTO message_search_backfill (singleton, indexed_through, last_seq) SELECT 1, MAX(seq), MAX(seq) FROM messages");
  const phases: Array<number | null> = [];
  let steps = 0;
  while (searchIndexStep(db)) {
    steps++;
    phases.push((db.prepare("SELECT merge_steps FROM message_search_backfill").get() as { merge_steps: number | null }).merge_steps);
    // A message between two steps, as the server stores them meanwhile.
    insert.run(`m-${n++}`, `stored during the merge ${n}`);
    assert.ok(steps < SEARCH_MERGE_MAX_STEPS, "the merge ends");
  }
  assert.ok(steps < 50, `the merge ended after ${steps} steps`);
  assert.deepEqual(phases, phases.map((_, i) => i + 1), "one negative merge, then positive ones counted");
  assert.equal(db.prepare("SELECT 1 FROM message_search_backfill").get(), undefined);
});

test("a SQLite without FTS5 is refused with the Node version to use, before anything is written", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  assert.equal(fts5Available(db), true, "this Node's SQLite has FTS5");
  assert.throws(() => requireFts5(db, () => false), (error: Error) => error.message.startsWith(FTS5_REQUIRED) &&
    error.message.includes(process.version));
  assert.equal(FTS5_REQUIRED, "Hivemind needs Node 24 or later (its SQLite must include FTS5)");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get()!.n, 0, "nothing is written");
});
