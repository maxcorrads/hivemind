import { z } from "zod";
import { TEMPLATE_PERMISSION_PROFILES, templatePermissionProfile, type TemplatePermissionProfile } from "./permission-profiles.ts";

/**
 * Resuming a worker started from a template (docs/worker-templates.md#resuming-a-template-worker): restart recovery,
 * Resume same employees and an agent's Resume… start it with the settings it was running with, as its latest launch
 * recorded them, and offer the template's current ones when the template changed since. A resume never guesses: settings
 * that cannot be rebuilt wait for Human to choose the template's current ones. A resume is Human's: the project's
 * permission maximum, which limits only what brains do on their own, does not cap it. Pure, so the server builds the
 * view and the pages decide with the same code.
 */

/** A template worker's launch settings: its template's at one revision, as a launch ran them. */
export type TemplateLaunchSettings = {
  revision: number;
  software: string;
  model: string;
  effort: string;
  extraFlags: string;
  permissionProfile: TemplatePermissionProfile;
  /** The account the launch was pinned to; null follows the driver's policy (Auto). */
  accountId: string | null;
};

const SETTINGS_FIELDS = {
  revision: z.number().int().positive(), software: z.string().trim().min(1).max(200), model: z.string().max(200), effort: z.string().max(40),
  extraFlags: z.string().max(1000), permissionProfile: z.enum(TEMPLATE_PERMISSION_PROFILES), accountId: z.string().min(1).max(64).nullable(),
};
const SETTINGS_KEYS = Object.keys(SETTINGS_FIELDS) as (keyof TemplateLaunchSettings)[];

/** `POST /api/ui/agents/:id/resumed-launch`: what a resume from the apps started a template worker with. */
export const resumedLaunchSchema = z.object(SETTINGS_FIELDS).strict();

/** Where a record comes from: a launch from the queue, a reservation, or a resume from the apps. */
export type RecordSource = "launch" | "reservation" | "resume";

/** What a launch recorded, field by field: a field it did not record is left out. */
export type RecordedSettings = Partial<TemplateLaunchSettings> & {
  /** When that launch started (Unix ms). */
  at: number;
  source: RecordSource;
};

/** `GET /api/ui/agents/recorded-launches`: one entry per joined or reserved worker started from a template. */
export type RecordedTemplateLaunch = {
  templateId: string;
  label: string;
  /** What its latest launch recorded; null when nothing at all is known. */
  recorded: RecordedSettings | null;
  /** Its template as it is now; null once the template was deleted. */
  current: TemplateLaunchSettings | null;
};
export type RecordedLaunchesView = { workers: Record<string, RecordedTemplateLaunch> };

/** A template as the records read it. */
type TemplateSource = { revision: number; spec: { software: string; model: string; effort: string; extraFlags?: string;
  permissionProfile?: TemplatePermissionProfile | null; accountId?: string | null } };

/** `template`'s launch settings now. */
export function templateSettings(template: TemplateSource): TemplateLaunchSettings {
  const { spec } = template;
  return { revision: template.revision, software: spec.software, model: spec.model, effort: spec.effort, extraFlags: spec.extraFlags ?? "",
    permissionProfile: templatePermissionProfile(spec), accountId: spec.accountId ?? null };
}

/** The fields of `raw` (parsed JSON) that hold a valid value; the others are left out. */
function knownFields(raw: unknown): Partial<TemplateLaunchSettings> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const key of SETTINGS_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    const parsed = SETTINGS_FIELDS[key].safeParse((raw as Record<string, unknown>)[key]);
    if (parsed.success) out[key] = parsed.data;
  }
  return out as Partial<TemplateLaunchSettings>;
}

