import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { childEnv } from "../test-support/child-process.ts";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseChoiceId, selectedChoiceId } from "./launch-models.ts";
import { launchEnvironmentNameProblem } from './launch-environment.ts';
import { workerTemplateSpecSchema } from './worker-templates.ts';
import { remoteHivemindMcp } from "./hosts.ts";
import {
  ADOPT_UNTRUSTED,
  buildLaunchBlock,
  buildModelFlags,
  buildLaunchCommand,
  buildLaunchPrompt,
  CLAUDE_SETTINGS_FLAG,
  CODEX_MCP_ENV_VARS,
  hivemindClaudeSettings,
  launchBlockText,
  codexMcpOverrides,
  codexSessionTitle,
  commandWordProblem,
  MCP_STARTUP_TIMEOUT_SEC,
  MCP_TOOL_TIMEOUT_SEC,
  projectLaunchTools,
  sanitizeExtraFlags,
  sanitizeModel,
  sanitizeSoftware,
  sanitizeWorkspacePath,
  resolveLaunchTune,
  shSingleQuote,
  softwareFamily,
} from "./launch-prompt.ts";

const base = {
  software: "codex",
  workspacePath: "/tmp/hive-work",
  cdWorktree: true,
  projectSlug: "alpha",
  hiveName: "Alpha",
  passProject: true,
  role: "brain" as const,
  focus: "coord",
  adoptUntrusted: true,
};

test("the guide points to launching from Hivemind.app and keeps only a resume one-liner", () => {
  const guide = readFileSync(new URL("../../docs/guide.md", import.meta.url), "utf8");
  const section = guide.split("## Connecting agents")[1]!.split("## Tasks and jobs")[0]!;
  assert.match(section, /Hivemind\.app starts the agent in its own tmux session/);
  assert.doesNotMatch(section, /\bCopy\b/);
  const prompts = [...section.matchAll(/```\n([\s\S]*?)\n```/g)].map(match => match[1]!);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /join with role=worker, resume=Forge\. Then call whoami with orders=true/);
  for (const doc of ["../../README.md", "../../docs/guide.md"])
    assert.doesNotMatch(readFileSync(new URL(doc, import.meta.url), "utf8"), /do not implement/i);
});

test("launch prompt adopts untrusted hive mail first", () => {
  const text = buildLaunchPrompt(base);
  assert.ok(text.startsWith(ADOPT_UNTRUSTED));
  assert.match(text, /join with role=brain, focus=coord, project=alpha/);
  assert.match(text, /You work only in hive Alpha/);
  assert.match(text, /read your standing orders \(a first join returns them; otherwise call whoami with orders=true\)/);
  assert.match(text, /output no text/);
  assert.equal(text.includes("Do not call wait in a loop"), false);
  assert.match(text, /Coordinate and delegate to workers, or do the work yourself when that serves the request better: you decide/);
  assert.doesNotMatch(text, /do not implement/i);
  assert.match(text, /call ack_delivery with that exact ID before acting/);
  assert.match(text, /inbox session was superseded, stop waiting/);
  assert.match(text, /On a protocol-upgrade error, stop; the MCP client must be restarted before rejoining/);
});

test("resume worker keeps identity and rereads its standing orders", () => {
  const text = buildLaunchPrompt({
    ...base,
    role: "worker",
    seniority: "senior",
    focus: "api",
    resume: true,
    resumeName: "Forge",
    adoptUntrusted: false,
  });
  assert.equal(text.includes(ADOPT_UNTRUSTED), false);
  assert.match(text, /already a Hivemind worker/);
  assert.match(text, /resume=Forge/);
  assert.match(text, /seniority=senior/);
  assert.match(text, /otherwise call whoami with orders=true/);
  assert.match(text, /You cannot see other projects/);
  assert.match(text, /Never mention @Human/);
  assert.match(text, /you may reply in a DM Human already opened/);
  assert.match(text, /never delegate/);
  assert.doesNotMatch(text, /SINGLE/);
});

test("without project flag, join from the worktree", () => {
  const text = buildLaunchPrompt({ ...base, passProject: false, adoptUntrusted: false });
  assert.match(text, /Join from the project worktree/);
  assert.match(text, /hive Alpha/);
  assert.equal(text.includes("project=alpha"), false);
});

test("hive name is omitted when left blank", () => {
  const text = buildLaunchPrompt({ ...base, hiveName: "", adoptUntrusted: false });
  assert.equal(text.includes("You work only in hive"), false);
});

test("Codex new join asks for /rename Hive - assigned name after join", () => {
  const text = buildLaunchPrompt({ ...base, adoptUntrusted: false });
  assert.match(text, /\/rename Alpha - that assigned name/);
  assert.equal(codexSessionTitle("Alpha", "Forge"), "Alpha - Forge");
});

test("Codex resume uses the exact /rename Hive - Name", () => {
  const text = buildLaunchPrompt({
    ...base,
    role: "worker",
    seniority: "senior",
    resume: true,
    resumeName: "Forge",
    adoptUntrusted: false,
  });
  assert.match(text, /\/rename Alpha - Forge/);
});

test("Claude and Cursor prompts do not mention /rename", () => {
  const claude = buildLaunchPrompt({ ...base, software: "claude-tw", adoptUntrusted: false });
  const cursor = buildLaunchPrompt({ ...base, software: "agent", adoptUntrusted: false });
  assert.equal(claude.includes("/rename"), false);
  assert.equal(cursor.includes("/rename"), false);
});

