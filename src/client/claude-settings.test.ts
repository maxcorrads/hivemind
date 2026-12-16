import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { runCli } from "../cli.ts";
import { CLAUDE_STOP_HOOK_TIMEOUT_SEC } from "../mcp/session-hooks.ts";
import { claudePermissions } from "../shared/permission-profiles.ts";
import { claudeSettingsArgs, claudeStopHookCommand, writeClaudeLaunchSettings } from "./claude-settings.ts";

// `hivemind claude-settings [profile]` (#426, #463): the settings file of every Claude launch: Hivemind's Stop hook, and
// the permission profile's permissions when the launch has one.

const HOOK = "'/opt/node' '/opt/hivemind/dist/node/cli.js' 'claude-stop-hook'";
const stop = (command = HOOK) => [{ hooks: [{ type: "command", command, timeout: CLAUDE_STOP_HOOK_TIMEOUT_SEC }] }];
const write = (profile: string | undefined, env: NodeJS.ProcessEnv, warn: (line: string) => void = () => undefined) =>
  writeClaudeLaunchSettings(profile, env, warn, HOOK);

function temp(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-claude-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the file holds Hivemind's Stop hook and the profile's permissions, is private, and is named by its content", t => {
  const home = temp(t);
  const warnings: string[] = [];
  const env = { HIVEMIND_HOME: home };
  const file = write("development", env, line => warnings.push(line));
  assert.equal(path.dirname(file), path.join(home, "claude-settings"));
  assert.match(path.basename(file), /^development-[0-9a-f]{16}\.json$/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { permissions: claudePermissions("development"), hooks: { Stop: stop() } });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  // The same settings are the same file, so a running session's file is never rewritten with something else.
  assert.equal(write("development", env), file);
  assert.notEqual(write("read-only", env), file);
  assert.deepEqual(JSON.parse(readFileSync(write("full", env), "utf8")),
    { permissions: { defaultMode: "bypassPermissions" }, hooks: { Stop: stop() } });
  // A launch without a profile gets the Stop hook alone.
  const plain = write(undefined, env);
  assert.match(path.basename(plain), /^launch-[0-9a-f]{16}\.json$/);
  assert.deepEqual(JSON.parse(readFileSync(plain, "utf8")), { hooks: { Stop: stop() } });
  assert.notEqual(writeClaudeLaunchSettings(undefined, env, () => undefined, "'/other/node' 'claude-stop-hook'"), plain,
    "another runtime's hook is another file");
  assert.deepEqual(readdirSync(path.dirname(file)).sort().map(name => name.split("-").slice(0, -1).join("-")),
    ["development", "full", "launch", "launch", "read-only"], "no temporary file is left behind");
  assert.deepEqual(warnings, []);
  // A folder that was open to others is closed again.
  chmodSync(path.dirname(file), 0o755);
  write("full", env);
  assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
});

test("the status-line tap's settings are kept beside the hook and the permissions; a tap that cannot be read is left out, with a warning", t => {
  const home = temp(t);
  const tap = path.join(home, "tap.json");
  const failure = [{ matcher: "rate_limit", hooks: [{ type: "command", command: "/bin/sh '/tmp/tap.sh' limit-error" }] }];
  const settings = { statusLine: { type: "command", command: "/bin/sh '/tmp/tap.sh' status" }, hooks: { StopFailure: failure } };
  writeFileSync(tap, JSON.stringify(settings));
  const withTap = write("read-only", { HIVEMIND_HOME: home, HIVEMIND_CLAUDE_SETTINGS: tap });
  assert.deepEqual(JSON.parse(readFileSync(withTap, "utf8")),
    { ...settings, permissions: claudePermissions("read-only"), hooks: { StopFailure: failure, Stop: stop() } });
  assert.notEqual(withTap, write("read-only", { HIVEMIND_HOME: home }), "an account's tap has its own file");
  assert.deepEqual(JSON.parse(readFileSync(tap, "utf8")), settings, "the tap's own file is only read");
  // Without a profile the tap still comes with the hook; a Stop hook the tap had keeps its place, before Hivemind's.
  assert.deepEqual(JSON.parse(readFileSync(write(undefined, { HIVEMIND_HOME: home, HIVEMIND_CLAUDE_SETTINGS: tap }), "utf8")),
    { ...settings, hooks: { StopFailure: failure, Stop: stop() } });
  writeFileSync(tap, JSON.stringify({ hooks: { Stop: stop("/bin/true") } }));
  assert.deepEqual(JSON.parse(readFileSync(write(undefined, { HIVEMIND_HOME: home, HIVEMIND_CLAUDE_SETTINGS: tap }), "utf8")),
    { hooks: { Stop: [...stop("/bin/true"), ...stop()] } });

  for (const [content, reason] of [["not json", /tap\.json: /], ["[1]", /is not a JSON object/], [null, /tap\.json: ENOENT/],
    [JSON.stringify({ pad: "x".repeat(300_000) }), /is too large/]] as const) {
    if (content === null) rmSync(tap); else writeFileSync(tap, content);
    const warnings: string[] = [];
    const file = write("read-only", { HIVEMIND_HOME: home, HIVEMIND_CLAUDE_SETTINGS: tap }, line => warnings.push(line));
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { permissions: claudePermissions("read-only"), hooks: { Stop: stop() } },
      "the profile and the hook are written all the same");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /^hivemind: the Claude status-line tap is left out \(/);
    assert.match(warnings[0]!, reason);
  }
});

