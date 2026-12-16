import type { DatabaseSync } from "node:sqlite";
import { hasTable } from "./schema.ts";

/**
 * The text a message is found by besides its body (docs/search.md): its author's name, its channel's name and the
 * names of the agents it mentions. `m` is the messages row (`NEW`, or an alias in a SELECT). Names never change today;
 * the rename triggers below re-index the affected messages should that ever happen.
 */
function searchNamesSql(m: string): string {
  return `coalesce((SELECT name FROM agents WHERE id = ${m}.author_id), '') || ' ' ||
    coalesce((SELECT name FROM channels WHERE id = ${m}.channel_id), '') || ' ' ||
    coalesce((SELECT group_concat(ma.name, ' ') FROM json_each(CASE WHEN json_valid(${m}.mentions) THEN ${m}.mentions END) j
      JOIN agents ma ON ma.id = j.value), '')`;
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
 * - `names` indexes the author, channel and mentioned agents' names, which a term may match instead of the body.
 *
 * The triggers keep it in step with inserts, edits, moves and deletes from now on. Visibility (project, channels,
 * archive) is not indexed: the query applies it from `messages` and `channels` at search time.
 *
 * The messages already stored are not indexed here: tokenizing them all would hold up startup for seconds on a large
 * hive. `message_search_backfill` records the work left instead: the server indexes the messages up to `last_seq`
 * in small batches after it starts (services/message-search.ts), then merges the index, and deletes the row. Search
 * keeps its index-free path until `indexed_through` reaches `last_seq`. A hive without messages has nothing to fill.
 */
export function messageSearchIndex(db: DatabaseSync): void {
  const built = hasTable(db, "messages_fts");
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    body, names, content='', contentless_delete=1, tokenize='trigram', detail=none
  )`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, body, names) VALUES (NEW.seq, NEW.body, ${searchNamesSql("NEW")});
  END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = OLD.seq;
  END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE OF seq, body, author_id, channel_id, mentions ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = OLD.seq;
    INSERT INTO messages_fts(rowid, body, names) VALUES (NEW.seq, NEW.body, ${searchNamesSql("NEW")});
  END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS messages_fts_agent_name AFTER UPDATE OF name ON agents WHEN OLD.name IS NOT NEW.name BEGIN
    DELETE FROM messages_fts WHERE rowid IN (SELECT seq FROM messages WHERE author_id = NEW.id OR instr(mentions, NEW.id) > 0);
    INSERT INTO messages_fts(rowid, body, names) SELECT m.seq, m.body, ${searchNamesSql("m")} FROM messages m
      WHERE m.author_id = NEW.id OR instr(m.mentions, NEW.id) > 0;
  END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS messages_fts_channel_name AFTER UPDATE OF name ON channels WHEN OLD.name IS NOT NEW.name BEGIN
    DELETE FROM messages_fts WHERE rowid IN (SELECT seq FROM messages WHERE channel_id = NEW.id);
    INSERT INTO messages_fts(rowid, body, names) SELECT m.seq, m.body, ${searchNamesSql("m")} FROM messages m
      WHERE m.channel_id = NEW.id;
  END`);
  db.exec(`CREATE TABLE IF NOT EXISTS message_search_backfill (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    indexed_through INTEGER NOT NULL,
    last_seq INTEGER NOT NULL
  )`);
  if (built) return;
  const last = (db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM messages").get() as { seq: number }).seq;
  if (last > 0) db.prepare("INSERT INTO message_search_backfill (singleton, indexed_through, last_seq) VALUES (1, 0, ?)").run(last);
}

/** What the index holds for the messages row `m`, as the SELECT list `rowid, body, names` (the backfill's batches). */
export function searchIndexColumns(m: string): string {
  return `${m}.seq, ${m}.body, ${searchNamesSql(m)}`;
}
