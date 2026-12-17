// Test-only fixtures API: seeding, inspection, fault injection and time/presence
// helpers for tests that need to reach below the public Hive API.
//
// Tests should use these helpers instead of calling `.db.prepare(...)` or
// `.db.exec(...)` directly, so schema or storage refactors only need to update
// this module. Production code must never import this file.
// See src/server/test-sql-budget.unit.test.ts for the enforced raw-SQL budget.
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { LEGACY_PROJECT_STORAGE_VERSION, MIGRATIONS } from "./migrations/index.ts";
import { Storage } from "./storage.ts";

/** Anything that owns a SQLite handle: a Hive, a store, or the database itself. */
export type DbOwner = DatabaseSync | { db: DatabaseSync };
export type Row = Record<string, SQLOutputValue>;
/** Column equality filter; `null` matches `IS NULL`. */
export type Where = Record<string, SQLInputValue>;
export type Values = Record<string, SQLInputValue>;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function dbOf(owner: DbOwner): DatabaseSync {
  return owner instanceof DatabaseSync ? owner : owner.db;
}

function ident(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`Invalid SQL identifier in test fixture: ${name}`);
  return name;
}

function whereClause(where: Where = {}): { sql: string; args: SQLInputValue[] } {
  const keys = Object.keys(where);
  if (!keys.length) return { sql: "", args: [] };
  const args: SQLInputValue[] = [];
  const parts = keys.map(key => {
    const value = where[key];
    if (value === null) return `${ident(key)} IS NULL`;
    args.push(value);
    return `${ident(key)} = ?`;
  });
  return { sql: ` WHERE ${parts.join(" AND ")}`, args };
}

function columnList(columns: string | readonly string[]): string {
  return columns === "*" ? "*" : (typeof columns === "string" ? [columns] : columns).map(ident).join(", ");
}

// ---------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------

/** Number of rows in `table`, optionally restricted by column equality. */
export function countRows(owner: DbOwner, table: string, where?: Where): number {
  const clause = whereClause(where);
  const row = dbOf(owner).prepare(`SELECT COUNT(*) AS n FROM ${ident(table)}${clause.sql}`).get(...clause.args);
  return Number(row!.n);
}

/** Row counts for several tables at once (e.g. to prove an operation wrote nothing). */
export function countTables(owner: DbOwner, tables: readonly string[]): Record<string, number> {
  return Object.fromEntries(tables.map(table => [table, countRows(owner, table)]));
}

export function hasRow(owner: DbOwner, table: string, where?: Where): boolean {
  const clause = whereClause(where);
  return dbOf(owner).prepare(`SELECT 1 FROM ${ident(table)}${clause.sql} LIMIT 1`).get(...clause.args) !== undefined;
}

/** First matching row (by rowid when no order is given), or undefined. */
export function findRow(owner: DbOwner, table: string, where?: Where, columns: string | readonly string[] = "*"): Row | undefined {
  const clause = whereClause(where);
  return dbOf(owner).prepare(`SELECT ${columnList(columns)} FROM ${ident(table)}${clause.sql} LIMIT 1`).get(...clause.args);
}

/** Single column value of the first matching row. */
export function readValue(owner: DbOwner, table: string, column: string, where?: Where): SQLOutputValue | undefined {
  return findRow(owner, table, where, column)?.[column];
}

export interface ListOptions {
  where?: Where;
  columns?: string | readonly string[];
  /** Column names to order by (ascending); defaults to rowid order. */
  orderBy?: string | readonly string[];
}

export function listRows(owner: DbOwner, table: string, options: ListOptions = {}): Row[] {
  const clause = whereClause(options.where);
  const order = options.orderBy === undefined ? "" : ` ORDER BY ${columnList(options.orderBy)}`;
  return dbOf(owner).prepare(`SELECT ${columnList(options.columns ?? "*")} FROM ${ident(table)}${clause.sql}${order}`)
    .all(...clause.args).map(row => ({ ...row }));
}

/**
 * Every row of `table`, by rowid, or by primary key for a WITHOUT ROWID table (such as an FTS5 index's config). The
 * FTS5 shadow tables' 64-bit ids are read as bigints.
 */
