import type { Seniority } from "../src/shared/types.ts";
import { EFFORTS, type LaunchRole } from "../src/shared/launch-prompt.ts";
import { parseLaunchEnvironment } from "../src/shared/launch-environment.ts";
import { HOST_ID_PATTERN } from "../src/shared/hosts.ts";
import { ACCOUNT_DRIVERS, type AccountDriver } from "../src/shared/accounts.ts";
import { MAX_CONVERSATION_ACCOUNTS } from "../src/shared/cli-conversations.ts";
import { isTemplatePermissionProfile, type TemplatePermissionProfile } from "../src/shared/permission-profiles.ts";

// The Launch sheet's settings, kept in this browser (never sent anywhere but with a launch). Resume same agents and
// restart recovery (docs/terminal-broker.md#restart-recovery) read the same ones, so a resumed employee starts the way
// its Resume card would.

export const LAUNCH_STORE = "hivemind-launch";

/** Where Find last conversations found a card's conversation (docs/accounts.md#resuming-a-conversation). */
export type FoundConversation = {
  /** The conversation id it was found for; a card whose Conversation says otherwise no longer checks it. */
  id: string;
  /** The host whose transcripts hold it, "" for this Mac. */
  host: string;
  /** The accounts whose config folder holds it there; null from an older scan, which did not say. */
  accounts: string[] | null;
  /** The CLI home it was found in, `~/…`; null from an older scan. */
  folder: string | null;
  /** The CLI whose transcript it is: only that CLI continues it. Null when not known. */
  cli: "claude" | "codex" | "cursor" | null;
  /**
   * Each of `accounts`' config folder when it was found (accountFolder): an account whose folder changed since no
   * longer holds it. Null when not known.
   */
  paths: Record<string, string> | null;
  /** The transcript's last write (ms) and its size in bytes when it was found, as the agent panel shows them; absent when not known. */
  at?: number;
  size?: number;
};

/**
 * One employee's Resume card: its software, model and effort, each empty to follow the sheet's (a worker started from a
 * template: the template settings it resumes with), the CLI conversation to continue (empty starts a new one), and where
 * it resumes: its Host (a host id, "" for this Mac; absent: the sheet's Host) and its Account pin (absent: the sheet's
 * Account, or a template worker's template pin; "": the driver's policy), which default to where its last conversation
 * lives.
 */
export type Tune = {
  software: string;
  model: string;
  effort: string;
  conversation: string;
  host?: string;
  account?: string;
  found?: FoundConversation;
  /**
   * The account its last launch from Hivemind.app started under (not a pin): of the accounts whose folder holds its
   * conversation, Find last conversations and restart recovery pick this one.
   */
  lastAccount?: string;
  /**
   * The permission profile chosen on its card (docs/worker-templates.md#launch-agent): Resume same employees starts it
   * with this one. Absent: the one its last launch had (`lastProfile`), else the sheet's Permissions.
   */
  profile?: TemplatePermissionProfile;
  /**
   * The permission profile its last launch from Hivemind.app started a session with (not a pick): written only once the
   * broker reports that session created, by the launch or by restart recovery, never by an edit of the card.
   */
  lastProfile?: TemplatePermissionProfile;
};

export const emptyTune = (): Tune => ({ software: "", model: "", effort: "", conversation: "" });

export type LaunchSettings = {
  software: string;
  extraFlags: string;
  softwareUsed: string[];
  model: string;
  effort: string;
  cdWorktree: boolean;
  passProject: boolean;
  adoptUntrusted: boolean;
  role: LaunchRole;
  seniority: Seniority;
  focus: string;
  resume: boolean;
  resumeName: string;
  allHives: boolean;
  /** Per employee name, the Resume card's overrides; an empty field follows the sheet's own. */
  tunes: Record<string, Tune>;
  /** The Environment variables field's text per software (the Software field, trimmed). */
  environments: Record<string, string>;
  /** The Account select's pick per driver: an account id; absent follows the driver's policy. */
  accountPins: Partial<Record<AccountDriver, string>>;
  /** The Host select's pick (docs/remote-hosts.md#launch): a host id, or "" for this Mac. New launches and employees with no known location use it. */
  host: string;
  /**
   * The Permissions select's last pick per project slug (docs/worker-templates.md#launch-agent); absent: Unmanaged.
   * The project's permission maximum does not limit it: that limits brains only.
   */
  profiles: Record<string, TemplatePermissionProfile>;
};

export const launchDefaults: LaunchSettings = {
  software: "codex",
  extraFlags: "",
  softwareUsed: ["codex"],
  model: "",
  effort: "",
  cdWorktree: true,
  passProject: true,
  adoptUntrusted: true,
  role: "brain",
  seniority: "senior",
  focus: "coord",
  resume: false,
  resumeName: "",
  allHives: false,
  tunes: {},
  environments: {},
  accountPins: {},
  host: "",
  profiles: {},
};

