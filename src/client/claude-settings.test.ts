import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { runCli } from "../cli.ts";
import { claudePermissions } from "../shared/permission-profiles.ts";
import { PROMPT_HOOK_COMMAND } from "../mcp/prompt-hook.ts";
import { promptHookCommand, writeClaudeSettings } from "./claude-settings.ts";

// `hivemind claude-settings [profile]` (#426, #465): the Hivemind settings file of a Claude launch, with the permission
// profile when it has one and always the Notification hook that reports permission prompts to Needs you.

const HOOK = "'/opt/node' '/opt/hivemind/dist/node/cli.js' prompt-hook";
/** The Notification hook every file carries. */
const promptHook = (command = HOOK) => ({ Notification: [{ matcher: "permission_prompt", hooks: [{ type: "command", command, timeout: 10 }] }] });
const writeClaudeProfileSettings = (profile: string | undefined, env: NodeJS.ProcessEnv, warn?: (line: string) => void) =>
  writeClaudeSettings(profile, env, warn, HOOK);

function temp(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-claude-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the file holds the profile's permissions and the prompt hook, is private, and is named by its content", t => {
  const home = temp(t);
  const warnings: string[] = [];
  const env = { HIVEMIND_HOME: home };
  const file = writeClaudeProfileSettings("development", env, line => warnings.push(line));
  assert.equal(path.dirname(file), path.join(home, "claude-settings"));
  assert.match(path.basename(file), /^development-[0-9a-f]{16}\.json$/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { permissions: claudePermissions("development"), hooks: promptHook() });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  // The same settings are the same file, so a running session's file is never rewritten with something else.
  assert.equal(writeClaudeProfileSettings("development", env), file);
  assert.notEqual(writeClaudeProfileSettings("read-only", env), file);
  assert.deepEqual(JSON.parse(readFileSync(writeClaudeProfileSettings("full", env), "utf8")),
    { permissions: { defaultMode: "bypassPermissions" }, hooks: promptHook() });
  // Without a profile: the hook alone.
  const plain = writeClaudeProfileSettings(undefined, env);
  assert.match(path.basename(plain), /^hivemind-[0-9a-f]{16}\.json$/);
  assert.deepEqual(JSON.parse(readFileSync(plain, "utf8")), { hooks: promptHook() });
  assert.deepEqual(readdirSync(path.dirname(file)).sort().map(name => name.split("-").slice(0, -1).join("-")),
    ["development", "full", "hivemind", "read-only"], "no temporary file is left behind");
  assert.deepEqual(warnings, []);
  // A folder that was open to others is closed again.
  chmodSync(path.dirname(file), 0o755);
  writeClaudeProfileSettings("full", env);
  assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
});