export function allRows(owner: DbOwner, table: string): Row[] {
  const db = dbOf(owner);
  const withoutRowid = Boolean((db.prepare("SELECT wr FROM pragma_table_list(?)").get(table) as { wr: number } | undefined)?.wr);
  const statement = db.prepare(`SELECT * FROM ${ident(table)}${withoutRowid ? "" : " ORDER BY rowid"}`);
  if (table.startsWith("messages_fts_")) statement.setReadBigInts(true);
  return statement.all().map(row => ({ ...row }));
}

/** The name of every table of the hive, for a before/after comparison of the whole database. */
export function tableNames(owner: DbOwner): string[] {
  return dbOf(owner).prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map(row => String(row.name));
}

/** Every row of every listed table, for before/after atomicity comparisons. */
export function snapshotTables(owner: DbOwner, tables: readonly string[]): Record<string, Row[]> {
  return Object.fromEntries(tables.map(table => [table, listRows(owner, table)]));
}

/** Rows whose text column contains `fragment` (LIKE '%fragment%'). */
export function rowsContaining(owner: DbOwner, table: string, column: string, fragment: string, columns: string | readonly string[] = "*"): Row[] {
  return dbOf(owner).prepare(`SELECT ${columnList(columns)} FROM ${ident(table)} WHERE ${ident(column)} LIKE ? ORDER BY rowid`)
    .all(`%${fragment}%`).map(row => ({ ...row }));
}

/** SQLite's plan for a statement, one step per line: for assertions that a query reads an index, not a table. */
export function queryPlan(owner: DbOwner, sql: string, args: readonly SQLInputValue[] = []): string {
  return dbOf(owner).prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => String(row.detail)).join("\n");
}

/** Seqs of the messages whose search index entry matches an FTS5 `match` expression, ascending. */
export function searchIndexSeqs(owner: DbOwner, match: string): number[] {
  return dbOf(owner).prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rowid").all(match)
    .map(row => Number(row.rowid));
}

/** Empties the search index and marks every message as waiting for the backfill, as migration 68 leaves an upgraded hive. */
export function resetSearchIndex(owner: DbOwner): void {
  const db = dbOf(owner);
  db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('delete-all'); DELETE FROM message_search_backfill");
  db.prepare("INSERT INTO message_search_backfill (singleton, indexed_through, last_seq) SELECT 1, 0, MAX(seq) FROM messages").run();
}

/**
 * The LIKE search that the FTS5 index replaced (#460), verbatim: the oracle that search results are compared with.
 * `scope` selects the ids of the channels the searcher sees; returns at most `limit + 1` seqs, newest first.
 */
export function legacySearchSeqs(owner: DbOwner, input: { projectId: string; scope: { sql: string; args: SQLInputValue[] };
  tokens: readonly string[]; before: number; limit: number }): number[] {
  const params: SQLInputValue[] = [input.projectId, ...input.scope.args, input.before];
  const tokenSql = input.tokens.map((token) => {
    const like = `%${token.replace(/\\/g, "\\\\").replace(/[%_]/g, "\\$&")}%`;
    params.push(like, like, like, like, like, like);
    let extra = "";
    if (/^\d+$/.test(token)) {
      extra = " OR m.seq = ?";
      params.push(Number(token));
    }
    return `(m.body LIKE ? ESCAPE '\\' OR a.name LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM attachments att WHERE att.message_id = m.id AND att.name LIKE ? ESCAPE '\\')
      OR EXISTS (SELECT 1 FROM reactions r WHERE r.message_id = m.id AND r.emoji LIKE ? ESCAPE '\\')
      OR EXISTS (SELECT 1 FROM agents ma WHERE instr(m.mentions, ma.id) > 0 AND ma.name LIKE ? ESCAPE '\\') ${extra})`;
  });
  params.push(input.limit + 1);
  return dbOf(owner).prepare(`SELECT m.seq FROM messages m JOIN channels c ON c.id = m.channel_id JOIN agents a ON a.id = m.author_id
    WHERE c.project_id = ? AND c.id IN (${input.scope.sql}) AND m.seq < ? AND ${tokenSql.join(" AND ")}
    ORDER BY m.seq DESC LIMIT ?`).all(...params).map(row => Number(row.seq));
}

/** Parsed JSON `snapshot` column of a stored task. */
export function storedSnapshot<T = Record<string, unknown>>(owner: DbOwner, table: "task_records", id: string): T {
  const value = readValue(owner, table, "snapshot", { id });
  if (value === undefined) throw new Error(`No ${table} row for ${id}`);
  return JSON.parse(String(value)) as T;
}

