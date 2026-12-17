import {
  chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeSync,
} from "node:fs";
import path from "node:path";
import * as sqlite from "node:sqlite";
import type { BackupProblemKind } from "../shared/backups.ts";
import { packageVersion } from "../shared/package-root.ts";
import { schemaVersion } from "./migrations/index.ts";
import { preparePrivateDatabase } from "./private-database.ts";
import { newestMessageAt } from "./services/message-queries.ts";
import { Storage } from "./storage.ts";

// `hivemind backup` (docs/storage-and-backup.md#automatic-backups): a consistent copy of hive.db, taken with SQLite's
// backup API while the server keeps running. Hivemind keeps its configuration in the database, so that copy is the
// whole backup: no other file of the data folder is copied, since files left there by older releases or other tools
// can hold a key or a token. Hivemind Server.app runs it once a day; anyone can run it by hand. It never changes the
// database or a file of the data folder (with no server running, SQLite leaves the database's empty -wal and -shm
// files, which the next start uses).

/** How many backups a run keeps, newest first; older ones are removed once a new one is complete. */
export const DEFAULT_KEEP = 7;
const MAX_KEEP = 366;
const MAX_QUIET_MINUTES = 24 * 60;
/** The exit status of a run that found the hive busy (`--quiet`): EX_TEMPFAIL, nothing was copied, try again later. */
export const BUSY_EXIT = 75;
/**
 * The copy's throttle: this many pages (4 KiB each) per backup step, then a pause, so the server's commits never
 * queue behind a long burst of backup I/O. On the 573 MB measurement database a run takes about 15 s
 * (docs/storage-and-backup.md#automatic-backups).
 */
export const PAGES_PER_STEP = 256;
export const PAUSE_MS = 20;
export const MANIFEST = "backup.json";
export const DATABASE = "hive.db";
/**
 * The file that makes a folder Hivemind's backups folder. A run writes, prunes and cleans up only in a folder that has
 * it, or in a new or empty one it then marks: never in a folder of other files that `--to` happened to name.
 */
export const FOLDER_MARKER = ".hivemind-backups";
const MAX_MANIFEST_BYTES = 64 * 1024;
/** `2026-01-31T03-12-45Z`: the snapshot's UTC time, sortable, without the colons Finder shows as slashes. */
const NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;
/** A backup being written: `<name>.<pid>.partial`, renamed to `<name>` once complete. */
const PARTIAL = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.(\d+)\.partial$/;
/** Files Finder may add to any folder it shows; an otherwise empty folder is still empty. */
const FINDER_FILES = new Set([".DS_Store"]);

/** Where backups go by default: a private folder next to the data folder (`~/.hivemind` → `~/.hivemind-backups`). */
export function backupsFolder(home: string): string {
  return `${path.resolve(home)}-backups`;
}

/** `2026-01-31T03-12-45Z` for `at`. */
export function backupName(at: number): string {
  return new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z").replaceAll(":", "-");
}

export type BackupOptions = {
  /** The data folder (HIVEMIND_HOME). */
  home: string;
  /** Where backups go; `backupsFolder(home)` by default. */
  to?: string;
  keep?: number;
  /** When set, a run that sees a message from the last this-many minutes copies nothing and reports `busy`. */
  quietMinutes?: number;
  pagesPerStep?: number;
  pauseMs?: number;
  signal?: AbortSignal;
  now?: () => number;
};

export type BackupResult =
  | {
    status: "ok"; name: string; folder: string; createdAt: string; ms: number; bytes: number; schemaVersion: number;
    /** Older backups removed to keep the newest `keep`; `notRemoved`, those that could not be (the next run tries again). */
    removed: string[]; notRemoved: string[];
  }
  | { status: "busy"; lastMessageAt: string; quietMinutes: number };

/**
 * What `hivemind backup --json` prints when it makes no backup: why (BACKUP_PROBLEM_KINDS, which Hivemind Server.app
 * shows in Needs you and its menu), and the error it also writes to stderr.
 */
