/**
 * CLI permission profiles for worker templates and Launch agent (docs/worker-templates.md#permissions).
 *
 * A template, or a launch from Launch agent, picks one profile; a launch translates it into its CLI's own permission
 * settings: a settings file for Claude, sandbox and approval options for Codex, flags for Cursor. `unmanaged` passes
 * nothing, so the CLI's own configuration and the CLI flags decide, as before profiles: templates saved before profiles
 * have it, and so does every Launch agent launch until Human picks another profile.
 * This module is pure data and takes the software family as a value, so launch-prompt.ts can import it.
 */

/** The profiles, narrowest first: their order is their rank. */
export const PERMISSION_PROFILES = ["read-only", "development", "full"] as const;
export type PermissionProfile = (typeof PERMISSION_PROFILES)[number];

/** Hivemind passes no permission options. Not a rank: a brain cannot widen to it or from it. */
export const UNMANAGED_PROFILE = "unmanaged";
export const TEMPLATE_PERMISSION_PROFILES = [...PERMISSION_PROFILES, UNMANAGED_PROFILE] as const;
export type TemplatePermissionProfile = (typeof TEMPLATE_PERMISSION_PROFILES)[number];

/** A new template's profile. */
export const DEFAULT_TEMPLATE_PROFILE: PermissionProfile = "development";
/** A project's maximum until Human raises it: no profile is narrower, so a brain widens nothing. */
export const DEFAULT_PROJECT_MAXIMUM: PermissionProfile = "read-only";
/** Launch agent's profile in a project where Human never picked one: nothing is passed, as before profiles. */
export const DEFAULT_LAUNCH_PROFILE: TemplatePermissionProfile = UNMANAGED_PROFILE;

export type PermissionSoftwareFamily = "claude" | "codex" | "cursor" | "other";

export const PERMISSION_PROFILE_LABELS: Record<TemplatePermissionProfile, string> = {
  "read-only": "Read-only",
  development: "Development",
  full: "Full",
  unmanaged: "Unmanaged",
};

/** One line each, for the template editor and the docs; the editor follows a managed one with what its CLI gets. */
export const PERMISSION_PROFILE_DESCRIPTIONS: Record<TemplatePermissionProfile, string> = {
  "read-only": "Reads and searches the workspace and talks to Hivemind, without a shell. It cannot change files; whatever else it is not allowed fails without a prompt.",
  development: "Changes files and runs commands without asking, for routine development; what the CLI still guards depends on the CLI.",
  full: "No permission prompts and no sandbox: everything the CLI can do.",
  unmanaged: "Hivemind passes nothing: the CLI's own configuration and its CLI flags decide, as before profiles.",
};

export function isPermissionProfile(value: unknown): value is PermissionProfile {
  return typeof value === "string" && (PERMISSION_PROFILES as readonly string[]).includes(value);
}

export function isTemplatePermissionProfile(value: unknown): value is TemplatePermissionProfile {
  return typeof value === "string" && (TEMPLATE_PERMISSION_PROFILES as readonly string[]).includes(value);
}

/** 0 for read-only, 1 for development, 2 for full. */
export function permissionProfileRank(profile: PermissionProfile): number {
  return PERMISSION_PROFILES.indexOf(profile);
}

/**
 * `profile` capped by a project's permission maximum (Launch agent, docs/worker-templates.md#launch-agent): a wider
 * profile becomes the maximum. Unmanaged passes nothing and stays unmanaged.
 */
export function cappedPermissionProfile(profile: TemplatePermissionProfile, maximum: PermissionProfile): TemplatePermissionProfile {
  if (profile === UNMANAGED_PROFILE) return profile;
  return permissionProfileRank(profile) > permissionProfileRank(maximum) ? maximum : profile;
}

/**
 * The variable a launch hands Hivemind's MCP process its profile in (docs/worker-templates.md#launch-agent): Claude's
 * per-launch MCP binding and Codex's `-c` override carry it, so `fetch_file` keeps a Read-only agent's attachments out of
 * its workspace even when the server does not know the profile (a launch from Launch agent).
 */
export const PERMISSION_PROFILE_ENV = "HIVEMIND_PERMISSION_PROFILE";

