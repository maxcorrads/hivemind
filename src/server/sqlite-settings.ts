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

/** Per-connection settings of every Hive connection (the server and `hivemind gc`), after journal_mode. */
export function applyConnectionSettings(db: DatabaseSync): void {
  db.exec(`PRAGMA mmap_size = ${MMAP_BYTES}`);
  db.exec(`PRAGMA cache_size = -${PAGE_CACHE_KIB}`);
}
