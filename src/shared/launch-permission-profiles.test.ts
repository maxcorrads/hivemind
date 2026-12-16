import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promptHookCommand, withPromptHook } from "../client/claude-settings.ts";
import { childEnv } from "../test-support/child-process.ts";
import { remoteHivemindCli, REMOTE_SUPPORT_FOLDER } from "./hosts.ts";
import { buildLaunchBlock, buildLaunchCommand, buildLaunchPrompt, codexNotifyOverride, shSingleQuote, type LaunchInput } from "./launch-prompt.ts";
import { cliLaunchArgs } from "./package-root.ts";
import { claudePermissions, CURSOR_HIVEMIND_TOOLS, hivemindToolsApproved, PERMISSION_PROFILES, permissionProfileFlags } from "./permission-profiles.ts";

// CLI permission profiles at launch (#426): what a worker template's profile adds to each CLI's command. The shells
// run the commands with a function standing in for the CLI, so no model is ever started.

const worker = { software: "codex", workspacePath: "/tmp/hive-work", cdWorktree: false, projectSlug: "alpha", hiveName: "Alpha",
  passProject: true, role: "worker" as const, seniority: "senior" as const, adoptUntrusted: true } satisfies LaunchInput;
const CONVERSATION = "0199a213-81c0-7800-8aa1-bbab2a035a53";
const CODEX_MCP = "-c mcp_servers.hivemind.default_tools_approval_mode=approve";
const SHELLS = process.platform === "darwin" ? [["zsh", "-f"], ["/bin/bash", "-f"]] : [["/bin/bash", "-f"]];

function temp(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-profile-launch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A shell function named `name` that prints its arguments as JSON instead of running the CLI. */
const capture = (name: string) =>
  `function ${name}() { ${shSingleQuote(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"; }\n`;

test("Codex gets its sandbox and approval policy for each profile, before the model and the conversation", () => {
  for (const [profile, sandbox] of [["read-only", "-s read-only"], ["development", "-s workspace-write -c sandbox_workspace_write.network_access=true " +
    `-c 'sandbox_workspace_write.writable_roots=[".git"]'`], ["full", "-s danger-full-access"]] as const) {
    // Its MCP process learns the profile too (docs/worker-templates.md#launch-agent).
    const tools = `${CODEX_MCP} -c mcp_servers.hivemind.env.HIVEMIND_PERMISSION_PROFILE=${profile}`;
    assert.equal(permissionProfileFlags("codex", profile), `${sandbox} -a never ${tools}`);
    for (const software of ["codex", "codex2", "bin/codex-work"]) {
      const block = buildLaunchBlock({ ...worker, software, model: "gpt-6", effort: "high", permissionProfile: profile, conversation: CONVERSATION });
      assert.ok(block.startsWith(`HIVEMIND_ROLE='worker' ${software} ${sandbox} -a never ${tools} -m gpt-6 -c model_reasoning_effort=high ` +
        `${codexNotifyOverride()} resume ${CONVERSATION} '`), block.slice(0, 200));
    }
  }
  // The flags reach Codex as separate words, and the prompt stays one.
  const input = { ...worker, permissionProfile: "development" as const, extraFlags: "--search" };
  for (const [shell, ...args] of SHELLS) {
    const result = spawnSync(shell!, args, { input: capture("codex") + buildLaunchBlock(input), encoding: "utf8", env: childEnv() });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ["-s", "workspace-write", "-c", "sandbox_workspace_write.network_access=true",
      "-c", 'sandbox_workspace_write.writable_roots=[".git"]', "-a", "never", "-c",
      "mcp_servers.hivemind.default_tools_approval_mode=approve", "-c", "mcp_servers.hivemind.env.HIVEMIND_PERMISSION_PROFILE=development",
      "-c", codexNotifyOverride().slice("-c '".length, -1), "--search", buildLaunchPrompt(input)]);
  }
});

