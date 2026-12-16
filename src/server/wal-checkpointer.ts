import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

/** How often the background checkpointer copies committed WAL frames into the database file. */
export const WAL_CHECKPOINT_INTERVAL_MS = 500;
/**
 * WAL size at which a commit on the server's own connection still checkpoints, inside the commit, while the
 * background checkpointer runs: only when it falls behind. 40 MiB is 10,240 pages of 4 KiB; SQLite's default is
 * 1,000 pages, a checkpoint inside about every 50th message send.
 */
export const WAL_AUTOCHECKPOINT_BYTES = 40 * 1024 * 1024;
/** How long stop() waits for the worker to close its connection before it terminates the thread. */
const STOP_TIMEOUT_MS = 5_000;

/**
 * The worker: its own connection with no busy wait, a PASSIVE checkpoint every interval. PASSIVE never waits for
 * readers or the writer and never blocks them; a checkpoint already running elsewhere just skips this one (its row
 * says busy). Contention (SQLITE_BUSY, SQLITE_LOCKED) is skipped too; any other failure (an I/O error, a read-only
 * file) would repeat at every interval, so the worker reports it and stops. Plain JavaScript evaluated as the
 * worker's script, so it runs the same from src/ and from the bundle.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.path);
db.exec("PRAGMA busy_timeout = 0");
const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
let timer;
const stop = () => {
  clearTimeout(timer);
  db.close();
  parentPort.close();
};
const contention = error => {
  const code = Number(error && error.errcode) & 0xff;
  return code === 5 || code === 6 || (!code && /database (?:table )?is locked|busy/i.test(String(error && error.message)));
};
const tick = () => {
  try {
    const result = checkpoint.get();
    if (workerData.report) parentPort.postMessage({ log: result.log, checkpointed: result.checkpointed });
  } catch (error) {
    if (!contention(error)) {
      parentPort.postMessage({ error: String((error && error.message) || error), fatal: true });
      stop();
      return;
    }
  }
  timer = setTimeout(tick, workerData.intervalMs);
};
parentPort.on("message", message => {
  if (message === "stop") stop();
});
timer = setTimeout(tick, workerData.intervalMs);
`;

/**
 * Whether `version` of SQLite has the fix of the WAL-reset bug (https://sqlite.org/wal.html#walresetbug): 3.51.3
 * and later, and the 3.50.7 and 3.44.6 backports. Before it, a commit that starts the WAL over while another
 * connection checkpoints can, rarely, leave part of that commit out of the database file: exactly what a
 * checkpointing worker beside the server's connection does all day.
 */
export function hasWalResetFix(version: string): boolean {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  if (major !== 3) return major > 3;
  if (minor === 51) return patch >= 3;
  if (minor === 50) return patch >= 7;
  if (minor === 44) return patch >= 6;
  return minor > 51;
}

export type WalCheckpointerOptions = {
  intervalMs?: number;
  /** Called after each checkpoint with SQLite's answer: frames in the WAL and frames now in the database file (tests). */
  onCheckpoint?: (result: { log: number; checkpointed: number }) => void;
  /** The SQLite version that decides whether the worker may run (tests); by default the connection's own. */
  sqliteVersion?: string;
};

export type WalCheckpointer = {
  /** Stops checkpointing and closes the worker's connection; the server's connection checkpoints itself again. */
  stop(): Promise<void>;
};

const IDLE: WalCheckpointer = { stop: async () => {} };

/**
 * Moves WAL checkpoints off the event loop. SQLite checkpoints inside the commit that fills the WAL to
 * `wal_autocheckpoint` pages, so about one message send in 50 waited 20-70 ms while the event loop, and every
 * request, waited with it. Here a worker thread checkpoints the file every `intervalMs` on its own connection,
 * and `db` (the server's connection) checkpoints itself only past WAL_AUTOCHECKPOINT_BYTES.
 *
 * Call stop() before closing `db`: the last connection to close checkpoints and removes the WAL, so the worker's
 * must close first. Nothing starts on a SQLite without the WAL-reset fix (hasWalResetFix) or for an in-memory
 * database, which has no WAL. A worker that cannot start, stops by itself or fails other than by contention is
 * logged, stopped, and the server's connection goes back to SQLite's own checkpoints.
 */
