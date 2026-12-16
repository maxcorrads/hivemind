import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { validated } from "../shared/api-contract.ts";
import { HiveError, type Agent } from "../shared/types.ts";
import {
  isUiEvent, UI_EVENTS, UI_USAGE_DEFAULT_DAYS, UI_USAGE_RETENTION_DAYS, uiUsageBatchSchema, usageDay, usageDayBefore,
  type UiUsagePolicy, type UiUsageReport, type UiUsageRow,
} from "../shared/ui-usage.ts";
import type { Core } from "./services/ports.ts";

function assertHuman(actor: Agent): void {
  if (actor.role !== "human") throw new HiveError(403, "Only Human's UI counts its usage");
}

/** Human's setting as stored; on at revision 0 before any change. */
function storedPolicy(db: DatabaseSync): UiUsagePolicy {
  const row = db.prepare("SELECT enabled, revision FROM ui_usage_policy WHERE id = 1").get() as
    { enabled: number; revision: number } | undefined;
  return row ? { enabled: row.enabled === 1, revision: Number(row.revision) } : { enabled: true, revision: 0 };
}

/**
 * The counts of the last `days` local days, today included: every catalog event (zero when unused), then any stored
 * name the catalog no longer has, most used first. Read only: the server's store and `hivemind usage` share it.
 */
function usageReport(db: DatabaseSync, days: number, now: number): UiUsageReport {
  if (!Number.isSafeInteger(days) || days < 1 || days > UI_USAGE_RETENTION_DAYS)
    throw new HiveError(400, `The window is 1 to ${UI_USAGE_RETENTION_DAYS} days`);
  const from = usageDayBefore(now, days - 1), to = usageDay(now);
  const stored = db.prepare(`SELECT event, SUM(count) AS count, COUNT(*) AS days FROM ui_usage
    WHERE day >= ? AND day <= ? GROUP BY event`).all(from, to) as Array<{ event: string; count: number; days: number }>;
  const byEvent = new Map(stored.map(row => [row.event, { event: row.event, count: Number(row.count), days: Number(row.days) }]));
  const events: UiUsageRow[] = [...UI_EVENTS.map(event => byEvent.get(event) ?? { event, count: 0, days: 0 }),
    ...stored.filter(row => !isUiEvent(row.event)).map(row => byEvent.get(row.event)!)];
  events.sort((a, b) => b.count - a.count || a.event.localeCompare(b.event));
  const first = db.prepare("SELECT MIN(day) AS day FROM ui_usage").get() as { day: string | null } | undefined;
  return { enabled: storedPolicy(db).enabled, days, from, to, since: first?.day ?? null, events };
}

/**
 * The local UI usage counter (docs/ui-usage.md): a count per UI event name per local day, which the web UI reports in
 * batches. Only names from the catalog (src/shared/ui-usage.ts) are stored, so no content, id or text ever is. It is on
 * until Human turns it off; off, nothing is counted and what was counted stays until retention deletes it.
 */
export class UiUsageStore {
  constructor(private readonly deps: Core) {}
  private get db() { return this.deps.storage.db; }

  /** Human's setting and its revision; on at revision 0 when never set. */
  policy(): UiUsagePolicy {
    return storedPolicy(this.db);
  }

  /**
   * Turns the counter on or off. A change moves the revision on and publishes a `ui-usage` event, so every window
   * follows it and drops what it counted under the old setting; the same setting again changes nothing.
   */
  setEnabled(actor: Agent, enabled: boolean): UiUsagePolicy {
    assertHuman(actor);
    return this.deps.storage.transaction(() => {
      const current = this.policy();
      if (current.enabled === enabled) return current;
      const next = { enabled, revision: current.revision + 1 };
      this.db.prepare(`INSERT INTO ui_usage_policy(id, enabled, revision) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, revision = excluded.revision`).run(enabled ? 1 : 0, next.revision);
      this.deps.bus.emit("ui-usage", next);
      return next;
    });
  }

  /**
   * Adds one batch to the day of `now`. Names the catalog does not have are dropped; the whole batch is while the
   * counter is off or when it was counted under another revision of the setting (a window that had not heard of a
   * change: off since, or off and on again). Returns how many events were counted.
   */
  record(actor: Agent, raw: unknown, now = Date.now()): { recorded: number } {
    assertHuman(actor);
    const { counts, revision } = validated(uiUsageBatchSchema, raw);
    return this.deps.storage.transaction(() => {
      const policy = this.policy();
      if (!policy.enabled || policy.revision !== revision) return { recorded: 0 };
      const day = usageDay(now);
      const add = this.db.prepare(`INSERT INTO ui_usage(day, event, count) VALUES (?, ?, ?)
        ON CONFLICT(day, event) DO UPDATE SET count = count + excluded.count`);
      let recorded = 0;
      for (const [event, count] of Object.entries(counts)) {
        if (!isUiEvent(event)) continue;
        add.run(day, event, count);
        recorded += count;
      }
      return { recorded };
    });
  }

  /** Deletes the counts of days more than 90 days before the day of `now`; returns how many day rows went. */
  prune(now = Date.now()): number {
    const cutoff = usageDayBefore(now, UI_USAGE_RETENTION_DAYS);
    return Number(this.db.prepare("DELETE FROM ui_usage WHERE day < ?").run(cutoff).changes);
  }

  /** The counts of the last `days` local days, today included (see `usageReport`). */
  report(days = UI_USAGE_DEFAULT_DAYS, now = Date.now()): UiUsageReport {
    return usageReport(this.db, days, now);
  }
}

/**
 * `hivemind usage`: the report read from the hive database at `dbPath`, opened read only. It never migrates, writes or
 * cleans up, so it reads a home that an older or a running server uses and leaves it as it was. Null when there is
 * nothing to read: no database, or one no server with the counter has upgraded yet.
 */
export function readUiUsageReport(dbPath: string, days = UI_USAGE_DEFAULT_DAYS, now = Date.now()): UiUsageReport | null {
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const tables = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('ui_usage', 'ui_usage_policy')")
      .get() as { n: number };
    return Number(tables.n) === 2 ? usageReport(db, days, now) : null;
  } finally {
    db.close();
  }
}

/** `hivemind usage`: the report as a table, most used first. */
export function formatUiUsageReport(report: UiUsageReport): string[] {
  const state = report.enabled ? "on" : "off (turn it on in Settings)";
  const since = report.since === null ? "nothing counted yet" : `counting since ${report.since}`;
  const width = Math.max(5, ...report.events.map(row => String(row.count).length));
  return [
    `UI usage, ${report.from} to ${report.to} (${report.days} ${report.days === 1 ? "day" : "days"}): counter ${state}; ${since}.`,
    `${"count".padStart(width)}  days  event`,
    ...report.events.map(row => `${String(row.count).padStart(width)}  ${String(row.days).padStart(4)}  ${row.event}${
      isUiEvent(row.event) ? "" : " (no longer counted)"}`),
  ];
}
