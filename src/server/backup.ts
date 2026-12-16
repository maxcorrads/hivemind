import {
  chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, rmSync, statSync, writeSync,
} from "node:fs";
import path from "node:path";
import * as sqlite from "node:sqlite";
import { packageVersion } from "../shared/package-root.ts";
import { schemaVersion } from "./migrations/index.ts";
import { preparePrivateDatabase } from "./private-database.ts";
import { newestMessageAt } from "./services/message-queries.ts";
import { Storage } from "./storage.ts";

// `hivemind backup` (docs/storage-and-backup.md#automatic-backups): a consistent copy of hive.db, taken with SQLite's
// backup API while the server keeps running, plus the data folder's small config files and never a secret. Hivemind
// Server.app runs it once a day; anyone can run it by hand. It never changes the database or a file of the data folder
// (with no server running, SQLite leaves the database's empty -wal and -shm files, which the next start uses).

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
/** A JSON file at the top of the data folder up to this size is a small config file the backup takes. */
export const MAX_CONFIG_BYTES = 256 * 1024;
export const MANIFEST = "backup.json";
const DATABASE = "hive.db";
/** `2026-01-31T03-12-45Z`: the snapshot's UTC time, sortable, without the colons Finder shows as slashes. */
const NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;
/** A backup being written: `<name>.<pid>.partial`, renamed to `<name>` once complete. */
const PARTIAL = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.(\d+)\.partial$/;

/**
 * JSON files never copied: removed features' files that held a provider API key, a bot token or a session key. Only
 * JSON files are config, so the database, `server.lock` and the launcher queue's key (`launcher-queue.key`) never are.
 */
const NEVER_COPIED = new Set(["adaptive-routing.json", "telegram.json", "last-join.json"]);
/** A file name or a JSON key like these marks a secret; such a file stays out of the backup. */
const SECRET_NAME = /secret|token|passw|credential|api[-_]?key|private|cookie|\.key$|\.pem$|\.env/i;
const SECRET_KEY = /secret|token|passw|credential|api[-_]?key|private|cookie/i;
/** `key`, `api_key`, `accessKey`: a JSON key naming a key. */
const KEY_NAME = /(?:^|[-_.])[Kk][Ee][Yy]$|[a-z]Key$/;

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

export type SkippedFile = { name: string; reason: "secret" | "too large" | "not a regular file" | "unreadable" };

export type BackupResult =
  | {
    status: "ok"; name: string; folder: string; createdAt: string; ms: number; bytes: number; schemaVersion: number;
    files: string[]; skipped: SkippedFile[]; removed: string[];
  }
  | { status: "busy"; lastMessageAt: string; quietMinutes: number };