test("Cursor gets --sandbox for Development and --force for Full; Read-only and an unknown CLI get nothing", () => {
  const start = (input: LaunchInput) => buildLaunchBlock(input).split(" '")[0];
  assert.equal(start({ ...worker, software: "agent", permissionProfile: "development" }), "HIVEMIND_ROLE='worker' agent --sandbox enabled");
  assert.equal(start({ ...worker, software: "cursor-agent", permissionProfile: "full", model: "gpt-6" }), "HIVEMIND_ROLE='worker' cursor-agent --force --model gpt-6");
  assert.equal(start({ ...worker, software: "agent", permissionProfile: "read-only" }), "HIVEMIND_ROLE='worker' agent");
  for (const permissionProfile of PERMISSION_PROFILES)
    assert.equal(buildLaunchBlock({ ...worker, software: "gemini", permissionProfile }), buildLaunchBlock({ ...worker, software: "gemini" }));
});

test("an unmanaged, missing or unknown profile leaves every command exactly as it was before profiles", () => {
  for (const software of ["codex", "claude", "claude-work", "agent", "gemini"]) {
    const before = buildLaunchBlock({ ...worker, software, extraFlags: "--verbose" });
    for (const permissionProfile of ["unmanaged", null, undefined, "everything" as never] as const)
      assert.equal(buildLaunchBlock({ ...worker, software, extraFlags: "--verbose", permissionProfile }), before);
  }
  // Unmanaged still gets Hivemind's settings file (its Stop hook, #463), without permissions: `claude-settings` takes no profile.
  assert.ok(buildLaunchBlock({ ...worker, software: "claude", permissionProfile: "unmanaged" })
    .startsWith(`hivemind_claude_settings="$(hivemind claude-settings)" && HIVEMIND_ROLE='worker' claude --settings "$hivemind_claude_settings" '`));
  // An unmanaged template may set permissions with its own flags; a managed one may not.
  const flags = "--dangerously-bypass-approvals-and-sandbox";
  assert.ok(buildLaunchBlock({ ...worker, extraFlags: flags, permissionProfile: "unmanaged" })
    .includes(`codex ${codexNotifyOverride()} --dangerously-bypass-approvals-and-sandbox '`));
  assert.throws(() => buildLaunchCommand({ ...worker, extraFlags: flags, permissionProfile: "full" }),
    /CLI flags set permissions themselves \(--dangerously-bypass-approvals-and-sandbox\): remove it, or choose the Unmanaged permission profile/);
  assert.throws(() => buildLaunchCommand({ ...worker, software: "claude", extraFlags: "--permission-mode plan", permissionProfile: "read-only" }),
    /\(--permission-mode\)/);
});

test("a worker's prompt names a profile its CLI gets, and a Read-only worker is not told to create a worktree", () => {
  const claimed = { ...worker, claim: `hmc_${"0".repeat(48)}`, claimName: "Forge" };
  const readOnly = buildLaunchPrompt({ ...claimed, permissionProfile: "read-only" });
  assert.match(readOnly, /Your permission profile is Read-only: when your task arrives, work in the existing checkout and change no files\./);
  assert.doesNotMatch(readOnly, /git worktree/);
  assert.match(buildLaunchPrompt({ ...claimed, permissionProfile: "development" }),
    /Your permission profile is Development\. When your task arrives, first create your own git worktree and branch for it\./);
  // A relaunch resumes the worker: it learns its new profile.
  assert.match(buildLaunchPrompt({ ...worker, resume: true, resumeName: "Forge", permissionProfile: "full" }), /Your permission profile is Full\./);
  // Nothing is said of a profile the CLI does not get, nor for Unmanaged or a brain: those prompts are as before profiles.
  const before = buildLaunchPrompt(claimed);
  assert.equal(buildLaunchPrompt({ ...claimed, software: "agent", permissionProfile: "read-only" }), buildLaunchPrompt({ ...claimed, software: "agent" }));
  assert.equal(buildLaunchPrompt({ ...claimed, permissionProfile: "unmanaged" }), before);
  assert.match(before, /When your task arrives, first create your own git worktree and branch for it\./);
  assert.doesNotMatch(buildLaunchPrompt({ ...worker, role: "brain", seniority: undefined, permissionProfile: "read-only" }), /permission profile/);
});