/** The profile a launch handed the MCP process in `env` (PERMISSION_PROFILE_ENV), or undefined. */
export function launchPermissionProfile(env: Readonly<Record<string, string | undefined>>): TemplatePermissionProfile | undefined {
  const value = env[PERMISSION_PROFILE_ENV];
  return isTemplatePermissionProfile(value) ? value : undefined;
}

/**
 * What Launch agent asks the server right before a launch (GET /api/ui/launch-permissions): each project's maximum by
 * slug, and the profile each task-bound worker's session runs with, by agent id (docs/worker-templates.md#launch-agent).
 */
export type LaunchPermissionsView = {
  maximums: Record<string, PermissionProfile>;
  workers: Record<string, TemplatePermissionProfile>;
};

/** The profiles Launch agent offers in a project: each up to its maximum, narrowest first, then Unmanaged. */
export function launchPermissionProfiles(maximum: PermissionProfile): TemplatePermissionProfile[] {
  return [...PERMISSION_PROFILES.filter(profile => permissionProfileRank(profile) <= permissionProfileRank(maximum)), UNMANAGED_PROFILE];
}

/** A template's profile as stored; a spec saved before profiles has none and is unmanaged. */
export function templatePermissionProfile(spec: { permissionProfile?: TemplatePermissionProfile | null }): TemplatePermissionProfile {
  return spec.permissionProfile ?? UNMANAGED_PROFILE;
}

/**
 * Home folders that hold credentials or Hivemind's own state; a profile below Full keeps Claude's file tools out of
 * them. Only the file tools: a rule is no sandbox, so Development's Bash still reaches them, and other credential
 * stores are not listed.
 */
const PRIVATE_FOLDERS = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.hivemind", "~/.hivemind-backups",
  "~/Library/Application Support/Hivemind"] as const;
const privateRules = (tool: "Read" | "Edit") => PRIVATE_FOLDERS.map(folder => `${tool}(${folder}/**)`);

export type ClaudePermissions = { defaultMode: "dontAsk" | "bypassPermissions"; allow?: string[]; deny?: string[] };

/**
 * A profile as Claude Code's `permissions` setting. Below Full the mode is `dontAsk`: what no allow rule covers is
 * refused at once instead of asked at a prompt nobody watches, so the worker can report a permission block. Hivemind's
 * own MCP tools are always allowed: without them the worker cannot join. The rules only add to the user's settings;
 * a deny rule of the user's wins over every allow rule and holds in every mode, Full included.
 *
 * Read-only denies Bash outright: a command rule cannot tell a reading command from a writing one (`git diff
 * --output=<file>` writes), and a deny rule also outweighs any allow rule of the user's for Bash. Development allows
 * Bash whole: its deny rules keep the file tools out of PRIVATE_FOLDERS and refuse `sudo` as a command pattern, which
 * is no sandbox (docs/worker-templates.md#permissions says so).
 */
