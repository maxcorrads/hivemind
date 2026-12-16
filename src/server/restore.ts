import { closeSync, constants, copyFileSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DATABASE, backupName, backupsFolder, checkBackupsFolder, prepareBackupsFolder, readBackup, syncFolder,
} from "./backup.ts";
import { Hive } from "./hive.ts";
import { acquireInstanceLock } from "./instance-lock.ts";
import { LATEST_VERSION, schemaVersion } from "./migrations/index.ts";

// `hivemind restore BACKUP` (docs/storage-and-backup.md#restoring-an-automatic-backup): puts a backup's database in
// place of the data folder's, with no server running. The database it replaces is set aside first, with its -wal, -shm
// and -journal files, into a new private folder of its own, so that no file of another database stays beside the
// restored one and no earlier restore's set-aside files are touched.

/** The database and every file SQLite keeps beside it: moved as one set, never mixed with another database's. */
const DATABASE_FILES = [DATABASE, `${DATABASE}-wal`, `${DATABASE}-shm`, `${DATABASE}-journal`];

export type RestoreResult = {
  /** The backup restored and the schema version of its database. */
  backup: string; schemaVersion: number;
  /** The new folder the replaced database went to, and its files; empty when the data folder had none. */
  setAside: string | null; moved: string[];
  /** Launcher commands the restore settled because this data folder's launcher-queue.key cannot open them. */
  settledLaunches: number;
};

/**
 * Restores the backup folder `backup` into the data folder `home`. It holds the data folder's server lock throughout,
 * so it refuses to run beside a server and no server starts during it. Nothing is changed until the backup is checked
 * (complete, a schema this Hivemind can open). A move that fails puts back what was moved and changes nothing; so does
 * a copy that fails. The restored database is then opened once as the server would open it, settling the launches the
 * data folder's launcher-queue.key cannot read (LauncherQueue.settleLost).
 */
export function runRestore(options: { home: string; backup: string; now?: () => number }): RestoreResult {
  const home = path.resolve(options.home);
  const backup = path.resolve(options.backup);
  const manifest = readBackup(backup);
  if (typeof manifest === "string") throw new Error(`${backup} is not a complete backup: ${manifest}`);
  const source = path.join(backup, DATABASE);
  const version = readSchemaVersion(source);
  if (version > LATEST_VERSION)
    throw new Error(`The backup's database has schema version ${version}, newer than this Hivemind supports (${LATEST_VERSION}). ` +
      `Install the Hivemind that made it${typeof manifest.hivemind === "string" ? ` (${manifest.hivemind})` : ""} or a later one, then restore it.`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = acquireInstanceLock(home);
  try {
    const present = DATABASE_FILES.filter(name => lstatSync(path.join(home, name), { throwIfNoEntry: false }));
    let setAside: string | null = null;
    if (present.length) {
      const folder = checkBackupsFolder(home, backupsFolder(home));
      prepareBackupsFolder(folder);
      setAside = path.join(folder, `before-restore-${backupName((options.now ?? Date.now)())}`);
      // A folder of its own: an earlier restore's, made the same second, is never written into.
      mkdirSync(setAside, { mode: 0o700 });
      moveAll(present, home, setAside);
      syncFolder(setAside);
    }
    const left = DATABASE_FILES.filter(name => lstatSync(path.join(home, name), { throwIfNoEntry: false }));
    if (left.length) throw new Error(`${left.join(", ")} is still in ${home}; nothing was restored` +
      (setAside ? `. The files set aside are in ${setAside}` : ""));
    try {
      copyPrivate(source, path.join(home, DATABASE));
      syncFolder(home);
    } catch (error) {
      rmSync(path.join(home, DATABASE), { force: true });
      if (setAside) moveAll(present, setAside, home);
      throw error;
    }
    let settledLaunches: number;
    try {
      const hive = new Hive(path.join(home, DATABASE), { settleLostLaunches: true });
      settledLaunches = hive.settledLaunches;
      hive.close();
    } catch (error) {
      throw new Error(`The backup's database is in ${home}, but it could not be opened: ${(error as Error).message}` +
        (setAside ? `. The database it replaced is in ${setAside}` : ""));
    }
    return { backup, schemaVersion: version, setAside, moved: present, settledLaunches };
  } finally {
    lock.release();
  }
}

function readSchemaVersion(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return schemaVersion(db); } finally { db.close(); }
}

/** Moves each of `names` from `from` to `to`; when one fails, moves back the ones already moved and throws. */
export function moveAll(names: string[], from: string, to: string): void {
  const moved: string[] = [];
  try {
    for (const name of names) {
      if (lstatSync(path.join(to, name), { throwIfNoEntry: false })) throw new Error(`${path.join(to, name)} already exists`);
      renameSync(path.join(from, name), path.join(to, name));
      moved.push(name);
    }
  } catch (error) {
    for (const name of moved.reverse()) {
      try { renameSync(path.join(to, name), path.join(from, name)); } catch { /* reported below */ }
    }
    throw new Error(`Could not move ${path.join(from, names[moved.length] ?? "")} to ${to}: ${(error as Error).message}. ` +
      "Nothing was restored; the files are where they were.");
  }
}

/** Copies `source` to the new 0600 file `target`, written in full and flushed before it takes the database's name. */
function copyPrivate(source: string, target: string): void {
  const incoming = `${target}.restoring`;
  rmSync(incoming, { force: true });
  try {
    copyFileSync(source, incoming, constants.COPYFILE_EXCL);
    const fd = openSync(incoming, constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      // The copy may carry the backup's mode; the data folder's database is private.
      fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(incoming, target);
  } catch (error) {
    rmSync(incoming, { force: true });
    throw error;
  }
}

const restoreUsage = "restore BACKUP_FOLDER [--json]";

/** `hivemind restore`: restores HIVEMIND_HOME from a backup folder and prints what it did. */
export function restoreCommand(argv: string[], io: { home: string; out: (line: string) => void }): number {
  const json = argv.includes("--json");
  const rest = argv.filter(arg => arg !== "--json");
  if (rest.length !== 1 || rest[0]!.startsWith("--")) throw new Error(`Usage: hivemind ${restoreUsage}`);
  const result = runRestore({ home: io.home, backup: rest[0]! });
  if (json) io.out(JSON.stringify(result));
  else {
    io.out(`Restored ${result.backup} into ${path.resolve(io.home)}.`);
    if (result.setAside) io.out(`The database it replaced (${result.moved.join(", ")}) is in ${result.setAside}.`);
    if (result.settledLaunches)
      io.out(`${result.settledLaunches} launch or close command${result.settledLaunches === 1 ? "" : "s"} waiting at backup time ` +
        "could not be read without the old launcher queue key and were settled as failed.");
  }
  return 0;
}