/** Software names whose Environment variables are kept, and the characters of one field's text. */
export const MAX_ENVIRONMENTS = 24;
export const MAX_ENVIRONMENT_TEXT = 64 * 1024;

/** The software an Environment variables text belongs to: the Software field as the launch uses it. */
export const environmentKey = (software: string) => software.trim() || "codex";

/** The variables kept for `key`'s software, parsed: null when there are none. */
export function keptEnvironment(environments: Record<string, string>, key: string): { environment: Record<string, string> | null; error: string | null } {
  const parsed = parseLaunchEnvironment(Object.hasOwn(environments, key) ? environments[key]! : "");
  if (parsed.errors.length) return { environment: null, error: `Fix the environment variables of ${key} first: choose it as Software above` };
  return { environment: Object.keys(parsed.environment).length ? parsed.environment : null, error: null };
}

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

/** A stored card, its fields checked one by one; what is off is dropped, not the card. */
function readTune(raw: Record<string, unknown>): Tune {
  const tune: Tune = {
    software: text(raw.software),
    model: text(raw.model),
    effort: typeof raw.effort === "string" && (EFFORTS as readonly string[]).includes(raw.effort) ? raw.effort : "",
    conversation: text(raw.conversation),
  };
  if (raw.host === "" || (typeof raw.host === "string" && HOST_ID_PATTERN.test(raw.host))) tune.host = raw.host;
  if (typeof raw.account === "string" && raw.account.trim() && raw.account.length <= 64) tune.account = raw.account.trim();
  // A template worker's card may choose Auto over its template's pin (docs/worker-templates.md#resuming-a-template-worker).
  else if (raw.account === "") tune.account = "";
  if (typeof raw.lastAccount === "string" && raw.lastAccount.trim() && raw.lastAccount.length <= 64) tune.lastAccount = raw.lastAccount.trim();
  if (isTemplatePermissionProfile(raw.profile)) tune.profile = raw.profile;
  if (isTemplatePermissionProfile(raw.lastProfile)) tune.lastProfile = raw.lastProfile;
  const found = raw.found as Record<string, unknown> | undefined;
  if (found && typeof found === "object" && typeof found.id === "string" && found.id &&
      (found.host === "" || (typeof found.host === "string" && HOST_ID_PATTERN.test(found.host))) &&
      (found.accounts === null || (Array.isArray(found.accounts) && found.accounts.every(item => typeof item === "string")))) {
    const paths = found.paths && typeof found.paths === "object" && !Array.isArray(found.paths)
      ? Object.fromEntries(Object.entries(found.paths as Record<string, unknown>)
          .filter((entry): entry is [string, string] => entry[0] !== "__proto__" && typeof entry[1] === "string")
          .slice(0, MAX_CONVERSATION_ACCOUNTS))
      : null;
    tune.found = { id: found.id, host: found.host,
      accounts: Array.isArray(found.accounts) ? (found.accounts as string[]).slice(0, MAX_CONVERSATION_ACCOUNTS) : null,
      folder: typeof found.folder === "string" ? found.folder : null,
      cli: found.cli === "claude" || found.cli === "codex" || found.cli === "cursor" ? found.cli : null,
      paths };
    const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
    const at = count(found.at), size = count(found.size);
    if (at !== undefined) tune.found.at = at;
    if (size !== undefined) tune.found.size = size;
  }
  return tune;
}

