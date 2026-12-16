import { spawnSync } from "node:child_process";
import { constants, existsSync, rmSync, statfsSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hive } from "./hive.ts";
import { InstanceLockError, acquireInstanceLock, type InstanceLock } from "./instance-lock.ts";
import { assertSupportedVersion, hasPendingMigrations, LATEST_VERSION } from "./migrations/index.ts";
import { hiveHome } from "./paths.ts";
import { preparePrivateDatabase } from "./private-database.ts";
import { Storage } from "./storage.ts";

/**
 * Page size of a compacted database. Message bodies and task snapshots longer than about 1 KB did not fit on a
 * 4 KiB page and continued on overflow pages scattered through the file; at 16 KiB nearly all fit, so a scan
 * reads about half the pages, in order. Each commit writes whole pages to the WAL, so it writes more bytes.
 */
export const COMPACT_PAGE_SIZE = 16 * 1024;
/**
 * Free space compaction needs on the home's volume, as a multiple of the database: the backup (an APFS clone
 * shares its blocks only until VACUUM rewrites them), VACUUM's temporary copy and its rollback journal.
 */
const FREE_SPACE_FACTOR = 3;

export type DatabaseLayout = { bytes: number; pageSize: number; pages: number; freePages: number };
export type CompactResult = {
  /** Abandoned uploads collected once the database is rebuilt, as `hivemind gc` does. */
  gc: { attachments: number; blobs: number };
  /** A copy of the database as it was, in the home; delete it once Hivemind runs well. */
  backup: string;
  before: DatabaseLayout;
  after: DatabaseLayout;
  /** How long VACUUM took. */
  vacuumMs: number;
};

/** Where compaction stands, for tests that check what other processes can do meanwhile. */
export type CompactStage = "backed-up" | "rebuilt";

/**
 * `hivemind gc --compact`: with no server running, copies hive.db to a backup in the home, rebuilds it at
 * COMPACT_PAGE_SIZE (VACUUM), dropping free pages and reordering every table, then collects abandoned uploads as
 * `hivemind gc` does. Everything that can refuse comes before the first change: a server holding the home
 * (InstanceLockError), too little free space, a schema this build would have to migrate first, and any other
 * process with the database open (another `hivemind gc`). It holds the home's lock until it is done, so no server
 * starts meanwhile. Takes several seconds per 100 MB.
 */
export function compactHive(home = hiveHome(), options: { now?: Date; onStage?: (stage: CompactStage) => void } = {}): CompactResult {
  const lock = ownHome(home);
  try {
    const file = path.join(home, "hive.db");
    const compacted = compactDatabase(file, options.now ?? new Date(), options.onStage);
    // Only now: it deletes rows and blobs, which a refusal above must not have done, and the backup keeps them.
    const hive = new Hive(file);
    try {
      return { gc: hive.files.gcFiles(), ...compacted };
    } finally {
      hive.close();
    }
  } finally {
    lock.release();
  }
}

/** The home's instance lock: refused while a server holds it. */
function ownHome(home: string): InstanceLock {
  try {
    return acquireInstanceLock(home);
  } catch (error) {
    if (!(error instanceof InstanceLockError)) throw error;
    throw new InstanceLockError(`hivemind gc --compact rebuilds the database and needs it to itself; nothing was changed. ${error.message}`);
  }
}