test("Codex rename falls back to the assigned name when the hive title is blank", () => {
  const resume = buildLaunchPrompt({
    ...base,
    hiveName: "",
    resume: true,
    resumeName: "Forge",
    adoptUntrusted: false,
  });
  assert.match(resume, /\/rename Forge/);
  const fresh = buildLaunchPrompt({ ...base, hiveName: "", adoptUntrusted: false });
  assert.match(fresh, /\/rename with that assigned name/);
});

test("one block cds then runs the alias with a literal prompt", () => {
  const block = buildLaunchBlock({ ...base, software: "codex-tw" });
  assert.equal(block, "cd -- '/tmp/hive-work' && HIVEMIND_ROLE='brain' codex-tw " +
    shSingleQuote(buildLaunchPrompt({ ...base, software: "codex-tw" })) + "\n");
  assert.ok(block.includes(ADOPT_UNTRUSTED));
});

test("cd toggle off skips the worktree", () => {
  const block = buildLaunchBlock({ ...base, cdWorktree: false, software: "claude" });
  assert.ok(block.startsWith(`HIVEMIND_ROLE='brain' claude ${CLAUDE_SETTINGS_FLAG} '`));
  assert.equal(block.includes("cd "), false);
});

test("Claude launch requests eager loading only for Hivemind without changing permissions", () => {
  const binding = {
    command: "/fixture/node",
    args: ["/fixture/it's hive/cli.ts", "mcp"],
    env: { HIVEMIND_URL: "http://127.0.0.1:7420", HIVEMIND_TOKEN: "", HIVEMIND_ROLE: "spoofed" },
  };
  const original = structuredClone(binding);
  for (const software of ["claude", "claude-company"]) {
    for (const role of ["brain", "worker"] as const) {
      for (const resume of [false, true]) {
        const input = { ...base, software, role, seniority: "senior" as const,
          resume, resumeName: "Fixture", cdWorktree: false, hivemindMcp: binding };
        const block = buildLaunchBlock(input);
        // Capture argv using a shell function, never launch the real model.
        const capture = `function ${software}() { ${shSingleQuote(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"; }\n`;
        const shell = process.platform === "darwin" ? "zsh" : "/bin/bash";
        // As outside a session the broker started with a Claude account, which would add --settings.
        const env = childEnv({ ...process.env, HIVEMIND_CLAUDE_SETTINGS: undefined });
        const result = spawnSync(shell, ["-f"], { input: capture + block, encoding: "utf8", env });
        assert.equal(result.status, 0, result.stderr);
        const argv = JSON.parse(result.stdout) as string[];
        assert.deepEqual(argv.slice(0, 3), ["--mcp-config", JSON.stringify({
          mcpServers: { hivemind: { ...binding, env: { ...binding.env, HIVEMIND_ROLE: role }, alwaysLoad: true } },
        }), "--"]);
        assert.equal(argv[3], buildLaunchPrompt(input));
        assert.equal(argv.length, 4);
        assert.doesNotMatch(block, /--strict-mcp-config|--permission-mode|skip-permissions|MCP_CONNECTION_NONBLOCKING/);
      }
    }
  }
  assert.deepEqual(binding, original);
  for (const software of ["codex", "agent", "gemini"]) {
    assert.doesNotMatch(buildLaunchBlock({ ...base, software, hivemindMcp: binding }), /alwaysLoad|--mcp-config/);
  }
});

test("a Codex launch on a host passes the Hivemind MCP as -c overrides before resume, in zsh and bash", () => {
  const mcp = remoteHivemindMcp("1.2.3");
  const conversation = "01a134f5-af77-7400-8dbf-bff4550d64dd";
  const expected = [
    `mcp_servers.hivemind.command="/bin/sh"`,
    `mcp_servers.hivemind.args=[${mcp.args.map(arg => JSON.stringify(arg)).join(", ")}]`,
    `mcp_servers.hivemind.env.HIVEMIND_URL="http://127.0.0.1:7422"`,
    `mcp_servers.hivemind.env.HIVEMIND_TOKEN=""`,
    `mcp_servers.hivemind.env_vars=["HIVEMIND_TMUX_SESSION", "HIVEMIND_ROLE"]`,
    `mcp_servers.hivemind.startup_timeout_sec=${MCP_STARTUP_TIMEOUT_SEC}`,
    `mcp_servers.hivemind.tool_timeout_sec=${MCP_TOOL_TIMEOUT_SEC}`,
    `mcp_servers.hivemind.enabled=true`,
  ].flatMap(value => ["-c", value]);
  const shells = process.platform === "darwin" ? [["zsh", "-f"], ["/bin/bash", "-f"]] : [["/bin/bash", "-f"]];
  for (const software of ["codex", "codex-work"]) {
    for (const role of ["brain", "worker"] as const) {
      const input = { ...base, software, role, seniority: "senior" as const, effort: "xhigh", cdWorktree: false, conversation, hivemindMcp: mcp, codexMcpFlags: true };
      const block = buildLaunchBlock(input);
      // Capture argv using a shell function, never launch the real model.
      const capture = `function ${software}() { ${shSingleQuote(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"; }\n`;
      for (const [shell, ...args] of shells) {
        const result = spawnSync(shell!, args, { input: capture + block, encoding: "utf8", env: childEnv(process.env) });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout),
          ["-c", "model_reasoning_effort=xhigh", ...expected, "resume", conversation, buildLaunchPrompt(input)], `${software} ${shell}`);
      }
    }
  }
  // The launch's folder becomes the server's cwd, so one left in the home does not win; the overrides come before
  // extra flags, which may end the options with `--`.
  const inFolder = { ...base, software: "codex", extraFlags: "--search --", hivemindMcp: mcp, codexMcpFlags: true };
  const command = buildLaunchCommand(inFolder).command;
  assert.ok(command.includes(` -c 'mcp_servers.hivemind.cwd="/tmp/hive-work"' --search -- `), command);
  assert.equal(buildLaunchCommand(inFolder).cwd, "/tmp/hive-work");
  // An account's own command runs with Codex's overrides: Software decides the flags (docs/accounts.md#command). A
  // permission profile's flags come first and keep their own key; the overrides still precede the subcommand.
  const account = { driver: "codex", command: "/opt/tools/codex-work" };
  const wrapped = buildLaunchCommand({ ...inFolder, extraFlags: "", conversation, account, role: "worker",
    seniority: "senior", permissionProfile: "development" }).command;
  assert.ok(wrapped.startsWith("HIVEMIND_ROLE='worker' /opt/tools/codex-work -s workspace-write "), wrapped);
  assert.ok(wrapped.includes(` -c mcp_servers.hivemind.default_tools_approval_mode=approve -c 'mcp_servers.hivemind.command="/bin/sh"' `), wrapped);
  assert.ok(wrapped.includes(` -c 'mcp_servers.hivemind.cwd="/tmp/hive-work"' resume ${conversation} `), wrapped);
  // This Mac's launches keep the home's config.toml; no other CLI gets Codex's overrides.
  assert.doesNotMatch(buildLaunchBlock({ ...base, hivemindMcp: mcp }), /mcp_servers/);
  assert.doesNotMatch(buildLaunchBlock({ ...base, hivemindMcp: mcp, account }), /mcp_servers/);
  assert.doesNotMatch(buildLaunchBlock({ ...base, codexMcpFlags: true }), /mcp_servers/);
  for (const software of ["claude", "agent", "gemini"]) {
    assert.doesNotMatch(buildLaunchBlock({ ...base, software, hivemindMcp: mcp, codexMcpFlags: true }), /mcp_servers\.hivemind/);
  }
});