export function startWalCheckpointer(db: DatabaseSync, file: string, options: WalCheckpointerOptions = {}): WalCheckpointer {
  if (file === ":memory:" || file === "") return IDLE;
  const version = options.sqliteVersion ?? String(Object.values(db.prepare("SELECT sqlite_version()").get() ?? {})[0]);
  if (!hasWalResetFix(version)) {
    // Expected on older Node releases, not a failure: on stdout, which Server.app does not show as an error.
    console.log(`hivemind WAL checkpointer: off; SQLite ${version} predates the WAL-reset fix (3.51.3), so commits checkpoint as SQLite does by default`);
    return IDLE;
  }
  let reported = "";
  const report = (message: string) => {
    // One line per distinct failure: a checkpoint that keeps failing must not flood the log every interval.
    if (message === reported) return;
    reported = message;
    console.error(`hivemind WAL checkpointer: ${message}`);
  };
  let worker: Worker;
  try {
    worker = new Worker(WORKER_SOURCE, {
      eval: true, execArgv: [],
      workerData: { path: file, intervalMs: options.intervalMs ?? WAL_CHECKPOINT_INTERVAL_MS, report: options.onCheckpoint !== undefined },
    });
  } catch (error) {
    // The threshold is raised only once the worker exists: nothing to restore.
    report(error instanceof Error ? error.message : String(error));
    report("not started; SQLite checkpoints inside commits");
    return IDLE;
  }
  worker.unref();
  const previous = Number(pragma(db, "wal_autocheckpoint"));
  const pageSize = Number(pragma(db, "page_size"));
  db.exec(`PRAGMA wal_autocheckpoint = ${Math.ceil(WAL_AUTOCHECKPOINT_BYTES / pageSize)}`);
  let running = true;
  /** Back to SQLite's own checkpoints, once: on stop() or whenever the worker can no longer checkpoint. */
  const fallBack = (reason: string | null) => {
    if (!running) return;
    running = false;
    try { db.exec(`PRAGMA wal_autocheckpoint = ${previous}`); } catch { /* the connection is already closed */ }
    if (reason !== null) report(reason);
  };
  const STOPPED = "stopped; SQLite checkpoints inside commits again";
  worker.on("message", (message: { error?: string; fatal?: boolean; log?: number; checkpointed?: number }) => {
    if (message.error !== undefined) {
      report(message.error);
      if (message.fatal) fallBack(STOPPED);
    } else if (running) options.onCheckpoint?.({ log: Number(message.log), checkpointed: Number(message.checkpointed) });
  });
  // An exception the worker did not catch (it could not open the database): it exits next.
  worker.on("error", error => { report(error instanceof Error ? error.message : String(error)); fallBack(STOPPED); });
  const exited = new Promise<void>(resolve => worker.once("exit", () => { fallBack(STOPPED); resolve(); }));
  let stopping: Promise<void> | null = null;
  return {
    stop() {
      stopping ??= (async () => {
        if (running) {
          fallBack(null);
          worker.postMessage("stop");
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, STOP_TIMEOUT_MS); });
        await Promise.race([exited, deadline]);
        clearTimeout(timer);
        await worker.terminate();
      })();
      return stopping;
    },
  };
}

/** The background checkpoints of one connection: `serve` starts them on the hive it owns. Stop them before closing it. */
export type WalCheckpoints = {
  /** Starts the worker, unless it runs already. */
  start(options?: WalCheckpointerOptions): void;
  /** Stops the worker, if one runs, and resolves once its connection is closed. */
  stop(): Promise<void>;
};

export function walCheckpoints(db: DatabaseSync, file: string): WalCheckpoints {
  let running: WalCheckpointer | null = null;
  return {
    start(options) {
      running ??= startWalCheckpointer(db, file, options);
    },
    stop() {
      const stopping = running?.stop() ?? Promise.resolve();
      running = null;
      return stopping;
    },
  };
}

function pragma(db: DatabaseSync, name: string): unknown {
  return Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
}
