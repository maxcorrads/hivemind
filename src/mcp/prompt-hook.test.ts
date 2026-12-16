import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Hive } from "../server/hive.ts";
import { startServer } from "../server/serve.ts";
import { childEnv } from "../test-support/child-process.ts";
import { cursorIdleSocketPath } from "./cursor-idle.ts";
import { permissionPrompt, privateSocket, promptHook, promptSocketPath, sendPrompt, startPromptListener } from "./prompt-hook.ts";

// Claude Code's prompt hook (#465, docs/needs-you.md#waiting-at-its-terminal): `hivemind prompt-hook` hands a permission
// prompt to the MCP process of the same Hivemind session, which tells the server with its session key.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const session = () => `hm-acme-prompt-${randomUUID().slice(0, 8)}`;
const notification = (fields: Record<string, unknown>) => JSON.stringify({ session_id: "c1a2b3c4", transcript_path: "/tmp/t.jsonl",
  cwd: "/tmp", hook_event_name: "Notification", ...fields });
const PERMISSION = "Claude needs your permission to use Bash";

test("only a permission prompt's notification is one, with Claude's own words", () => {
  assert.equal(permissionPrompt(notification({ notification_type: "permission_prompt", message: `  ${PERMISSION}  ` })), PERMISSION);
  assert.equal(permissionPrompt(notification({ notification_type: "idle_prompt", message: "Claude is waiting for your input" })), null);
  assert.equal(permissionPrompt(notification({ notification_type: "permission_prompt", message: "   " })), null);
  assert.equal(permissionPrompt(notification({ hook_event_name: "Stop", notification_type: "permission_prompt", message: PERMISSION })), null);
  // A Claude that names no type ran the hook for every notification: only a request for permission counts.
  assert.equal(permissionPrompt(JSON.stringify({ message: PERMISSION })), PERMISSION);
  assert.equal(permissionPrompt(JSON.stringify({ message: "Claude is waiting for your input" })), null);
  for (const input of ["", "not json", "[]", "null", JSON.stringify({ message: 5 })]) assert.equal(permissionPrompt(input), null, input);
});

test("the hook does nothing outside a Hivemind session or for another notification, and hands a prompt to its session's socket", async () => {
  const asked: Array<[string, string]> = [];
  const send = (reply: Awaited<ReturnType<typeof sendPrompt>>) => async (socketPath: string, text: string) => { asked.push([socketPath, text]); return reply; };
  const input = notification({ notification_type: "permission_prompt", message: PERMISSION });
  const env = { HIVEMIND_TMUX_SESSION: "hm-acme-forge" };
  assert.equal(await promptHook(input, {}, send({ ok: true })), "ignored", "no Hivemind session");
  assert.equal(await promptHook(input, { HIVEMIND_TMUX_SESSION: "work" }, send({ ok: true })), "ignored", "not a Hivemind session name");
  assert.equal(await promptHook(notification({ notification_type: "idle_prompt", message: "Waiting" }), env, send({ ok: true })), "ignored");
  assert.deepEqual(asked, [], "none of those asks anything");
  assert.equal(await promptHook(input, env, send({ ok: true })), "sent");
  assert.equal(await promptHook(input, env, send(null)), "unheard", "no MCP process listening");
  assert.equal(await promptHook(input, env, send({ ok: false, error: "HTTP 401" })), "unheard");
  assert.deepEqual(asked[0], [promptSocketPath("hm-acme-forge"), PERMISSION]);
  assert.notEqual(promptSocketPath("hm-acme-forge"), cursorIdleSocketPath("hm-acme-forge"), "beside Cursor's socket, not on it");
  assert.ok(Buffer.byteLength(promptSocketPath("hm-" + "x".repeat(80))) < 104, "socket paths fit macOS sun_path");
});

test("the listener takes one prompt per connection, answers once it is passed on, and drops anything else", async t => {
  const socketPath = promptSocketPath(session());
  const reported: string[] = [];
  let fail = false;
  const listener = startPromptListener(socketPath, async text => {
    reported.push(text);
    if (fail) throw new Error("HTTP 401: Unknown token");
  });
  t.after(() => listener.close());
  await listener.listening;
  assert.equal(statSync(socketPath).mode & 0o777, 0o600, "only this user");
  assert.deepEqual(await sendPrompt(socketPath, PERMISSION), { ok: true });
  fail = true;
  assert.deepEqual(await sendPrompt(socketPath, "Another prompt"), { ok: false, error: "HTTP 401: Unknown token" });
  assert.deepEqual(reported, [PERMISSION, "Another prompt"]);
  const raw = (line: string) => new Promise<string>(resolve => {
    let out = "";
    const socket = net.createConnection(socketPath, () => socket.write(line));
    socket.setEncoding("utf8");
    socket.on("data", chunk => { out += chunk; });
    socket.on("close", () => resolve(out));
    socket.on("error", () => resolve(out));
  });
  for (const line of ["not json\n", `${JSON.stringify({ op: "wait" })}\n`, `${JSON.stringify({ op: "prompt", text: "  " })}\n`,
    `${JSON.stringify({ op: "prompt", text: 5 })}\n`, "x".repeat(20_000)]) {
    assert.equal(await raw(line), "", line.slice(0, 30));
  }
  assert.equal(reported.length, 2, "nothing malformed is passed on");
  listener.close();
  assert.equal(await sendPrompt(socketPath, PERMISSION, 1_000), null, "nobody listens after close");
});