export function loadLaunchSettings(): LaunchSettings {
  try {
    const raw = localStorage.getItem(LAUNCH_STORE);
    if (!raw) return launchDefaults;
    const parsed = JSON.parse(raw) as Partial<LaunchSettings>;
    const role = parsed.role === "worker" ? "worker" : "brain";
    const seniority =
      parsed.seniority === "junior" || parsed.seniority === "mid" || parsed.seniority === "senior"
        ? parsed.seniority
        : launchDefaults.seniority;
    const softwareUsed = Array.isArray(parsed.softwareUsed)
      ? [...new Set(
          parsed.softwareUsed
            .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
            .map((s) => s.trim()),
        )].slice(0, 12)
      : launchDefaults.softwareUsed;
    const effort =
      typeof parsed.effort === "string" && (EFFORTS as readonly string[]).includes(parsed.effort)
        ? parsed.effort
        : "";
    const tunes: Record<string, Tune> = {};
    if (parsed.tunes && typeof parsed.tunes === "object") {
      for (const [name, raw] of Object.entries(parsed.tunes)) {
        if (!name || name === "__proto__" || !raw || typeof raw !== "object") continue;
        tunes[name] = readTune(raw as unknown as Record<string, unknown>);
      }
    }
    const environments: Record<string, string> = {};
    if (parsed.environments && typeof parsed.environments === "object" && !Array.isArray(parsed.environments)) {
      for (const [name, value] of Object.entries(parsed.environments).slice(0, MAX_ENVIRONMENTS)) {
        const key = name.trim();
        if (key && key !== "__proto__" && typeof value === "string" && value.trim() && value.length <= MAX_ENVIRONMENT_TEXT) {
          environments[key] = value;
        }
      }
    }
    const accountPins: Partial<Record<AccountDriver, string>> = {};
    if (parsed.accountPins && typeof parsed.accountPins === "object") {
      for (const driver of ACCOUNT_DRIVERS) {
        const id = parsed.accountPins[driver];
        if (typeof id === "string" && id.trim()) accountPins[driver] = id.trim();
      }
    }
    const profiles: Record<string, TemplatePermissionProfile> = {};
    if (parsed.profiles && typeof parsed.profiles === "object" && !Array.isArray(parsed.profiles)) {
      for (const [slug, profile] of Object.entries(parsed.profiles)) {
        if (slug && slug !== "__proto__" && isTemplatePermissionProfile(profile)) profiles[slug] = profile;
      }
    }
    return {
      ...launchDefaults,
      software: typeof parsed.software === "string" && parsed.software.trim() ? parsed.software.trim() : "codex",
      extraFlags: typeof parsed.extraFlags === "string" ? parsed.extraFlags : "",
      softwareUsed: softwareUsed.length ? softwareUsed : launchDefaults.softwareUsed,
      model: typeof parsed.model === "string" ? parsed.model.trim() : "",
      effort,
      cdWorktree: parsed.cdWorktree !== false,
      passProject: parsed.passProject !== false,
      adoptUntrusted: parsed.adoptUntrusted !== false,
      role,
      seniority,
      focus: typeof parsed.focus === "string" ? parsed.focus : launchDefaults.focus,
      resume: parsed.resume === true,
      resumeName: typeof parsed.resumeName === "string" ? parsed.resumeName : "",
      allHives: parsed.allHives === true,
      tunes,
      environments,
      accountPins,
      host: typeof parsed.host === "string" && HOST_ID_PATTERN.test(parsed.host) ? parsed.host : "",
      profiles,
    };
  } catch {
    return launchDefaults;
  }
}

export function saveLaunchSettings(next: LaunchSettings) {
  try {
    localStorage.setItem(LAUNCH_STORE, JSON.stringify(next));
  } catch {
    /* quota / private mode */
  }
}

/**
 * Fired on `window` when the stored cards learned where an employee runs or what it started with (rememberPlaces,
 * rememberTunes): an open Launch sheet takes it in, so a later change of its own never puts back what it had read.
 */
export const LAUNCH_CARDS_EVENT = "hivemind-launch-cards";

function cardsChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new window.CustomEvent(LAUNCH_CARDS_EVENT));
}

/**
 * `card` with what the stored cards know of its last launch (`lastAccount`, `lastProfile`), which only launches and
 * restart recovery write (rememberPlaces, rememberTunes): a card the Launch sheet read before is never newer.
 */
export function withLastLaunch(card: Tune, stored: Tune | undefined): Tune {
  const next = { ...card };
  if (stored?.lastAccount) next.lastAccount = stored.lastAccount;
  if (stored?.lastProfile) next.lastProfile = stored.lastProfile;
  return next;
}

/** Merges `tunes` into the stored settings' cards: what restart recovery learned of each employee it resumed. */
export function rememberTunes(tunes: Record<string, Tune>) {
  if (Object.keys(tunes).length === 0) return;
  const settings = loadLaunchSettings();
  saveLaunchSettings({ ...settings, tunes: { ...settings.tunes, ...tunes } });
  cardsChanged();
}

/**
 * Where an employee last ran: its host ("" for this Mac) and, when Hivemind.app started its session, its account and
 * the permission profile it started with.
 */
export type Place = { host: string; account?: string; profile?: TemplatePermissionProfile };

/**
 * Remembers where each employee (by name) last ran, on its card, whatever launched it (docs/remote-hosts.md#launch):
 * its Host, its account as `lastAccount` and the permission profile it started with as `lastProfile`. A card's other
 * fields, its own Permissions pick among them, stay. Saves only what changed.
 */
export function rememberPlaces(places: Record<string, Place>) {
  const settings = loadLaunchSettings();
  const tunes = { ...settings.tunes };
  let changed = false;
  for (const [name, place] of Object.entries(places)) {
    if (!name || name === "__proto__") continue;
    const card = tunes[name] ?? emptyTune();
    const account = place.account ?? card.lastAccount;
    const profile = place.profile ?? card.lastProfile;
    if (card.host === place.host && card.lastAccount === account && card.lastProfile === profile) continue;
    tunes[name] = { ...card, host: place.host, ...(account ? { lastAccount: account } : {}), ...(profile ? { lastProfile: profile } : {}) };
    changed = true;
  }
  if (changed) {
    saveLaunchSettings({ ...settings, tunes });
    cardsChanged();
  }
}