test("the launch's own --settings file is merged in: its keys win over the tap's, every hook runs, Hivemind's Stop hook last", t => {
  const home = temp(t);
  const tap = path.join(home, "tap.json");
  const own = path.join(home, "own settings.json");
  const limit = [{ matcher: "rate_limit", hooks: [{ type: "command", command: "/bin/sh '/tmp/tap.sh' limit-error" }] }];
  const mine = [{ hooks: [{ type: "command", command: "/opt/mine/notify" }] }];
  writeFileSync(tap, JSON.stringify({ statusLine: { type: "command", command: "tap" }, hooks: { StopFailure: limit } }));
  writeFileSync(own, JSON.stringify({ statusLine: { type: "command", command: "mine" }, model: "opus",
    hooks: { Stop: mine, StopFailure: mine, PreToolUse: mine } }));
  const env = { HIVEMIND_HOME: home, HIVEMIND_CLAUDE_SETTINGS: tap };
  const file = writeClaudeLaunchSettings(undefined, env, () => undefined, HOOK, own);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { statusLine: { type: "command", command: "mine" }, model: "opus",
    hooks: { StopFailure: [...limit, ...mine], Stop: [...mine, ...stop()], PreToolUse: mine } });
  assert.notEqual(file, write(undefined, env), "another own file is another file");
  // Read from the folder the launch runs in, as Claude reads it; a profile's permissions still go on top.
  const relative = path.relative(process.cwd(), own);
  assert.deepEqual(JSON.parse(readFileSync(writeClaudeLaunchSettings("read-only", { HIVEMIND_HOME: home }, () => undefined, HOOK, relative), "utf8")),
    { statusLine: { type: "command", command: "mine" }, model: "opus", permissions: claudePermissions("read-only"),
      hooks: { Stop: [...mine, ...stop()], StopFailure: mine, PreToolUse: mine } });
  // One that cannot be read fails, so Claude does not start without it, and nothing is written.
  const before = readdirSync(path.join(home, "claude-settings")).sort();
  for (const [content, reason] of [["not json", /own settings\.json: /], ["[1]", /is not a JSON object/], [null, /ENOENT/]] as const) {
    if (content === null) rmSync(own); else writeFileSync(own, content);
    assert.throws(() => writeClaudeLaunchSettings(undefined, env, () => undefined, HOOK, own),
      (error: Error) => error.message.startsWith("hivemind: the --settings file of the launch's CLI flags cannot be used (") &&
        reason.test(error.message));
  }
  assert.deepEqual(readdirSync(path.join(home, "claude-settings")).sort(), before);
  // The CLI's words: a profile, `--merge <file>`, both or neither.
  assert.deepEqual(claudeSettingsArgs([]), { profile: undefined, merge: undefined });
  assert.deepEqual(claudeSettingsArgs(["full"]), { profile: "full", merge: undefined });
  assert.deepEqual(claudeSettingsArgs(["--merge", "own.json"]), { profile: undefined, merge: "own.json" });
  assert.deepEqual(claudeSettingsArgs(["development", "--merge", "own.json"]), { profile: "development", merge: "own.json" });
  for (const args of [["--merge"], ["--merge", ""], ["full", "development"], ["full", "--merge", "a", "b"]])
    assert.throws(() => claudeSettingsArgs(args), /^Error: Usage: hivemind claude-settings /, JSON.stringify(args));
});

test("only a profile or none is accepted, and a folder that cannot be written fails instead of naming a file", t => {
  const home = temp(t);
  for (const profile of ["", "unmanaged", "Full", "../full"])
    assert.throws(() => write(profile, { HIVEMIND_HOME: home }),
      /^Error: Usage: hivemind claude-settings \[read-only\|development\|full\] \[--merge <settings file>\]$/);
  assert.deepEqual(readdirSync(home), [], "nothing is written for a refused profile");
  writeFileSync(path.join(home, "claude-settings"), "a file where the folder goes");
  assert.throws(() => write("full", { HIVEMIND_HOME: home }));
  assert.throws(() => write(undefined, { HIVEMIND_HOME: home }));
});

test("the CLI prints the file's path and nothing else, its hook runs this CLI, and it fails for anything but a profile", async t => {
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
    { permissions: { defaultMode: "bypassPermissions" }, hooks: { Stop: stop(claudeStopHookCommand()) } });
  // The hook is this CLI as it runs now: here the checkout's source through tsx, by absolute paths.
  assert.match(claudeStopHookCommand(), /^'[^']*node[^']*' '--import' 'file:[^']*tsx[^']*' '[^']*\/src\/cli\.ts' 'claude-stop-hook'$/);
  await runCli(["claude-settings"]);
  assert.deepEqual(JSON.parse(readFileSync(printed[1]!, "utf8")), { hooks: { Stop: stop(claudeStopHookCommand()) } });
  const own = path.join(home, "own.json");
  writeFileSync(own, JSON.stringify({ model: "opus" }));
  await runCli(["claude-settings", "--merge", own]);
  assert.deepEqual(JSON.parse(readFileSync(printed[2]!, "utf8")), { model: "opus", hooks: { Stop: stop(claudeStopHookCommand()) } });
  await assert.rejects(runCli(["claude-settings", "everything"]), /Usage: hivemind claude-settings/);
  await assert.rejects(runCli(["claude-settings", "full", "--merge"]), /Usage: hivemind claude-settings/);
  assert.equal(printed.length, 3);
});