function compactDatabase(file: string, now: Date, onStage?: (stage: CompactStage) => void): Omit<CompactResult, "gc"> {
  if (!existsSync(file)) throw new Error(`hivemind gc --compact: there is no database at ${file}; nothing was changed.`);
  const needed = statSync(file).size * FREE_SPACE_FACTOR;
  const { bavail, bsize } = statfsSync(path.dirname(file));
  const free = Number(bavail) * Number(bsize);
  if (free < needed)
    throw new Error(`hivemind gc --compact needs about ${mib(needed)} free next to ${file}, and ${mib(free)} is; nothing was changed.`);
  // The last time this process opens hive.db itself until the connection below is closed (see copyInChildProcess).
  preparePrivateDatabase(file);
  const db = new DatabaseSync(file);
  try {
    // Wait for no one: another connection means another process uses the database.
    db.exec("PRAGMA busy_timeout = 0");
    // Migrations can drop data: they run at a server start, never on a database not yet backed up.
    const version = assertSupportedVersion(db);
    if (hasPendingMigrations(version))
      throw new Error(`hivemind gc --compact: the database is at schema ${version} and this Hivemind upgrades it to ${LATEST_VERSION}. ` +
        "Start the server once so it upgrades the database, stop it, then compact; nothing was changed.");
    // Leaving WAL checkpoints the log into the file and removes it; SQLite allows it only to the sole connection.
    if (journalMode(db, "DELETE") !== "delete")
      throw new Error("hivemind gc --compact: another process has the database open; nothing was changed.");
    try {
      // From the first lock on, keep the file to this connection until the end: no other process reads half a
      // copy or turns WAL back on before VACUUM.
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      const backup = path.join(path.dirname(file), `hive-before-compact-${stamp(now)}.db`);
      const before = Storage.for(db).transaction(() => {
        copyInChildProcess(file, backup);
        return layout(db, file);
      }, { exclusive: true });
      onStage?.("backed-up");
      db.exec(`PRAGMA page_size = ${COMPACT_PAGE_SIZE}`);
      const started = performance.now();
      db.exec("VACUUM");
      const vacuumMs = Math.round(performance.now() - started);
      const after = layout(db, file);
      if (after.pageSize !== COMPACT_PAGE_SIZE) throw new Error(`hivemind gc --compact: the page size stayed ${after.pageSize}`);
      onStage?.("rebuilt");
      return { backup, before, after, vacuumMs };
    } finally {
      // Back to shared locks and WAL whatever happened: a failed VACUUM rolled back and left the database as it was.
      db.exec("PRAGMA locking_mode = NORMAL");
      journalMode(db, "WAL");
    }
  } finally {
    db.close();
  }
}

/**
 * Copies hive.db to `backup`, from a child process. Closing any descriptor of a file releases every POSIX lock the
 * process holds on it, SQLite's exclusive lock included (https://sqlite.org/howtocorrupt.html#posix_close_bug):
 * copying from this process would let another one in during VACUUM. A clone where the file system has them
 * (APFS): instant, and sharing blocks until VACUUM rewrites them. Never leaves half a backup, and never replaces
 * or removes a file that was there.
 */
function copyInChildProcess(file: string, backup: string): void {
  if (existsSync(backup)) throw Object.assign(new Error(`hivemind gc --compact: ${backup} already exists; nothing was changed.`), { code: "EEXIST" });
  const source = `
const fs = require("node:fs");
const [file, backup] = ${JSON.stringify([file, backup])};
try {
  fs.copyFileSync(file, backup, ${constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE});
  fs.chmodSync(backup, 0o600);
} catch (error) {
  process.stderr.write(JSON.stringify({ code: error.code, message: error.message }));
  process.exit(1);
}`;
  // No NODE_OPTIONS: preloads (a TypeScript loader in development) have nothing to do in the copy.
  const child = spawnSync(process.execPath, ["-e", source], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, NODE_OPTIONS: "" } });
  if (child.status === 0) return;
  // It was not there before: whatever a failed or killed copy left is not a backup.
  rmSync(backup, { force: true });
  let failure: { code?: string; message?: string } = {};
  try { failure = (JSON.parse(child.stderr ?? "") as typeof failure | null) ?? {}; } catch { /* not the copy's own report */ }
  const reason = failure.message ?? child.error?.message ?? (child.stderr?.trim() || `exit ${child.status ?? child.signal}`);
  throw Object.assign(new Error(`hivemind gc --compact could not back the database up: ${reason}; nothing was changed.`),
    failure.code ? { code: failure.code } : {});
}

function journalMode(db: DatabaseSync, mode: "DELETE" | "WAL"): string {
  try {
    return String((db.prepare(`PRAGMA journal_mode = ${mode}`).get() as { journal_mode: string }).journal_mode);
  } catch (error) {
    if (/locked|busy/i.test(error instanceof Error ? error.message : String(error))) return "busy";
    throw error;
  }
}

function layout(db: DatabaseSync, file: string): DatabaseLayout {
  const value = (pragma: string) => Number(Object.values(db.prepare(`PRAGMA ${pragma}`).get() ?? {})[0]);
  return { bytes: statSync(file).size, pageSize: value("page_size"), pages: value("page_count"), freePages: value("freelist_count") };
}

/** 20261216-201530, in local time: sorts by date. */
function stamp(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

function mib(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}