export function claudePermissions(profile: PermissionProfile): ClaudePermissions {
  if (profile === "full") return { defaultMode: "bypassPermissions" };
  if (profile === "read-only") {
    return {
      defaultMode: "dontAsk",
      allow: ["Read", "Glob", "Grep", "mcp__hivemind"],
      deny: ["Bash", "Edit", "Write", "NotebookEdit", ...privateRules("Read")],
    };
  }
  return {
    defaultMode: "dontAsk",
    allow: ["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit", "Bash", "WebFetch", "WebSearch", "mcp__hivemind"],
    deny: ["Bash(sudo *)", ...privateRules("Read"), ...privateRules("Edit")],
  };
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/**
 * `base` (the settings a launch already had, such as the Claude status-line tap's; anything else counts as none) with
 * the profile's permissions: the mode is the profile's, and its rules join any the base had. Nothing else is touched.
 */
export function claudeSettingsWithProfile(base: unknown, profile: PermissionProfile): Record<string, unknown> {
  const settings = base !== null && typeof base === "object" && !Array.isArray(base) ? base as Record<string, unknown> : {};
  const before = settings.permissions !== null && typeof settings.permissions === "object" && !Array.isArray(settings.permissions)
    ? settings.permissions as Record<string, unknown> : {};
  const ours = claudePermissions(profile);
  const allow = [...new Set([...strings(before.allow), ...(ours.allow ?? [])])];
  const deny = [...new Set([...strings(before.deny), ...(ours.deny ?? [])])];
  return { ...settings, permissions: { ...before, defaultMode: ours.defaultMode,
    ...(allow.length ? { allow } : {}), ...(deny.length ? { deny } : {}) } };
}

/**
 * Codex's sandbox for each profile; `-a never` everywhere, so what the sandbox refuses fails instead of asking.
 * Codex's `workspace-write` alone has no network and keeps `.git` read-only, so a worker could neither fetch nor
 * commit: Development turns the network on and makes the `.git` folder of the folder it starts in writable, so
 * worktrees and commits inside the project work. Checked with `codex sandbox` (Codex CLI 0.177).
 */
const CODEX_SANDBOX: Record<PermissionProfile, string> = {
  "read-only": "-s read-only",
  development: `-s workspace-write -c sandbox_workspace_write.network_access=true -c 'sandbox_workspace_write.writable_roots=[".git"]'`,
  full: "-s danger-full-access",
};

/**
 * The CLI flags a profile adds for Codex and Cursor, or "" when it adds none: Claude takes a settings file instead,
 * Cursor has no read-only setting, and an unknown CLI gets nothing.
 */
export function permissionProfileFlags(family: PermissionSoftwareFamily, profile: PermissionProfile): string {
  if (family === "codex") {
    // Hivemind's own tools never wait for an approval nobody gives; every other MCP server keeps its mode. Its MCP
    // process learns the profile (PERMISSION_PROFILE_ENV): Codex hands a server only the variables its table names.
    return `${CODEX_SANDBOX[profile]} -a never -c mcp_servers.hivemind.default_tools_approval_mode=approve ` +
      `-c mcp_servers.hivemind.env.${PERMISSION_PROFILE_ENV}=${profile}`;
  }
  if (family === "cursor") return profile === "full" ? "--force" : profile === "development" ? "--sandbox enabled" : "";
  return "";
}

/** How a profile reaches a CLI: Claude's settings file, flags, or not at all. */
export function permissionProfileApplication(family: PermissionSoftwareFamily, profile: TemplatePermissionProfile): "settings" | "flags" | "none" {
  if (profile === UNMANAGED_PROFILE) return "none";
  if (family === "claude") return "settings";
  return permissionProfileFlags(family, profile) ? "flags" : "none";
}

const CLAUDE_EFFECT: Record<PermissionProfile, string> = {
  "read-only": "Claude gets a settings file on top of your own settings: the read tools and Hivemind's, no Bash and no file edits, in the dontAsk mode.",
  development: "Claude gets a settings file on top of your own settings: file tools, Bash and the web, in the dontAsk mode. Its rules keep the file tools out of a few credential folders and refuse sudo commands, but Bash is not sandboxed: a command reaches every file you can.",
  full: "Claude gets a settings file on top of your own settings, with the bypassPermissions mode. Your own deny rules still apply.",
};
const CODEX_EFFECT: Record<PermissionProfile, string> = {
  "read-only": "Codex runs in its read-only sandbox and never asks.",
  development: "Codex runs in its workspace-write sandbox, with the network and the project's .git folder writable, and never asks.",
  full: "Codex runs without a sandbox and never asks.",
};
const CURSOR_EFFECT: Record<PermissionProfile, string> = {
  "read-only": "Not applied: Cursor's CLI has no read-only sandbox, so nothing is passed and the worker can change files.",
  development: "Cursor runs its commands in its sandbox (--sandbox enabled).",
  full: "Cursor runs every command it is not denied without asking (--force).",
};

/** What a profile does for a template's CLI, in one sentence for the editor; the command preview shows the flags. */
export function permissionProfileEffect(family: PermissionSoftwareFamily, profile: TemplatePermissionProfile): string {
  if (profile === UNMANAGED_PROFILE) return "Nothing is passed to the CLI.";
  if (family === "claude") return CLAUDE_EFFECT[profile];
  if (family === "codex") return CODEX_EFFECT[profile];
  if (family === "cursor") return CURSOR_EFFECT[profile];
  return "Not applied: Hivemind knows the permission settings of Claude, Codex and Cursor only, so nothing is passed.";
}

/**
 * Whether a managed profile also approves Hivemind's own MCP tools for its CLI, so an agent nobody watches never waits
 * on an approval for them: Claude's rules allow `mcp__hivemind`, and Codex gets its server's approval mode. Cursor's
 * CLI takes no such setting from a launch, so its approval follows Cursor's own MCP settings (CURSOR_HIVEMIND_TOOLS).
 */
export function hivemindToolsApproved(family: PermissionSoftwareFamily, profile: TemplatePermissionProfile): boolean {
  return profile !== UNMANAGED_PROFILE && (family === "claude" || family === "codex");
}

/** What Launch agent says of a Cursor launch with a profile it gets (docs/worker-templates.md#launch-agent). */
export const CURSOR_HIVEMIND_TOOLS = "The profile does not approve Hivemind's own tools for Cursor: they follow Cursor's own MCP " +
  "approval settings, which the launch does not change, so an agent can stop at an approval prompt for them until you " +
  "allow the hivemind server's tools in Cursor.";

/** False for a managed profile its CLI does not get (Cursor at Read-only, an unknown CLI): its launches run as Unmanaged. */
export function permissionProfileApplied(family: PermissionSoftwareFamily, profile: TemplatePermissionProfile): boolean {
  return profile === UNMANAGED_PROFILE || permissionProfileApplication(family, profile) !== "none";
}

/**
 * A template's profile as a person reads it where templates are picked: `Development permissions`, or
 * `Read-only permissions (not applied to agent)` when its CLI does not get it.
 */
export function permissionProfileSummary(software: string, family: PermissionSoftwareFamily, profile: TemplatePermissionProfile): string {
  const label = `${PERMISSION_PROFILE_LABELS[profile]} permissions`;
  return permissionProfileApplied(family, profile) ? label : `${label} (not applied to ${software})`;
}

/** Flags that set a CLI's permissions themselves, by family: a managed profile and one of them would disagree. */
const PERMISSION_FLAGS: Record<PermissionSoftwareFamily, readonly string[]> = {
  // --setting-sources would leave out the user's and local settings, and their deny rules with them.
  claude: ["--permission-mode", "--dangerously-skip-permissions", "--settings", "--setting-sources"],
  codex: ["-s", "--sandbox", "-a", "--ask-for-approval", "--dangerously-bypass-approvals-and-sandbox", "--full-auto", "--yolo", "--approve-for-me"],
  cursor: ["-f", "--force", "--yolo", "--sandbox", "--mode", "--plan", "--auto-review"],
  other: [],
};

/**
 * Why a template's CLI flags cannot go with a managed profile, or null: a flag that sets permissions itself would
 * override the profile (Claude) or be given twice (Codex). An unmanaged template may pass any of them.
 */
export function permissionFlagConflict(family: PermissionSoftwareFamily, extraFlags: string, profile: TemplatePermissionProfile | null | undefined): string | null {
  if (!profile || profile === UNMANAGED_PROFILE) return null;
  const flags = PERMISSION_FLAGS[family];
  const tokens = extraFlags.split(/\s+/).filter(Boolean);
  const found = tokens.find(token => flags.includes(token.split("=")[0]!))?.split("=")[0] ??
    // Codex's config overrides (`-c key=value`) of the keys a profile sets.
    (family === "codex" ? tokens.map(token => token.replace(/^(?:-c|--config)=/, "").replace(/^['"]/, ""))
      .find(token => CODEX_PERMISSION_KEYS.test(token))?.split("=")[0] : undefined);
  return found
    ? `CLI flags set permissions themselves (${found}): remove it, or choose the ${PERMISSION_PROFILE_LABELS.unmanaged} permission profile`
    : null;
}

const CODEX_PERMISSION_KEYS =
  /^(?:sandbox_mode|approval_policy|sandbox_workspace_write(?:\.[a-z_]+)?|mcp_servers\.hivemind\.(?:default_tools_approval_mode|env\.HIVEMIND_PERMISSION_PROFILE))=/;
