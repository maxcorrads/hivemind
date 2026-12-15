import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { applyMigrations, LATEST_VERSION, MIGRATIONS, schemaVersion } from "./index.ts";

const BOT = "fixture-bot", RETIRED = "fixture-retired-bot";
const DROP = MIGRATIONS.find(m => m.name === "drop_project_bots")!.version;

/** A populated hive at the last version with project bots: one active bot, one already removed, and their rows. */
function withBots(t: TestContext): DatabaseSync {
  const sql = readFileSync(new URL("../fixtures/storage/main-populated-v2.sql", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["Date"], now: Number(/^-- generated at (\d+)/.exec(sql)![1]) + 60_000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(sql);
  applyMigrations(db, { target: DROP - 1 });
  db.exec(`DELETE FROM bot_events; DELETE FROM bot_credentials; DELETE FROM bot_access;
    INSERT INTO agents (id, name, role, token_hash, online, last_seen_at, created_at, inbox_cursor, project_id, removed_at)
      SELECT '${BOT}', 'Feed', 'bot', 'synthetic-bot-token-hash', 1, 1, 1, 0, id, NULL FROM projects LIMIT 1;
    INSERT INTO agents (id, name, role, token_hash, online, last_seen_at, created_at, inbox_cursor, project_id, removed_at)
      SELECT '${RETIRED}', 'OldFeed', 'bot', 'retired-token-hash', 0, 1, 1, 0, id, 5 FROM projects LIMIT 1;
    INSERT INTO channel_members (channel_id, agent_id) VALUES ('general', '${BOT}'), ('general', '${RETIRED}');
    INSERT INTO reads (agent_id, channel_id, last_read_seq) VALUES ('${BOT}', 'general', 1);
    INSERT INTO messages (id, channel_id, thread_id, author_id, body, kind, mentions, created_at)
      VALUES ('bot-observation', 'general', NULL, '${BOT}', 'Build finished', 'chat', '[]', 1);
    UPDATE message_provenance SET source = 'bot' WHERE message_id = 'bot-observation';
    INSERT INTO bot_events (message_id, bot_id, channel_id, thread_id, event_id, metadata, payload_hash)
      VALUES ('bot-observation', '${BOT}', 'general', '', 'e1', '{"eventId":"e1"}', 'h');
    INSERT INTO bot_credentials (bot_id, revision, revoked) VALUES ('${BOT}', 2, 0);
    INSERT INTO bot_access (bot_id, capabilities, receive_channels, definition_id, revision) VALUES ('${BOT}', '["publish"]', '[]', NULL, 1);
    INSERT INTO attachments (id, message_id, name, mime, bytes, sha256, created_by, created_at)
      VALUES ('bot-draft', NULL, 'draft.txt', 'text/plain', 3, 'synthetic-sha', '${BOT}', 1),
             ('bot-sent', 'bot-observation', 'log.txt', 'text/plain', 3, 'synthetic-sha', '${BOT}', 1);
    INSERT INTO upload_reservations (id, actor_id, bytes, owner_pid, expires_at) VALUES ('bot-upload', '${BOT}', 3, 1, 1);`);
  return db;
}

const agents = (db: DatabaseSync) => db.prepare(`SELECT * FROM agents WHERE role <> 'bot' ORDER BY id`).all();

test("drop_project_bots drops the bot tables with their rows and retires every bot identity", t => {
  const db = withBots(t);
  const others = agents(db);
  const retired = db.prepare("SELECT * FROM agents WHERE id = ?").get(RETIRED);
  assert.deepEqual(applyMigrations(db, { target: DROP }).map(m => m.name), ["drop_project_bots"]);
  assert.equal(schemaVersion(db), DROP);

  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'bot\\_%' ESCAPE '\\'").all(), []);
  const bot = db.prepare("SELECT removed_at, online, token_hash FROM agents WHERE id = ?").get(BOT)!;
  assert.equal(bot.removed_at, Date.now(), "the active bot becomes a tombstone");
  assert.equal(bot.online, 0);
  assert.match(String(bot.token_hash), /^[0-9a-f]{64}$/);
  assert.notEqual(bot.token_hash, "synthetic-bot-token-hash", "its credential no longer authenticates");
  assert.deepEqual(db.prepare("SELECT * FROM agents WHERE id = ?").get(RETIRED), retired, "an earlier tombstone is unchanged");
  assert.deepEqual(agents(db), others, "brains, workers and Human are untouched");

  assert.deepEqual(db.prepare("SELECT agent_id FROM channel_members WHERE agent_id IN (?, ?)").all(BOT, RETIRED), []);
  assert.deepEqual(db.prepare("SELECT agent_id FROM reads WHERE agent_id = ?").all(BOT), []);
  assert.deepEqual(db.prepare("SELECT id FROM upload_reservations WHERE actor_id = ?").all(BOT), []);
  assert.deepEqual(db.prepare("SELECT id FROM attachments WHERE created_by = ? ORDER BY id").all(BOT).map(row => row.id), ["bot-sent"],
    "an unsent upload goes, a posted file stays");
  assert.equal(db.prepare("SELECT author_id FROM messages WHERE id = 'bot-observation'").get()!.author_id, BOT,
    "the observation stays with its author");
  assert.equal(db.prepare("SELECT source FROM message_provenance WHERE message_id = 'bot-observation'").get()!.source, "hive");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  applyMigrations(db);
  assert.equal(schemaVersion(db), LATEST_VERSION);
});

test("drop_project_bots is a no-op once applied", t => {
  const db = withBots(t);
  applyMigrations(db);
  const rows = db.prepare("SELECT * FROM agents ORDER BY id").all();
  assert.deepEqual(applyMigrations(db), []);
  assert.deepEqual(db.prepare("SELECT * FROM agents ORDER BY id").all(), rows);
});
