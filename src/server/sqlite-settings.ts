import type { DatabaseSync } from "node:sqlite";

/**
 * Page cache of the server's connection, in KiB (`PRAGMA cache_size` takes a negative KiB count). SQLite's 2 MB
 * default is smaller than the unread-cover index alone, so scans that read it evicted each other's pages.
 * The cache grows on demand up to this size: about 64 MB more resident memory at most.
 */
export const PAGE_CACHE_KIB = 64 * 1024;
/**
 * Bytes of the database file SQLite reads through a memory map instead of read() calls: the whole file, up to
 * 1 GiB. Pages come straight from the OS cache, without a copy and a system call each. An I/O error on a mapped
 * page ends the process (SIGBUS) instead of failing the statement, acceptable for a database on a local disk.
 */
export const MMAP_BYTES = 1024 * 1024 * 1024;

/**
 * Size the WAL file is cut back to when it starts over after a checkpoint. Without a limit it keeps the size of its
 * largest burst; with the checkpoints of wal-checkpointer.ts it can grow past its usual size when they fall behind.
 */
export const JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

/**
 * Per-connection settings of every Hive connection (the server and `hivemind gc`), after journal_mode.
 *
 * `synchronous = NORMAL`: a commit writes to the WAL without waiting for the disk (fsync); the checkpoints still wait,
 * on their own thread. On a busy disk that wait held up every request, for seconds at worst. In WAL mode this cannot
 * corrupt the database: a power cut or a system crash can lose the last commits, a crash of the server alone none.
 */
export function applyConnectionSettings(db: DatabaseSync): void {
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(`PRAGMA mmap_size = ${MMAP_BYTES}`);
  db.exec(`PRAGMA cache_size = -${PAGE_CACHE_KIB}`);
  db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES}`);
}
