import type { Hive } from "./hive.ts";
import { runWork } from "./diagnostics.ts";

/** Default retention window of the operational logs, in days (`HIVEMIND_RETENTION_DAYS`). */
export const DEFAULT_RETENTION_DAYS = 30;
/** How often `serve` runs maintenance; the first run is shortly after startup. */
export const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60_000;
export const MAINTENANCE_FIRST_RUN_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_RETENTION_DAYS = 36_500;
/**
 * Small tables read on every sweep or request whose statistics `PRAGMA optimize` leaves stale: it re-analyzes a
 * table only once its size has changed tenfold, so a table grown several times over kept its old row counts and the
 * planner kept scanning it (the launch sweep read every launch request instead of the state index).
 */
export const ANALYZED_TABLES = ["launch_requests", "agents", "task_records", "launcher_commands", "channels"] as const;
/**
 * Never analyzed by the server, not even when PRAGMA optimize would: analyzing `messages` blocks for seconds on a
 * large hive, within SQLite's row limit too, and its plans do not need it (planner-statistics.test.ts plans the hot
 * paths with its statistics as a large hive has them, and with none). Its statistics stay as they are.
 */
export const NEVER_ANALYZED_TABLES = ["messages"] as const;
/** Rows per index ANALYZE reads for ANALYZED_TABLES: the statistics stay close and each table takes milliseconds. */
export const ANALYSIS_ROW_LIMIT = 400;

/**
 * Parses the retention window: a whole number of days, 0 disables retention pruning.
 * Unset or empty means the default (30 days); anything else is a startup error.
 */
export function retentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HIVEMIND_RETENTION_DAYS?.trim();
  if (!raw) return DEFAULT_RETENTION_DAYS;
  if (!/^\d+$/.test(raw) || Number(raw) > MAX_RETENTION_DAYS)
    throw new Error(`HIVEMIND_RETENTION_DAYS must be a whole number of days between 0 (disabled) and ${MAX_RETENTION_DAYS}, got "${raw}"`);
  return Number(raw);
}

export type MaintenanceResult = {
  /** The cutoff used for retention, or null when retention is disabled. */
  cutoff: number | null;
  inboxDeliveries: number;
  agentLifecycle: number;
  /** Day rows of the UI usage counter deleted for being older than 90 days; its own window, never turned off. */
  uiUsage: number;
  uploads: { attachments: number; blobs: number };
};

/**
 * One maintenance pass. Retention prunes only append-only operational logs older than the window:
 * acknowledged or superseded inbox deliveries (per-message receipts and totals are kept) and agent lifecycle events.
 * Messages and tasks are never deleted. The UI usage counter keeps its own 90 days (docs/ui-usage.md). Unsent uploads
 * older than a day and unreferenced blobs are collected (as `hivemind gc` does), then the planner statistics are
 * refreshed: those SQLite considers stale except NEVER_ANALYZED_TABLES, and those of ANALYZED_TABLES.
 */
export function runMaintenance(hive: Hive, options: { retentionDays: number; now?: number }): MaintenanceResult {
  const now = options.now ?? Date.now();
  const cutoff = options.retentionDays > 0 ? now - options.retentionDays * DAY_MS : null;
  const inboxDeliveries = cutoff === null ? 0 : hive.inbox.prune(cutoff);
  const agentLifecycle = cutoff === null ? 0 : hive.lifecycleLog.prune(cutoff);
  const uiUsage = hive.uiUsage.prune(now);
  const uploads = hive.files.gcFiles();
  hive.storage.optimize([...NEVER_ANALYZED_TABLES, ...ANALYZED_TABLES]);
  hive.storage.analyze(ANALYZED_TABLES, ANALYSIS_ROW_LIMIT);
  return { cutoff, inboxDeliveries, agentLifecycle, uiUsage, uploads };
}

/** Schedules maintenance inside `serve`; the returned function stops it (call it before closing the hive). */
export function startMaintenance(hive: Hive, options: {
  retentionDays: number; firstRunMs?: number; intervalMs?: number; onResult?: (result: MaintenanceResult) => void;
}): () => void {
  let interval: ReturnType<typeof setInterval> | undefined;
  const run = () => runWork("maintenance", () => {
    try {
      const result = runMaintenance(hive, { retentionDays: options.retentionDays });
      options.onResult?.(result);
    } catch (error) {
      // A failed pass (e.g. a busy database) is retried on the next interval; it never stops the server.
      console.error(`hivemind maintenance failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  const first = setTimeout(() => {
    run();
    interval = setInterval(run, options.intervalMs ?? MAINTENANCE_INTERVAL_MS);
    interval.unref();
  }, options.firstRunMs ?? MAINTENANCE_FIRST_RUN_MS);
  first.unref();
  return () => { clearTimeout(first); if (interval) clearInterval(interval); };
}

/** Pause between two steps of the search index backfill, so requests run in between; at least the step's own time. */
export const SEARCH_BACKFILL_GAP_MS = 25;
/** A step whose timer fires this late finds the server busy: it waits SEARCH_BACKFILL_BUSY_MS instead of working. */
export const SEARCH_BACKFILL_LATE_MS = 50;
export const SEARCH_BACKFILL_BUSY_MS = 250;
/** After a failed step (a busy database), the next one waits this long. */
export const SEARCH_BACKFILL_RETRY_MS = 5_000;

/**
 * Fills the search index of an upgraded hive in the background (docs/search.md): one bounded step, a pause at least as
 * long as the step, the next, until nothing is left; search uses its index-free path meanwhile. A step whose timer
 * fires late (requests kept the event loop busy) waits longer instead. The returned function stops it (call it before
 * closing the hive); a later start resumes where it stopped.
 */
export function startSearchIndexBackfill(hive: Pick<Hive, "messageQueries">, options: {
  gapMs?: number; lateMs?: number; busyMs?: number; retryMs?: number; now?: () => number;
} = {}): () => void {
  const gap = options.gapMs ?? SEARCH_BACKFILL_GAP_MS;
  const now = options.now ?? (() => performance.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = 0;
  let stopped = false;
  const schedule = (ms: number) => {
    if (stopped) return;
    due = now() + ms;
    timer = setTimeout(step, ms);
    timer.unref();
  };
  const step = () => {
    if (now() - due > (options.lateMs ?? SEARCH_BACKFILL_LATE_MS)) {
      schedule(options.busyMs ?? SEARCH_BACKFILL_BUSY_MS);
      return;
    }
    const start = now();
    try {
      if (hive.messageQueries.buildSearchIndex()) schedule(Math.max(gap, now() - start));
    } catch (error) {
      console.error(`hivemind search index backfill failed: ${error instanceof Error ? error.message : String(error)}`);
      schedule(options.retryMs ?? SEARCH_BACKFILL_RETRY_MS);
    }
  };
  schedule(gap);
  return () => { stopped = true; clearTimeout(timer); };
}
