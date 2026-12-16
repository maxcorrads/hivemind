import { validated } from "../shared/api-contract.ts";
import { HiveError, type Agent } from "../shared/types.ts";
import {
  isUiEvent, UI_EVENTS, UI_USAGE_DEFAULT_DAYS, UI_USAGE_RETENTION_DAYS, uiUsageBatchSchema, usageDay, usageDayBefore,
  type UiUsageReport, type UiUsageRow,
} from "../shared/ui-usage.ts";
import type { Core } from "./services/ports.ts";

function assertHuman(actor: Agent): void {
  if (actor.role !== "human") throw new HiveError(403, "Only Human's UI counts its usage");
}

/**
 * The local UI usage counter (docs/ui-usage.md): a count per UI event name per local day, which the web UI reports in
 * batches. Only names from the catalog (src/shared/ui-usage.ts) are stored, so no content, id or text ever is. It is on
 * until Human turns it off; off, nothing is counted and what was counted stays until retention deletes it.
 */
export class UiUsageStore {
  constructor(private readonly deps: Core) {}
  private get db() { return this.deps.storage.db; }

  /** Human's setting; on when never set. */
  enabled(): boolean {
    const row = this.db.prepare("SELECT enabled FROM ui_usage_policy WHERE id = 1").get() as { enabled: number } | undefined;
    return row ? row.enabled === 1 : true;
  }

  setEnabled(actor: Agent, enabled: boolean): { enabled: boolean } {
    assertHuman(actor);
    this.db.prepare(`INSERT INTO ui_usage_policy(id, enabled) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled`).run(enabled ? 1 : 0);
    return { enabled: this.enabled() };
  }

  /**
   * Adds one batch to the day of `now`. Names the catalog does not have are dropped; while the counter is off the whole
   * batch is. Returns how many events were counted.
   */
  record(actor: Agent, raw: unknown, now = Date.now()): { recorded: number } {
    assertHuman(actor);
    const { counts } = validated(uiUsageBatchSchema, raw);
    return this.deps.storage.transaction(() => {
      if (!this.enabled()) return { recorded: 0 };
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

  /**
   * The counts of the last `days` local days, today included: every catalog event (zero when unused), then any stored
   * name the catalog no longer has, most used first.
   */
  report(days = UI_USAGE_DEFAULT_DAYS, now = Date.now()): UiUsageReport {
    if (!Number.isSafeInteger(days) || days < 1 || days > UI_USAGE_RETENTION_DAYS)
      throw new HiveError(400, `The window is 1 to ${UI_USAGE_RETENTION_DAYS} days`);
    const from = usageDayBefore(now, days - 1), to = usageDay(now);
    const stored = this.db.prepare(`SELECT event, SUM(count) AS count, COUNT(*) AS days FROM ui_usage
      WHERE day >= ? AND day <= ? GROUP BY event`).all(from, to) as Array<{ event: string; count: number; days: number }>;
    const byEvent = new Map(stored.map(row => [row.event, { event: row.event, count: Number(row.count), days: Number(row.days) }]));
    const events: UiUsageRow[] = [...UI_EVENTS.map(event => byEvent.get(event) ?? { event, count: 0, days: 0 }),
      ...stored.filter(row => !isUiEvent(row.event)).map(row => byEvent.get(row.event)!)];
    events.sort((a, b) => b.count - a.count || a.event.localeCompare(b.event));
    const first = this.db.prepare("SELECT MIN(day) AS day FROM ui_usage").get() as { day: string | null } | undefined;
    return { enabled: this.enabled(), days, from, to, since: first?.day ?? null, events };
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