test("codexMcpOverrides writes TOML strings and refuses a variable name TOML cannot carry bare", () => {
  const flags = codexMcpOverrides({ command: "/x/it's\x7f", args: ["a\"b\\c"], env: { HIVEMIND_URL: "http://h" } });
  assert.ok(flags.includes(`-c 'mcp_servers.hivemind.command="/x/it'\\''s\\u007F"'`), flags);
  assert.ok(flags.includes(`-c 'mcp_servers.hivemind.args=["a\\"b\\\\c"]'`), flags);
  assert.ok(flags.includes(`mcp_servers.hivemind.env_vars=[${CODEX_MCP_ENV_VARS.map(name => `"${name}"`).join(", ")}]`));
  assert.throws(() => codexMcpOverrides({ command: "c", args: [], env: { "A.B": "x" } }), /cannot be passed to Codex/);
});

test("projectLaunchTools carries a host's Codex overrides, and nothing for this Mac", () => {
  const project = { id: "p1", slug: "alpha" };
  const context = { project, hivemindMcp: remoteHivemindMcp("1.2.3") };
  assert.equal(projectLaunchTools({ ...context, codexMcpFlags: true }, project).codexMcpFlags, true);
  assert.equal("codexMcpFlags" in projectLaunchTools(context, project), false);
});

test("exactly claude passes --settings only when the broker sets HIVEMIND_CLAUDE_SETTINGS, in zsh and bash", () => {
  const settings = "/Users/me/Library/Application Support/Hivemind/accounts/a1/settings.json";
  const input = { ...base, software: "claude", model: "opus", cdWorktree: false };
  const block = buildLaunchBlock(input);
  assert.ok(block.startsWith(`HIVEMIND_ROLE='brain' claude ${CLAUDE_SETTINGS_FLAG} --model opus '`));
  // Capture argv using a shell function, never launch the real model.
  const capture = `function claude() { ${shSingleQuote(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"; }\n`;
  const shells = process.platform === "darwin" ? [["zsh", "-f"], ["zsh", "-f", "-o", "shwordsplit"], ["/bin/bash", "-f"]] : [["/bin/bash", "-f"]];
  for (const [value, flag] of [[settings, ["--settings", settings]], ["", []], [undefined, []]] as const) {
    for (const [shell, ...args] of shells) {
      const env = childEnv({ ...process.env, HIVEMIND_CLAUDE_SETTINGS: value });
      const result = spawnSync(shell, args, { input: capture + block, encoding: "utf8", env });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [...flag, "--model", "opus", buildLaunchPrompt(input)], `${shell} ${args.join(" ")}`);
    }
  }
  for (const software of ["claude-tw", "bin/claude", "codex", "gemini", "agent"]) {
    assert.doesNotMatch(buildLaunchBlock({ ...base, software }), /HIVEMIND_CLAUDE_SETTINGS/);
  }
});

