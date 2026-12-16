import { chmodSync, constants, copyFileSync, rmSync, statfsSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hive } from "./hive.ts";
import { InstanceLockError, acquireInstanceLock, type InstanceLock } from "./instance-lock.ts";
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
  /** Abandoned uploads collected first, as `hivemind gc` does. */
  gc: { attachments: number; blobs: number };
  /** A copy of the database as it was, in the home; delete it once Hivemind runs well. */
  backup: string;
  before: DatabaseLayout;
  after: DatabaseLayout;
  /** How long VACUUM took. */
  vacuumMs: number;
};

/**
 * `hivemind gc --compact`: with no server running, collects abandoned uploads, copies hive.db to a backup in the
 * home, and rebuilds it at COMPACT_PAGE_SIZE (VACUUM), dropping free pages and reordering every table.
 * Refuses with InstanceLockError while a server holds the home, and holds the lock until it is done, so no server
 * starts meanwhile. Any other process with the database open (another `hivemind gc`) makes it fail before it
 * changes anything. Takes several seconds per 100 MB.
 */
export function compactHive(home = hiveHome(), options: { now?: Date } = {}): CompactResult {
  const lock = ownHome(home);
  try {
    const file = path.join(home, "hive.db");
    // Not standalone: this process owns the home, so pending migrations apply as at a server start.
    const hive = new Hive(file);
    let gc: CompactResult["gc"];
    try {
      gc = hive.files.gcFiles();
    } finally {
      hive.close();
    }
    return { gc, ...compactDatabase(file, options.now ?? new Date()) };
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

function compactDatabase(file: string, now: Date): Omit<CompactResult, "gc"> {
  const needed = statSync(file).size * FREE_SPACE_FACTOR;
  const { bavail, bsize } = statfsSync(path.dirname(file));
  const free = Number(bavail) * Number(bsize);
  if (free < needed)
    throw new Error(`hivemind gc --compact needs about ${mib(needed)} free next to ${file}, and ${mib(free)} is; nothing was changed.`);
  preparePrivateDatabase(file);
  const db = new DatabaseSync(file);
  try {
    // Wait for no one: another connection means another process uses the database.
    db.exec("PRAGMA busy_timeout = 0");
    // Leaving WAL checkpoints the log into the file and removes it; SQLite allows it only to the sole connection.
    if (journalMode(db, "DELETE") !== "delete")
      throw new Error("hivemind gc --compact: another process has the database open; nothing was changed.");
    try {
      // From the first lock on, keep the file to this connection until the end: no other process reads half a
      // copy or turns WAL back on before VACUUM.
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      const backup = path.join(path.dirname(file), `hive-before-compact-${stamp(now)}.db`);
      const before = Storage.for(db).transaction(() => {
        try {
          // A clone where the file system has them (APFS): instant, and sharing blocks until VACUUM rewrites them.
          copyFileSync(file, backup, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
          chmodSync(backup, 0o600);
        } catch (error) {
          // Never leave half a backup; an existing file of that name (EEXIST) is not ours to remove.
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") rmSync(backup, { force: true });
          throw error;
        }
        return layout(db, file);
      }, { exclusive: true });
      db.exec(`PRAGMA page_size = ${COMPACT_PAGE_SIZE}`);
      const started = performance.now();
      db.exec("VACUUM");
      const vacuumMs = Math.round(performance.now() - started);
      const after = layout(db, file);
      if (after.pageSize !== COMPACT_PAGE_SIZE) throw new Error(`hivemind gc --compact: the page size stayed ${after.pageSize}`);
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