/** The persisted inbox cursor of an agent. */
export function inboxCursor(owner: DbOwner, agentId: string): number {
  return Number(readValue(owner, "agents", "inbox_cursor", { id: agentId }));
}

// ---------------------------------------------------------------------------
// Seeding and direct mutation
// ---------------------------------------------------------------------------

/** Runs `fn` inside one explicit transaction, rolling back on failure. */
export function inTransaction<T>(owner: DbOwner, fn: () => T): T {
  // The production unit of work: nested helpers become savepoints of the caller's transaction.
  return Storage.for(dbOf(owner)).transaction(fn);
}

const insertStatements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/** Inserts one row and returns its rowid. Statements are cached so bulk seeding stays fast. */
export function insertRow(owner: DbOwner, table: string, values: Values): number {
  const db = dbOf(owner);
  const keys = Object.keys(values);
  const sql = `INSERT INTO ${ident(table)} (${keys.map(ident).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`;
  let cache = insertStatements.get(db);
  if (!cache) insertStatements.set(db, cache = new Map());
  let statement = cache.get(sql);
  if (!statement) cache.set(sql, statement = db.prepare(sql));
  const result = statement.run(...keys.map(key => values[key]));
  return Number(result.lastInsertRowid);
}

/** Inserts many rows in one transaction and returns their rowids. */
export function insertRows(owner: DbOwner, table: string, rows: Iterable<Values>): number[] {
  return inTransaction(owner, () => Array.from(rows, row => insertRow(owner, table, row)));
}

/** Updates matching rows (all rows when `where` is empty) and returns the change count. */
export function updateRows(owner: DbOwner, table: string, set: Values, where: Where = {}): number {
  const keys = Object.keys(set);
  const clause = whereClause(where);
  const result = dbOf(owner).prepare(`UPDATE ${ident(table)} SET ${keys.map(key => `${ident(key)} = ?`).join(", ")}${clause.sql}`)
    .run(...keys.map(key => set[key]), ...clause.args);
  return Number(result.changes);
}

/** Deletes matching rows (all rows when `where` is empty) and returns the change count. */
export function deleteRows(owner: DbOwner, table: string, where: Where = {}): number {
  const clause = whereClause(where);
  return Number(dbOf(owner).prepare(`DELETE FROM ${ident(table)}${clause.sql}`).run(...clause.args).changes);
}

export interface MessageSeed {
  id?: string;
  channelId: string;
  authorId: string;
  body: string;
  threadId?: string | null;
  kind?: string;
  control?: string | null;
  mentions?: readonly string[];
  createdAt?: number;
}

/** Inserts raw message rows (bypassing routing and notifications) and returns their seqs. */
export function seedMessages(owner: DbOwner, messages: Iterable<MessageSeed>): number[] {
  return insertRows(owner, "messages", Array.from(messages, message => {
    const row: Values = {
      id: message.id ?? crypto.randomUUID(), channel_id: message.channelId, author_id: message.authorId,
      body: message.body, created_at: message.createdAt ?? Date.now(),
    };
    if (message.threadId !== undefined) row.thread_id = message.threadId;
    if (message.kind !== undefined) row.kind = message.kind;
    if (message.control !== undefined) row.control = message.control;
    if (message.mentions !== undefined) row.mentions = JSON.stringify(message.mentions);
    return row;
  }));
}

/**
 * Inserts `count` plain messages by `authorId` in `channelId` with one statement, oldest first, with ids `${idPrefix}1`
 * up to `${idPrefix}${count}`: a backlog far larger than `seedMessages` fills quickly. A count of 0 inserts none.
 */