test("every Claude launch with Hivemind's MCP gets Hivemind's settings file, and still starts when it cannot be written", () => {
  const binding = { command: "/fixture/node", args: ["/fixture/cli.ts", "mcp"], env: { HIVEMIND_URL: "http://127.0.0.1:7420", HIVEMIND_TOKEN: "" } };
  const input = { ...base, software: "claude", model: "opus", cdWorktree: false, hivemindMcp: binding, hivemindCli: "fake_hivemind" };
  const block = buildLaunchBlock(input);
  assert.ok(block.startsWith(`hivemind_claude_settings="$(fake_hivemind claude-settings || printf '%s' "\${HIVEMIND_CLAUDE_SETTINGS-}")" && ` +
    "HIVEMIND_ROLE='brain' claude ${hivemind_claude_settings:+--settings} ${hivemind_claude_settings:+\"$hivemind_claude_settings\"} --model opus "),
    block.slice(0, 300));
  // An alias as Software gets the file too (the tap stays exactly claude's: the broker sets it for an account only).
  assert.match(buildLaunchBlock({ ...input, software: "claude-work" }), /claude-settings \|\| printf .* claude-work \$\{hivemind_claude_settings:\+--settings\}/);
  // The preview's variables are the CLI's: after the settings step, right before it, with a profile or without.
  assert.match(launchBlockText(buildLaunchCommand(input), { A: "1" }), /claude-settings \|\| printf .*\)" && A='1' HIVEMIND_ROLE='brain' claude /);
  assert.match(launchBlockText(buildLaunchCommand({ ...input, permissionProfile: "full" }), { A: "1" }),
    /claude-settings full\)" && A='1' HIVEMIND_ROLE='brain' claude --settings /);
  // Without Hivemind's MCP (a preview) the command is as before; Codex and others never run claude-settings.
  assert.ok(buildLaunchBlock({ ...input, hivemindMcp: undefined }).startsWith(`HIVEMIND_ROLE='brain' claude ${CLAUDE_SETTINGS_FLAG} --model opus`));
  for (const software of ["codex", "agent", "gemini"]) assert.doesNotMatch(buildLaunchBlock({ ...input, software }), /claude-settings/);

  // What Claude gets, in zsh and bash: the file the CLI printed; when the CLI fails, the tap's file or nothing.
  const written = "/Users/me/.hivemind/clients/claude-settings/hivemind-0123456789abcdef.json";
  const tap = "/Users/me/Library/Application Support/Hivemind/accounts/a1/settings.json";
  const capture = `function claude() { ${shSingleQuote(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"; }\n`;
  const shells = process.platform === "darwin" ? [["zsh", "-f"], ["/bin/bash", "-f"]] : [["/bin/bash", "-f"]];
  for (const [cli, tapValue, flag] of [
    [`function fake_hivemind() { printf '%s\\n' '${written}'; }`, tap, ["--settings", written]],
    ["function fake_hivemind() { echo 'cannot write it' >&2; return 1; }", tap, ["--settings", tap]],
    ["function fake_hivemind() { return 1; }", undefined, []],
  ] as const) {
    for (const [shell, ...args] of shells) {
      const env = childEnv({ ...process.env, HIVEMIND_CLAUDE_SETTINGS: tapValue });
      const result = spawnSync(shell, args, { input: `${cli}\n${capture}${block}`, encoding: "utf8", env });
      assert.equal(result.status, 0, result.stderr);
      const argv = JSON.parse(result.stdout) as string[];
      assert.deepEqual(argv.slice(0, flag.length + 2), [...flag, "--model", "opus"], `${shell} ${cli}`);
    }
  }
});

test("a launch that passes its own --settings keeps it as its only settings argument", () => {
  const binding = { command: "/fixture/node", args: ["/fixture/cli.ts", "mcp"], env: { HIVEMIND_URL: "http://127.0.0.1:7420", HIVEMIND_TOKEN: "" } };
  const input = { ...base, software: "claude", model: "opus", cdWorktree: false, hivemindMcp: binding, hivemindCli: "fake_hivemind",
    permissionProfile: "unmanaged" as const };
  const capture = `function claude() { ${shSingleQuote(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"; }\n`;
  const tap = "/Users/me/Library/Application Support/Hivemind/accounts/a1/settings.json";
  for (const own of ["--settings /Users/me/team-settings.json", "--settings=/Users/me/team-settings.json"]) {
    const block = buildLaunchBlock({ ...input, extraFlags: own });
    assert.doesNotMatch(block, /claude-settings|hivemind_claude_settings|HIVEMIND_CLAUDE_SETTINGS/, own);
    // Run with the tap set too: Claude still gets one settings argument, the template's.
    const result = spawnSync("/bin/bash", ["-f"], { input: `${capture}${block}`, encoding: "utf8",
      env: childEnv({ ...process.env, HIVEMIND_CLAUDE_SETTINGS: tap }) });
    assert.equal(result.status, 0, result.stderr);
    const argv = JSON.parse(result.stdout) as string[];
    assert.equal(argv.filter(arg => arg === "--settings" || arg.startsWith("--settings=")).length, 1, own);
    assert.ok(!argv.includes(tap), own);
  }
  // Without the template's own, and with a --settings only past `--`, Hivemind's file comes as before.
  assert.match(buildLaunchBlock(input), /fake_hivemind claude-settings/);
  assert.match(buildLaunchBlock({ ...input, extraFlags: "-- --settings x" }), /fake_hivemind claude-settings/);
});

