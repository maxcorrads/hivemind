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
 * says busy). Plain JavaScript evaluated as the worker's script, so it runs the same from src/ and from the bundle.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.path);
db.exec("PRAGMA busy_timeout = 0");
const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
let timer;
const tick = () => {
  try {
    const result = checkpoint.get();
    if (workerData.report) parentPort.postMessage({ log: result.log, checkpointed: result.checkpointed });
  } catch (error) {
    const code = Number(error && error.errcode) & 0xff;
    if (code !== 5 && code !== 6) parentPort.postMessage({ error: String((error && error.message) || error) });
  }
  timer = setTimeout(tick, workerData.intervalMs);
};
parentPort.on("message", message => {
  if (message !== "stop") return;
  clearTimeout(timer);
  db.close();
  parentPort.close();
});
timer = setTimeout(tick, workerData.intervalMs);
`;

export type WalCheckpointerOptions = {
  intervalMs?: number;
  /** Called after each checkpoint with SQLite's answer: frames in the WAL and frames now in the database file (tests). */
  onCheckpoint?: (result: { log: number; checkpointed: number }) => void;
};

export type WalCheckpointer = {
  /** Stops checkpointing and closes the worker's connection; the server's connection checkpoints itself again. */
  stop(): Promise<void>;
};

/**
 * Moves WAL checkpoints off the event loop. SQLite checkpoints inside the commit that fills the WAL to
 * `wal_autocheckpoint` pages, so about one message send in 50 waited 20-70 ms while the event loop, and every
 * request, waited with it. Here a worker thread checkpoints the file every `intervalMs` on its own connection,
 * and `db` (the server's connection) checkpoints itself only past WAL_AUTOCHECKPOINT_BYTES.
 *
 * Call stop() before closing `db`: the last connection to close checkpoints and removes the WAL, so the worker's
 * must close first. A worker that fails is logged and the server's connection goes back to SQLite's own checkpoints.
 * An in-memory database has no WAL: nothing starts.
 */
export function startWalCheckpointer(db: DatabaseSync, file: string, options: WalCheckpointerOptions = {}): WalCheckpointer {
  if (file === ":memory:" || file === "") return { stop: async () => {} };
  const previous = Number(pragma(db, "wal_autocheckpoint"));
  const pageSize = Number(pragma(db, "page_size"));
  db.exec(`PRAGMA wal_autocheckpoint = ${Math.ceil(WAL_AUTOCHECKPOINT_BYTES / pageSize)}`);
  let running = true, reported = "";
  const restore = () => {
    try { db.exec(`PRAGMA wal_autocheckpoint = ${previous}`); } catch { /* the connection is already closed */ }
  };
  const report = (message: string) => {
    // One line per distinct failure: a checkpoint that keeps failing must not flood the log every interval.
    if (message === reported) return;
    reported = message;
    console.error(`hivemind WAL checkpointer: ${message}`);
  };
  const worker = new Worker(WORKER_SOURCE, {
    eval: true, execArgv: [],
    workerData: { path: file, intervalMs: options.intervalMs ?? WAL_CHECKPOINT_INTERVAL_MS, report: options.onCheckpoint !== undefined },
  });
  worker.unref();
  worker.on("message", (message: { error?: string; log?: number; checkpointed?: number }) => {
    if (message.error !== undefined) report(message.error);
    else if (running) options.onCheckpoint?.({ log: Number(message.log), checkpointed: Number(message.checkpointed) });
  });
  worker.on("error", error => report(error instanceof Error ? error.message : String(error)));
  const exited = new Promise<void>(resolve => worker.once("exit", () => {
    if (running) {
      // It stopped by itself (it could not open the database): commits checkpoint as before.
      running = false;
      restore();
      report("stopped; SQLite checkpoints inside commits again");
    }
    resolve();
  }));
  let stopping: Promise<void> | null = null;
  return {
    stop() {
      stopping ??= (async () => {
        if (running) {
          running = false;
          restore();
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