test("the hook hands a prompt only to a socket in this user's private folder: not through an open or linked one", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hm-prompt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A listener nobody vetted, as another user's could be, in a folder anyone may enter.
  const open = path.join(dir, "open");
  mkdirSync(open, { mode: 0o700 });
  chmodSync(open, 0o755);
  const socketPath = path.join(open, "x.prompt.sock");
  let connections = 0;
  const foreign = net.createServer(connection => { connections++; connection.end(`${JSON.stringify({ ok: true })}\n`); });
  await new Promise<void>(resolve => foreign.listen(socketPath, resolve));
  t.after(() => foreign.close());
  assert.equal(privateSocket(socketPath), false);
  assert.equal(await sendPrompt(socketPath, PERMISSION, 1_000), null, "nothing is sent");
  // The same folder made private: it is this user's own, so the hook talks to it.
  chmodSync(open, 0o700);
  assert.equal(privateSocket(socketPath), true);
  assert.deepEqual(await sendPrompt(socketPath, PERMISSION, 1_000), { ok: true });
  // A link to it is not the folder itself, and a path with no socket is none.
  const linked = path.join(dir, "linked");
  symlinkSync(open, linked);
  assert.equal(await sendPrompt(path.join(linked, "x.prompt.sock"), PERMISSION, 1_000), null);
  assert.equal(privateSocket(path.join(open, "missing.sock")), false);
  assert.equal(connections, 1, "only the private one was reached");
});

test("a Claude session's permission prompt reaches Needs you through its MCP process, and leaves when the agent acts", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-prompt-hook-"));
  const hive = new Hive(path.join(dir, "data", "hive.db"));
  const started = startServer({ port: 0, hive });
  const port = await started.ready;
  const tmuxSession = session();
  const variables = { PATH: process.env.PATH ?? "", HOME: dir, HIVEMIND_HOME: path.join(dir, "identities"),
    HIVEMIND_URL: `http://127.0.0.1:${port}`, HIVEMIND_TMUX_SESSION: tmuxSession };
  const env = childEnv(variables);
  const registered = hive.identity.join({ role: "worker", seniority: "mid", project: "acme" });
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ["--import", path.join(root, "node_modules/tsx/dist/loader.mjs"), path.join(root, "src/cli.ts"), "mcp"], cwd: dir,
    env: childEnv({ ...variables, HIVEMIND_TOKEN: registered.token }), stderr: "pipe" });
  const call = async <T>(name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse((result.content as Array<{ type: string; text: string }>).find(x => x.type === "text")!.text) as T;
  };
  const hook = (input: string) => new Promise<{ out: string; status: number | null }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", path.join(root, "node_modules/tsx/dist/loader.mjs"), path.join(root, "src/cli.ts"),
      "prompt-hook"], { cwd: dir, env });
    let out = "";
    child.stdout.on("data", chunk => { out += String(chunk); });
    child.stderr.on("data", chunk => { out += String(chunk); });
    child.on("error", reject);
    child.on("close", status => resolve({ out, status }));
    child.stdin.end(input);
  });
  const prompts = () => hive.needsYou.view(hive.identity.getAgent("human")).projects.flatMap(group => group.items)
    .filter(item => item.kind === "prompt");
  try {
    await client.connect(transport);
    const joined = await call<{ name: string }>("join", { role: "worker", seniority: "mid", project: "acme" });
    const worker = hive.identity.getAgentByName(joined.name)!;
    // The socket is up once join answered; give the listener a moment to bind.
    for (let i = 0; i < 100 && !existsSync(promptSocketPath(tmuxSession)); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(await hook(notification({ notification_type: "idle_prompt", message: "Claude is waiting for your input" })),
      { out: "", status: 0 }, "another notification: nothing printed, nothing reported");
    assert.deepEqual(prompts(), []);
    assert.deepEqual(await hook(notification({ notification_type: "permission_prompt", message: PERMISSION })), { out: "", status: 0 },
      "the hook prints nothing and never fails Claude");
    const [item] = prompts();
    assert.deepEqual(item && [item.kind, item.agent.id, item.kind === "prompt" && item.text, item.kind === "prompt" && item.source],
      ["prompt", worker.id, PERMISSION, "hook"]);
    await call("whoami");
    assert.deepEqual(prompts(), [], "the agent acted: the prompt is behind it");
    // Outside a Hivemind session the hook does nothing and still succeeds.
    const outside = await new Promise<number | null>(resolve => {
      const child = spawn(process.execPath, ["--import", path.join(root, "node_modules/tsx/dist/loader.mjs"), path.join(root, "src/cli.ts"),
        "prompt-hook"], { cwd: dir, env: childEnv({ PATH: process.env.PATH ?? "", HOME: dir }) });
      child.on("close", resolve);
      child.stdin.end(notification({ notification_type: "permission_prompt", message: PERMISSION }));
    });
    assert.equal(outside, 0);
    assert.deepEqual(prompts(), []);
  } finally {
    await client.close(); await transport.close();
    await started.shutdown(); hive.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