export function seedMessageBacklog(owner: DbOwner, input: { channelId: string; authorId: string; count: number; idPrefix: string }): void {
  if (!Number.isSafeInteger(input.count) || input.count < 0) throw new RangeError(`count must be a whole number, not ${input.count}`);
  // The recursive count starts at 1 whatever its limit.
  if (input.count === 0) return;
  dbOf(owner).prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
    INSERT INTO messages (id, channel_id, author_id, body, created_at) SELECT ? || i, ?, ?, 'backlog', i FROM n`)
    .run(input.count, input.idPrefix, input.channelId, input.authorId);
}

export interface ChannelSeed {
  id?: string;
  name: string;
  projectId: string;
  createdBy: string;
  type?: string;
  members?: readonly string[];
}

/** Inserts raw channels with their memberships in one transaction and returns their ids. */
export function seedChannels(owner: DbOwner, channels: Iterable<ChannelSeed>): string[] {
  return inTransaction(owner, () => Array.from(channels, channel => {
    const id = channel.id ?? crypto.randomUUID();
    insertRow(owner, "channels", {
      id, name: channel.name, type: channel.type ?? "private", created_by: channel.createdBy,
      created_at: Date.now(), project_id: channel.projectId,
    });
    for (const agentId of channel.members ?? []) addChannelMember(owner, id, agentId);
    return id;
  }));
}

export function addChannelMember(owner: DbOwner, channelId: string, agentId: string): void {
  insertRow(owner, "channel_members", { channel_id: channelId, agent_id: agentId });
}

/** Removes a membership row directly, without the leave/kick side effects. */
export function removeChannelMember(owner: DbOwner, channelId: string, agentId: string): void {
  deleteRows(owner, "channel_members", { channel_id: channelId, agent_id: agentId });
}

/** Clones an agent row under new ids (same credentials/role), e.g. to fabricate many peers. */
export function cloneAgent(owner: DbOwner, sourceId: string, ids: readonly string[], overrides: (id: string) => Values = id => ({ name: id })): void {
  const source = findRow(owner, "agents", { id: sourceId });
  if (!source) throw new Error(`No agent ${sourceId}`);
  insertRows(owner, "agents", ids.map(id => ({ ...(source as Values), id, ...overrides(id) })));
}

/** Marks the whole current backlog as read for one agent, or for every agent. */
export function markInboxRead(owner: DbOwner, agentId?: string): void {
  const db = dbOf(owner);
  if (agentId === undefined) db.prepare("UPDATE agents SET inbox_cursor = (SELECT MAX(seq) FROM messages)").run();
  else db.prepare("UPDATE agents SET inbox_cursor = (SELECT MAX(seq) FROM messages) WHERE id = ?").run(agentId);
}

/**
 * Simulates a pre-counter hive with `size` acknowledged deliveries for an agent:
 * drops the receipt totals table, back-fills the delivery ledger and re-runs the
 * receipt-totals migration, as an upgrade of such a hive would.
 */
export function seedAgedInboxReceipts(owner: DbOwner, agentId: string, sessionId: string, size: number): void {
  const db = dbOf(owner);
  db.exec("DROP TABLE inbox_receipt_totals");
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ?)
    INSERT INTO inbox_deliveries(id, agent_id, session_id, through_seq, seqs, attempts, offered_at, lease_until, acknowledged_at)
    SELECT 'aged-' || i, ?, ?, 0, '[0]', 1, 1, 2, 100 FROM n`).run(size, agentId, sessionId);
  rerunMigration(db, "inbox_receipt_totals");
}

// ---------------------------------------------------------------------------
// Schema and migrations
// ---------------------------------------------------------------------------

/**
 * Marks the database as a pre-migration (legacy) hive, so the next Hive reruns the
 * whole idempotent baseline. Use it after reshaping a schema into a legacy layout.
 * Every legacy hive also has the thread statuses that drop_thread_status and the Telegram
 * tables that drop_telegram remove later, and the channel read cursors (`reads`) that
 * drop_unused_configuration removes: a current hive gets them back, empty, in the shape
 * the project-storage schema left them.
 */
