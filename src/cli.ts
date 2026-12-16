#!/usr/bin/env node
import { integerArgument, MAX_WAIT_MS, sendInputSchema, validated } from "./shared/api-contract.ts";
import { sendOperation } from "./client/send-operation.ts";
import { resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { DEFAULT_AGENT_PORT, DEFAULT_PORT, DEFAULT_WAIT_MS, MCP_HEARTBEAT_MS, MESSAGE_EVENT_TYPES, type MessageEventType } from "./shared/types.ts";
import { guessMime } from "./shared/mime.ts";
import { agentRequest, currentToken, hiveUrl } from "./client/http.ts";
import { realpathSync } from "node:fs";
import type { Agent, Channel, WaitResult } from "./shared/types.ts";
import { parseJoinArgs } from "./shared/join-args.ts";
import { CODEX_MCP_ENV_VARS, MCP_STARTUP_TIMEOUT_SEC, MCP_TOOL_TIMEOUT_SEC } from "./shared/launch-prompt.ts";
import { terminalSessionFields } from "./shared/terminal-session.ts";
import { COMPILED_CLI, packageRoot, runningCompiled } from "./shared/package-root.ts";
import { CURSOR_HOOK_TIMEOUT_SEC, CURSOR_STOP_HOOK_COMMAND } from "./mcp/cursor-idle.ts";
import { attachableForServer } from "./mcp/attach-guard.ts";
import { UI_USAGE_DEFAULT_DAYS, UI_USAGE_RETENTION_DAYS } from "./shared/ui-usage.ts";

function help() {
  console.log(`hivemind — local hive for Human, brains, and workers

  hivemind serve [--port ${DEFAULT_PORT}] [--agent-port ${DEFAULT_AGENT_PORT}]
  hivemind mcp
  hivemind mcp-config [--codex | --cursor | --cursor-hooks]
  hivemind doctor
  hivemind gc [--compact]
  hivemind backup [--to FOLDER] [--keep 7] [--quiet MINUTES] [--json]
  hivemind restore BACKUP_FOLDER [--json]
  hivemind usage [--days ${UI_USAGE_DEFAULT_DAYS}] [--json]
  hivemind conversations < agents.json
  hivemind claude-settings [read-only|development|full] [--merge FILE]
  hivemind cursor-stop-hook
  hivemind claude-stop-hook
  hivemind codex-notify JSON
  hivemind prompt-hook

Fallback for an agent without MCP (agents use the MCP tools; docs/agent-connection.md):
  hivemind join --as worker junior|mid|senior [--focus …] [--project slug] [--resume Name]
  hivemind join --as worker --seniority junior|mid|senior [--project slug]
  hivemind join --as brain [--focus …] [--project slug] [--resume Name]
  hivemind wait [--timeout ${Math.round(DEFAULT_WAIT_MS / 1000)}] [--session UUID]
  hivemind ack DELIVERY_ID --session UUID
  hivemind send --channel NAME --body TEXT [--thread ID] [--file PATH] [--event-type progress|blocker|question|action_required]
  hivemind send --to NAME --body TEXT [--file PATH] [--request-id KEY]

Environment: HIVEMIND_URL (default ${hiveUrl()})  HIVEMIND_TOKEN  HIVEMIND_HOME
`);
}

/** The agent commands of the fallback that need a session key (`join` makes one). */
const SESSION_COMMANDS = new Set(["wait", "ack", "send"]);

export function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  return args[i + 1];
}

export function argRest(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const parts: string[] = [];
  for (let j = i + 1; j < args.length; j += 1) {
    const next = args[j]!;
    if (next.startsWith("--")) break;
    parts.push(next);
  }
  return parts.join(" ") || undefined;
}

/**
 * `serve`'s listeners. The agent-only listener (docs/remote-hosts.md#agent-listener) runs
 * only with an explicit `--agent-port`, which Hivemind Server.app passes while a remote
 * host is configured; no environment variable turns it on.
 */
