import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { likeNeedle } from "../../shared/search-query.ts";
import type { ChannelType } from "../../shared/types.ts";
import { searchIndexColumns } from "../migrations/message-search-index.ts";

/** Terms shorter than this have no trigram and cannot use the index (docs/search.md). */
export const SEARCH_INDEXED_MIN = 3;
/** A longer term asks the index for this many of its trigrams: any subset still finds every match. */
export const SEARCH_TRIGRAMS_PER_TERM = 24;
/** A scope with at most this many messages is searched by reading them all, without the index. */
export const SEARCH_SCAN_SCOPE = 2_000;
/** A query of short terms only first scans this many of the newest seqs, which usually fills the page. */
export const SEARCH_SHORT_WINDOW = 5_000;

/** Messages (by seq) one backfill step indexes: a few tens of milliseconds of work. */
export const SEARCH_BACKFILL_BATCH = 500;
/** Index pages one merge step rewrites once the backfill is done. */
export const SEARCH_MERGE_PAGES = 250;

export type SearchScope = {
  projectId: string;
  /** A condition on the channel aliased `c` that the actor may search; null when every channel of the project is. */
  channels: { sql: string; args: SQLInputValue[] } | null;
};

/** A hit with its channel's name and type, which the result shows. */
export type SearchRow = { id: string; seq: number; channelName: string; channelType: ChannelType };
const HIT = "m.id, m.seq, c.name AS channelName, c.type AS channelType";

/** True when the trigram index can serve `token`: it has at least one trigram. */
export function isIndexedTerm(token: string): boolean {
  return [...token].length >= SEARCH_INDEXED_MIN;
}

/** The distinct trigrams of `token` (case-folded for ASCII, as the index folds them), at most `max`, spread over it. */
export function termTrigrams(token: string, max = SEARCH_TRIGRAMS_PER_TERM): string[] {
  const chars = [...token];
  const all: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i + SEARCH_INDEXED_MIN <= chars.length; i++) {
    const gram = chars.slice(i, i + SEARCH_INDEXED_MIN).join("");
    const key = gram.toLowerCase();
    if (!seen.has(key)) { seen.add(key); all.push(gram); }
  }
  if (all.length <= max) return all;
  return Array.from({ length: max }, (_, i) => all[Math.round((i * (all.length - 1)) / (max - 1))]!);
}

/** FTS5 quoting: inside double quotes every character is literal and `"` is doubled, so no query syntax survives. */
export function ftsString(text: string): string {
  return `"${text.replace(/"/g, '""')}"`;
}

/**
 * The MATCH expression for the indexed terms: the AND of their quoted trigrams. Messages that contain a term contain
 * all its trigrams, so this finds a superset of the matches; the query then checks each candidate exactly.
 * Null when no term is long enough.
 */
export function ftsMatchExpression(tokens: readonly string[]): string | null {
  const grams = [...new Set(tokens.filter(isIndexedTerm).flatMap(token => termTrigrams(token)))];
  return grams.length ? grams.map(ftsString).join(" AND ") : null;
}

type Term = { token: string; like: string; agentIds: string[]; seq: number | null };

/**
 * Finds the newest messages in `scope` that match every token, below `before`, at most `limit` (newest first).
 *
 * A message matches a token when the token is a case-insensitive (ASCII) substring of its body, author name, channel
 * name, an attachment name, a reaction, the name of an agent it mentions, or, for digits, equals its seq. The exact
 * check is the LIKE of before; the index only narrows which messages it runs on:
 *
 * - A scope of at most SEARCH_SCAN_SCOPE messages (a small project, one channel, an agent's few channels) is read
 *   whole through its channels: cheaper than walking index matches that mostly belong to other projects.
 * - Otherwise, with a term of three characters or more, the candidates are the index matches of all such terms (newest
 *   first, stopping at the page) plus the few messages whose attachment, reaction or seq matched one of them.
 * - With short terms only, or while the index is still being filled (`indexed` false), the newest messages are
 *   scanned, first a window, then the rest of the scope through its channels if the window did not fill the page.
 */