export type BackupFailure = { status: "failed"; problem: BackupProblemKind; error: string };

/** A backups folder refused before anything is written (checkBackupsFolder), and why. */
export class BackupFolderError extends Error {
  constructor(message: string, readonly problem: Exclude<BackupProblemKind, "failed">) {
    super(message);
    this.name = "BackupFolderError";
  }
}

/** The manifest each backup carries (`backup.json`). */
export type BackupManifest = {
  format: 1;
  /** When the snapshot was taken: what the copy holds. */
  createdAt: string;
  finishedAt: string;
  hivemind: string;
  schemaVersion: number;
  database: { file: typeof DATABASE; bytes: number };
  dataFolder: string;
};

/** True when this Node.js can copy a database online: node:sqlite has `backup()` (not every Node.js 22 release does). */
export const canBackUp = typeof (sqlite as { backup?: unknown }).backup === "function";

/**
 * Makes one backup of `options.home`, or reports `busy`. The database is copied inside one read snapshot on a
 * read-only connection: what the server commits meanwhile is neither in the copy nor a reason to restart it, and the
 * server never waits for the copy (WAL readers do not block writers). The copy is checked (`PRAGMA quick_check`)
 * before it counts. A failed or cancelled run removes what it wrote; what a killed run left, the next run removes.
 */
