import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive } from "../hive.ts";
import { applyMigrations, LATEST_VERSION, MIGRATIONS, schemaVersion } from "./index.ts";

const BOT = "fixture-bot", RETIRED = "fixture-retired-bot";
const BRAIN = "24e0e763-966b-4951-80af-0cc8a1d7dbc6", ROOM = "149f1a26-aacf-496c-8e0e-1f4f9403727c";
const DROP = MIGRATIONS.find(m => m.name === "drop_project_bots")!.version;
const FIXTURE = readFileSync(new URL("../fixtures/storage/main-populated-v2.sql", import.meta.url), "utf8");

/**
 * The populated fixture at the last version with project bots: one active bot (a member of the private fixture room,
 * where it posted an observation and two progress updates in its thread), one already removed bot, and their rows.
 */
function seedBots(db: DatabaseSync): void {
  db.exec(FIXTURE);
  applyMigrations(db, { target: DROP - 1 });
  db.exec(`DELETE FROM bot_events; DELETE FROM bot_credentials; DELETE FROM bot_access;
    INSERT INTO agents (id, name, role, token_hash, online, last_seen_at, created_at, inbox_cursor, project_id, removed_at)
      SELECT '${BOT}', 'Feed', 'bot', 'synthetic-bot-token-hash', 1, 1, 1, 0, id, NULL FROM projects LIMIT 1;
    INSERT INTO agents (id, name, role, token_hash, online, last_seen_at, created_at, inbox_cursor, project_id, removed_at)
      SELECT '${RETIRED}', 'OldFeed', 'bot', 'retired-token-hash', 0, 1, 1, 0, id, 5 FROM projects LIMIT 1;
    INSERT INTO channel_members (channel_id, agent_id) VALUES ('general', '${BOT}'), ('general', '${RETIRED}'), ('${ROOM}', '${BOT}');
    INSERT INTO reads (agent_id, channel_id, last_read_seq) VALUES ('${BOT}', 'general', 1);
    INSERT INTO messages (id, channel_id, thread_id, author_id, body, kind, mentions, created_at)
      VALUES ('bot-observation', '${ROOM}', NULL, '${BOT}', 'Pipeline finished', 'chat', '[]', 1);
    INSERT INTO messages (id, channel_id, thread_id, author_id, body, kind, mentions, created_at, event_type)
      VALUES ('bot-progress-1', '${ROOM}', 'bot-observation', '${BOT}', 'Pipeline step one', 'chat', '[]', 2, 'progress'),
             ('bot-progress-2', '${ROOM}', 'bot-observation', '${BOT}', 'Pipeline step two', 'chat', '[]', 3, 'progress');
    UPDATE message_provenance SET source = 'bot' WHERE message_id LIKE 'bot-%';
    INSERT INTO bot_events (message_id, bot_id, channel_id, thread_id, event_id, metadata, payload_hash)
      VALUES ('bot-observation', '${BOT}', '${ROOM}', '', 'e1', '{"eventId":"e1"}', 'h');
    INSERT INTO bot_credentials (bot_id, revision, revoked) VALUES ('${BOT}', 2, 0);
    INSERT INTO bot_access (bot_id, capabilities, receive_channels, definition_id, revision) VALUES ('${BOT}', '["publish"]', '[]', NULL, 1);
    INSERT INTO attachments (id, message_id, name, mime, bytes, sha256, created_by, created_at)
      VALUES ('bot-draft', NULL, 'draft.txt', 'text/plain', 3, 'synthetic-sha', '${BOT}', 1),
             ('bot-sent', 'bot-observation', 'log.txt', 'text/plain', 3, 'synthetic-sha', '${BOT}', 1);
    INSERT INTO upload_reservations (id, actor_id, bytes, owner_pid, expires_at) VALUES ('bot-upload', '${BOT}', 3, 1, 1);`);
}

