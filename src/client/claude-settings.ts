import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROMPT_HOOK_COMMAND, PROMPT_HOOK_MATCHER, PROMPT_HOOK_TIMEOUT_SEC } from "../mcp/prompt-hook.ts";
import { shSingleQuote } from "../shared/launch-prompt.ts";
import { cliLaunchArgs } from "../shared/package-root.ts";
import { claudeSettingsWithProfile, isPermissionProfile, PERMISSION_PROFILES } from "../shared/permission-profiles.ts";

/** The settings file the broker gave the session for its Claude status-line tap (docs/accounts.md#claude-status-line-tap). */
const TAP_SETTINGS_VARIABLE = "HIVEMIND_CLAUDE_SETTINGS";
/** A tap's settings are a few hundred bytes; a larger file is not one. */
const MAX_BASE_BYTES = 256 * 1024;

/**
 * The tap's settings to keep, or null with the reason to say. The tap is not worth a launch: a file that cannot be
 * read leaves the session with its profile and its own status line.
 */
function baseSettings(file: string | undefined): { settings: unknown; problem: string | null } {
  if (!file) return { settings: null, problem: null };
  try {
    if (statSync(file).size > MAX_BASE_BYTES) return { settings: null, problem: `${file} is too large` };
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { settings: null, problem: `${file} is not a JSON object` };
    return { settings: parsed, problem: null };
  } catch (error) {
    return { settings: null, problem: `${file}: ${(error as Error).message}` };
  }
}

/** This CLI, run as it runs now, with `prompt-hook`: the command of the settings file's Notification hook. */
export function promptHookCommand(): string {
  return [process.execPath, ...cliLaunchArgs([PROMPT_HOOK_COMMAND])].map(shSingleQuote).join(" ");
}

/**
 * `settings` with Hivemind's Notification hook added to its own (docs/needs-you.md#waiting-at-its-terminal): when Claude
 * shows a permission prompt, `command` (`hivemind prompt-hook`) tells the session's MCP process, so Needs you lists the
 * agent as waiting at its terminal. Claude merges hooks, so the other hooks keep running.
 */
export function withPromptHook(settings: Record<string, unknown>, command: string): Record<string, unknown> {
  const hooks = settings.hooks !== null && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)
    ? settings.hooks as Record<string, unknown> : {};
  const notification = Array.isArray(hooks.Notification) ? hooks.Notification : [];
  return { ...settings, hooks: { ...hooks, Notification: [...notification,
    { matcher: PROMPT_HOOK_MATCHER, hooks: [{ type: "command", command, timeout: PROMPT_HOOK_TIMEOUT_SEC }] }] } };
}

/**
 * `hivemind claude-settings [profile]`: writes the Hivemind settings file of a Claude launch and returns its path,
 * which the launch command passes to `--settings` (every Claude launch with Hivemind's MCP runs it). The file holds
 * the status-line tap's settings when the session has them (HIVEMIND_CLAUDE_SETTINGS), the permission profile's
 * `permissions` when there is one (docs/worker-templates.md#permissions), and Hivemind's Notification hook for
 * permission prompts (docs/needs-you.md#waiting-at-its-terminal). It is named by its content, in
 * `<HIVEMIND_HOME>/claude-settings` (0700, files 0600), so launches with the same settings share one file and a file is
 * never rewritten under a running session. The user's own Claude settings are never read or written: Claude merges this
 * file with them.
 */
export function writeClaudeSettings(profile: string | undefined, env: NodeJS.ProcessEnv = process.env,
  warn: (line: string) => void = line => console.error(line), hook: string = promptHookCommand()): string {
  if (profile !== undefined && !isPermissionProfile(profile))
    throw new Error(`Usage: hivemind claude-settings [${PERMISSION_PROFILES.join("|")}]`);
  const base = baseSettings(env[TAP_SETTINGS_VARIABLE]);
  if (base.problem) warn(`hivemind: the Claude status-line tap is left out (${base.problem})`);
  const tap = (base.settings ?? {}) as Record<string, unknown>;
  const settings = withPromptHook(profile ? claudeSettingsWithProfile(tap, profile) : tap, hook);
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  const folder = path.join(path.resolve(env.HIVEMIND_HOME ?? path.join(os.homedir(), ".hivemind")), "claude-settings");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const file = path.join(folder, `${profile ?? "hivemind"}-${createHash("sha256").update(text).digest("hex").slice(0, 16)}.json`);
  // A whole file or none: a session that starts meanwhile never reads half of it.
  const temporary = path.join(folder, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return file;
}