/** The manifest each backup carries (`backup.json`). */
export type BackupManifest = {
  format: 1;
  /** When the snapshot was taken: what the copy holds. */
  createdAt: string;
  finishedAt: string;
  hivemind: string;
  schemaVersion: number;
  database: { file: typeof DATABASE; bytes: number };
  files: string[];
  skipped: SkippedFile[];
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
  const folder = path.resolve(options.to ?? backupsFolder(home));
  if (folder === home || folder.startsWith(`${home}${path.sep}`)) throw new Error("Backups cannot go inside the data folder");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!statSync(folder).isDirectory()) throw new Error(`${folder} is not a folder`);
  chmodSync(folder, 0o700);
  removeAbandoned(folder);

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
      const version = schemaVersion(source);
      const name = backupName(started);
      if (statSync(path.join(folder, name), { throwIfNoEntry: false })) throw new Error(`A backup named ${name} already exists`);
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
  try {
    const copy = path.join(partial, DATABASE);
    checkCopy(copy);
    const config = copyConfigFiles(home, partial);
    if (options.signal?.aborted) throw new Error("Backup cancelled");
    const finished = now();
    const manifest: BackupManifest = {
      format: 1, createdAt: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString(),
      hivemind: packageVersion(), schemaVersion: taken.schemaVersion, database: { file: DATABASE, bytes: statSync(copy).size },
      files: config.files, skipped: config.skipped, dataFolder: home,
    };
    writePrivateFile(path.join(partial, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    renameSync(partial, path.join(folder, name));
    syncFolder(folder);
    return {
      status: "ok", name, folder: path.join(folder, name), createdAt: manifest.createdAt, ms: finished - started,
      bytes: manifest.database.bytes, schemaVersion: taken.schemaVersion, files: config.files, skipped: config.skipped,
      removed: prune(folder, keep),
    };
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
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

/**
 * The data folder's small config files: regular JSON files at its top, up to MAX_CONFIG_BYTES, whose name and keys
 * do not look like a secret. Folders (attachments, clients, pending sends) and every other file stay out.
 */
function copyConfigFiles(home: string, into: string): { files: string[]; skipped: SkippedFile[] } {
  const files: string[] = [];
  const skipped: SkippedFile[] = [];
  for (const name of readdirSync(home).sort()) {
    if (name.startsWith(".") || !name.toLowerCase().endsWith(".json") || NEVER_COPIED.has(name)) continue;
    const file = path.join(home, name);
    const stat = lstatSync(file);
    if (!stat.isFile()) { skipped.push({ name, reason: "not a regular file" }); continue; }
    if (SECRET_NAME.test(name)) { skipped.push({ name, reason: "secret" }); continue; }
    if (stat.size > MAX_CONFIG_BYTES) { skipped.push({ name, reason: "too large" }); continue; }
    let text: string;
    try {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { text = readFileSync(fd, "utf8"); } finally { closeSync(fd); }
      if (holdsSecret(JSON.parse(text))) { skipped.push({ name, reason: "secret" }); continue; }
    } catch {
      skipped.push({ name, reason: "unreadable" });
      continue;
    }
    writePrivateFile(path.join(into, name), text);
    files.push(name);
  }
  return { files, skipped };
}

function holdsSecret(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsSecret);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([key, inner]) => SECRET_KEY.test(key) || KEY_NAME.test(key) || holdsSecret(inner));
}

/** Writes a new 0600 file and flushes it to disk. */
function writePrivateFile(file: string, text: string): void {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Makes a rename in `folder` durable. */
function syncFolder(folder: string): void {
  const fd = openSync(folder, constants.O_RDONLY);
  try { fsyncSync(fd); } catch { /* not every file system syncs a folder */ } finally { closeSync(fd); }
}

/** Removes `.partial` folders whose run is gone (killed, or the Mac stopped); a live run's is left alone. */
function removeAbandoned(folder: string): void {
  for (const entry of readdirSync(folder)) {
    const match = PARTIAL.exec(entry);
    if (match && !alive(Number(match[1]))) rmSync(path.join(folder, entry), { recursive: true, force: true });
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

/** The complete backups in `folder`, newest first: folders named by their time that hold a manifest. */
export function listBackups(folder: string): string[] {
  let entries: string[];
  try { entries = readdirSync(folder); } catch { return []; }
  return entries.filter(name => NAME.test(name) && lstatSync(path.join(folder, name)).isDirectory()
    && statSync(path.join(folder, name, MANIFEST), { throwIfNoEntry: false })?.isFile())
    .sort().reverse();
}

/**
 * Removes every complete backup but the newest `keep` and returns their names. Nothing else in the folder is touched;
 * one that cannot be removed now is tried again after the next backup.
 */
function prune(folder: string, keep: number): string[] {
  return listBackups(folder).slice(keep).filter(name => {
    try {
      rmSync(path.join(folder, name), { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  });
}

const USAGE = "backup [--to FOLDER] [--keep N] [--quiet MINUTES] [--json]";

/** Where SIGTERM and SIGINT arrive: the process, or an EventEmitter in tests. */
type Signals = {
  once(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  off(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
};
export type BackupCommandIO = { home: string; out: (line: string) => void; signals?: Signals };

/**
 * `hivemind backup`: one backup of HIVEMIND_HOME, printed as one line (JSON with `--json`, which Hivemind Server.app
 * reads). Returns the exit status: 0, or BUSY_EXIT when `--quiet` found the hive busy. SIGTERM and SIGINT cancel the
 * copy and remove what it wrote.
 */
export async function backupCommand(argv: string[], io: BackupCommandIO): Promise<number> {
  const options = parseBackupArgs(argv, io.home);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const signals = io.signals ?? process;
  signals.once("SIGTERM", cancel);
  signals.once("SIGINT", cancel);
  try {
    const result = await runBackup({ ...options, signal: controller.signal });
    if (argv.includes("--json")) io.out(JSON.stringify(result));
    else if (result.status === "busy") {
      io.out(`No backup: the hive is busy (last message at ${result.lastMessageAt}, quiet period ${result.quietMinutes} min).`);
    } else {
      const removed = result.removed.length ? `; removed ${result.removed.length} older` : "";
      io.out(`Backup saved to ${result.folder} (${(result.bytes / 1048576).toFixed(1)} MiB database, ` +
        `${result.files.length} config file${result.files.length === 1 ? "" : "s"}, ${(result.ms / 1000).toFixed(1)} s)${removed}.`);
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