export function markLegacyStorage(owner: DbOwner, version = LEGACY_PROJECT_STORAGE_VERSION): void {
  dbOf(owner).exec(`
    CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, status TEXT);
    CREATE TABLE IF NOT EXISTS reads (agent_id TEXT NOT NULL, channel_id TEXT NOT NULL, last_read_seq INTEGER NOT NULL,
      PRIMARY KEY (agent_id, channel_id));
    CREATE TABLE IF NOT EXISTS telegram_topics (channel_id TEXT PRIMARY KEY, telegram_thread_id INTEGER NOT NULL, telegram_chat_id INTEGER);
    CREATE TABLE IF NOT EXISTS telegram_out (telegram_chat_id INTEGER NOT NULL, telegram_message_id INTEGER NOT NULL, seq INTEGER NOT NULL,
      channel_id TEXT NOT NULL, thread_id TEXT, PRIMARY KEY (telegram_chat_id, telegram_message_id));
    CREATE TABLE IF NOT EXISTS telegram_hold (telegram_chat_id INTEGER NOT NULL, telegram_message_id INTEGER NOT NULL,
      telegram_thread_id INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (telegram_chat_id, telegram_message_id));
    CREATE TABLE IF NOT EXISTS telegram_in (update_id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS telegram_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS telegram_pending (seq INTEGER NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (seq, kind));
    CREATE TABLE IF NOT EXISTS telegram_delivery_parts (seq INTEGER NOT NULL, part_key TEXT NOT NULL, telegram_chat_id INTEGER NOT NULL,
      telegram_message_id INTEGER NOT NULL, completed_at INTEGER NOT NULL, PRIMARY KEY (seq, part_key, telegram_chat_id));
    CREATE TABLE IF NOT EXISTS telegram_failures (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, kind TEXT NOT NULL, telegram_chat_id INTEGER,
      reason TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, resolved_at INTEGER, resolution TEXT);
    PRAGMA user_version = ${Number(version)};`);
}

/** Re-runs one named baseline migration in its own transaction without changing the version. */
export function rerunMigration(owner: DbOwner, name: string): void {
  const migration = MIGRATIONS.find(candidate => candidate.name === name);
  if (!migration) throw new Error(`Unknown migration ${name}`);
  const db = dbOf(owner);
  Storage.for(db).transaction(() => migration.up(db));
}

// ---------------------------------------------------------------------------
// Time and presence
// ---------------------------------------------------------------------------

export interface PresenceUpdate {
  online?: boolean;
  lastSeenAt?: number;
}

/** Sets presence columns for one agent id, or for every agent with the given role. */
export function setAgentPresence(owner: DbOwner, target: string | { role: string } | { notRole: string }, presence: PresenceUpdate): void {
  const set: Values = {};
  if (presence.online !== undefined) set.online = presence.online ? 1 : 0;
  if (presence.lastSeenAt !== undefined) set.last_seen_at = presence.lastSeenAt;
  if (typeof target === "object" && "notRole" in target) {
    const keys = Object.keys(set);
    dbOf(owner).prepare(`UPDATE agents SET ${keys.map(key => `${ident(key)} = ?`).join(", ")} WHERE role != ?`)
      .run(...keys.map(key => set[key]), target.notRole);
    return;
  }
  updateRows(owner, "agents", set, typeof target === "string" ? { id: target } : { role: target.role });
}

/** Moves a timestamp column back (default: to the epoch) so expiry/retention logic sees it as old. */
export function backdate(owner: DbOwner, table: string, column: string, where: Where = {}, to = 0): number {
  return updateRows(owner, table, { [column]: to }, where);
}

// ---------------------------------------------------------------------------
// Fault injection
// ---------------------------------------------------------------------------

export interface FailureOptions {
  /** Which write fails; defaults to "insert". */
  on?: "insert" | "update" | "delete";
  /** BEFORE (default) or AFTER the row change. */
  timing?: "before" | "after";
  /** Optional SQL condition over NEW/OLD, e.g. "NEW.update_id = 2". */
  when?: string;
  /** Error text raised by SQLite; defaults to "injected failure". */
  message?: string;
  /** Persist the trigger in the database file instead of the connection (default false). */
  persistent?: boolean;
}

let triggerSeq = 0;

/**
 * Makes writes to `table` fail with `RAISE(ABORT, message)` until the returned
 * function is called. Use it to prove a multi-table operation is atomic.
 */
export function failWrites(owner: DbOwner, table: string, options: FailureOptions = {}): () => void {
  const db = dbOf(owner);
  const name = `fixture_fail_${ident(table)}_${++triggerSeq}`;
  const message = (options.message ?? "injected failure").replaceAll("'", "''");
  const when = options.when ? ` WHEN ${options.when}` : "";
  db.exec(`CREATE ${options.persistent ? "" : "TEMP "}TRIGGER ${name} ${(options.timing ?? "before").toUpperCase()} ${(options.on ?? "insert").toUpperCase()} ON ${table}${when}
    BEGIN SELECT RAISE(ABORT, '${message}'); END`);
  return () => db.exec(`DROP TRIGGER IF EXISTS ${name}`);
}

