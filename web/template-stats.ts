import { BLOCK_REASONS, BLOCK_REASON_LABELS } from "../src/shared/tasks.ts";
import { TEMPLATE_STATS_WINDOW_LABELS, type TemplateRevisionStats, type TemplateStatsMetrics, type TemplateStatsWindow }
  from "../src/shared/template-stats.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

/** A duration in the two largest units that matter: "45 s", "12 min", "3 h 20 min", "2 d 4 h". */
export function formatDuration(ms: number): string {
  if (ms < MINUTE) return `${Math.max(0, Math.round(ms / 1000))} s`;
  if (ms < HOUR) return `${Math.round(ms / MINUTE)} min`;
  if (ms < DAY) {
    const hours = Math.floor(ms / HOUR), minutes = Math.round((ms % HOUR) / MINUTE);
    return minutes === 60 ? `${hours + 1} h` : minutes ? `${hours} h ${minutes} min` : `${hours} h`;
  }
  const days = Math.floor(ms / DAY), hours = Math.round((ms % DAY) / HOUR);
  return hours === 24 ? `${days + 1} d` : hours ? `${days} d ${hours} h` : `${days} d`;
}

export const formatShare = (share: number) => `${Math.round(share * 100)}%`;
/** One decimal, without a trailing ".0". */
export const formatRate = (value: number) => String(Math.round(value * 10) / 10);

const blocksPerTask = (rate: number) => `${formatRate(rate)} ${formatRate(rate) === "1" ? "block" : "blocks"} per task`;

/** "the last 30 days" or "all time", inside a sentence. */
const windowPhrase = (window: TemplateStatsWindow) => window === "all" ? "all time" : `the ${TEMPLATE_STATS_WINDOW_LABELS[window].toLowerCase()}`;

/** The template list's one line: what its tasks did in the window. */
export function statsSummary(stats: TemplateStatsMetrics, window: TemplateStatsWindow): string {
  if (stats.tasks === 0) return window === "all" ? "No tasks yet." : `No tasks in ${windowPhrase(window)}.`;
  return [
    `${stats.tasks} ${stats.tasks === 1 ? "task" : "tasks"}`,
    `${stats.accepted} accepted`,
    stats.reworkShare === null ? "" : `rework ${formatShare(stats.reworkShare)}`,
    stats.medianAcceptMs === null ? "" : `median ${formatDuration(stats.medianAcceptMs)} to acceptance`,
    blocksPerTask(stats.blocks.perTask ?? 0),
  ].filter(Boolean).join(" · ") + ".";
}

/** Blocks by reason, largest first, with the estimated ones named: "Permissions 2 · Environment 1 (1 estimated)". */
export function blockSummary(stats: TemplateStatsMetrics): string {
  if (stats.blocks.total === 0) return "No blocks.";
  const parts = BLOCK_REASONS.filter(reason => stats.blocks.byReason[reason] > 0)
    .sort((a, b) => stats.blocks.byReason[b] - stats.blocks.byReason[a])
    .map(reason => `${BLOCK_REASON_LABELS[reason]} ${stats.blocks.byReason[reason]}`);
  const estimated = stats.blocks.estimated ? ` (${stats.blocks.estimated} estimated from their text)` : "";
  return `${parts.join(" · ")}${estimated}.`;
}

/** The row of the tasks whose workers ran more than one revision of the template. */
export const MIXED_REVISIONS_LABEL = "Several revisions";

/** The settings a group of launches ran with: "Revision 3 (current) · codex · gpt-5 · high". */
export function revisionLabel(group: TemplateRevisionStats, currentRevision: number): string {
  const settings = [group.software, group.model, group.effort].filter(Boolean).join(" · ");
  if (!group.recorded) return `Earlier launches · current settings: ${settings}`;
  return `Revision ${group.revision}${group.revision === currentRevision ? " (current)" : ""} · ${settings}`;
}
