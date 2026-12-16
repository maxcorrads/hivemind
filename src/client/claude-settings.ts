import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROMPT_HOOK_COMMAND, PROMPT_HOOK_MATCHER, PROMPT_HOOK_TIMEOUT_SEC } from "../mcp/prompt-hook.ts";
import { CLAUDE_STOP_HOOK_COMMAND, CLAUDE_STOP_HOOK_TIMEOUT_SEC } from "../mcp/session-hooks.ts";
import { shSingleQuote } from "../shared/launch-prompt.ts";
import { cliLaunchArgs } from "../shared/package-root.ts";
import { claudeSettingsWithProfile, isPermissionProfile, PERMISSION_PROFILES } from "../shared/permission-profiles.ts";

/** The settings file the broker gave the session for its Claude status-line tap (docs/accounts.md#claude-status-line-tap). */
const TAP_SETTINGS_VARIABLE = "HIVEMIND_CLAUDE_SETTINGS";
/** A tap's settings are a few hundred bytes, and a launch's own a few kilobytes; a larger file is not one. */
const MAX_BASE_BYTES = 256 * 1024;

/** How `hivemind claude-settings` is run. */
export const CLAUDE_SETTINGS_USAGE = `Usage: hivemind claude-settings [${PERMISSION_PROFILES.join("|")}] [--merge <settings file>]`;

/**
 * A settings file's object, or null with the reason to say. The tap is not worth a launch: a tap file that cannot be
 * read leaves the session with its profile and its own status line.
 */
function baseSettings(file: string | undefined): { settings: Record<string, unknown> | null; problem: string | null } {
  if (!file) return { settings: null, problem: null };
  try {
    if (statSync(file).size > MAX_BASE_BYTES) return { settings: null, problem: `${file} is too large` };
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { settings: null, problem: `${file} is not a JSON object` };
    return { settings: parsed as Record<string, unknown>, problem: null };
  } catch (error) {
    return { settings: null, problem: `${file}: ${(error as Error).message}` };
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The shell command of Hivemind's Stop hook: this CLI, run as it runs now (compiled, or source through tsx). */
export function claudeStopHookCommand(): string {
  return [process.execPath, ...cliLaunchArgs([CLAUDE_STOP_HOOK_COMMAND])].map(shSingleQuote).join(" ");
}

/**
 * The launch's own settings file (its CLI flags' `--settings`) laid over the tap's: its keys win, as when Claude read it
 * last, and the hooks of both run, the tap's first (docs/agent-connection.md#claude-code-the-stop-hook).
 */
export function claudeSettingsWithOwn(base: Record<string, unknown>, own: Record<string, unknown>): Record<string, unknown> {
  const hooks: Record<string, unknown> = { ...(isObject(base.hooks) ? base.hooks : {}) };
  for (const [event, entries] of Object.entries(isObject(own.hooks) ? own.hooks : {}))
    hooks[event] = Array.isArray(hooks[event]) && Array.isArray(entries) ? [...hooks[event], ...entries] : entries;
  const merged = { ...base, ...own };
  if (isObject(base.hooks) || isObject(own.hooks)) merged.hooks = hooks;
  return merged;
}

/** `claude-settings [profile] [--merge <file>]`'s words: the profile, if any, and the launch's own settings file, if any. */
export function claudeSettingsArgs(args: string[]): { profile: string | undefined; merge: string | undefined } {
  const at = args.indexOf("--merge");
  const merge = at >= 0 ? args[at + 1] : undefined;
  const rest = at >= 0 ? [...args.slice(0, at), ...args.slice(at + 2)] : args;
  if (rest.length > 1 || (at >= 0 && !merge)) throw new Error(CLAUDE_SETTINGS_USAGE);
  return { profile: rest[0], merge };
}

/**
 * `settings` with Hivemind's Stop hook added after any Stop hooks it already has (docs/agent-connection.md#claude-code-the-stop-hook).
 * Claude runs the hooks of every settings source, so the user's own Stop hooks still run beside it.
 */
export function claudeSettingsWithStopHook(settings: Record<string, unknown>, command: string): Record<string, unknown> {
  const hooks = isObject(settings.hooks) ? settings.hooks : {};
  const stop = Array.isArray(hooks.Stop) ? hooks.Stop : [];
  return { ...settings, hooks: { ...hooks, Stop: [...stop, { hooks: [{ type: "command", command, timeout: CLAUDE_STOP_HOOK_TIMEOUT_SEC }] }] } };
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
  const hooks = isObject(settings.hooks) ? settings.hooks : {};
  const notification = Array.isArray(hooks.Notification) ? hooks.Notification : [];
  return { ...settings, hooks: { ...hooks, Notification: [...notification,
    { matcher: PROMPT_HOOK_MATCHER, hooks: [{ type: "command", command, timeout: PROMPT_HOOK_TIMEOUT_SEC }] }] } };
}

/**
 * `hivemind claude-settings [profile] [--merge <file>]`: writes the Claude settings file of a launch and returns its
 * path, which the launch command passes to `--settings` (docs/agent-connection.md#claude-code-the-stop-hook). The file
 * holds Hivemind's Stop hook; its Notification hook, which reports permission prompts to Needs you
 * (docs/needs-you.md#waiting-at-its-terminal); the profile's `permissions` when the launch has a permission profile
 * (docs/worker-templates.md#permissions); the status-line tap's settings when the session has them
 * (HIVEMIND_CLAUDE_SETTINGS); and the settings file the launch's own CLI flags passed to `--settings` (`own`, read from
 * the folder the launch runs in, as Claude would), since Claude reads only the last `--settings`. An own file that
 * cannot be read fails, so Claude does not start without it. The file is named by its content, in
 * `<HIVEMIND_HOME>/claude-settings` (0700, files 0600), so launches with the same settings share one file and a file is
 * never rewritten under a running session. The user's own Claude settings are never written: Claude merges this file
 * with them.
 */
export function writeClaudeLaunchSettings(profile: string | undefined, env: NodeJS.ProcessEnv = process.env,
  warn: (line: string) => void = line => console.error(line), stopHook = claudeStopHookCommand(), own?: string,
  promptHook = promptHookCommand()): string {
  if (profile !== undefined && !isPermissionProfile(profile)) throw new Error(CLAUDE_SETTINGS_USAGE);
  const base = baseSettings(env[TAP_SETTINGS_VARIABLE]);
  if (base.problem) warn(`hivemind: the Claude status-line tap is left out (${base.problem})`);
  let settings = base.settings ?? {};
  if (own !== undefined) {
    const read = baseSettings(path.resolve(own));
    if (!read.settings) throw new Error(`hivemind: the --settings file of the launch's CLI flags cannot be used (${read.problem})`);
    settings = claudeSettingsWithOwn(settings, read.settings);
  }
  if (profile) settings = claudeSettingsWithProfile(settings, profile);
  const text = `${JSON.stringify(withPromptHook(claudeSettingsWithStopHook(settings, stopHook), promptHook), null, 2)}\n`;
  const folder = path.join(path.resolve(env.HIVEMIND_HOME ?? path.join(os.homedir(), ".hivemind")), "claude-settings");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const file = path.join(folder, `${profile ?? "launch"}-${createHash("sha256").update(text).digest("hex").slice(0, 16)}.json`);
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
