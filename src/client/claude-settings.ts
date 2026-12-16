import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLAUDE_STOP_HOOK_COMMAND, CLAUDE_STOP_HOOK_TIMEOUT_SEC } from "../mcp/session-hooks.ts";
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
 * `settings` with Hivemind's Stop hook added after any Stop hooks it already has (docs/agent-connection.md#claude-code-the-stop-hook).
 * Claude runs the hooks of every settings source, so the user's own Stop hooks still run beside it.
 */
export function claudeSettingsWithStopHook(settings: Record<string, unknown>, command: string): Record<string, unknown> {
  const hooks = isObject(settings.hooks) ? settings.hooks : {};
  const stop = Array.isArray(hooks.Stop) ? hooks.Stop : [];
  return { ...settings, hooks: { ...hooks, Stop: [...stop, { hooks: [{ type: "command", command, timeout: CLAUDE_STOP_HOOK_TIMEOUT_SEC }] }] } };
}

/**
 * `hivemind claude-settings [profile]`: writes the Claude settings file of a launch and returns its path, which the
 * launch command passes to `--settings` (docs/agent-connection.md#claude-code-the-stop-hook). The file holds Hivemind's
 * Stop hook; the profile's `permissions` when the launch has a permission profile (docs/worker-templates.md#permissions);
 * and the status-line tap's settings when the session has them (HIVEMIND_CLAUDE_SETTINGS). It is named by its content, in
 * `<HIVEMIND_HOME>/claude-settings` (0700, files 0600), so launches with the same settings share one file and a file is
 * never rewritten under a running session. The user's own Claude settings are never read or written: Claude merges this
 * file with them.
 */
export function writeClaudeLaunchSettings(profile: string | undefined, env: NodeJS.ProcessEnv = process.env,
  warn: (line: string) => void = line => console.error(line), stopHook = claudeStopHookCommand()): string {
  if (profile !== undefined && !isPermissionProfile(profile)) throw new Error(`Usage: hivemind claude-settings [${PERMISSION_PROFILES.join("|")}]`);
  const base = baseSettings(env[TAP_SETTINGS_VARIABLE]);
  if (base.problem) warn(`hivemind: the Claude status-line tap is left out (${base.problem})`);
  const settings = profile ? claudeSettingsWithProfile(base.settings, profile) : base.settings ?? {};
  const text = `${JSON.stringify(claudeSettingsWithStopHook(settings, stopHook), null, 2)}\n`;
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