export function serveOptions(argv: string[], env: NodeJS.ProcessEnv = process.env): { port: number; agentPort: number | null } {
  return {
    port: integerArgument(String(arg(argv, "--port") ?? env.HIVEMIND_PORT ?? DEFAULT_PORT), 0, 65535),
    agentPort: argv.includes("--agent-port") ? integerArgument(String(arg(argv, "--agent-port")), 0, 65535) : null,
  };
}

/**
 * SIGTERM (the macOS server app's Stop/Quit, launchd, `kill`) and Ctrl+C
 * drain the server and release server.lock instead of dying mid-write. A
 * second signal takes Node's default and exits at once.
 */
export function stopOnSignals(
  shutdown: () => Promise<void>,
  proc: Pick<NodeJS.Process, "once"> = process,
  exit: (code: number) => void = code => process.exit(code),
) {
  const stop = () => {
    shutdown().then(() => exit(0), (error: unknown) => {
      console.error(`hivemind: ${error instanceof Error ? error.message : String(error)}`);
      exit(1);
    });
  };
  proc.once("SIGTERM", stop);
  proc.once("SIGINT", stop);
}

/** Runs one CLI command; exported so tests can drive every branch in-process. */
export async function runCli(argv: string[]): Promise<void> {
  const cmd = argv[0];
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    help();
    return;
  }

  if (cmd === "serve") {
    const { startServer } = await import("./server/serve.ts");
    const { diagnosticsSettings } = await import("./server/diagnostics.ts");
    const running = startServer({ ...serveOptions(argv), diagnostics: diagnosticsSettings() });
    stopOnSignals(running.shutdown);
    return;
  }

  if (cmd === "mcp") {
    const { startMcp } = await import("./mcp/index.ts");
    await startMcp();
    return;
  }

  if (cmd === "cursor-stop-hook") {
    // Cursor's stop hook (docs/agent-connection.md, "Cursor"): stdin is the stop event, stdout its JSON answer.
    const { cursorStopHookOutput } = await import("./mcp/cursor-idle.ts");
    let input = "";
    for await (const chunk of process.stdin) input += String(chunk);
    console.log(JSON.stringify(await cursorStopHookOutput(input)));
    return;
  }

  if (cmd === "claude-stop-hook") {
    // Claude Code's Stop hook (docs/agent-connection.md#claude-code-the-stop-hook): stdin is the event, stdout its answer.
    const { claudeStopHookOutput } = await import("./mcp/session-hooks.ts");
    let input = "";
    for await (const chunk of process.stdin) input += String(chunk);
    console.log(JSON.stringify(await claudeStopHookOutput(input)));
    return;
  }

  if (cmd === "codex-notify") {
    // Codex's notify in a Hivemind launch (docs/agent-connection.md#codex-turn-ends): Codex's JSON is the last argument.
    const { codexNotify } = await import("./mcp/session-hooks.ts");
    await codexNotify(argv.slice(1));
    return;
  }

  if (cmd === "prompt-hook") {
    // Claude Code's Notification hook (docs/needs-you.md#waiting-at-its-terminal): stdin is the notification; it prints
    // nothing and always succeeds, so it is never in Claude's way.
    const { promptHook, PROMPT_HOOK_INPUT_MAX } = await import("./mcp/prompt-hook.ts");
    let input = "";
    for await (const chunk of process.stdin) {
      input += String(chunk);
      if (input.length > PROMPT_HOOK_INPUT_MAX) return;
    }
    await promptHook(input).catch(() => undefined);
    return;
  }

  if (cmd === "conversations") {
    // Find last conversations on a remote host (docs/remote-hosts.md#conversations): Hivemind Server.app runs this with
    // the host's runtime, the agents on stdin, and reads the answer of the server's own scan from stdout.
    const { conversationsAnswer } = await import("./server/cli-conversations.ts");
    let input = "";
    for await (const chunk of process.stdin) input += String(chunk);
    console.log(JSON.stringify(await conversationsAnswer(input, process.env.HIVEMIND_CLI_HOME || os.homedir())));
    return;
  }

  if (cmd === "claude-settings") {
    // Every Claude launch (docs/agent-connection.md#claude-code-the-stop-hook, docs/needs-you.md#waiting-at-its-terminal):
    // its command runs this before Claude starts, with the launch's permission profile and its CLI flags' own
    // `--settings` file if any, and passes the printed file to `--settings`.
    const { claudeSettingsArgs, writeClaudeLaunchSettings } = await import("./client/claude-settings.ts");
    const { profile, merge } = claudeSettingsArgs(argv.slice(1));
    console.log(writeClaudeLaunchSettings(profile, process.env, undefined, undefined, merge));
    return;
  }

  if (cmd === "mcp-config") {
    if (argv.includes("--cursor-hooks")) {
      console.log(cursorHooksConfig());
      console.error("Merge the JSON above into ~/.cursor/hooks.json (its stop list), then restart the Cursor agents Hivemind launches.");
      console.error("A Cursor session with this hook ends its turn when idle; Hivemind waits for its mail outside the model and opens the next turn.");
      return;
    }
    if (argv.includes("--cursor")) {
      console.log(cursorMcpConfig());
      console.error("Paste the JSON above into ~/.cursor/mcp.json (or a project's .cursor/mcp.json).");
      console.error("For idle listening without spending tokens, also install the stop hook: hivemind mcp-config --cursor-hooks.");
      return;
    }
    if (argv.includes("--codex")) {
      console.log(codexMcpConfig());
      console.error("Paste the TOML above into ~/.codex/config.toml (or config.toml in each CODEX_HOME), then restart Codex.");
      console.error("env_vars passes HIVEMIND_TMUX_SESSION and the generated HIVEMIND_ROLE through to the MCP server.");
      console.error(`Then in the agent: join as worker or brain. Server must be running at ${hiveUrl()}`);
      return;
    }
    const config = {
      mcpServers: {
        hivemind: {
          ...mcpLauncher(),
          env: {
            HIVEMIND_URL: hiveUrl(),
          },
          tool_timeout_sec: MCP_TOOL_TIMEOUT_SEC,
        },
      },
    };
    console.log(JSON.stringify(config, null, 2));
    console.error(runningCompiled
      ? "Paste the JSON above into your agent's MCP configuration."
      : "This repo already has .cursor/mcp.json and .mcp.json.");
    console.error("For Codex, run hivemind mcp-config --codex: it prints the TOML block for ~/.codex/config.toml.");
    console.error(`Then in the agent: join as worker or brain. Server must be running at ${hiveUrl()}`);
    return;
  }

  if (cmd === "join") {
    const parsed = parseJoinArgs(argv);
    const as = parsed.role;
    const seniority = parsed.seniority;
    const focus = parsed.focus ?? arg(argv, "--focus") ?? null;
    const resume = parsed.resume;
    // Resuming by name needs no stored credential; an explicit session key keeps that shell's session.
    const token = parsed.token ?? (resume ? undefined : process.env.HIVEMIND_TOKEN);
    const result = await agentRequest<{
      agent: Agent;
      token: string;
      created: boolean;
      standingOrders?: string;
      authorizationRevision?: number;
      describe: string;
    }>("POST", "/api/agent/join", {
      role: as,
      seniority: seniority ?? null,
      focus,
      resume,
      project: parsed.project,
      cwd: process.cwd(),
      ...(parsed.claim ? { claim: parsed.claim } : {}),
      ...terminalSessionFields(process.env),
    }, parsed.claim ? null : token ?? null);
    console.log(`${result.created ? "Joined" : "Back"} as ${result.agent.name} · ${result.describe}`);
    console.log(`export HIVEMIND_TOKEN=${result.token}`);
    if (result.standingOrders) {
      console.log("");
      console.log(result.standingOrders);
    } else {
      // Orders are not resent to a returning agent: reread them if they show another authorization rules revision.
      console.log(`orders not resent (authorization rules revision ${result.authorizationRevision ?? 0}) — GET /api/agent/me?orders=1`);
    }
    return;
  }

  if (cmd === "doctor") {
    const res = await fetch(`${hiveUrl()}/api/health`);
    if (!res.ok) throw new Error(`server not healthy (${res.status})`);
    console.log(`ok ${hiveUrl()}`);
    return;
  }

  if (cmd === "backup") {
    // A consistent copy of HIVEMIND_HOME's database (docs/storage-and-backup.md#automatic-backups); Hivemind
    // Server.app runs it once a day. It opens the database read-only and never takes the server's lock.
    const { backupCommand } = await import("./server/backup.ts");
    const { hiveHome } = await import("./server/paths.ts");
    process.exitCode = await backupCommand(argv.slice(1), { home: hiveHome(), out: line => console.log(line) });
    return;
  }

  if (cmd === "restore") {
    // Puts a backup's database in place of HIVEMIND_HOME's, with no server running
    // (docs/storage-and-backup.md#restoring-an-automatic-backup).
    const { restoreCommand } = await import("./server/restore.ts");
    const { hiveHome } = await import("./server/paths.ts");
    process.exitCode = restoreCommand(argv.slice(1), { home: hiveHome(), out: line => console.log(line) });
    return;
  }

  if (cmd === "gc" && argv.includes("--compact")) {
    // Offline, so no agent token: it refuses while a server runs (docs/storage-and-backup.md, "Compacting the database").
    const { compactHive } = await import("./server/compact.ts");
    const result = compactHive();
    const size = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
    console.log(`compact ${size(result.before.bytes)} -> ${size(result.after.bytes)}, page size ${result.before.pageSize} -> ` +
      `${result.after.pageSize}, VACUUM ${(result.vacuumMs / 1000).toFixed(1)} s`);
    console.log(`gc attachments=${result.gc.attachments} blobs=${result.gc.blobs}`);
    console.log(`backup ${result.backup} (the database before compacting; delete it once Hivemind runs well)`);
    return;
  }

  if (cmd === "gc") {
    const { Hive } = await import("./server/hive.ts");
    // Standalone: it upgrades the schema only while no (older) server is using the hive.
    const hive = new Hive(undefined, { standalone: true });
    const result = hive.files.gcFiles();
    hive.close();
    console.log(`gc attachments=${result.attachments} blobs=${result.blobs}`);
    return;
  }

  if (cmd === "usage") {
    // The local UI usage counter (docs/ui-usage.md), read from this Mac's hive.db: no server and no token needed.
    const days = arg(argv, "--days") ?? (argv.includes("--days") ? "" : String(UI_USAGE_DEFAULT_DAYS));
    let window: number;
    try {
      window = integerArgument(days, 1, UI_USAGE_RETENTION_DAYS);
    } catch {
      throw new Error(`usage --days N: a whole number of days from 1 to ${UI_USAGE_RETENTION_DAYS}`);
    }
    const { hiveHome } = await import("./server/paths.ts");
    const { formatUiUsageReport, readUiUsageReport } = await import("./server/ui-usage.ts");
    // Read only: it never upgrades the hive, so an older Hivemind still opens it, and it changes nothing in the home.
    const dbPath = resolve(hiveHome(), "hive.db");
    const report = readUiUsageReport(dbPath, window);
    if (argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else if (report) console.log(formatUiUsageReport(report).join("\n"));
    // No database, or one no server with the counter has opened yet: null in JSON.
    else console.log(`Nothing counted: ${dbPath} has no UI usage counter yet. A Hivemind server with the counter adds it when it starts.`);
    return;
  }

  if (!SESSION_COMMANDS.has(cmd)) {
    help();
    throw new Error(`unknown command ${cmd}`);
  }

  const token = arg(argv, "--token") ?? currentToken();
  if (!token) {
    throw new Error("No token. Join first, or set HIVEMIND_TOKEN.");
  }

  if (cmd === "wait") {
    const sessionId = arg(argv, "--session") ?? randomUUID();
    const timeout = integerArgument(String(arg(argv, "--timeout") ?? Math.round(DEFAULT_WAIT_MS / 1000)), 1, MAX_WAIT_MS / 1000) * 1000;
    await agentRequest("POST", "/api/agent/inbox/session", { sessionId }, token);
    const beat = setInterval(() => {
      agentRequest("POST", "/api/agent/ping", {}, token).catch(() => undefined);
    }, MCP_HEARTBEAT_MS);
    beat.unref();
    try {
      const result = await agentRequest<WaitResult>(
        "POST",
        "/api/agent/wait",
        { timeoutMs: timeout, compact: true, sessionId },
        token,
        timeout + 10_000,
      );
      console.log(JSON.stringify({ ...result, sessionId }));
    } finally {
      clearInterval(beat);
    }
    return;
  }

  if (cmd === "ack") {
    const deliveryId = argv[1];
    const sessionId = arg(argv, "--session");
    if (!deliveryId || !sessionId) {
      throw new Error("ack DELIVERY_ID --session SESSION_ID (from the received wait result)");
    }
    console.log(JSON.stringify(await agentRequest(
      "POST", "/api/agent/inbox/ack", { sessionId, deliveryId }, token,
    )));
    return;
  }

  if (cmd === "send") {
    const eventType = arg(argv, "--event-type") as MessageEventType | undefined;
    const recipients = arg(argv, '--recipients')?.split(',');
    if (eventType !== undefined && !MESSAGE_EVENT_TYPES.includes(eventType)) throw new Error("Unknown --event-type");
    const body = argRest(argv, "--body") ?? "";
    const file = arg(argv, "--file");
    if (!body && !file) throw new Error("send --body TEXT  and/or  --file PATH");
    const thread = arg(argv, "--thread");
    const to = arg(argv, "--to");
    let channel = arg(argv, "--channel");
    // A legacy --execution-id from older scripts is ignored unread (#211, #218).
    validated(sendInputSchema, { body, threadId: thread, eventType, recipients, requestId: arg(argv, "--request-id") });
    // Any type uploads; the same sensitive-file refusal as MCP send's file applies, before contacting the hive, then
    // with the data folder the server reports.
    const attached = file ? await attachableForServer(file,
      async () => (await agentRequest<{ dataFolder?: string }>("GET", "/api/agent/me", undefined, token)).dataFolder) : undefined;
    if (to) {
      const dm = await agentRequest<{ channel: Channel }>("POST", "/api/agent/dms", { name: to }, token);
      channel = dm.channel.id;
    }
    if (!channel) throw new Error("send --channel NAME  or  --to NAME");
    const requestId = arg(argv, "--request-id") ?? randomUUID();
    console.error(`Send requestId: ${requestId}`);
    const result = await sendOperation({ channel, body, threadId: thread, eventType, recipients,
      ...(file && attached ? { file: { path: attached, name: basename(file), mime: guessMime(file) } } : {}) }, token, requestId);
    // A file's id is what ask_human takes to show it on a question or an option (docs/questions.md#files).
    const files = result.attachments ?? [];
    console.log([`sent ${result.id} seq ${result.seq}`, ...files.map(file => `file ${file.id}`)].join(" "));
    return;
  }
}