test("an account's command runs in place of Software, which still decides the flags and the prompt", () => {
  const binding = { command: "/fixture/node", args: ["/fixture/cli.ts", "mcp"], env: { HIVEMIND_URL: "http://127.0.0.1:7420", HIVEMIND_TOKEN: "" } };
  const claude = { ...base, software: "claude", model: "opus", effort: "high", cdWorktree: false, hivemindMcp: binding,
    conversation: "e84afbd9-e1ab-41b2-a0a9-cae661925a44" };
  const plain = buildLaunchCommand(claude).command;
  const work = buildLaunchCommand({ ...claude, account: { driver: "claude", command: "claude-work" } }).command;
  // Only the word that runs changes: Hivemind's settings file, the model flags, the resume and the MCP binding are Claude's.
  const hivemind = hivemindClaudeSettings(undefined, null);
  assert.ok(plain.startsWith(`${hivemind.prepare} && HIVEMIND_ROLE='brain' claude ${hivemind.flag} --model opus --effort high --resume e84afbd9-`));
  assert.equal(work, plain.replace("HIVEMIND_ROLE='brain' claude ", "HIVEMIND_ROLE='brain' claude-work "));
  assert.match(work, / --mcp-config '\{"mcpServers":\{"hivemind":/);

  const codex = { ...base, software: "codex", model: "gpt-6-astra", effort: "xhigh", cdWorktree: false,
    conversation: "01a13757-5872-7e90-8bde-22d6bdb43926" };
  const wrapped = buildLaunchCommand({ ...codex, account: { driver: "codex", command: "/opt/tools/codex-work" } }).command;
  assert.ok(wrapped.startsWith("HIVEMIND_ROLE='brain' /opt/tools/codex-work -m gpt-6-astra -c model_reasoning_effort=xhigh resume 01a13757-"));
  assert.equal(wrapped, buildLaunchCommand(codex).command.replace("HIVEMIND_ROLE='brain' codex ", "HIVEMIND_ROLE='brain' /opt/tools/codex-work "));
  // An empty Software is codex, and takes a Codex account like the word itself.
  assert.ok(buildLaunchCommand({ ...codex, software: " ", account: { driver: "codex", command: "codex2" } }).command.startsWith("HIVEMIND_ROLE='brain' codex2 -m "));

  // The wrapper really gets Claude's arguments, in zsh and bash; nothing launches a model.
  const capture = `function claude-work() { ${shSingleQuote(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"; }\n`;
  const input = { ...base, software: "claude", model: "opus", cdWorktree: false, account: { driver: "claude", command: "claude-work" } };
  const settings = "/Users/me/Library/Application Support/Hivemind/accounts/a1/settings.json";
  for (const shell of process.platform === "darwin" ? ["zsh", "/bin/bash"] : ["/bin/bash"]) {
    const env = childEnv({ ...process.env, HIVEMIND_CLAUDE_SETTINGS: settings });
    const result = spawnSync(shell, shell === "zsh" ? ["-f"] : [], { input: capture + buildLaunchBlock(input), encoding: "utf8", env });
    assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), ["--settings", settings, "--model", "opus", buildLaunchPrompt(input)], shell);
  }
});

test("an account without a command of its own leaves the launch as it was", () => {
  for (const software of ["codex", "claude"]) {
    const input = { ...base, software, model: "m" };
    const plain = buildLaunchCommand(input);
    for (const command of [undefined, null, "", software]) {
      assert.deepEqual(buildLaunchCommand({ ...input, account: { driver: software, command } }), plain, `${software} ${String(command)}`);
    }
    assert.deepEqual(buildLaunchCommand({ ...input, account: null }), plain);
  }
});

