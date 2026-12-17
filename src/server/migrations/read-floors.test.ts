import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { applyMigrations, MIGRATIONS } from "./index.ts";

test("read_floors counts each receipt that goes and each message that moves channel, in both revisions, and changes no row (#538)", t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  db.exec(readFileSync(new URL("../fixtures/storage/main-populated-v2.sql", import.meta.url), "utf8"));
  const version = MIGRATIONS.find(m => m.name === "read_floors")!.version;
  applyMigrations(db, { target: version - 1 });
  const rows = () => ["messages", "message_reads"].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const state = () => Object.assign({}, db.prepare("SELECT * FROM ui_read_revision").get());
  const before = rows(), { revision } = state();
  assert.deepEqual(applyMigrations(db, { target: version }).map(m => m.name), ["read_floors"]);
  assert.deepEqual(rows(), before);
  assert.deepEqual(state(), { singleton: 1, revision, floor_revision: 0 });

  const message = db.prepare("SELECT id, channel_id FROM messages WHERE channel_id = 'general' ORDER BY seq LIMIT 1").get() as
    { id: string; channel_id: string };
  const step = (sql: string, ...args: string[]) => {
    const start = state();
    db.prepare(sql).run(...args);
    const end = state();
    return { revision: Number(end.revision) - Number(start.revision), floors: Number(end.floor_revision) - Number(start.floor_revision) };
  };
  // A receipt written moves only the read revision; one that goes moves both.
  assert.deepEqual(step("INSERT INTO message_reads (agent_id, message_id) VALUES ('human', ?)", message.id), { revision: 1, floors: 0 });
  assert.deepEqual(step("DELETE FROM message_reads WHERE agent_id = 'human' AND message_id = ?", message.id), { revision: 1, floors: 1 });
  // A message moved to another channel moves both, whoever moves it; one that stays where it is, or changes otherwise,
  // moves neither.
  assert.deepEqual(step("UPDATE messages SET channel_id = 'brains' WHERE id = ?", message.id), { revision: 1, floors: 1 });
  assert.deepEqual(step("UPDATE messages SET channel_id = 'brains' WHERE id = ?", message.id), { revision: 0, floors: 0 });
  assert.deepEqual(step("UPDATE messages SET body = 'edited' WHERE id = ?", message.id), { revision: 0, floors: 0 });
  assert.deepEqual(applyMigrations(db, { target: version }), []);
});