test("a brain from Launch agent gets its profile from the same builder, and Development approves Hivemind's own tools", { timeout: 60_000 }, t => {
  // #468: Launch agent passes the profile to buildLaunchCommand like a template does, for a brain as for a worker.
  const brain = { ...worker, role: "brain" as const, seniority: null, focus: "coord" } satisfies LaunchInput;
  const mcp = { command: "/fixture/node", args: ["/fixture/cli.js", "mcp"], env: { HIVEMIND_URL: "http://127.0.0.1:7420", HIVEMIND_TOKEN: "" } };
  const development = permissionProfileFlags("codex", "development");
  // Codex: the approval mode names the server `hivemind`, which is the server the launch gives it on a remote host too.
  for (const codexMcpFlags of [false, true]) {
    const block = buildLaunchBlock({ ...brain, permissionProfile: "development", hivemindMcp: mcp, codexMcpFlags });
    assert.ok(block.startsWith(`HIVEMIND_ROLE='brain' codex ${development} `), block.slice(0, 300));
    assert.ok(development.includes(` ${CODEX_MCP} `), "Hivemind's own tools never wait for an approval");
    // Its MCP process learns the profile from the same table, beside the server's other variables on a remote host.
    assert.ok(development.endsWith(" -c mcp_servers.hivemind.env.HIVEMIND_PERMISSION_PROFILE=development"));
    if (codexMcpFlags) assert.match(block, / -c 'mcp_servers\.hivemind\.command="\/fixture\/node"' .* -c 'mcp_servers\.hivemind\.env\.HIVEMIND_URL=/);
  }
  // Claude: the settings file the launch's own command writes allows every tool of the server named `hivemind`.
  const home = path.join(temp(t), "clients");
  const hivemindCli = [`HIVEMIND_HOME=${shSingleQuote(home)}`, ...[process.execPath, ...cliLaunchArgs([], false)].map(shSingleQuote)].join(" ");
  const input = { ...brain, software: "claude", permissionProfile: "development" as const, hivemindCli, hivemindMcp: mcp };
  const [shell, ...args] = SHELLS[0]!;
  const result = spawnSync(shell!, args, { input: capture("claude") + buildLaunchBlock(input), encoding: "utf8",
    env: childEnv({ ...process.env, HIVEMIND_CLAUDE_SETTINGS: "" }) });
  assert.equal(result.status, 0, result.stderr);
  const argv = JSON.parse(result.stdout) as string[];
  assert.equal(argv[0], "--settings");
  const settings = JSON.parse(readFileSync(argv[1]!, "utf8")) as { permissions: { defaultMode: string; allow: string[] } };
  assert.equal(settings.permissions.defaultMode, "dontAsk");
  assert.ok(settings.permissions.allow.includes("mcp__hivemind"));
  const binding = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!) as { mcpServers: Record<string, { env: Record<string, string> }> };
  assert.deepEqual(Object.keys(binding.mcpServers), ["hivemind"]);
  // Its MCP process learns the profile from the launch's own binding, so fetch_file follows it (Read-only: out of the workspace).
  assert.deepEqual(binding.mcpServers.hivemind!.env, { ...mcp.env, HIVEMIND_ROLE: "brain", HIVEMIND_PERMISSION_PROFILE: "development" });
  assert.equal(argv.at(-1), buildLaunchPrompt(input));
  // A brain's prompt is the same with or without a profile.
  assert.equal(buildLaunchPrompt(input), buildLaunchPrompt({ ...input, permissionProfile: undefined }));
  // Unmanaged passes nothing, to the MCP process neither.
  const unmanaged = buildLaunchCommand({ ...input, permissionProfile: "unmanaged" }).command;
  assert.doesNotMatch(unmanaged, /HIVEMIND_PERMISSION_PROFILE/);

  // Cursor: its CLI takes no approval of Hivemind's tools from a launch, and Launch agent says so rather than promising it.
  for (const profile of ["development", "full"] as const) {
    assert.equal(hivemindToolsApproved("cursor", profile), false);
    const start = buildLaunchBlock({ ...brain, software: "agent", permissionProfile: profile, hivemindMcp: mcp }).split(" '")[0];
    assert.equal(start, `HIVEMIND_ROLE='brain' agent ${permissionProfileFlags("cursor", profile)}`, "nothing for Hivemind's tools");
  }
  assert.match(CURSOR_HIVEMIND_TOOLS, /^The profile does not approve Hivemind's own tools for Cursor: .* allow the hivemind server's tools in Cursor\.$/);
  for (const family of ["claude", "codex"] as const) {
    for (const profile of PERMISSION_PROFILES) assert.equal(hivemindToolsApproved(family, profile), true);
    assert.equal(hivemindToolsApproved(family, "unmanaged"), false, "Unmanaged passes nothing");
  }
});

