import { z } from "zod";
import { BLOCK_REASONS, type BlockReason } from "./tasks.ts";
import { templatePermissionProfile, type TemplatePermissionProfile } from "./permission-profiles.ts";

/**
 * Statistics per worker template (docs/worker-templates.md#statistics), computed by the server from the task history,
 * the launch records and what each reserved worker recorded of its template. A "task" of a template is one task given
 * to workers started from it, by a brain's `request_worker` or Human's **From a template…**: counted once, however many
 * of its workers had it, when the first of them was given it.
 */
export const TEMPLATE_STATS_WINDOWS = ["7d", "30d", "90d", "all"] as const;
export type TemplateStatsWindow = (typeof TEMPLATE_STATS_WINDOWS)[number];
export const TEMPLATE_STATS_WINDOW_DAYS: Record<TemplateStatsWindow, number | null> = { "7d": 7, "30d": 30, "90d": 90, all: null };
export const TEMPLATE_STATS_WINDOW_LABELS: Record<TemplateStatsWindow, string> = {
  "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days", all: "All time",
};

/**
 * What a worker ran of its template: kept as JSON in `launch_requests.template_snapshot` (a brain's launch, at request
 * and again at dispatch; a hard resume) and `agents.template_snapshot` (any reservation, so a worker Human starts with
 * From a template…, which has no launch request, records it too). Launches and reservations before statistics kept
 * only the id and label, or nothing; before resumes read them (docs/worker-templates.md#resuming-a-template-worker),
 * no CLI flags, permission profile or account.
 */
export type TemplateLaunchSnapshot = { id: string; label: string; revision: number; software: string; model: string; effort: string;
  extraFlags: string; permissionProfile: TemplatePermissionProfile; accountId: string | null };
export function templateLaunchSnapshot(template: { id: string; revision: number;
  spec: { label: string; software: string; model: string; effort: string; extraFlags?: string;
    permissionProfile?: TemplatePermissionProfile | null; accountId?: string | null } }): string {
  const snapshot: TemplateLaunchSnapshot = { id: template.id, label: template.spec.label, revision: template.revision,
    software: template.spec.software, model: template.spec.model, effort: template.spec.effort, extraFlags: template.spec.extraFlags ?? "",
    permissionProfile: templatePermissionProfile(template.spec), accountId: template.spec.accountId ?? null };
  return JSON.stringify(snapshot);
}
const launchSnapshotSchema = z.object({ revision: z.number().int().positive(), software: z.string(), model: z.string(),
  effort: z.string() }).passthrough();
/** The revision and settings a snapshot recorded; null for one that recorded none (or no snapshot). */
export function recordedLaunch(raw: string | null): Pick<TemplateLaunchSnapshot, "revision" | "software" | "model" | "effort"> | null {
  if (!raw) return null;
  try {
    const parsed = launchSnapshotSchema.safeParse(JSON.parse(raw));
    return parsed.success ? { revision: parsed.data.revision, software: parsed.data.software, model: parsed.data.model,
      effort: parsed.data.effort } : null;
  } catch { return null; }
}

export type TemplateBlockStats = {
  total: number;
  /** Blocks divided by tasks; null without tasks. */
  perTask: number | null;
  byReason: Record<BlockReason, number>;
  /** Blocks recorded without a reason, whose reason Hivemind estimated from their text. */
  estimated: number;
};

export type TemplateStatsMetrics = {
  /** Tasks given to workers of the template in the window, each counted once. */
  tasks: number;
  /** Accepted by the assigning brain while a worker of the template had them. */
  accepted: number;
  /** Still with a worker of the template and not finished (a launch that waits counts). */
  open: number;
  /** Ended without acceptance: cancelled, rejected, a launch that failed, or moved to a worker of another template or a fixed worker. */
  closed: number;
  /** Tasks with at least one review of a result from a worker of the template. */
  reviewed: number;
  /** Tasks with at least one of those reviews that requested changes. */
  reworked: number;
  /** reworked / tasks: a task not reviewed yet counts as not reworked; null without tasks. */
  reworkShare: number | null;
  /** Reviews per reviewed task; null without reviews. */
  reviewRounds: number | null;
  /** Median time from when a worker of the template was first given the task to its acceptance; null without accepted tasks. */
  medianAcceptMs: number | null;
  blocks: TemplateBlockStats;
};

export type TemplateRevisionStats = TemplateStatsMetrics & {
  /** null groups the workers that did not record the revision they ran (started before Hivemind recorded it). */
  revision: number | null;
  software: string;
  model: string;
  effort: string;
  /** False for the null group: it shows the template's current settings, as its workers did not record theirs. */
  recorded: boolean;
};

