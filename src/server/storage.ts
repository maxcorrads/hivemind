import type { DatabaseSync } from "node:sqlite";
import type { Diagnostics } from "./diagnostics.ts";

/**
 * The single unit of work for a SQLite connection. Every server module opens
 * transactions through `Storage.for(db).transaction(...)` (Hive exposes its own
 * as `hive.storage`); no other module issues BEGIN/COMMIT/ROLLBACK/SAVEPOINT.
 *
 * Semantics:
 * - One Storage per DatabaseSync handle (`Storage.for` memoizes it), so every
 *   module sharing a handle also shares its transaction depth and effects.
 * - The outermost `transaction` issues BEGIN IMMEDIATE by default: writers take
 *   SQLite's RESERVED lock up front, so read-then-write sequences (claims,
 *   idempotency checks, outbox leases) cannot interleave with another process
 *   and never fail with SQLITE_BUSY on lock upgrade. Pass `{ immediate: false }`
 *   for a read-only snapshot (BEGIN DEFERRED).
 * - Nested calls open a SAVEPOINT and ignore `immediate`: the outermost call
 *   decides the lock. A nested failure rolls back only its own savepoint (and
 *   discards the effects it scheduled); the caller may catch it and continue.
 *   A failure that escapes the outermost call rolls back everything.
 * - `afterCommit(effect)` defers an effect (bus events, waking waiters) until
 *   the outermost transaction commits; outside a transaction it runs at once.
 *   Effects run in scheduling order and are infallible: the data they react to
 *   is already durable, so a failing effect is logged and the rest still run;
 *   the failure never reaches the caller whose transaction committed.
 * - `work` must be synchronous. A returned promise is rejected (and the
 *   transaction rolled back) because the transaction would end before it does.
 * - `{ wait: false }` makes the outermost call a best-effort write: it takes the
 *   write lock without waiting out the busy timeout, so a database another
 *   connection holds (`hivemind gc`, a backup) fails at once with SQLITE_BUSY
 *   for the caller to retry later, instead of blocking the event loop. The
 *   busy timeout is restored before the effects run. Nested calls ignore it.
 * - Never consults DatabaseSync.isTransaction (absent on Node 22.13.0); the
 *   depth counter is the source of truth.
 */
export type TransactionOptions = { immediate?: boolean; wait?: boolean };

export class Storage {
  private static readonly handles = new WeakMap<DatabaseSync, Storage>();

  /** The Storage that owns transactions on `db`. */
  static for(db: DatabaseSync): Storage {
    let storage = Storage.handles.get(db);
    if (!storage) {
      storage = new Storage(db);
      Storage.handles.set(db, storage);
    }
    return storage;
  }

  private depth = 0;
  private effects: Array<() => void> = [];
  /** SQLite discarded the whole transaction under a savepoint (e.g. RAISE(ROLLBACK)). */
  private aborted = false;
  /** A readSnapshot is open on this handle. */
  private snapshot = false;

  private constructor(readonly db: DatabaseSync) {}

  /** True while a transaction opened through this Storage is active. */
  get active(): boolean {
    return this.depth > 0;
  }

  /**
   * Times every statement on this connection (docs/diagnostics.md) until the returned function is called.
   * BEGIN, COMMIT and PRAGMA optimize name the code that called transaction or optimize, not Storage.
   */
  instrument(diagnostics: Diagnostics): () => void {
    return diagnostics.instrument(this.db, [Storage.prototype.transaction, Storage.prototype.optimize]);
  }

  /**
   * Keeps one read snapshot open while asynchronous `work` runs: BEGIN DEFERRED, then a read that pins what this
   * connection sees until `work` settles. `hivemind backup` copies the database with SQLite's backup API inside it,
   * so commits from the server's connection neither restart the copy nor end up in it (docs/storage-and-backup.md).
   * Only for a connection nothing else uses: while the snapshot is open, `transaction` refuses to start.
   */
  async readSnapshot<T>(work: () => Promise<T>): Promise<T> {
    if (this.depth > 0 || this.snapshot) throw new Error("A read snapshot needs a connection with no open transaction");
    this.db.exec("BEGIN DEFERRED");
    this.snapshot = true;
    try {
      // BEGIN DEFERRED takes no lock until the first read; this one takes the snapshot.
      this.db.prepare("SELECT count(*) FROM sqlite_schema").get();
      return await work();
    } finally {
      this.snapshot = false;
      // A read transaction has nothing to keep; COMMIT only ends it.
      this.db.exec("COMMIT");
    }
  }

  /** Lets SQLite refresh the planner statistics it considers stale (cheap; run periodically, never inside a transaction). */
  optimize(): void {
    if (this.depth > 0) throw new Error("PRAGMA optimize must run outside a transaction");
    this.db.exec("PRAGMA optimize");
  }

  transaction<T>(work: () => T, options: TransactionOptions = {}): T {
    const depth = this.depth;
    const savepoint = `storage_${depth}`;
    if (this.snapshot) throw new Error("A read snapshot is open on this connection");
    if (depth > 0 && this.aborted) throw new Error("The enclosing transaction was rolled back by SQLite");
    const effectCount = this.effects.length;
    const busyTimeout = depth === 0 && options.wait === false
      ? Number((this.db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout) : null;
    if (busyTimeout !== null) this.db.exec("PRAGMA busy_timeout = 0");
    let result: T;
    try {
      // BEGIN stays outside the inner try: a rejected BEGIN must not roll back anyone else's transaction.
      this.db.exec(depth > 0 ? `SAVEPOINT ${savepoint}` : options.immediate === false ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE");
      this.depth = depth + 1;
      try {
        result = work();
        if (isThenable(result)) throw new Error("Storage.transaction work must be synchronous");
        this.db.exec(depth > 0 ? `RELEASE ${savepoint}` : "COMMIT");
      } catch (error) {
        this.effects.length = effectCount;
        try {
          this.db.exec(depth > 0 ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
        } catch {
          // SQLite may already have rolled back; preserve the original failure (including a failed COMMIT).
          if (depth > 0) this.aborted = true;
        }
        throw error;
      } finally {
        this.depth = depth;
        if (depth === 0) this.aborted = false;
      }
    } finally {
      if (busyTimeout !== null) this.db.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
    }
    if (depth === 0) this.flush();
    return result;
  }

  /** Runs `effect` after the outermost transaction commits, or now when none is active. */
  afterCommit(effect: () => void): void {
    if (this.depth > 0) this.effects.push(effect);
    else runEffect(effect);
  }

  private flush(): void {
    for (const effect of this.effects.splice(0)) runEffect(effect);
  }
}

/** Runs a post-commit effect, logging (never rethrowing) its failure. */
export function runEffect(effect: () => void, label = "post-commit effect"): void {
  try {
    effect();
  } catch (error) {
    console.error(`hivemind ${label} failed:`, error instanceof Error ? error.message : String(error));
  }
}

function isThenable(value: unknown): boolean {
  return (typeof value === "object" || typeof value === "function") && value !== null &&
    typeof (value as { then?: unknown }).then === "function";
}