test("Claude starts with the one settings file Hivemind's CLI wrote, tap or not, and does not start without it", t => {
  const dir = temp(t);
  // Stands in for Hivemind's CLI: records how it was called and prints the file it "wrote". Its path needs quoting.
  const cli = path.join(dir, "it's hive", "cli");
  mkdirSync(path.dirname(cli));
  writeFileSync(cli, `#!/bin/sh\nprintf '%s|%s|%s\\n' "$*" "$HIVEMIND_HOME" "\${HIVEMIND_CLAUDE_SETTINGS-unset}" > "$CALLED"\n` +
    `[ -n "$FAIL" ] && { echo "cannot write the settings" >&2; exit 3; }\nprintf '%s\\n' "$WRITTEN"\n`);
  chmodSync(cli, 0o755);
  const hivemindCli = `HIVEMIND_HOME=${shSingleQuote(path.join(dir, "home dir"))} ${shSingleQuote(cli)}`;
  const written = path.join(dir, "home dir", "claude-settings", "development-0123.json");
  const tap = "/Users/me/Library/Application Support/Hivemind/accounts/a1/settings.json";
  const mcp = { command: "/fixture/node", args: ["/fixture/cli.js", "mcp"], env: { HIVEMIND_URL: "http://127.0.0.1:7420", HIVEMIND_TOKEN: "" } };

  for (const software of ["claude", "claude-work"]) {
    const input = { ...worker, software, model: "opus", permissionProfile: "development" as const, hivemindCli, hivemindMcp: mcp,
      resume: true, resumeName: "Forge", conversation: CONVERSATION };
    const block = buildLaunchBlock(input);
    assert.ok(block.startsWith(`hivemind_claude_settings="$(${hivemindCli} claude-settings development)" && ` +
      `HIVEMIND_ROLE='worker' ${software} --settings "$hivemind_claude_settings" --model opus --resume ${CONVERSATION} --mcp-config `), block.slice(0, 300));
    assert.doesNotMatch(block, /HIVEMIND_CLAUDE_SETTINGS/, "the tap's own flag is replaced, so Claude never gets two settings files");
    for (const [shell, ...args] of SHELLS) {
      for (const tapFile of [tap, undefined]) {
        const called = path.join(dir, "called");
        const env = childEnv({ ...process.env, CALLED: called, WRITTEN: written, FAIL: "", HIVEMIND_CLAUDE_SETTINGS: tapFile });
        const result = spawnSync(shell!, args, { input: capture(software) + block, encoding: "utf8", env });
        assert.equal(result.status, 0, result.stderr);
        const argv = JSON.parse(result.stdout) as string[];
        assert.deepEqual(argv.slice(0, 6), ["--settings", written, "--model", "opus", "--resume", CONVERSATION], `${shell} ${software}`);
        assert.equal(argv.filter(word => word === "--settings").length, 1);
        assert.equal(argv.at(-1), buildLaunchPrompt(input));
        // The CLI runs with the profile, in the session's environment: it sees the tap's file when there is one.
        assert.equal(readFileSync(called, "utf8"), `claude-settings development|${path.join(dir, "home dir")}|${tapFile ?? "unset"}\n`);
      }
      // A settings file that could not be written starts no Claude: the session keeps the reason on screen.
      const failed = spawnSync(shell!, args, { input: capture(software) + block, encoding: "utf8",
        env: childEnv({ ...process.env, CALLED: path.join(dir, "called"), WRITTEN: written, FAIL: "1" }) });
      assert.notEqual(failed.status, 0);
      assert.equal(failed.stdout, "", "Claude was not started");
      assert.match(failed.stderr, /cannot write the settings/);
    }
  }
  // A preview with no launch context names the command itself.
  assert.ok(buildLaunchBlock({ ...worker, software: "claude", permissionProfile: "full" })
    .startsWith(`hivemind_claude_settings="$(hivemind claude-settings full)" && HIVEMIND_ROLE='worker' claude --settings "$hivemind_claude_settings" '`));
});