export type TemplateStats = TemplateStatsMetrics & {
  templateId: string;
  /** The tasks whose workers all ran one revision, newest revision first; the group that recorded none last. */
  revisions: TemplateRevisionStats[];
  /**
   * The tasks whose workers ran more than one revision (a hard resume after an edit, or a replacement started from
   * another revision): their outcome belongs to no single revision, so they count here and in no revision row. Null when none.
   */
  mixed: TemplateStatsMetrics | null;
};

export type TemplateStatsView = {
  projectId: string;
  window: TemplateStatsWindow;
  /** Start of the window (ms since the epoch); null for all time. */
  since: number | null;
  computedAt: number;
  /** Account usage per template cannot be computed from what Hivemind stores; `reason` says why. */
  accountUsage: { available: false; reason: string };
  templates: TemplateStats[];
};

/** Why: a sentence of its own, which the editor shows after "Account usage is not shown per template." */
export const ACCOUNT_USAGE_UNAVAILABLE = "Hivemind keeps only the latest usage reading of each account, not a " +
  "history, and an account's usage is shared by every agent that runs under it, so the part a template's tasks consumed " +
  "cannot be told apart.";

export const emptyBlockStats = (): TemplateBlockStats => ({ total: 0, perTask: null, estimated: 0,
  byReason: Object.fromEntries(BLOCK_REASONS.map(reason => [reason, 0])) as Record<BlockReason, number> });

/**
 * Words that point to each reason, checked in this order. Conservative on purpose: a block whose text matches none is
 * `other`. `permission` comes first, as "permission denied" or a sandbox refusal is about the CLI, not Human.
 */
const BLOCK_REASON_KEYWORDS: ReadonlyArray<readonly [BlockReason, RegExp]> = [
  ["permission", new RegExp([
    String.raw`\bpermissions? (?:denied|prompts?|dialogs?|requests?|rules?|mode|profile)\b`,
    String.raw`\b(?:sandbox(?:ed|ing)?|seatbelt|classifier)\b`, String.raw`\b(?:EACCES|EPERM)\b`,
    String.raw`\boperation not permitted\b`, String.raw`\bread-only file ?system\b`,
    String.raw`\bapproval (?:mode|policy|prompts?)\b`, String.raw`\b(?:cli|tool) (?:refused|blocked|denied)\b`,
  ].join("|"), "i")],
  ["authorization", new RegExp([
    String.raw`\b(?:approv(?:e|es|al|ed)|authori[sz](?:e|es|ed|ation))\b`, String.raw`\bsign[- ]?off\b`,
    String.raw`\bgo[- ]ahead\b`, String.raw`\bpermission (?:to|from)\b`, String.raw`\bconsent\b`,
    String.raw`\b(?:allowed|ok|okay) to (?:merge|push|deploy|release|publish|delete|spend)\b`, String.raw`\bmay i\b`,
  ].join("|"), "i")],
  ["environment", new RegExp([
    String.raw`\bcommand not found\b`, String.raw`\bnot installed\b`, String.raw`\binstall(?:ed|ing|ation)?\b`,
    String.raw`\bmissing (?:tool|binary|dependency|package|sdk|runtime)s?\b`,
    String.raw`\b(?:network|offline|dns|proxy|vpn|ssh|firewall)\b`, String.raw`\btim(?:ed|es)? ?out\b`,
    String.raw`\bconnection (?:refused|reset|failed|error)\b`,
    String.raw`\b(?:credentials?|api[- ]?keys?|access tokens?|log ?in|authenticat(?:e|ion|ed))\b`,
    String.raw`\b(?:docker|simulator|xcode|toolchain|disk (?:space|full)|no space left|out of memory)\b`,
    String.raw`\benvironment variables?\b`,
  ].join("|"), "i")],
  ["decision", new RegExp([
    String.raw`\b(?:decide|decides|deciding|decision|choose|choice)\b`, String.raw`\bwhich (?:one|option|approach|way|version)\b`,
    String.raw`\b(?:clarify|clarification|unclear|ambiguous)\b`, String.raw`\bshould (?:i|we)\b`,
    String.raw`\b(?:prefer|preference|preferred)\b`,
  ].join("|"), "i")],
];

/** The reason of a block recorded without one, estimated from what it said it needed. */
export function estimateBlockReason(needed: string): BlockReason {
  return BLOCK_REASON_KEYWORDS.find(([, pattern]) => pattern.test(needed))?.[0] ?? "other";
}
