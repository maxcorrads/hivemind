#!/usr/bin/env node
import { integerArgument, MAX_WAIT_MS, sendInputSchema, validated } from "./shared/api-contract.ts";
import { sendOperation } from "./client/send-operation.ts";
import { resolve, basename, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { DEFAULT_AGENT_PORT, DEFAULT_PORT, DEFAULT_WAIT_MS, MCP_HEARTBEAT_MS, MESSAGE_EVENT_TYPES, type MessageEventType } from "./shared/types.ts";
import { guessMime } from "./shared/mime.ts";
import {
  agentDownloadToFile,
  agentRequest,
  currentToken,
  hiveUrl,
} from "./client/http.ts";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import type { Agent, Channel, Message, WaitResult } from "./shared/types.ts";
import { parseJoinArgs } from "./shared/join-args.ts";
import { CODEX_MCP_ENV_VARS, MCP_STARTUP_TIMEOUT_SEC, MCP_TOOL_TIMEOUT_SEC } from "./shared/launch-prompt.ts";
import { terminalSessionFields } from "./shared/terminal-session.ts";
import { COMPILED_CLI, packageRoot, runningCompiled } from "./shared/package-root.ts";
import { CURSOR_HOOK_TIMEOUT_SEC, CURSOR_STOP_HOOK_COMMAND } from "./mcp/cursor-idle.ts";
import { attachablePath } from "./mcp/attach-guard.ts";
import { askHumanSchema } from "./shared/questions.ts";
import { watchPrSchema } from "./shared/pull-requests.ts";
import { decideAuthorizationSchema } from "./shared/authorization.ts";

function help() {
  console.log(`hivemind — local hive for Human, brains, and workers

  hivemind serve [--port ${DEFAULT_PORT}] [--agent-port ${DEFAULT_AGENT_PORT}]
  hivemind join --as worker junior|mid|senior [--focus …] [--project slug] [--resume Name]
  hivemind join --as worker --seniority junior|mid|senior [--project slug]
  hivemind join --as brain [--focus …] [--project slug] [--resume Name]
  hivemind wait [--timeout ${Math.round(DEFAULT_WAIT_MS / 1000)}] [--session UUID]
  hivemind ack DELIVERY_ID --session UUID
  hivemind send --channel NAME --body TEXT [--thread ID] [--file PATH] [--event-type progress|blocker|question|action_required]
  hivemind send --to NAME --body TEXT [--file PATH] [--request-id KEY]
  hivemind fetch --id ATT_ID [--out DIR]
  hivemind react --seq N --emoji 👍 [--remove]
  hivemind gc
  hivemind history --channel NAME [--thread ID] [--since N | --before N]
  hivemind expand --channel ID --ids MESSAGE_ID,MESSAGE_ID [--after SEQ]
  hivemind task assign --input FILE.json
  hivemind task handoffs [--before TASK_ID]
  hivemind task handoff --id TASK_ID
  hivemind task get --id TASK_ID
  hivemind task event --id TASK_ID --input FILE.json
  hivemind task watch-pr --id TASK_ID --repo OWNER/REPO --number N
  hivemind ask --input FILE.json
  hivemind decide-authorization --id QUESTION_ID --decision approve|deny [--reason TEXT]
  hivemind search --q TEXT [--channel NAME] [--before N]
  hivemind agents
  hivemind channels
  hivemind whoami
  hivemind standing-orders
  hivemind clear-context --agent NAME
  hivemind invite --channel NAME --member NAME
  hivemind doctor
  hivemind leave
  hivemind mcp
  hivemind mcp-config [--codex | --cursor | --cursor-hooks]
  hivemind cursor-stop-hook
  hivemind claude-stop-hook
  hivemind codex-notify JSON
  hivemind prompt-hook
  hivemind conversations < agents.json
  hivemind claude-settings [read-only|development|full] [--merge FILE]

Environment: HIVEMIND_URL (default ${hiveUrl()})  HIVEMIND_TOKEN  HIVEMIND_HOME
`);
}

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
    const running = startServer(serveOptions(argv));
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
      console.log(`orders not resent (authorization rules revision ${result.authorizationRevision ?? 0}) — hivemind standing-orders`);
    }
    return;
  }

  if (cmd === "doctor") {
    const res = await fetch(`${hiveUrl()}/api/health`);
    if (!res.ok) throw new Error(`server not healthy (${res.status})`);
    console.log(`ok ${hiveUrl()}`);
    return;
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

  if (cmd === 'task') {
    const operation = argv[1];
    const id = arg(argv, '--id');
    if (operation === 'handoffs') {
      const before = arg(argv, '--before');
      console.log(JSON.stringify(await agentRequest('GET', `/api/agent/handoffs${before ? `?beforeTask=${encodeURIComponent(before)}` : ''}`, undefined, token), null, 2));
      return;
    }
    if (operation === 'handoff' && id) {
      console.log(JSON.stringify(await agentRequest('GET', `/api/agent/tasks/${encodeURIComponent(id)}/handoff`, undefined, token), null, 2));
      return;
    }
    if (operation === 'get' && id) {
      console.log(JSON.stringify(await agentRequest('GET', `/api/agent/tasks/${encodeURIComponent(id)}`, undefined, token), null, 2));
      return;
    }
    // A pull request of the task, which Hivemind Server.app reads with gh and reports on in its thread (docs/pull-requests.md).
    if (operation === 'watch-pr') {
      const repo = arg(argv, '--repo'), number = arg(argv, '--number');
      if (!id || !repo || !number) throw new Error('task watch-pr --id TASK_ID --repo OWNER/REPO --number N');
      const input = validated(watchPrSchema, { repo, number: integerArgument(number, 1) });
      console.log(JSON.stringify(await agentRequest('POST', `/api/agent/tasks/${encodeURIComponent(id)}/pull-requests`, input, token), null, 2));
      return;
    }
    const file = arg(argv, '--input');
    if (!file || !['assign', 'event'].includes(operation) || (operation !== 'assign' && !id))
      throw new Error('task assign --input FILE.json | task get --id ID | task event --id ID --input FILE.json | task watch-pr --id ID --repo OWNER/REPO --number N');
    const input = JSON.parse(readFileSync(file, 'utf8'));
    console.log(JSON.stringify(await agentRequest('POST', operation === 'assign' ? '/api/agent/tasks' :
      `/api/agent/tasks/${encodeURIComponent(id!)}/events`, input, token), null, 2));
    return;
  }

  // A question set for Human (docs/questions.md), or an authorization request (docs/authorization-rules.md): the file
  // holds what the MCP tool ask_human takes.
  if (cmd === "ask") {
    const file = arg(argv, "--input");
    if (!file) throw new Error("ask --input FILE.json  ({questions | authorization: {action, request, approver?, rule?: {text, revision}}, channel?, threadId?, requestId?})");
    const input = validated(askHumanSchema, JSON.parse(readFileSync(file, "utf8")));
    // The key is printed before the call, so an uncertain outcome can be retried without a second card.
    const requestId = input.requestId ?? randomUUID();
    console.error(`Ask requestId: ${requestId}`);
    console.log(JSON.stringify(await agentRequest("POST", "/api/agent/questions", { ...input, requestId }, token), null, 2));
    return;
  }

  // The brain's decision on a worker's authorization request the rules leave to it (docs/authorization-rules.md). The
  // same decision again answers the same, so an uncertain outcome is retried as it is.
  if (cmd === "decide-authorization") {
    const id = arg(argv, "--id"), reason = argRest(argv, "--reason");
    const input = validated(decideAuthorizationSchema, { decision: arg(argv, "--decision"), ...(reason ? { reason } : {}) });
    if (!id) throw new Error("decide-authorization --id QUESTION_ID --decision approve|deny [--reason TEXT]");
    console.log(JSON.stringify(await agentRequest("POST", `/api/agent/questions/${encodeURIComponent(id)}/decision`, input, token), null, 2));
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
    // Any type uploads; the same sensitive-file refusal as MCP attach applies, before contacting the hive.
    const attached = file ? attachablePath(file) : undefined;
    if (to) {
      const dm = await agentRequest<{ channel: Channel }>("POST", "/api/agent/dms", { name: to }, token);
      channel = dm.channel.id;
    }
    if (!channel) throw new Error("send --channel NAME  or  --to NAME");
    const requestId = arg(argv, "--request-id") ?? randomUUID();
    console.error(`Send requestId: ${requestId}`);
    const result = await sendOperation({ channel, body, threadId: thread, eventType, recipients,
      ...(file && attached ? { file: { path: attached, name: basename(file), mime: guessMime(file) } } : {}) }, token, requestId);
    console.log(`sent ${result.id} seq ${result.seq}`);
    return;
  }

  if (cmd === "expand") {
    const channel = arg(argv, "--channel");
    const ids = arg(argv, "--ids");
    if (!channel || !ids) throw new Error("expand --channel ID --ids MESSAGE_ID,MESSAGE_ID [--after SEQ]");
    const after = arg(argv, "--after");
    console.log(JSON.stringify(await agentRequest("POST", "/api/agent/messages/expand",
      { channel, messageIds: ids.split(","), ...(after === undefined ? {} : { afterSeq: integerArgument(after) }) }, token), null, 2));
    return;
  }

  if (cmd === "fetch") {
    const id = arg(argv, "--id");
    if (!id) throw new Error("fetch --id ATT_ID");
    const out = arg(argv, "--out") ?? ".hivemind-inbox";
    mkdirSync(out, { recursive: true });
    const saved = await agentDownloadToFile(`/api/agent/files/${encodeURIComponent(id)}`, token, resolvePath(out), id.slice(0, 8));
    console.log(saved.path);
    return;
  }

  if (cmd === "react") {
    const seq = integerArgument(arg(argv, "--seq") ?? "", 1);
    const emoji = arg(argv, "--emoji");
    if (!seq || !emoji) throw new Error("react --seq N --emoji 👍");
    await agentRequest("POST", `/api/agent/messages/${seq}/reactions`, { emoji, present: !argv.includes("--remove") }, token);
    console.log(`reacted ${emoji} on ${seq}`);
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

  if (cmd === "search") {
    const q = arg(argv, "--q") ?? arg(argv, "--query");
    if (!q) throw new Error("search --q TEXT");
    const channel = arg(argv, "--channel");
    const before = arg(argv, "--before");
    const limit = arg(argv, "--limit");
    const params = new URLSearchParams({ q });
    if (channel) params.set("channel", channel);
    if (before) params.set("beforeSeq", before);
    if (limit) params.set("limit", limit);
    const result = await agentRequest<{
      hits: Array<{ seq: number; channelName: string; channelType: string; authorName: string; body: string }>;
      hasMore: boolean;
    }>("GET", `/api/agent/search?${params}`, undefined, token);
    if (result.hits.length === 0) {
      console.log("no hits");
      return;
    }
    for (const hit of result.hits) {
      const where = hit.channelType === "dm" ? hit.channelName : `#${hit.channelName}`;
      console.log(`${hit.seq} ${where} ${hit.authorName}: ${hit.body}`);
    }
    if (result.hasMore) console.log("more: search --q … --before " + result.hits[result.hits.length - 1]!.seq);
    return;
  }

  if (cmd === "history") {
    const channel = arg(argv, "--channel");
    if (!channel) throw new Error("history --channel NAME");
    const thread = arg(argv, "--thread");
    const since = arg(argv, "--since");
    const before = arg(argv, "--before");
    if (since !== undefined && before !== undefined) throw new Error("Use --since or --before, not both");
    const query = new URLSearchParams({
      limit: arg(argv, "--limit") ?? "20",
      meta: arg(argv, "--meta") ?? "0",
    });
    if (thread) query.set("threadId", thread);
    if (since !== undefined) query.set("afterSeq", since);
    if (before !== undefined) query.set("beforeSeq", before);
    const result = await agentRequest<{
      messages: Message[];
      cursors?: { before?: number; after?: number };
    }>(
      "GET",
      `/api/agent/channels/${encodeURIComponent(channel)}/messages?${query}`,
      undefined,
      token,
    );
    for (const m of result.messages) {
      const when = new Date(m.createdAt).toISOString().slice(11, 19);
      console.log(`[${when}] ${m.authorName}: ${m.body}`);
    }
    if (result.cursors?.before !== undefined) {
      console.log(`older: history --channel ${channel} --before ${result.cursors.before}${thread ? ` --thread ${thread}` : ""}`);
    }
    if (result.cursors?.after !== undefined) {
      console.log(`newer: history --channel ${channel} --since ${result.cursors.after}${thread ? ` --thread ${thread}` : ""}`);
    }
    return;
  }

  if (cmd === "agents") {
    const result = await agentRequest<{ agents: Agent[] }>("GET", "/api/agent/agents", undefined, token);
    for (const a of result.agents) {
      const tag = a.online ? "online" : "offline";
      const extra = [a.role, a.seniority, a.focus].filter(Boolean).join(" ");
      console.log(`${tag.padEnd(8)} ${a.name.padEnd(12)} ${extra}`);
    }
    return;
  }

  if (cmd === "channels") {
    const result = await agentRequest<{ channels: Channel[] }>("GET", "/api/agent/channels", undefined, token);
    for (const ch of result.channels) {
      console.log(`${ch.type.padEnd(8)} ${ch.type === "dm" ? ch.name : "#" + ch.name}`);
    }
    return;
  }

  if (cmd === "whoami") {
    const result = await agentRequest<{ you: Agent; authorizationRevision?: number }>("GET", "/api/agent/me", undefined, token);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === "standing-orders") {
    const result = await agentRequest<{ standingOrders: string }>("GET", "/api/agent/me?orders=1", undefined, token);
    console.log(result.standingOrders);
    return;
  }

  if (cmd === "clear-context") {
    const name = arg(argv, "--agent") ?? arg(argv, "--to");
    if (!name) throw new Error("clear-context --agent NAME");
    const result = await agentRequest<{ message: Message }>(
      "POST",
      "/api/agent/clear-context",
      { name },
      token,
    );
    console.log(`clear_context sent to ${name} (${result.message.id})`);
    return;
  }

  if (cmd === "invite") {
    const channel = arg(argv, "--channel");
    const member = arg(argv, "--member") ?? arg(argv, "--name");
    if (!channel || !member) throw new Error("invite --channel NAME --member NAME");
    const result = await agentRequest<{ channel: Channel }>(
      "POST",
      `/api/agent/channels/${encodeURIComponent(channel)}/invite`,
      { names: [member] },
      token,
    );
    console.log(`invited ${member} to ${result.channel.type === "dm" ? result.channel.name : "#" + result.channel.name}`);
    return;
  }

  if (cmd === "leave") {
    await agentRequest("POST", "/api/agent/leave", {}, token);
    console.log("offline");
    return;
  }

  help();
  throw new Error(`unknown command ${cmd}`);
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
