/**
 * CLI permission profiles for worker templates (docs/worker-templates.md#permissions).
 *
 * A template picks one profile; a launch translates it into its CLI's own permission settings: a settings file for
 * Claude, sandbox and approval options for Codex, flags for Cursor. `unmanaged` passes nothing, so the CLI's own
 * configuration and the template's CLI flags decide, as before profiles: templates saved before profiles have it.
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

export type PermissionSoftwareFamily = "claude" | "codex" | "cursor" | "other";

export const PERMISSION_PROFILE_LABELS: Record<TemplatePermissionProfile, string> = {
  "read-only": "Read-only",
  development: "Development",
  full: "Full",
  unmanaged: "Unmanaged",
};

/** One line each, for the template editor and the docs. */
export const PERMISSION_PROFILE_DESCRIPTIONS: Record<TemplatePermissionProfile, string> = {
  "read-only": "Reads and searches the workspace and talks to Hivemind. It cannot change files; whatever else it is not allowed fails without a prompt.",
  development: "Changes files and runs commands without asking, for routine development, within what the CLI can still guard.",
  full: "No permission prompts and no sandbox: everything the CLI can do.",
  unmanaged: "Hivemind passes nothing: the CLI's own configuration and this template's CLI flags decide, as before profiles.",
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

/** A template's profile as stored; a spec saved before profiles has none and is unmanaged. */
export function templatePermissionProfile(spec: { permissionProfile?: TemplatePermissionProfile | null }): TemplatePermissionProfile {
  return spec.permissionProfile ?? UNMANAGED_PROFILE;
}

/**
 * The profile a worker's launch runs with: the wider of its template's and the one a relaunch gave it. An unmanaged
 * template stays unmanaged, since Hivemind passes it nothing to widen.
 */
export function effectivePermissionProfile(template: TemplatePermissionProfile, widened: PermissionProfile | null): TemplatePermissionProfile {
  if (template === UNMANAGED_PROFILE || widened === null) return template;
  return permissionProfileRank(widened) > permissionProfileRank(template) ? widened : template;
}

/** Home folders that hold credentials or Hivemind's own state; a profile below Full keeps Claude's file tools out of them. */
const PRIVATE_FOLDERS = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.hivemind", "~/Library/Application Support/Hivemind"] as const;
const privateRules = (tool: "Read" | "Edit") => PRIVATE_FOLDERS.map(folder => `${tool}(${folder}/**)`);

export type ClaudePermissions = { defaultMode: "dontAsk" | "bypassPermissions"; allow?: string[]; deny?: string[] };

/**
 * A profile as Claude Code's `permissions` setting. Below Full the mode is `dontAsk`: what no allow rule covers is
 * refused at once instead of asked at a prompt nobody watches, so the worker can report a permission block. Hivemind's
 * own MCP tools are always allowed: without them the worker cannot join. The rules only add to the user's settings;
 * a deny rule of the user's wins over every allow rule and holds in every mode, Full included.
 */
export function claudePermissions(profile: PermissionProfile): ClaudePermissions {
  if (profile === "full") return { defaultMode: "bypassPermissions" };
  if (profile === "read-only") {
    return {
      defaultMode: "dontAsk",
      allow: ["Read", "Glob", "Grep", "mcp__hivemind", "Bash(git status *)", "Bash(git diff *)", "Bash(git log *)", "Bash(git show *)",
        "Bash(ls *)"],
      deny: ["Edit", "Write", "NotebookEdit", ...privateRules("Read")],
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
    // Hivemind's own tools never wait for an approval nobody gives; every other MCP server keeps its mode.
    return `${CODEX_SANDBOX[profile]} -a never -c mcp_servers.hivemind.default_tools_approval_mode=approve`;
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
  "read-only": "Claude gets a settings file on top of your own settings: the read tools and a few git commands, in the dontAsk mode.",
  development: "Claude gets a settings file on top of your own settings: file tools, Bash and the web but not sudo or credential folders, in the dontAsk mode.",
  full: "Claude gets a settings file on top of your own settings, with the bypassPermissions mode. Your own deny rules still apply.",
};
const CODEX_EFFECT: Record<PermissionProfile, string> = {
  "read-only": "Codex runs in its read-only sandbox and never asks.",
  development: "Codex runs in its workspace-write sandbox, with the network and the project's .git folder writable, and never asks.",
  full: "Codex runs without a sandbox and never asks.",
};
const CURSOR_EFFECT: Record<PermissionProfile, string> = {
  "read-only": "Not applied: Cursor's CLI has no read-only setting, so nothing is passed.",
  development: "Cursor runs its commands in its sandbox (--sandbox enabled).",
  full: "Cursor runs every command it is not denied without asking (--force).",
};

/** What a profile does for a template's CLI, in one sentence for the editor; the command preview shows the flags. */
export function permissionProfileEffect(family: PermissionSoftwareFamily, profile: TemplatePermissionProfile): string {
  if (profile === UNMANAGED_PROFILE) return "Nothing is passed to the CLI.";
  if (family === "claude") return CLAUDE_EFFECT[profile];
  if (family === "codex") return CODEX_EFFECT[profile];
  if (family === "cursor") return CURSOR_EFFECT[profile];
  return "Not applied: Hivemind knows the permission settings of Claude, Codex and Cursor only.";
}

/** Flags that set a CLI's permissions themselves, by family: a managed profile and one of them would disagree. */
const PERMISSION_FLAGS: Record<PermissionSoftwareFamily, readonly string[]> = {
  claude: ["--permission-mode", "--dangerously-skip-permissions", "--settings"],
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

const CODEX_PERMISSION_KEYS = /^(?:sandbox_mode|approval_policy|sandbox_workspace_write(?:\.[a-z_]+)?|mcp_servers\.hivemind\.default_tools_approval_mode)=/;