test("the status-line tap's settings are kept beside the permissions; a tap that cannot be read is left out, with a warning", t => {
  const home = temp(t);
  const tap = path.join(home, "tap.json");
  const settings = { statusLine: { type: "command", command: "/bin/sh '/tmp/tap.sh' status" },
    hooks: { StopFailure: [{ matcher: "rate_limit", hooks: [{ type: "command", command: "/bin/sh '/tmp/tap.sh' limit-error" }] }] } };
  writeFileSync(tap, JSON.stringify(settings));
  const withTap = writeClaudeProfileSettings("read-only", { HIVEMIND_HOME: home, HIVEMIND_CLAUDE_SETTINGS: tap });
  assert.deepEqual(JSON.parse(readFileSync(withTap, "utf8")), { ...settings, permissions: claudePermissions("read-only"),
    hooks: { ...settings.hooks, ...promptHook() } });
  // Without a profile, the tap and the hook: the tap's own hooks keep running beside it.
  assert.deepEqual(JSON.parse(readFileSync(writeClaudeProfileSettings(undefined, { HIVEMIND_HOME: home, HIVEMIND_CLAUDE_SETTINGS: tap }), "utf8")),
    { ...settings, hooks: { ...settings.hooks, ...promptHook() } });
  // Notification hooks the tap had stay, Hivemind's after them.
  const noticed = { hooks: { Notification: [{ matcher: "idle_prompt", hooks: [{ type: "command", command: "say idle" }] }] } };
  writeFileSync(tap, JSON.stringify(noticed));
  assert.deepEqual(JSON.parse(readFileSync(writeClaudeProfileSettings(undefined, { HIVEMIND_HOME: home, HIVEMIND_CLAUDE_SETTINGS: tap }), "utf8")).hooks,
    { Notification: [...noticed.hooks.Notification, ...promptHook().Notification] });
  writeFileSync(tap, JSON.stringify(settings));
  assert.notEqual(withTap, writeClaudeProfileSettings("read-only", { HIVEMIND_HOME: home }), "an account's tap has its own file");
  assert.deepEqual(JSON.parse(readFileSync(tap, "utf8")), settings, "the tap's own file is only read");

  for (const [content, reason] of [["not json", /tap\.json: /], ["[1]", /is not a JSON object/], [null, /tap\.json: ENOENT/],
    [JSON.stringify({ pad: "x".repeat(300_000) }), /is too large/]] as const) {
    if (content === null) rmSync(tap); else writeFileSync(tap, content);
    const warnings: string[] = [];
    const file = writeClaudeProfileSettings("read-only", { HIVEMIND_HOME: home, HIVEMIND_CLAUDE_SETTINGS: tap }, line => warnings.push(line));
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { permissions: claudePermissions("read-only"), hooks: promptHook() },
      "the profile is written all the same");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /^hivemind: the Claude status-line tap is left out \(/);
    assert.match(warnings[0]!, reason);
  }
});

test("only a profile or none is accepted, and a folder that cannot be written fails instead of naming a file", t => {
  const home = temp(t);
  for (const profile of ["", "unmanaged", "Full", "../full"])
    assert.throws(() => writeClaudeProfileSettings(profile, { HIVEMIND_HOME: home }), /^Error: Usage: hivemind claude-settings \[read-only\|development\|full\]$/);
  assert.deepEqual(readdirSync(home), [], "nothing is written for a refused profile");
  writeFileSync(path.join(home, "claude-settings"), "a file where the folder goes");
  assert.throws(() => writeClaudeProfileSettings("full", { HIVEMIND_HOME: home }));
});

test("the CLI prints the file's path and nothing else, and fails for anything but a profile or none", async t => {
  const home = temp(t);
  const saved = process.env.HIVEMIND_HOME, savedTap = process.env.HIVEMIND_CLAUDE_SETTINGS;
  process.env.HIVEMIND_HOME = home;
  delete process.env.HIVEMIND_CLAUDE_SETTINGS;
  t.after(() => {
    if (saved === undefined) delete process.env.HIVEMIND_HOME; else process.env.HIVEMIND_HOME = saved;
    if (savedTap !== undefined) process.env.HIVEMIND_CLAUDE_SETTINGS = savedTap;
  });
  const printed: string[] = [];
  t.mock.method(console, "log", (line: string) => { printed.push(line); });
  await runCli(["claude-settings", "full"]);
  assert.equal(printed.length, 1);
  assert.equal(path.dirname(printed[0]!), path.join(home, "claude-settings"));
  assert.deepEqual(JSON.parse(readFileSync(printed[0]!, "utf8")),
    { permissions: { defaultMode: "bypassPermissions" }, hooks: promptHook(promptHookCommand()) });
  await assert.rejects(runCli(["claude-settings", "everything"]), /Usage: hivemind claude-settings/);
  assert.equal(printed.length, 1);
  await runCli(["claude-settings"]);
  assert.deepEqual(JSON.parse(readFileSync(printed[1]!, "utf8")), { hooks: promptHook(promptHookCommand()) });
});

test("the hook runs this CLI, as it runs now, with prompt-hook", () => {
  const words = promptHookCommand().split(" ");
  assert.equal(words[0], `'${process.execPath}'`);
  assert.equal(words.at(-1), `'${PROMPT_HOOK_COMMAND}'`);
  assert.ok(words.some(word => /cli\.(?:ts|js)'$/.test(word)), words.join(" "));
});