test("the launch's own command writes a private settings file with the profile, the tap and the prompt hook, which Claude then gets", { timeout: 60_000 }, t => {
  const dir = temp(t);
  const home = path.join(dir, "clients");
  const tap = path.join(dir, "tap settings.json");
  writeFileSync(tap, JSON.stringify({ statusLine: { type: "command", command: "/bin/sh tap status" } }));
  // As launchContext builds it for this Mac: this checkout's CLI, with its files in the clients folder.
  const hivemindCli = [`HIVEMIND_HOME=${shSingleQuote(home)}`, ...[process.execPath, ...cliLaunchArgs([], false)].map(shSingleQuote)].join(" ");
  for (const profile of PERMISSION_PROFILES) {
    const block = buildLaunchBlock({ ...worker, software: "claude", permissionProfile: profile, hivemindCli });
    const [shell, ...args] = SHELLS[0]!;
    const result = spawnSync(shell!, args, { input: capture("claude") + block, encoding: "utf8",
      env: childEnv({ ...process.env, HIVEMIND_CLAUDE_SETTINGS: tap }) });
    assert.equal(result.status, 0, result.stderr);
    const [flag, file] = JSON.parse(result.stdout) as string[];
    assert.equal(flag, "--settings");
    assert.equal(path.dirname(file!), path.join(home, "claude-settings"));
    assert.equal(statSync(file!).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file!)).mode & 0o777, 0o700);
    // Hivemind's Stop hook and its prompt hook, which run the same CLI (docs/agent-connection.md#claude-code-the-stop-hook,
    // docs/needs-you.md#waiting-at-its-terminal).
    const written = JSON.parse(readFileSync(file!, "utf8")) as { hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> } };
    assert.deepEqual(written, { statusLine: { type: "command", command: "/bin/sh tap status" }, permissions: claudePermissions(profile),
      hooks: { Stop: [{ hooks: [{ type: "command", command: written.hooks.Stop[0]!.hooks[0]!.command, timeout: 30 }] }],
        ...withPromptHook({}, promptHookCommand()).hooks as object } });
    assert.match(written.hooks.Stop[0]!.hooks[0]!.command, / 'claude-stop-hook'$/, "and Hivemind's Stop hook");
  }
});

test("on a remote host the same command finds the remote runtime's CLI under the host's home", t => {
  const home = path.join(temp(t), "host home");
  const runtime = path.join(home, REMOTE_SUPPORT_FOLDER, "remote", "1.2.3");
  mkdirSync(path.join(runtime, "server", "bin"), { recursive: true });
  // Stands in for the runtime's Node.js: prints what it was asked to run, and where it keeps its files.
  writeFileSync(path.join(runtime, "node"), `#!/bin/sh\nprintf '%s|%s' "$HIVEMIND_HOME" "$*"\n`);
  chmodSync(path.join(runtime, "node"), 0o755);
  const hivemindCli = remoteHivemindCli("1.2.3");
  assert.doesNotMatch(hivemindCli, /["\\]/, "Hivemind Server.app reads the command's words without a shell");
  assert.throws(() => remoteHivemindCli("../1.2.3"), /cannot name a remote runtime/);
  const block = buildLaunchBlock({ ...worker, software: "claude", permissionProfile: "read-only", hivemindCli });
  for (const [shell, ...args] of SHELLS) {
    const result = spawnSync(shell!, args, { input: capture("claude") + block, encoding: "utf8", env: childEnv({ ...process.env, HOME: home }) });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual((JSON.parse(result.stdout) as string[]).slice(0, 2), ["--settings",
      `${path.join(home, REMOTE_SUPPORT_FOLDER, "clients")}|${path.join(runtime, "server", "bin", "hivemind.mjs")} claude-settings read-only`], shell);
  }
});
