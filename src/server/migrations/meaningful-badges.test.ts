import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { applyMigrations, MIGRATIONS } from "./index.ts";

test("meaningful badges add channel mutes and the indexes For you and settled threads read, keeping every message", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  db.exec(readFileSync(new URL("../fixtures/storage/main-populated-v2.sql", import.meta.url), "utf8"));
  const version = MIGRATIONS.find(m => m.name === "meaningful_badges")!.version;
  applyMigrations(db, { target: version - 1 });
  const before = db.prepare("SELECT * FROM messages ORDER BY seq").all();
  assert.deepEqual(applyMigrations(db, { target: version }).map(m => m.name), ["meaningful_badges"]);
  assert.deepEqual(db.prepare("SELECT * FROM messages ORDER BY seq").all(), before);
  const columns = (index: string) => (db.prepare(`PRAGMA index_xinfo(${index})`).all() as { name: string | null; key: number }[])
    .filter(column => column.key).map(column => column.name);
  assert.deepEqual(columns("idx_messages_unread_cover"), ["channel_id", "seq", "author_id", "thread_id", "event_type", "id", "mentions", "recipients"]);
  assert.deepEqual(columns("idx_task_records_settled"), ["id", null, "job_id"], "the middle column is the task state expression");
  // A mute moves the read revision, like a receipt, so an older read state cannot undo it.
  const revision = () => (db.prepare("SELECT revision FROM ui_read_revision").get() as { revision: number }).revision;
  const channel = (db.prepare("SELECT id FROM channels LIMIT 1").get() as { id: string }).id;
  const start = revision();
  db.prepare("INSERT INTO channel_mutes (agent_id, channel_id, muted_at) VALUES ('human', ?, 1)").run(channel);
  db.prepare("DELETE FROM channel_mutes WHERE agent_id = 'human'").run();
  assert.equal(revision(), start + 2);
  assert.deepEqual(applyMigrations(db, { target: version }), []);
});