function parseJson(raw: string | null): unknown {
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

/**
 * What a launch recorded (`raw`: a `template_snapshot`, or a resume's record), each field from its own source: the
 * record's own fields; the profile its session was handed out with (`session`, from a launch request), which wins; and
 * only when the record names the template's current revision, the fields it lacks from that revision, which are the
 * same. Nothing is taken from another revision. Null when nothing is known.
 */
export function recordedSettings(input: { raw: string | null; session?: TemplatePermissionProfile | null; template: TemplateSource | null;
  at: number; source: RecordSource }): RecordedSettings | null {
  const own = knownFields(parseJson(input.raw));
  const fields: Partial<TemplateLaunchSettings> = input.template && own.revision === input.template.revision
    ? { ...templateSettings(input.template), ...own } : own;
  if (input.session) fields.permissionProfile = input.session;
  return Object.keys(fields).length ? { ...fields, at: input.at, source: input.source } : null;
}

/** What `agents.resumed_launch` holds: `{at, settings}`, written by recordResume. */
export function resumedRecordJson(settings: TemplateLaunchSettings, at: number): string {
  return JSON.stringify({ at, settings });
}

/** A resume's record (`agents.resumed_launch`), or null when there is none or it is unreadable. */
export function resumedRecord(raw: string | null): RecordedSettings | null {
  const parsed = parseJson(raw) as { at?: unknown; settings?: unknown } | null;
  if (!parsed || typeof parsed.at !== "number" || !Number.isSafeInteger(parsed.at)) return null;
  const settings = resumedLaunchSchema.safeParse(parsed.settings);
  return settings.success ? { ...settings.data, at: parsed.at, source: "resume" } : null;
}

/** The newest of `records` (by `at`), or null. */
export function newestRecord(records: readonly (RecordedSettings | null)[]): RecordedSettings | null {
  return records.reduce<RecordedSettings | null>((newest, record) => record && (!newest || record.at > newest.at) ? record : newest, null);
}

/** `record`'s settings when it has every one of them, else null. */
export function completeSettings(record: RecordedSettings | null): TemplateLaunchSettings | null {
  if (!record || SETTINGS_KEYS.some(key => !Object.hasOwn(record, key))) return null;
  const { revision, software, model, effort, extraFlags, permissionProfile, accountId } = record as TemplateLaunchSettings;
  return { revision, software, model, effort, extraFlags, permissionProfile, accountId };
}

export type TemplateResume = {
  /** The template's label. */
  label: string;
  /**
   * What the resume runs; null while it cannot run: its record cannot be rebuilt (`partial`) and Human has not chosen
   * the template's current settings, or there is nothing to choose.
   */
  settings: TemplateLaunchSettings | null;
  /** Its latest launch did not record every setting, so they cannot be rebuilt. */
  partial: boolean;
  /** The revision it ran and the template's now, when they differ: the card offers the current settings. */
  changed: { recorded: number; current: number } | null;
  /** True once Human chose the template's current settings. */
  current: boolean;
  /** The template's current revision, when its settings can be chosen (it was not deleted); else null. */
  currentRevision: number | null;
  /** The profile its latest launch ran with, when known (shown when the record is partial). */
  recordedProfile: TemplatePermissionProfile | null;
};

/**
 * What a template worker resumes with (docs/worker-templates.md#resuming-a-template-worker): the settings its latest
 * launch recorded, with the profile its session ran with (a relaunch's wider one included); or, once Human chooses
 * (`useCurrent`), its template's current settings, offered when the template's revision differs and when the record
 * cannot be rebuilt.
 */
export function templateResume(entry: RecordedTemplateLaunch, options: { useCurrent?: boolean } = {}): TemplateResume {
  const recorded = completeSettings(entry.recorded);
  const { current } = entry;
  const changed = recorded && current && recorded.revision !== current.revision ? { recorded: recorded.revision, current: current.revision } : null;
  const base = { label: entry.label, partial: !recorded, changed, currentRevision: current?.revision ?? null,
    recordedProfile: entry.recorded?.permissionProfile ?? null };
  if (current && options.useCurrent && (changed || !recorded)) return { ...base, settings: current, current: true };
  return { ...base, settings: recorded, current: false };
}

/**
 * A key of what a resume plan was built from: a switch to the template's current settings holds only while the
 * record and the template stay as they were when Human chose it.
 */
export function recordKey(entry: RecordedTemplateLaunch | undefined): string {
  return entry ? JSON.stringify([entry.recorded?.at ?? null, entry.recorded?.revision ?? null, entry.current?.revision ?? null]) : "";
}
