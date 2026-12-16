import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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

/**
 * `hivemind claude-settings <profile>` (docs/worker-templates.md#permissions): writes the Claude settings file of a
 * launch with a permission profile and returns its path, which the launch command passes to `--settings`. The file
 * holds the profile's `permissions`, merged with the status-line tap's settings when the session has them
 * (HIVEMIND_CLAUDE_SETTINGS). It is named by its content, in `<HIVEMIND_HOME>/claude-settings` (0700, files 0600), so
 * launches with the same settings share one file and a file is never rewritten under a running session. The user's
 * own Claude settings are never read or written: Claude merges this file with them.
 */
export function writeClaudeProfileSettings(profile: string | undefined, env: NodeJS.ProcessEnv = process.env,
  warn: (line: string) => void = line => console.error(line)): string {
  if (!isPermissionProfile(profile)) throw new Error(`Usage: hivemind claude-settings ${PERMISSION_PROFILES.join("|")}`);
  const base = baseSettings(env[TAP_SETTINGS_VARIABLE]);
  if (base.problem) warn(`hivemind: the Claude status-line tap is left out (${base.problem})`);
  const text = `${JSON.stringify(claudeSettingsWithProfile(base.settings, profile), null, 2)}\n`;
  const folder = path.join(path.resolve(env.HIVEMIND_HOME ?? path.join(os.homedir(), ".hivemind")), "claude-settings");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const file = path.join(folder, `${profile}-${createHash("sha256").update(text).digest("hex").slice(0, 16)}.json`);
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
