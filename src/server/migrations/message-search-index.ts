import type { DatabaseSync } from "node:sqlite";
import { hasTable } from "./schema.ts";

/**
 * The text a message is found by besides its body (docs/search.md): its author's name, its channel's name, the names of
 * the agents it mentions, its attachments' names and its reactions. `m` is the messages row (`NEW`, or an alias in a
 * SELECT). The triggers below index a message again when any of these change.
 */
function searchNamesSql(m: string): string {
  return `coalesce((SELECT name FROM agents WHERE id = ${m}.author_id), '') || ' ' ||
    coalesce((SELECT name FROM channels WHERE id = ${m}.channel_id), '') || ' ' ||
    coalesce((SELECT group_concat(ma.name, ' ') FROM json_each(CASE WHEN json_valid(${m}.mentions) THEN ${m}.mentions END) j
      JOIN agents ma ON ma.id = j.value), '') || ' ' ||
    coalesce((SELECT group_concat(att.name, ' ') FROM attachments att WHERE att.message_id = ${m}.id), '') || ' ' ||
    coalesce((SELECT group_concat(r.emoji, ' ') FROM reactions r WHERE r.message_id = ${m}.id), '')`;
}

/** What the index holds for the messages row `m`, as the SELECT list `rowid, body, names` (the backfill's batches). */
export function searchIndexColumns(m: string): string {
  return `${m}.seq, ${m}.body, ${searchNamesSql(m)}`;
}

/** Indexes the message with id `id` (an SQL expression; NULL does nothing) again, after what it is found by changed. */
function reindex(id: string): string {
  return `DELETE FROM messages_fts WHERE rowid = (SELECT seq FROM messages WHERE id = ${id});
    INSERT INTO messages_fts(rowid, body, names) SELECT ${searchIndexColumns("m")} FROM messages m WHERE m.id = ${id};`;
}

/** The kind of FTS5 table the index is. */
const FTS_OPTIONS = "content='', contentless_delete=1, tokenize='trigram', detail=none";

export const FTS5_REQUIRED = "Hivemind needs Node 24 or later (its SQLite must include FTS5)";

/**
 * True when this SQLite has FTS5 (its `fts5_source_id()` function answers) in a version with the `trigram` tokenizer
 * (3.34) and `contentless_delete` (3.43), as the SQLite bundled with Node 24 does (the macOS apps bundle 24.21).
 */
export function fts5Available(db: DatabaseSync): boolean {
  try {
    const { version } = db.prepare("SELECT fts5_source_id() AS source, sqlite_version() AS version").get() as { version: string };
    const [major = 0, minor = 0] = version.split(".").map(Number);
    return major > 3 || (major === 3 && minor >= 43);
  } catch {
    return false;
  }
}

/**
 * Refuses a SQLite that cannot keep the search index, before anything writes to the hive: without FTS5, the first
 * stored message would fail with `no such module: fts5`. `probe` stands in for the SQLite check in tests.
 */
export function requireFts5(db: DatabaseSync, probe: (db: DatabaseSync) => boolean = fts5Available): void {
  if (probe(db)) return;
  const { version } = db.prepare("SELECT sqlite_version() AS version").get() as { version: string };
  throw new Error(`${FTS5_REQUIRED}; this is Node ${process.version} with SQLite ${version}, without FTS5.`);
}