function withBots(t: TestContext): DatabaseSync {
  t.mock.timers.enable({ apis: ["Date"], now: Number(/^-- generated at (\d+)/.exec(FIXTURE)![1]) + 60_000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  seedBots(db);
  return db;
}

const others = (db: DatabaseSync) => db.prepare(`SELECT * FROM agents WHERE id NOT IN (?, ?) ORDER BY id`).all(BOT, RETIRED);

test("drop_project_bots drops the bot tables with their rows and retires every bot identity", t => {
  const db = withBots(t);
  const before = others(db);
  const retired = db.prepare("SELECT * FROM agents WHERE id = ?").get(RETIRED);
  assert.deepEqual(applyMigrations(db, { target: DROP }).map(m => m.name), ["drop_project_bots"]);
  assert.equal(schemaVersion(db), DROP);

  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'bot\\_%' ESCAPE '\\'").all(), []);
  const bot = db.prepare("SELECT role, removed_at, online, token_hash FROM agents WHERE id = ?").get(BOT)!;
  assert.equal(bot.removed_at, Date.now(), "the active bot becomes a tombstone");
  assert.equal(bot.online, 0);
  assert.match(String(bot.token_hash), /^[0-9a-f]{64}$/);
  assert.notEqual(bot.token_hash, "synthetic-bot-token-hash", "its credential no longer authenticates");
  assert.deepEqual({ ...db.prepare("SELECT * FROM agents WHERE id = ?").get(RETIRED) }, { ...retired, role: "worker" },
    "an earlier tombstone only loses the removed role");
  assert.deepEqual(db.prepare("SELECT DISTINCT role FROM agents ORDER BY role").all().map(row => row.role), ["brain", "human", "worker"],
    "no agent keeps the bot role");
  assert.deepEqual(others(db), before, "brains, workers and Human are untouched");

  assert.deepEqual(db.prepare("SELECT agent_id FROM channel_members WHERE agent_id IN (?, ?)").all(BOT, RETIRED), []);
  assert.deepEqual(db.prepare("SELECT agent_id FROM reads WHERE agent_id = ?").all(BOT), []);
  assert.deepEqual(db.prepare("SELECT id FROM upload_reservations WHERE actor_id = ?").all(BOT), []);
  assert.deepEqual(db.prepare("SELECT id FROM attachments WHERE created_by = ? ORDER BY id").all(BOT).map(row => row.id), ["bot-sent"],
    "an unsent upload goes, a posted file stays");
  assert.deepEqual(db.prepare("SELECT DISTINCT author_id FROM messages WHERE id LIKE 'bot-%'").all().map(row => row.author_id), [BOT],
    "the messages stay with their author");
  assert.deepEqual(db.prepare("SELECT DISTINCT source FROM message_provenance WHERE message_id LIKE 'bot-%'").all().map(row => row.source), ["hive"]);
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

test("after the upgrade, history, search, wait and the timeline show a former bot as a removed worker", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-drop-bots-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.db");
  const seed = new DatabaseSync(file);
  seedBots(seed);
  seed.close();
  const hive = new Hive(file, { routineBatchMs: 0 });
  t.after(() => hive.db.close());
  const brain = hive.identity.getAgent(BRAIN), human = hive.identity.getAgent("human");
  const author = { authorName: "Feed (removed)", authorRole: "worker" };

  assert.equal(hive.identity.getAgent(BOT).role, "worker");
  const root = hive.messageQueries.listMessages(brain, ROOM).messages.find(m => m.id === "bot-observation")!;
  assert.deepEqual({ authorName: root.authorName, authorRole: root.authorRole }, author);
  const thread = hive.messageQueries.listMessages(brain, ROOM, { threadId: "bot-observation" }).messages;
  assert.deepEqual(thread.map(m => [m.id, m.authorName, m.authorRole]),
    ["bot-observation", "bot-progress-1", "bot-progress-2"].map(id => [id, author.authorName, author.authorRole]));

  const hits = hive.messageQueries.searchMessages(brain, { q: "Pipeline" }).hits;
  assert.equal(hits.length, 3);
  assert.ok(hits.every(hit => hit.authorName === author.authorName && hit.authorRole === author.authorRole));

  const sessionId = hive.delivery.openInboxSession(brain, crypto.randomUUID());
  const mail = (await hive.delivery.wait(brain, 1, undefined, { compact: true, sessionId })).mail!.filter(m => m.from === author.authorName);
  assert.deepEqual(mail.map(m => [m.authorRole, m.body, m.count]), [
    ["worker", "Pipeline finished", undefined],
    ["worker", undefined, 2],
  ], "the untyped observation stays full; only progress from a worker is digested");

  const events = hive.timeline.trace(human, "bot-observation").events.filter(e => e.kind === "message");
  assert.deepEqual(events.map(e => e.kind === "message" ? [e.authorName, e.authorRole, e.source] : []),
    Array.from({ length: 3 }, () => [author.authorName, author.authorRole, "hive"]));
});