/** Drops a table and marks the database legacy, simulating an older schema before reopening the hive. */
export function dropTable(owner: DbOwner, table: string): void {
  dbOf(owner).exec(`DROP TABLE ${ident(table)}`);
  markLegacyStorage(owner);
}

// ---------------------------------------------------------------------------
// Connection settings and planner statistics
// ---------------------------------------------------------------------------

/** The value of a pragma that returns a single value, such as `mmap_size` or `wal_autocheckpoint`. */
export function pragmaValue(owner: DbOwner, name: string): SQLOutputValue | undefined {
  const row = dbOf(owner).prepare(`PRAGMA ${ident(name)}`).get();
  return row === undefined ? undefined : Object.values(row)[0];
}

/** The planner statistics (`sqlite_stat1`) of `table`, by index name ("" for the table itself); empty before any ANALYZE. */
export function plannerStatistics(owner: DbOwner, table: string): Record<string, string> {
  const db = dbOf(owner);
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()) return {};
  return Object.fromEntries(db.prepare("SELECT idx, stat FROM sqlite_stat1 WHERE tbl = ? ORDER BY idx").all(ident(table))
    .map(row => [String(row.idx ?? ""), String(row.stat)]));
}

/** The tables `PRAGMA optimize` would analyze now, as its debugging mode lists them (it analyzes nothing). */
export function optimizePlan(owner: DbOwner): string[] {
  return dbOf(owner).prepare("PRAGMA optimize(0xffff)").all()
    .map(row => String(Object.values(row)[0]).replace(/^ANALYZE "main"\."(.*)"$/, "$1"));
}

/** A planner statistic: table, index (null for the table itself) and the `sqlite_stat1` stat text. */
export type PlannerStatistic = readonly [table: string, index: string | null, stat: string];

/** Replaces the planner statistics of the tables in `rows` with them, and has the connection plan with them from now on. */
export function seedPlannerStatistics(owner: DbOwner, rows: readonly PlannerStatistic[]): void {
  const db = dbOf(owner);
  // Creates sqlite_stat1 when no ANALYZE ran yet; sqlite_schema itself has no index, so it adds no row.
  db.exec("ANALYZE sqlite_schema");
  const remove = db.prepare("DELETE FROM sqlite_stat1 WHERE tbl = ?"), insert = db.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)");
  Storage.for(db).transaction(() => {
    for (const table of new Set(rows.map(([table]) => table))) remove.run(ident(table));
    for (const [table, index, stat] of rows) insert.run(table, index, stat);
  });
  // Reloads the statistics: prepared statements plan with the new ones.
  db.exec("ANALYZE sqlite_schema");
}

/**
 * The SQL text of every statement `run` executes on the connection, once per execution (a statement prepared once and
 * run twice counts twice), in order: what the server's diagnostics count as statements.
 */
export function executedStatements(owner: DbOwner, run: () => void): string[] {
  const db = dbOf(owner);
  const executed: string[] = [];
  const { prepare } = db;
  const spy = db as { prepare: typeof prepare };
  spy.prepare = ((sql: string, ...rest: unknown[]) => {
    const statement = (prepare as (...args: unknown[]) => StatementSync).call(db, sql, ...rest);
    for (const method of ["all", "get", "run", "iterate"] as const) {
      const original = statement[method] as (...args: unknown[]) => unknown;
      Object.defineProperty(statement, method, { value: (...args: unknown[]) => { executed.push(sql); return original.apply(statement, args); } });
    }
    return statement;
  }) as typeof prepare;
  try {
    run();
  } finally {
    delete (spy as Partial<typeof spy>).prepare;
  }
  return executed;
}

/** The SQL text of every statement `run` prepares or executes on the connection, in order. */
export function recordStatements(owner: DbOwner, run: () => void): string[] {
  const db = dbOf(owner);
  const statements: string[] = [];
  const { prepare, exec } = db;
  const spy = db as { prepare: typeof prepare; exec: typeof exec };
  spy.prepare = ((sql: string, ...rest: unknown[]) => { statements.push(sql); return (prepare as (...args: unknown[]) => StatementSync).call(db, sql, ...rest); }) as typeof prepare;
  spy.exec = (sql: string) => { statements.push(sql); exec.call(db, sql); };
  try {
    run();
  } finally {
    delete (spy as Partial<typeof spy>).prepare;
    delete (spy as Partial<typeof spy>).exec;
  }
  return statements;
}