/**
 * MCP server launcher for `mcp-config`: an installed package runs its compiled
 * CLI with plain node; a source checkout keeps running TypeScript through tsx.
 */
export function mcpLauncher(compiled = runningCompiled, root = packageRoot()): { command: string; args: string[] } {
  return compiled
    ? { command: "node", args: [resolve(root, COMPILED_CLI), "mcp"] }
    : { command: "npx", args: ["tsx", resolve(root, "src/cli.ts"), "mcp"] };
}

export { MCP_STARTUP_TIMEOUT_SEC, MCP_TOOL_TIMEOUT_SEC };

/**
 * `mcp-config --codex`: the `[mcp_servers.hivemind]` block for Codex's config.toml. Codex hands a stdio MCP server
 * only a fixed set of variables, so `env_vars` must list the session label and generated launch role.
 */
export function codexMcpConfig(url = hiveUrl(), compiled = runningCompiled, root = packageRoot()): string {
  const { command, args } = mcpLauncher(compiled, root);
  // TOML basic strings take JSON's escapes.
  const str = (value: string) => JSON.stringify(value);
  return [
    "[mcp_servers.hivemind]",
    `command = ${str(command)}`,
    `args = [${args.map(str).join(", ")}]`,
    // A checkout runs tsx from its own devDependencies.
    ...(compiled ? [] : [`cwd = ${str(resolve(root))}`]),
    `startup_timeout_sec = ${MCP_STARTUP_TIMEOUT_SEC}`,
    `tool_timeout_sec = ${MCP_TOOL_TIMEOUT_SEC}`,
    "# Passes the generated agent role and native session label to the MCP process when present.",
    `env_vars = [${CODEX_MCP_ENV_VARS.map(str).join(", ")}]`,
    "",
    "[mcp_servers.hivemind.env]",
    `HIVEMIND_URL = ${str(url)}`,
  ].join("\n");
}

