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

/**
 * Blocks by reason as a sentence, largest first, with the estimated ones named: "Blocks: Permissions 2 · Environment 1
 * (1 estimated from their text)." or "No blocks.".
 */
export function blockSummary(stats: TemplateStatsMetrics): string {
  if (stats.blocks.total === 0) return "No blocks.";
  const parts = BLOCK_REASONS.filter(reason => stats.blocks.byReason[reason] > 0)
    .sort((a, b) => stats.blocks.byReason[b] - stats.blocks.byReason[a])
    .map(reason => `${BLOCK_REASON_LABELS[reason]} ${stats.blocks.byReason[reason]}`);
  const estimated = stats.blocks.estimated ? ` (${stats.blocks.estimated} estimated from their text)` : "";
  return `Blocks: ${parts.join(" · ")}${estimated}.`;
}

/** The row of the tasks whose workers ran more than one revision of the template. */
export const MIXED_REVISIONS_LABEL = "Several revisions";

/** The settings a group of launches ran with: "Revision 3 (current) · codex · gpt-5 · high". */
export function revisionLabel(group: TemplateRevisionStats, currentRevision: number): string {
  const settings = [group.software, group.model, group.effort].filter(Boolean).join(" · ");
  if (!group.recorded) return `Earlier launches · current settings: ${settings}`;
  return `Revision ${group.revision}${group.revision === currentRevision ? " (current)" : ""} · ${settings}`;
}

/** Fewer tasks than this make a template's figures too thin to compare: its comparison row is muted and never tinted. */
export const FEW_TASKS = 5;
/** Up to this many tasks, rework reads as a count ("1 of 3"): a percentage of so few would overstate it. */
const COUNT_REWORK_UP_TO = 3;

/** Rework as a share, or as a count on 1–3 tasks: "36%", "1 of 3"; "–" without tasks. */
export function formatRework(stats: Pick<TemplateStatsMetrics, "tasks" | "reworked" | "reworkShare">): string {
  if (stats.tasks === 0 || stats.reworkShare === null) return "–";
  return stats.tasks <= COUNT_REWORK_UP_TO ? `${stats.reworked} of ${stats.tasks}` : formatShare(stats.reworkShare);
}

/** One figure of a template's statistics in the list: its value and what it counts. */
export type StatsFigure = { value: string; label: string };

/** The list's compact figures for a window with tasks: tasks, accepted, rework, median to acceptance, blocks per task. */
export function statsFigures(stats: TemplateStatsMetrics): StatsFigure[] {
  return [
    { value: String(stats.tasks), label: stats.tasks === 1 ? "task" : "tasks" },
    { value: String(stats.accepted), label: "accepted" },
    { value: formatRework(stats), label: "rework" },
    ...stats.medianAcceptMs === null ? [] : [{ value: formatDuration(stats.medianAcceptMs), label: "median to accept" }],
    { value: formatRate(stats.blocks.perTask ?? 0), label: "blocks per task" },
  ];
}

/** The comparison table's columns that have a worse end: more rework, a longer wait for acceptance, more blocks. */
export type ComparedMetric = "rework" | "median" | "blocks";

export type ComparisonRow = {
  templateId: string;
  label: string;
  tasks: number;
  /** Fewer than FEW_TASKS tasks: shown muted, and left out when the worst value is picked. */
  few: boolean;
  rework: string;
  median: string;
  blocks: string;
  /** The columns where this row holds the worst value of the rows with enough tasks. */
  worst: ComparedMetric[];
};

/**
 * The templates side by side over one window, in the list's order. A column's worst value is tinted only among rows with
 * at least FEW_TASKS tasks, when two or more of them have a value and they are not all the same.
 */
export function templateComparison(rows: readonly { templateId: string; label: string; stats: TemplateStatsMetrics | null }[]): ComparisonRow[] {
  const values: Record<ComparedMetric, (stats: TemplateStatsMetrics) => number | null> = {
    rework: stats => stats.reworkShare,
    median: stats => stats.medianAcceptMs,
    blocks: stats => stats.blocks.perTask,
  };
  const worst = new Map<string, ComparedMetric[]>();
  for (const metric of Object.keys(values) as ComparedMetric[]) {
    const measured = rows.flatMap(row => {
      const value = row.stats && row.stats.tasks >= FEW_TASKS ? values[metric](row.stats) : null;
      return value === null ? [] : [{ id: row.templateId, value }];
    });
    if (measured.length < 2) continue;
    const highest = Math.max(...measured.map(entry => entry.value));
    if (highest === Math.min(...measured.map(entry => entry.value))) continue;
    for (const entry of measured) if (entry.value === highest) worst.set(entry.id, [...worst.get(entry.id) ?? [], metric]);
  }
  return rows.map(({ templateId, label, stats }) => ({
    templateId, label, tasks: stats?.tasks ?? 0, few: (stats?.tasks ?? 0) < FEW_TASKS,
    rework: stats ? formatRework(stats) : "–",
    median: stats?.medianAcceptMs == null ? "–" : formatDuration(stats.medianAcceptMs),
    blocks: stats?.blocks.perTask == null ? "–" : formatRate(stats.blocks.perTask),
    worst: worst.get(templateId) ?? [],
  }));
}
