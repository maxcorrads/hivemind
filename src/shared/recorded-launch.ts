import { z } from "zod";
import { TEMPLATE_PERMISSION_PROFILES, UNMANAGED_PROFILE, templatePermissionProfile, type TemplatePermissionProfile } from "./permission-profiles.ts";

/**
 * Resuming a worker started from a template (docs/worker-templates.md#resuming-a-template-worker): restart recovery,
 * Resume same employees and an agent's Resume… start it with the settings it was running with, as recorded at its
 * launch, and offer the template's current ones when the template changed since. A resume is Human's: the project's
 * permission maximum, which limits only what brains do on their own, does not cap it. Pure, so the server builds the
 * view and the pages decide with the same code.
 */

/** A template's launch settings at one revision. */
export type TemplateLaunchSettings = {
  revision: number;
  software: string;
  model: string;
  effort: string;
  extraFlags: string;
  permissionProfile: TemplatePermissionProfile;
  /** The template's account pin; null follows the driver's policy (Auto). */
  accountId: string | null;
};

/** What a template worker last started with, as the server recorded it. */
export type RecordedSettings = TemplateLaunchSettings & {
  /**
   * The profile its template had at that revision. `permissionProfile` is the one its session was handed out with: a
   * brain's relaunch may have widened it beyond this.
   */
  templateProfile: TemplatePermissionProfile;
};

/** `GET /api/ui/agents/recorded-launches`: one entry per joined or reserved worker started from a template. */
export type RecordedTemplateLaunch = {
  templateId: string;
  label: string;
  /** What its latest launch recorded; null for a worker started before Hivemind recorded its template's revision. */
  recorded: RecordedSettings | null;
  /** Its template as it is now; null once the template was deleted. */
  current: TemplateLaunchSettings | null;
};
export type RecordedLaunchesView = { workers: Record<string, RecordedTemplateLaunch> };

/** A template as a snapshot and the settings read it. */
type TemplateSource = { revision: number; spec: { software: string; model: string; effort: string; extraFlags?: string;
  permissionProfile?: TemplatePermissionProfile | null; accountId?: string | null } };

/** `template`'s launch settings now. */
export function templateSettings(template: TemplateSource): TemplateLaunchSettings {
  const { spec } = template;
  return { revision: template.revision, software: spec.software, model: spec.model, effort: spec.effort, extraFlags: spec.extraFlags ?? "",
    permissionProfile: templatePermissionProfile(spec), accountId: spec.accountId ?? null };
}

const snapshotSchema = z.object({
  revision: z.number().int().positive(), software: z.string(), model: z.string(), effort: z.string(),
  extraFlags: z.string().optional(), permissionProfile: z.enum(TEMPLATE_PERMISSION_PROFILES).optional(),
  accountId: z.string().nullable().optional(),
}).passthrough();

/**
 * The settings a worker's launch recorded (`templateLaunchSnapshot`), or null when it recorded no revision. `session`:
 * the profile its session was handed out with, when a launch request says (LauncherQueue.startedLaunch). A snapshot
 * from before Hivemind kept the CLI flags, profile and account takes them from `template` (its own revision when that is
 * the template's current one, else its current settings).
 */
export function recordedSettings(raw: string | null, session: TemplatePermissionProfile | null,
  template: TemplateSource | null): RecordedSettings | null {
  if (!raw) return null;
  let parsed: z.infer<typeof snapshotSchema>;
  try {
    const result = snapshotSchema.safeParse(JSON.parse(raw));
    if (!result.success) return null;
    parsed = result.data;
  } catch { return null; }
  const fallback = template ? templateSettings(template) : null;
  const templateProfile = parsed.permissionProfile ?? fallback?.permissionProfile ?? UNMANAGED_PROFILE;
  return { revision: parsed.revision, software: parsed.software, model: parsed.model, effort: parsed.effort,
    extraFlags: parsed.extraFlags ?? fallback?.extraFlags ?? "",
    accountId: parsed.accountId !== undefined ? parsed.accountId : fallback?.accountId ?? null,
    permissionProfile: session ?? templateProfile, templateProfile };
}

/** Whether two revisions launch alike: a revision that changed only the label or description changes no launch. */
function sameLaunch(a: TemplateLaunchSettings, b: TemplateLaunchSettings): boolean {
  return a.software === b.software && a.model === b.model && a.effort === b.effort && a.extraFlags === b.extraFlags &&
    a.permissionProfile === b.permissionProfile && a.accountId === b.accountId;
}

/** The template settings a resume from this Mac last started a worker with, kept on its Resume card. */
export type RanSettings = TemplateLaunchSettings & { templateId: string };

export type TemplateResume = {
  /** What the resume runs. */
  settings: TemplateLaunchSettings;
  /** The template's label. */
  label: string;
  /** The revision it ran and the template's now, when they launch differently: the card offers the current ones. */
  changed: { recorded: number; current: number } | null;
  /** True once Human chose the template's current settings over the recorded ones. */
  current: boolean;
};

/**
 * What a template worker resumes with (docs/worker-templates.md#resuming-a-template-worker): the settings of its latest
 * launch, the server's record or, when newer, what a resume from this Mac started it with (`ran`, which only a switch to
 * the template's current settings makes newer), with the profile its session ran with, a relaunch's wider one included;
 * or the template's current settings when `useCurrent` and they differ. Nothing recorded: the template's current
 * settings. Null when neither is known (a worker from before the records whose template was deleted).
 */
export function templateResume(entry: RecordedTemplateLaunch, options: { ran?: RanSettings; useCurrent?: boolean } = {}): TemplateResume | null {
  const { ran } = options;
  const own = ran && ran.templateId === entry.templateId && (!entry.recorded || ran.revision > entry.recorded.revision)
    ? { ...ran, templateProfile: ran.permissionProfile } : entry.recorded;
  const { current } = entry;
  if (!own) return current ? { settings: current, label: entry.label, changed: null, current: false } : null;
  const ownTemplate: TemplateLaunchSettings = { revision: own.revision, software: own.software, model: own.model, effort: own.effort,
    extraFlags: own.extraFlags, permissionProfile: own.templateProfile, accountId: own.accountId };
  const changed = current && current.revision !== own.revision && !sameLaunch(ownTemplate, current)
    ? { recorded: own.revision, current: current.revision } : null;
  if (changed && options.useCurrent) return { settings: current!, label: entry.label, changed, current: true };
  return { settings: { ...ownTemplate, permissionProfile: own.permissionProfile }, label: entry.label, changed, current: false };
}

/** `ran` from a stored Resume card, checked field by field; undefined when anything is off. */
export function readRanSettings(raw: unknown): RanSettings | undefined {
  const parsed = snapshotSchema.extend({ templateId: z.string().min(1).max(64), extraFlags: z.string().max(1000),
    permissionProfile: z.enum(TEMPLATE_PERMISSION_PROFILES), accountId: z.string().max(64).nullable() }).safeParse(raw);
  if (!parsed.success) return undefined;
  const { templateId, revision, software, model, effort, extraFlags, permissionProfile, accountId } = parsed.data;
  return { templateId, revision, software, model, effort, extraFlags, permissionProfile, accountId };
}