/**
 * `mcp-config --cursor`: the `hivemind` entry for Cursor's mcp.json. Cursor hands a stdio MCP server only the SDK's
 * default variables, so the session label and launch role are passed through by `${env:…}` references.
 */
export function cursorMcpConfig(url = hiveUrl(), compiled = runningCompiled, root = packageRoot()): string {
  return JSON.stringify({
    mcpServers: {
      hivemind: {
        ...cursorLauncher(compiled, root, "mcp"),
        env: { HIVEMIND_URL: url, HIVEMIND_TMUX_SESSION: "${env:HIVEMIND_TMUX_SESSION}", HIVEMIND_ROLE: "${env:HIVEMIND_ROLE}" },
      },
    },
  }, null, 2);
}

/**
 * `mcp-config --cursor-hooks`: the stop hook for ~/.cursor/hooks.json. Its `timeout` lets one hook wait for mail for
 * a day, and `loop_limit: null` lets it open any number of follow-up turns (Cursor's default stops after 5).
 */
export function cursorHooksConfig(compiled = runningCompiled, root = packageRoot()): string {
  const { command, args } = cursorLauncher(compiled, root, CURSOR_STOP_HOOK_COMMAND);
  const shell = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
  return JSON.stringify({
    version: 1,
    hooks: { stop: [{ command: [command, ...args].map(shell).join(" "), timeout: CURSOR_HOOK_TIMEOUT_SEC, loop_limit: null }] },
  }, null, 2);
}

/** Cursor runs commands outside any checkout, so a source checkout names its own tsx rather than relying on npx. */
function cursorLauncher(compiled: boolean, root: string, subcommand: string): { command: string; args: string[] } {
  return compiled
    ? { command: "node", args: [resolve(root, COMPILED_CLI), subcommand] }
    : { command: resolve(root, "node_modules/.bin/tsx"), args: [resolve(root, "src/cli.ts"), subcommand] };
}

/** True only when this module is the process entrypoint (`node dist/node/cli.js …` or `tsx src/cli.ts …`), not when imported. */
export function isCliEntrypoint(entry = process.argv[1], self = fileURLToPath(import.meta.url)): boolean {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(self);
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(String(err.message || err));
    process.exit(1);
  });
}