/**
 * Message search (docs/search.md): an FTS5 index of every message, so a search reads the messages that contain the
 * terms instead of every message of the project.
 *
 * - `trigram` keeps the substring semantics of the LIKE search it replaces: a term of three characters or more
 *   matches inside words, identifiers and paths, case-insensitively for ASCII as before, accents included as typed.
 * - `detail=none` stores only which messages hold each trigram, not where: a quarter of the size of a full trigram index.
 *   A term becomes the AND of its trigrams, a superset that the query then checks with the exact LIKE of before.
 * - Contentless (`content=''`): the text stays only in `messages`. `contentless_delete=1` lets the triggers delete a
 *   row by rowid alone, so the index never depends on reproducing the values it was given.
 * - `names` indexes the author's, channel's, mentioned agents' and attachments' names and the reactions, which a term
 *   may match instead of the body. The triggers on attachments and reactions index their message again.
 *
 * The messages already stored are not indexed here: tokenizing them all would hold up startup for seconds on a large
 * hive. `message_search_backfill` records the work left instead (the messages up to `last_seq`, then, with
 * `merge_steps` set, merging the index); the server does it after it starts (services/message-search.ts) and deletes
 * the row. A hive without messages has nothing to fill.
 */
export function messageSearchIndex(db: DatabaseSync): void {
  requireFts5(db);
  const built = hasTable(db, "messages_fts");
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(body, names, ${FTS_OPTIONS})`);
  const triggers: Record<string, string> = {
    messages_fts_insert: `AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, body, names) VALUES (NEW.seq, NEW.body, ${searchNamesSql("NEW")}); END`,
    messages_fts_delete: `AFTER DELETE ON messages BEGIN DELETE FROM messages_fts WHERE rowid = OLD.seq; END`,
    messages_fts_update: `AFTER UPDATE OF seq, body, author_id, channel_id, mentions ON messages BEGIN
      DELETE FROM messages_fts WHERE rowid = OLD.seq;
      INSERT INTO messages_fts(rowid, body, names) VALUES (NEW.seq, NEW.body, ${searchNamesSql("NEW")}); END`,
    messages_fts_agent_name: `AFTER UPDATE OF name ON agents WHEN OLD.name IS NOT NEW.name BEGIN
      DELETE FROM messages_fts WHERE rowid IN (SELECT seq FROM messages WHERE author_id = NEW.id OR instr(mentions, NEW.id) > 0);
      INSERT INTO messages_fts(rowid, body, names) SELECT ${searchIndexColumns("m")} FROM messages m
        WHERE m.author_id = NEW.id OR instr(m.mentions, NEW.id) > 0; END`,
    messages_fts_channel_name: `AFTER UPDATE OF name ON channels WHEN OLD.name IS NOT NEW.name BEGIN
      DELETE FROM messages_fts WHERE rowid IN (SELECT seq FROM messages WHERE channel_id = NEW.id);
      INSERT INTO messages_fts(rowid, body, names) SELECT ${searchIndexColumns("m")} FROM messages m WHERE m.channel_id = NEW.id; END`,
    messages_fts_attachment_insert: `AFTER INSERT ON attachments WHEN NEW.message_id IS NOT NULL BEGIN ${reindex("NEW.message_id")} END`,
    messages_fts_attachment_update: `AFTER UPDATE OF message_id, name ON attachments
      WHEN OLD.message_id IS NOT NEW.message_id OR OLD.name IS NOT NEW.name BEGIN ${reindex("OLD.message_id")} ${reindex("NEW.message_id")} END`,
    messages_fts_attachment_delete: `AFTER DELETE ON attachments WHEN OLD.message_id IS NOT NULL BEGIN ${reindex("OLD.message_id")} END`,
    messages_fts_reaction_insert: `AFTER INSERT ON reactions BEGIN ${reindex("NEW.message_id")} END`,
    messages_fts_reaction_delete: `AFTER DELETE ON reactions BEGIN ${reindex("OLD.message_id")} END`,
  };
  for (const [name, body] of Object.entries(triggers)) db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} ${body}`);
  db.exec(`CREATE TABLE IF NOT EXISTS message_search_backfill (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    indexed_through INTEGER NOT NULL,
    last_seq INTEGER NOT NULL,
    merge_steps INTEGER
  )`);
  if (built) return;
  const last = (db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM messages").get() as { seq: number }).seq;
  if (last > 0) db.prepare("INSERT INTO message_search_backfill (singleton, indexed_through, last_seq) VALUES (1, 0, ?)").run(last);
}