export async function runBackup(options: BackupOptions): Promise<BackupResult> {
  if (!canBackUp) throw new Error(`This Node.js (${process.version}) cannot back up a database online; use Node.js 24`);
  const now = options.now ?? Date.now;
  const home = path.resolve(options.home);
  const keep = options.keep ?? DEFAULT_KEEP;
  const database = path.join(home, DATABASE);
  if (!statSync(database, { throwIfNoEntry: false })?.isFile()) throw new Error(`No database at ${database}`);
  // Checked before anything is written, and before the quiet check: a busy run changes nothing anywhere.
  const folder = checkBackupsFolder(home, options.to ?? backupsFolder(home));

  const source = new sqlite.DatabaseSync(database, { readOnly: true });
  let taken: { started: number; schemaVersion: number; partial: string; name: string } | BackupResult;
  try {
    source.exec("PRAGMA busy_timeout = 5000");
    taken = await Storage.for(source).readSnapshot(async () => {
      const started = now();
      if (options.quietMinutes) {
        const last = newestMessageAt(source);
        if (last !== null && started - last < options.quietMinutes * 60_000)
          return { status: "busy", lastMessageAt: new Date(last).toISOString(), quietMinutes: options.quietMinutes } as const;
      }
      prepareBackupsFolder(folder);
      removeAbandoned(folder);
      const version = schemaVersion(source);
      const name = backupName(started);
      if (lstatSync(path.join(folder, name), { throwIfNoEntry: false })) throw new Error(`A backup named ${name} already exists`);
      const partial = path.join(folder, `${name}.${process.pid}.partial`);
      mkdirSync(partial, { mode: 0o700 });
      try {
        await copyDatabase(source, path.join(partial, DATABASE), options);
      } catch (error) {
        rmSync(partial, { recursive: true, force: true });
        throw error;
      }
      return { started, schemaVersion: version, partial, name };
    });
  } finally {
    source.close();
  }
  if ("status" in taken) return taken;

  // The snapshot is released: the server's WAL can be checkpointed again while the copy is checked.
  const { started, partial, name } = taken;
  const published = path.join(folder, name);
  let renamed = false;
  try {
    const copy = path.join(partial, DATABASE);
    checkCopy(copy);
    const finished = now();
    const manifest: BackupManifest = {
      format: 1, createdAt: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString(),
      hivemind: packageVersion(), schemaVersion: taken.schemaVersion, database: { file: DATABASE, bytes: statSync(copy).size },
      dataFolder: home,
    };
    writePrivateFile(path.join(partial, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    syncFolder(partial);
    // The check ran synchronously: a SIGTERM that arrived meanwhile is handled once the event loop turns, here, so
    // a cancelled run never publishes.
    await new Promise(resolve => setImmediate(resolve));
    if (options.signal?.aborted) throw new Error("Backup cancelled");
    renameSync(partial, published);
    renamed = true;
    syncFolder(folder);
    // Every older backup beyond `keep`, one an earlier run could not remove included.
    const pruned = prune(folder, keep);
    return {
      status: "ok", name, folder: published, createdAt: manifest.createdAt, ms: finished - started,
      bytes: manifest.database.bytes, schemaVersion: taken.schemaVersion, ...pruned,
    };
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    // A backup whose publication could not be made durable does not count either.
    if (renamed) rmSync(published, { recursive: true, force: true });
    throw error;
  }
}

/** Sleeps without returning to the event loop: the backup step waits, and nothing else runs in this process. */
function pause(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function copyDatabase(source: sqlite.DatabaseSync, copy: string, options: BackupOptions): Promise<void> {
  // The file exists 0600 before SQLite opens it; its journal files take the same mode.
  preparePrivateDatabase(copy);
  const pauseMs = options.pauseMs ?? PAUSE_MS;
  await sqlite.backup(source, copy, {
    rate: options.pagesPerStep ?? PAGES_PER_STEP,
    progress: () => {
      if (options.signal?.aborted) throw new Error("Backup cancelled");
      pause(pauseMs);
    },
  });
  if (options.signal?.aborted) throw new Error("Backup cancelled");
}

/** Makes the copy one self-contained file and checks it. */
function checkCopy(copy: string): void {
  const db = new sqlite.DatabaseSync(copy);
  try {
    // The copy carries the source's WAL mode, which would keep -wal and -shm files beside it.
    db.exec("PRAGMA journal_mode = DELETE");
    const rows = db.prepare("PRAGMA quick_check").all() as { quick_check: string }[];
    if (rows.length !== 1 || rows[0]!.quick_check !== "ok") throw new Error("The copy failed its integrity check");
  } finally {
    db.close();
  }
}

// MARK: The backups folder

const inside = (target: string, root: string) => {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** The real path `target` names: its deepest existing ancestor with every symlink resolved, the rest appended. */
function realTarget(target: string): string {
  const rest: string[] = [];
  let existing = target;
  while (!lstatSync(existing, { throwIfNoEntry: false })) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(realpathSync.native(existing), ...rest);
}

/** Whether `folder` is already Hivemind's backups folder: it holds the marker file. */
export function isBackupsFolder(folder: string): boolean {
  return lstatSync(path.join(folder, FOLDER_MARKER), { throwIfNoEntry: false })?.isFile() === true;
}

/**
 * Checks `to` as the backups folder of the data folder `home` without changing anything, and returns its real path.
 * Refused: a symlink (give the folder itself), a file, a folder that overlaps the data folder either way (symlinks
 * resolved), another user's folder, and an existing folder that holds other files and is not a backups folder yet.
 */
export function checkBackupsFolder(home: string, to: string): string {
  const given = path.resolve(to);
  const refuse = (message: string) => new BackupFolderError(message, "folder");
  const stat = lstatSync(given, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw refuse(`${given} is a symbolic link; give the backups folder itself`);
  if (stat && !stat.isDirectory()) throw refuse(`${given} is not a folder`);
  const folder = realTarget(given);
  const data = realpathSync.native(home);
  if (inside(folder, data)) throw refuse("Backups cannot go inside the data folder");
  if (inside(data, folder)) throw refuse("The backups folder cannot hold the data folder");
  if (stat) {
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw refuse(`${given} belongs to another user`);
    if (!isBackupsFolder(folder) && readdirSync(folder).some(entry => !FINDER_FILES.has(entry))) {
      throw new BackupFolderError(`${given} holds other files and is not a Hivemind backups folder; choose a new or an empty folder`,
        "folder-in-use");
    }
  }
  return folder;
}

/** Makes `folder`, checked by checkBackupsFolder, the private backups folder: created when missing, marked, 0700. */
export function prepareBackupsFolder(folder: string): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stat = lstatSync(folder);
  if (!stat.isDirectory()) throw new Error(`${folder} is not a folder`);
  if (!isBackupsFolder(folder)) {
    try {
      writePrivateFile(path.join(folder, FOLDER_MARKER),
        "This folder holds Hivemind's backups: docs/storage-and-backup.md#automatic-backups\n");
    } catch (error) {
      // Another run marked it first.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  chmodSync(folder, 0o700);
}

/** Writes a new 0600 file, every byte of it, and flushes it to disk. */
export function writePrivateFile(file: string, text: string, write: typeof writeSync = writeSync): void {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const bytes = Buffer.from(text, "utf8");
    for (let offset = 0; offset < bytes.length;) {
      const written = write(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error(`Could not write ${file}`);
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Makes the entries of `folder` (a rename into it, the files in it) durable. */
export function syncFolder(folder: string): void {
  const fd = openSync(folder, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } catch (error) {
    // A file system that cannot sync a folder says so; every other failure is real.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "ENOTSUP") throw error;
  } finally {
    closeSync(fd);
  }
}

/** Removes `.partial` folders whose run is gone (killed, or the Mac stopped); a live run's is left alone. */
function removeAbandoned(folder: string): void {
  for (const entry of readdirSync(folder)) {
    const match = PARTIAL.exec(entry);
    if (match && !alive(Number(match[1])) && lstatSync(path.join(folder, entry)).isDirectory())
      rmSync(path.join(folder, entry), { recursive: true, force: true });
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The manifest of the complete backup in `folder`, or why it is not one: a real folder with a valid `backup.json` (format
 * 1, naming `hive.db` and its size) and a regular `hive.db` of exactly that size. HivemindKit's BackupFolder.latest
 * applies the same test.
 */
export function readBackup(folder: string): BackupManifest | string {
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return "not a folder";
  const file = path.join(folder, MANIFEST);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_MANIFEST_BYTES) return `no ${MANIFEST}`;
  let manifest: Partial<BackupManifest>;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8")) as Partial<BackupManifest>;
  } catch {
    return `${MANIFEST} is not valid JSON`;
  }
  const bytes = manifest?.database?.bytes;
  if (manifest?.format !== 1 || manifest.database?.file !== DATABASE || !Number.isSafeInteger(bytes) || bytes! <= 0 ||
    typeof manifest.createdAt !== "string" || !Number.isSafeInteger(manifest.schemaVersion))
    return `${MANIFEST} is not a backup manifest`;
  const db = lstatSync(path.join(folder, DATABASE), { throwIfNoEntry: false });
  if (!db?.isFile()) return `no ${DATABASE}`;
  if (db.size !== bytes) return `${DATABASE} is not the size ${MANIFEST} records`;
  return manifest as BackupManifest;
}

/** The complete backups in `folder` (readBackup), newest first. */
export function listBackups(folder: string): string[] {
  let entries: string[];
  try { entries = readdirSync(folder); } catch { return []; }
  return entries.filter(name => NAME.test(name) && typeof readBackup(path.join(folder, name)) !== "string").sort().reverse();
}

/**
 * Removes every complete backup but the newest `keep`. Nothing else in the folder is touched; one that cannot be
 * removed is reported, and tried again by the next run that copies.
 */
function prune(folder: string, keep: number): { removed: string[]; notRemoved: string[] } {
  const removed: string[] = [];
  const notRemoved: string[] = [];
  for (const name of listBackups(folder).slice(keep)) {
    try {
      rmSync(path.join(folder, name), { recursive: true });
      removed.push(name);
    } catch {
      notRemoved.push(name);
    }
  }
  return { removed, notRemoved };
}

const USAGE = "backup [--to FOLDER] [--keep N] [--quiet MINUTES] [--json]";

/** Where SIGTERM and SIGINT arrive: the process, or an EventEmitter in tests. */
type Signals = {
  once(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  off(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
};
export type BackupCommandIO = { home: string; out: (line: string) => void; signals?: Signals; now?: () => number };

/**
 * `hivemind backup`: one backup of HIVEMIND_HOME, printed as one line (JSON with `--json`, which Hivemind Server.app
 * reads). Returns the exit status: 0, or BUSY_EXIT when `--quiet` found the hive busy. SIGTERM and SIGINT cancel the
 * copy and remove what it wrote. A run that fails throws, as before; with `--json` it first prints why
 * (BackupFailure), so that Server.app can tell a backups folder in use from any other failure. A cancelled run prints
 * nothing: whoever cancelled it knows why.
 */
export async function backupCommand(argv: string[], io: BackupCommandIO): Promise<number> {
  const json = argv.includes("--json");
  const controller = new AbortController();
  try {
    return await backUp(argv, io, json, controller);
  } catch (error) {
    if (json && !controller.signal.aborted) {
      const failure: BackupFailure = { status: "failed", problem: error instanceof BackupFolderError ? error.problem : "failed",
        error: error instanceof Error ? error.message : String(error) };
      io.out(JSON.stringify(failure));
    }
    throw error;
  }
}

async function backUp(argv: string[], io: BackupCommandIO, json: boolean, controller: AbortController): Promise<number> {
  const options = parseBackupArgs(argv, io.home);
  const cancel = () => controller.abort();
  const signals = io.signals ?? process;
  signals.once("SIGTERM", cancel);
  signals.once("SIGINT", cancel);
  try {
    const result = await runBackup({ ...options, signal: controller.signal, ...(io.now ? { now: io.now } : {}) });
    if (json) io.out(JSON.stringify(result));
    else if (result.status === "busy") {
      io.out(`No backup: the hive is busy (last message at ${result.lastMessageAt}, quiet period ${result.quietMinutes} min).`);
    } else {
      const removed = result.removed.length ? `; removed ${result.removed.length} older` : "";
      io.out(`Backup saved to ${result.folder} (${(result.bytes / 1048576).toFixed(1)} MiB database, ` +
        `${(result.ms / 1000).toFixed(1)} s)${removed}.`);
      if (result.notRemoved.length)
        io.out(`Warning: could not remove ${result.notRemoved.length} older backup${result.notRemoved.length === 1 ? "" : "s"} ` +
          `(${result.notRemoved.join(", ")}); the next backup tries again.`);
    }
    return result.status === "busy" ? BUSY_EXIT : 0;
  } finally {
    signals.off("SIGTERM", cancel);
    signals.off("SIGINT", cancel);
  }
}

export function parseBackupArgs(argv: string[], home: string): Pick<BackupOptions, "home" | "to" | "keep" | "quietMinutes"> {
  const options: Pick<BackupOptions, "home" | "to" | "keep" | "quietMinutes"> = { home };
  const whole = (flag: string, value: string | undefined, min: number, max: number) => {
    if (!value || !/^\d+$/.test(value) || Number(value) < min || Number(value) > max)
      throw new Error(`${flag} takes a whole number from ${min} to ${max}. Usage: hivemind ${USAGE}`);
    return Number(value);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    if (flag === "--json") continue;
    const value = argv[i + 1];
    if (flag === "--to") {
      if (!value || value.startsWith("--")) throw new Error(`--to takes a folder. Usage: hivemind ${USAGE}`);
      options.to = value;
    } else if (flag === "--keep") options.keep = whole(flag, value, 1, MAX_KEEP);
    else if (flag === "--quiet") options.quietMinutes = whole(flag, value, 0, MAX_QUIET_MINUTES);
    else throw new Error(`Unknown option ${flag}. Usage: hivemind ${USAGE}`);
    i += 1;
  }
  return options;
}