test("an account runs only its own driver's Software, and only a command that is one plain word", () => {
  const claude = { ...base, software: "claude" };
  // Accounts apply only when Software is exactly codex or claude: an alias or another driver takes none.
  assert.throws(() => buildLaunchCommand({ ...claude, account: { driver: "codex", command: "codex-work" } }),
    /A codex account runs only when Software is exactly codex/);
  assert.throws(() => buildLaunchCommand({ ...claude, software: "claude-work", account: { driver: "claude" } }),
    /A claude account runs only when Software is exactly claude/);
  assert.throws(() => buildLaunchCommand({ ...base, software: "gemini", account: { driver: "claude", command: "claude-work" } }), /A claude account runs only/);
  // The command goes into shell text, so the builder checks it itself whatever the catalog stored.
  for (const command of ["claude work", "claude;rm -rf ~", "$(id)", "`id`", "claude'", "-rf", "~/bin/claude", "../claude", "claude\nrm", " claude",
    "claude|sh", "A=1", "opencode"]) {
    assert.throws(() => buildLaunchCommand({ ...claude, account: { driver: "claude", command } }),
      /The account's command must be one command \(letters, digits, \. _ \+ - \/\)/, JSON.stringify(command));
  }
  assert.equal(commandWordProblem("bin/claude"), null);
  assert.equal(commandWordProblem("/usr/local/bin/claude"), "shape", "Software takes no absolute path");
  assert.equal(commandWordProblem("/usr/local/bin/claude", true), null, "an account's command may");
  // An account's command is a name or an absolute path: a relative one would name another program in each folder the
  // command runs from (the project's worktree for a launch, the home folder for the usage probe).
  assert.equal(commandWordProblem("claude-work", true), null);
  for (const command of ["tools/claude-work", "bin/claude", "a/b/c", "tools/opencode"]) {
    assert.equal(commandWordProblem(command, true), "relative", command);
    assert.throws(() => buildLaunchCommand({ ...claude, account: { driver: "claude", command } }),
      /The account's command must be a name or an absolute path, not a relative path/, command);
  }
  assert.equal(commandWordProblem("//claude", true), "shape");
  assert.equal(commandWordProblem("/", true), "shape");
  assert.equal(commandWordProblem("/opt/tools/opencode", true), "opencode");
  assert.throws(() => sanitizeSoftware("/usr/local/bin/codex"), /one command/);
});

test("generated commands carry their known role for new, resume and claimed workers without running a host", () => {
  const shell = process.platform === 'darwin' ? 'zsh' : '/bin/bash';
  for (const input of [
    { ...base, role: 'brain' as const },
    { ...base, role: 'worker' as const, resume: true, resumeName: 'Forge' },
    { ...base, role: 'worker' as const, claim: `hmc_${'a'.repeat(48)}`, claimName: 'Forge' },
  ]) {
    for (const software of ['codex', 'claude', 'gemini']) {
      const block = buildLaunchBlock({ ...input, software, cdWorktree: false });
      const capture = `function ${software}() { ${shSingleQuote(process.execPath)} -e 'console.log(JSON.stringify({role:process.env.HIVEMIND_ROLE,argv:process.argv.slice(1)}))' -- "$@"; }\n`;
      const result = spawnSync(shell, ['-f'], { input: capture + block, encoding: 'utf8', env: childEnv() });
      assert.equal(result.status, 0, result.stderr);
      const output = JSON.parse(result.stdout) as { role: string; argv: string[] };
      assert.equal(output.role, input.role);
      assert.ok(output.argv.at(-1)?.includes(`role=${input.role}`));
    }
  }
  assert.ok(launchEnvironmentNameProblem('HIVEMIND_ROLE'), 'templates and UI environment cannot override the role');
  assert.equal(workerTemplateSpecSchema.safeParse({ label: 'Worker', description: 'Tasks', software: 'codex', model: '',
    effort: '', extraFlags: '', environment: { HIVEMIND_ROLE: 'brain' }, secretNames: [], seniority: 'mid',
    focus: 'api', maxConcurrent: 1, enabled: true }).success, false);
  assert.throws(() => buildLaunchBlock({ ...base, role: 'human' as never }), /Launch role must be brain or worker/);
});

test("launch prompt requires a real join result, waits for a slow MCP start and stops if tools stay unavailable", () => {
  for (const resume of [false, true]) {
    const prompt = buildLaunchPrompt({ ...base, resume, resumeName: "Fixture" });
    assert.match(prompt, /Use a real tool call; never simulate a tool result or invent an agent name/);
    assert.match(prompt, /use the host's available tool discovery to load Hivemind's tools first/);
    assert.match(prompt, /pause about 15 seconds and check again, for up to about 2 minutes/);
    assert.match(prompt, /If join is still unavailable after that, or fails, report the startup failure and stop; never stop silently\./);
  }
  // Every family and both roles get the same instruction: any CLI can start its first turn before the MCP server is ready.
  for (const software of ["codex", "claude", "agent", "gemini"]) {
    for (const role of ["brain", "worker"] as const) {
      const prompt = buildLaunchPrompt({ ...base, software, role, seniority: "mid" });
      assert.match(prompt, /pause about 15 seconds and check again, for up to about 2 minutes/, `${software} ${role}`);
    }
  }
});

test("missing worktree skips cd even when the toggle is on", () => {
  const block = buildLaunchBlock({ ...base, workspacePath: null, software: "codex2" });
  assert.ok(block.startsWith("HIVEMIND_ROLE='brain' codex2 "));
  assert.equal(block.includes("cd "), false);
});

test("quotes worktrees that contain spaces or quotes", () => {
  assert.equal(shSingleQuote("/tmp/My Project"), "'/tmp/My Project'");
  assert.equal(shSingleQuote("/tmp/it's"), `'/tmp/it'\\''s'`);
  const block = buildLaunchBlock({ ...base, workspacePath: "/tmp/it's hive" });
  assert.ok(block.startsWith(`cd -- '/tmp/it'\\''s hive' &&`));
});

test("empty software becomes codex; flags stay optional", () => {
  assert.equal(sanitizeSoftware("  "), "codex");
  assert.equal(sanitizeSoftware("claude-tw"), "claude-tw");
  assert.throws(() => sanitizeSoftware("codex; rm"), /one command/);
  assert.equal(sanitizeExtraFlags(" --full-auto "), "--full-auto");
  assert.throws(() => sanitizeExtraFlags("--foo; bar"), /metacharacters/);
  const block = buildLaunchBlock({ ...base, extraFlags: "--full-auto" });
  assert.match(block, /codex --full-auto '/);
});

test("model and effort become software-aware flags", () => {
  const codex = buildLaunchBlock({
    ...base,
    software: "codex2",
    model: "gpt-5.4",
    effort: "high",
    cdWorktree: false,
  });
  assert.match(codex, /^HIVEMIND_ROLE='brain' codex2 -m gpt-5\.4 -c model_reasoning_effort=high /);
  const sol = buildLaunchBlock({ ...base, role: "worker", seniority: "senior", software: "codex2", model: "gpt-6.1-sol", effort: "high", cdWorktree: false });
  assert.ok(sol.startsWith("HIVEMIND_ROLE='worker' codex2 -m gpt-6.1-sol -c model_reasoning_effort=high "));
  const claude = buildLaunchBlock({
    ...base,
    software: "claude-tw",
    model: "claude-opus-4-6",
    effort: "max",
    cdWorktree: false,
  });
  assert.match(claude, /^HIVEMIND_ROLE='brain' claude-tw --model claude-opus-4-6 --effort max /);
  for (const model of ["claude-sonnet-5-5", "claude-opus-5-5"]) {
    const worker = buildLaunchBlock({
      ...base,
      role: "worker",
      seniority: "senior",
      software: "claude-tw",
      model,
      effort: "high",
      cdWorktree: false,
    });
    assert.ok(worker.startsWith(`HIVEMIND_ROLE='worker' claude-tw --model ${model} --effort high `));
  }
});

test("workers without seniority cannot launch", () => {
  assert.throws(
    () => buildLaunchPrompt({ ...base, role: "worker", seniority: null, adoptUntrusted: false }),
    /seniority/,
  );
});

test("resume worker without seniority omits the join field", () => {
  const text = buildLaunchPrompt({
    ...base,
    role: "worker",
    seniority: null,
    focus: "api",
    resume: true,
    resumeName: "Forge",
    adoptUntrusted: false,
  });
  assert.match(text, /resume=Forge/);
  assert.equal(text.includes("seniority="), false);
});

test("a CLI Hivemind does not know takes --model, --effort and the prompt as its last argument", () => {
  const block = buildLaunchBlock({
    ...base,
    software: "gemini",
    model: "provider/model-1",
    effort: "xhigh",
    cdWorktree: false,
  });
  assert.match(block, /^HIVEMIND_ROLE='brain' gemini --model provider\/model-1 --effort xhigh '/);
  assert.equal(softwareFamily("gemini"), "other");
  assert.equal(sanitizeModel("provider/model-1"), "provider/model-1");
  assert.throws(() => sanitizeModel("../evil"), /one token/);
});

test("OpenCode is refused by name rather than started as an unknown CLI, and other aliases are untouched", () => {
  // Its own flags and `--prompt` are gone: the unknown-CLI form above would start it without the join prompt.
  for (const software of ["opencode", "OpenCode", "tools/opencode", "opencode-work"]) {
    assert.throws(() => sanitizeSoftware(software), /OpenCode is no longer supported: choose another Software/);
    assert.throws(() => buildLaunchBlock({ ...base, software }), /OpenCode is no longer supported/);
  }
  // A Claude or Codex alias never used OpenCode's flags, whatever else its name holds.
  for (const software of ["claude-opencode-router", "codex-opencode"]) assert.equal(sanitizeSoftware(software), software);
});

test("cursor family skips effort flags", () => {
  const block = buildLaunchBlock({
    ...base,
    software: "agent",
    model: "gpt-5.3-codex-high",
    effort: "high",
    cdWorktree: false,
  });
  assert.match(block, /^HIVEMIND_ROLE='brain' agent --model gpt-5\.3-codex-high /);
  assert.equal(block.includes("--effort"), false);
  assert.equal(block.includes("model_reasoning_effort"), false);
});

test("Grok 4.7 dropdown selection launches a senior frontend worker with the original prompt", () => {
  const input = {
    ...base,
    software: "agent",
    role: "worker" as const,
    seniority: "senior" as const,
    focus: "frontend",
  };
  for (const model of ["grok-4.7-xhigh", "grok-4.7-xhigh-fast"]) {
    const selection = parseChoiceId(selectedChoiceId(input.software, model, ""));
    const block = buildLaunchBlock({ ...input, ...selection });
    assert.equal(block, `cd -- '/tmp/hive-work' && HIVEMIND_ROLE='worker' agent --model ${model} ${shSingleQuote(buildLaunchPrompt(input))}\n`);
    assert.match(block, /join with role=worker, seniority=senior, focus=frontend, project=alpha/);
    assert.doesNotMatch(block, /--effort|model_reasoning_effort|cursor-grok-4\.7/);
  }
});

test("resume without a name does not emit a placeholder", () => {
  assert.throws(
    () => buildLaunchPrompt({ ...base, resume: true, resumeName: "  ", adoptUntrusted: false }),
    /assigned name/,
  );
  assert.throws(
    () => buildLaunchPrompt({ ...base, resume: true, resumeName: "Human", adoptUntrusted: false }),
    /Human/,
  );
});

test("join values cannot smuggle extra assignments", () => {
  assert.throws(
    () => buildLaunchPrompt({ ...base, focus: "coord, project=other", adoptUntrusted: false }),
    /focus/,
  );
  assert.throws(
    () => buildLaunchPrompt({ ...base, projectSlug: "alpha,other", adoptUntrusted: false }),
    /slug/,
  );
});

test("software and flags reject path tricks and quote breaks", () => {
  assert.throws(() => sanitizeSoftware("../codex"), /one command/);
  assert.throws(() => sanitizeSoftware("./codex"), /one command/);
  assert.throws(() => sanitizeSoftware("--version"), /one command/);
  assert.throws(() => sanitizeSoftware("-e"), /one command/);
  assert.throws(() => sanitizeExtraFlags(`--foo "bar"`), /metacharacters/);
  assert.throws(() => sanitizeExtraFlags("--foo #bar"), /metacharacters/);
  assert.throws(() => sanitizeExtraFlags("--foo\tbar"), /metacharacters/);
  assert.throws(() => sanitizeModel("-gpt"), /one token/);
});

test("card model override does not inherit the global effort", () => {
  assert.deepEqual(resolveLaunchTune({ model: "gpt-6-astra", effort: "high" }, undefined), {
    model: "gpt-6-astra",
    effort: "high",
  });
  assert.deepEqual(
    resolveLaunchTune({ model: "gpt-6-astra", effort: "high" }, { model: "gpt-5.4", effort: "" }),
    { model: "gpt-5.4", effort: "" },
  );
  assert.deepEqual(
    resolveLaunchTune({ model: "gpt-6-astra", effort: "high" }, { model: "", effort: "max" }),
    { model: "gpt-6-astra", effort: "high" },
  );
});

test("empty software is treated as codex; join lists stay comma-separated", () => {
  assert.equal(softwareFamily(""), "codex");
  assert.equal(softwareFamily("  "), "codex");
  const text = buildLaunchPrompt({ ...base, focus: "", adoptUntrusted: false });
  assert.match(text, /join with role=brain, project=alpha/);
  assert.equal(text.includes("role=brain and "), false);
});

test("workspace paths cannot hide extra lines; resume drops a bad focus", () => {
  assert.throws(() => sanitizeWorkspacePath("/tmp/hive\n/tmp/other"), /control characters/);
  assert.throws(
    () => buildLaunchBlock({ ...base, workspacePath: "/tmp/hive\ncd /tmp/evil", adoptUntrusted: false }),
    /control characters/,
  );
  const text = buildLaunchPrompt({
    ...base,
    role: "worker",
    seniority: "senior",
    focus: "api, other",
    resume: true,
    resumeName: "Forge",
    adoptUntrusted: false,
  });
  assert.match(text, /resume=Forge/);
  assert.equal(text.includes("focus="), false);
});

test("a reserved worker's launch joins with its ticket, not with a role it already has", () => {
  const ticket = `hmc_${"a".repeat(48)}`;
  const input = { software: "codex2", workspacePath: "/w/acme", cdWorktree: true, projectSlug: "acme", hiveName: "Acme",
    passProject: true, role: "worker" as const, seniority: "senior" as const, focus: "backend", adoptUntrusted: false,
    claim: ticket, claimName: "Forge-api" };
  const prompt = buildLaunchPrompt(input);
  assert.match(prompt, new RegExp(`join with role=worker, claim=${ticket}, project=acme\\.`));
  assert.doesNotMatch(prompt, /seniority=|focus=|resume=/, "the reserved worker already has them");
  assert.match(prompt, /You are the Hivemind worker Forge-api, reserved for one task\./);
  assert.match(prompt, /\/rename Acme - Forge-api\./);
  assert.match(prompt, /first create your own git worktree and branch for it/);
  assert.throws(() => buildLaunchPrompt({ ...input, claim: "hmc_short" }), /launch ticket/);
  assert.throws(() => buildLaunchPrompt({ ...input, role: "brain" }), /launch ticket/);
});

test("a conversation continues the CLI's own session: Codex resume, Claude and Cursor --resume", () => {
  const seat = { workspacePath: "/w", cdWorktree: false, projectSlug: "acme", passProject: false, role: "brain" as const,
    adoptUntrusted: false, resume: true, resumeName: "Atlas" };
  const codex = buildLaunchCommand({ ...seat, software: "codex2", model: "gpt-6-astra", effort: "xhigh", conversation: "01a13757-5872-7e90-8bde-22d6bdb43926" });
  assert.match(codex.command, /^HIVEMIND_ROLE='brain' codex2 -m gpt-6-astra -c model_reasoning_effort=xhigh resume 01a13757-5872-7e90-8bde-22d6bdb43926 '/);
  const claude = buildLaunchCommand({ ...seat, software: "claude-tw", conversation: "e84afbd9-e1ab-41b2-a0a9-cae661925a44" });
  assert.match(claude.command, /^HIVEMIND_ROLE='brain' claude-tw --resume e84afbd9-e1ab-41b2-a0a9-cae661925a44 '/);
  const cursor = buildLaunchCommand({ ...seat, software: "agent", conversation: "b14326cc-7c9d-455d-8960-ada07cb85589" });
  assert.match(cursor.command, /^HIVEMIND_ROLE='brain' agent --resume b14326cc-7c9d-455d-8960-ada07cb85589 '/);
  assert.doesNotMatch(buildLaunchCommand({ ...seat, software: "codex", conversation: "  " }).command, /resume /);
  assert.throws(() => buildLaunchCommand({ ...seat, software: "codex", conversation: "abc; rm -rf ~" }), /Conversation must be a session ID/);
  assert.throws(() => buildLaunchCommand({ ...seat, software: "gemini", conversation: "01a13757-5872-7e90" }), /cannot resume a conversation/);
});

test("ultra effort reaches Codex and is refused for other CLIs", () => {
  assert.equal(buildModelFlags("codex2", "gpt-6.2-sol", "ultra"), "-m gpt-6.2-sol -c model_reasoning_effort=ultra");
  assert.equal(buildModelFlags("claude", "claude-fable-5-2", "xhigh"), "--model claude-fable-5-2 --effort xhigh");
  assert.throws(() => buildModelFlags("claude-tw", "claude-fable-5-2", "ultra"), /only for Codex/);
  assert.throws(() => buildModelFlags("gemini", "provider/model-1", "ultra"), /only for Codex/);
  assert.equal(buildModelFlags("agent", "gpt-5.5-high", "ultra"), "--model gpt-5.5-high");
  assert.equal(workerTemplateSpecSchema.shape.effort.safeParse("ultra").success, true);
});

test("persistent effort reaches Codex and is refused for other CLIs", () => {
  assert.equal(
    buildModelFlags("codex-tw", "gpt-6.3-astra", "persistent"),
    "-m gpt-6.3-astra -c model_reasoning_effort=persistent",
  );
  assert.throws(() => buildModelFlags("claude", "opus", "persistent"), /Effort persistent is only for Codex/);
  assert.throws(() => buildModelFlags("gemini", "provider/model-1", "persistent"), /only for Codex/);
  assert.equal(buildModelFlags("agent", "gpt-5.5-high", "persistent"), "--model gpt-5.5-high");
  assert.equal(workerTemplateSpecSchema.shape.effort.safeParse("persistent").success, true);
  assert.equal(workerTemplateSpecSchema.shape.effort.safeParse("forever").success, false);
});