export function findMessages(db: DatabaseSync, tokens: readonly string[], scope: SearchScope, before: number, limit: number,
  options: { indexed: boolean } = { indexed: true }): SearchRow[] {
  const terms = tokens.map(token => resolveTerm(db, token));
  const scopeArgs: SQLInputValue[] = [scope.projectId, ...(scope.channels?.args ?? [])];
  const scopeSql = `c.project_id = ?${scope.channels ? ` AND ${scope.channels.sql}` : ""}`;
  const args = [...scopeArgs];
  const conditions = [scopeSql];
  for (const term of terms) {
    const like = term.like;
    const arms = [
      `m.body LIKE ? ESCAPE '\\'`, `a.name LIKE ? ESCAPE '\\'`, `c.name LIKE ? ESCAPE '\\'`,
      `EXISTS (SELECT 1 FROM attachments att WHERE att.message_id = m.id AND att.name LIKE ? ESCAPE '\\')`,
      `EXISTS (SELECT 1 FROM reactions r WHERE r.message_id = m.id AND r.emoji LIKE ? ESCAPE '\\')`,
    ];
    args.push(like, like, like, like, like);
    if (term.agentIds.length) {
      arms.push(`EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(m.mentions) THEN m.mentions END) j
        WHERE j.value IN (SELECT value FROM json_each(?)))`);
      args.push(JSON.stringify(term.agentIds));
    }
    if (term.seq !== null) {
      arms.push(`m.seq = ?`);
      args.push(term.seq);
    }
    conditions.push(`(${arms.join(" OR ")})`);
  }
  const where = conditions.join(" AND ");
  const take = limit + 1;
  // CROSS JOIN from channels: the scope's channels first, then their messages by channel and seq.
  const throughChannels = (below: number, rows: number) => db.prepare(`SELECT ${HIT} FROM channels c
    CROSS JOIN messages m ON m.channel_id = c.id CROSS JOIN agents a ON a.id = m.author_id
    WHERE m.seq < ? AND ${where} ORDER BY m.seq DESC LIMIT ?`).all(below, ...args, rows) as SearchRow[];
  // Counted along the scope's channels with an early stop: a large scope reaches the limit in its first channels.
  const scopeSize = (db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM channels c CROSS JOIN messages m ON m.channel_id = c.id
    WHERE m.seq < ? AND ${scopeSql} LIMIT ?)`).get(before, ...scopeArgs, SEARCH_SCAN_SCOPE + 1) as { n: number }).n;
  if (scopeSize <= SEARCH_SCAN_SCOPE) return throughChannels(before, take);
  const match = options.indexed ? ftsMatchExpression(tokens) : null;
  if (match) {
    const indexed = db.prepare(`SELECT ${HIT} FROM messages_fts f
      JOIN messages m ON m.seq = f.rowid JOIN channels c ON c.id = m.channel_id JOIN agents a ON a.id = m.author_id
      WHERE messages_fts MATCH ? AND f.rowid < ? AND ${where}
      ORDER BY f.rowid DESC LIMIT ?`).all(match, before, ...args, take) as SearchRow[];
    const extra = extraCandidates(db, terms.filter(term => isIndexedTerm(term.token)));
    if (!extra.length) return indexed;
    const listed = db.prepare(`SELECT ${HIT} FROM messages m
      JOIN channels c ON c.id = m.channel_id JOIN agents a ON a.id = m.author_id
      WHERE m.seq IN (SELECT value FROM json_each(?)) AND m.seq < ? AND ${where}
      ORDER BY m.seq DESC LIMIT ?`).all(JSON.stringify(extra), before, ...args, take) as SearchRow[];
    const merged = new Map([...indexed, ...listed].map(row => [row.seq, row]));
    return [...merged.values()].sort((x, y) => y.seq - x.seq).slice(0, take);
  }
  // Short terms only. `+m.channel_id` keeps SQLite on the seq order, so the scan stops at the page.
  const newest = (db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM messages").get() as { seq: number }).seq;
  const floor = Math.max(0, Math.min(before, newest + 1) - SEARCH_SHORT_WINDOW);
  const recent = db.prepare(`SELECT ${HIT} FROM messages m
    CROSS JOIN channels c ON c.id = +m.channel_id CROSS JOIN agents a ON a.id = m.author_id
    WHERE m.seq < ? AND m.seq >= ? AND ${where}
    ORDER BY m.seq DESC LIMIT ?`).all(before, floor, ...args, take) as SearchRow[];
  if (recent.length === take || floor === 0) return recent;
  // The rest through the scope's channels, so it reads this scope's messages only.
  return [...recent, ...throughChannels(floor, take - recent.length)];
}

function resolveTerm(db: DatabaseSync, token: string): Term {
  const like = likeNeedle(token);
  const agentIds = (db.prepare(`SELECT id FROM agents WHERE name LIKE ? ESCAPE '\\'`).all(like) as { id: string }[]).map(row => row.id);
  return { token, like, agentIds, seq: /^\d+$/.test(token) ? Number(token) : null };
}

/** Seqs of messages an indexed term may match outside the index: by attachment name, reaction or seq. */
function extraCandidates(db: DatabaseSync, terms: readonly Term[]): number[] {
  if (!terms.length) return [];
  const likes = terms.map(term => term.like);
  const anyLike = (column: string) => likes.map(() => `${column} LIKE ? ESCAPE '\\'`).join(" OR ");
  // CROSS JOIN: read the small attachment and reaction tables, never every message.
  const rows = db.prepare(`SELECT m.seq FROM attachments att CROSS JOIN messages m ON m.id = att.message_id WHERE ${anyLike("att.name")}
    UNION ALL SELECT m.seq FROM reactions r CROSS JOIN messages m ON m.id = r.message_id WHERE ${anyLike("r.emoji")}`)
    .all(...likes, ...likes) as { seq: number }[];
  const seqs = new Set(rows.map(row => row.seq));
  for (const term of terms) if (term.seq !== null) seqs.add(term.seq);
  return [...seqs];
}

type Backfill = { indexed_through: number; last_seq: number };

/** True once the index holds every message, so search may use it: nothing left to fill, or only merging left. */
export function searchIndexComplete(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT indexed_through, last_seq FROM message_search_backfill").get() as Backfill | undefined;
  return !row || row.indexed_through >= row.last_seq;
}

/**
 * One bounded step of building the index for the messages stored before it existed (migration 58): index the next
 * SEARCH_BACKFILL_BATCH seqs, oldest first, then, once all are in, merge SEARCH_MERGE_PAGES pages of the index, and
 * finally drop the marker. Returns false when nothing is left. Run it in a write transaction.
 *
 * A batch deletes before it inserts: a message a trigger already indexed (edited or moved meanwhile) is not indexed
 * twice, and deleting one that is not in the index does nothing.
 */
export function searchIndexStep(db: DatabaseSync, batch = SEARCH_BACKFILL_BATCH): boolean {
  const row = db.prepare("SELECT indexed_through, last_seq FROM message_search_backfill").get() as Backfill | undefined;
  if (!row) return false;
  if (row.indexed_through < row.last_seq) {
    const from = row.indexed_through, to = Math.min(row.last_seq, from + batch);
    db.prepare("DELETE FROM messages_fts WHERE rowid IN (SELECT seq FROM messages WHERE seq > ? AND seq <= ?)").run(from, to);
    db.prepare(`INSERT INTO messages_fts(rowid, body, names) SELECT ${searchIndexColumns("m")} FROM messages m
      WHERE m.seq > ? AND m.seq <= ?`).run(from, to);
    db.prepare("UPDATE message_search_backfill SET indexed_through = ?").run(to);
    return true;
  }
  // A negative 'merge' merges toward a single segment, a bounded number of pages at a time (an incremental 'optimize').
  // It wrote nothing (fewer than 2 changes) once there is nothing left to merge.
  const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  const start = changes();
  db.prepare("INSERT INTO messages_fts(messages_fts, rank) VALUES ('merge', ?)").run(-SEARCH_MERGE_PAGES);
  if (changes() - start >= 2) return true;
  db.prepare("DELETE FROM message_search_backfill").run();
  return false;
}
