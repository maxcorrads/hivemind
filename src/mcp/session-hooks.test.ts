import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Hive } from "../server/hive.ts";
import { startServer } from "../server/serve.ts";
import { childEnv } from "../test-support/child-process.ts";
import { CLAUDE_STOP_REASON, askSessionHook, sessionHookSocketPath, startSessionHookServer } from "./session-hooks.ts";

// Keeping agents listening (#463), end to end: a real MCP process, the real hook commands, a real server.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cli = (subcommand: string) => [process.execPath, ["--import", path.join(root, "node_modules/tsx/dist/loader.mjs"), path.join(root, "src/cli.ts"), subcommand]] as const;
const session = (cli: string) => `hm-acme-${cli}-${randomUUID().slice(0, 8)}`;
const until = async (check: () => boolean, what: string) => {
  for (const started = Date.now(); !check(); await new Promise(resolve => setTimeout(resolve, 50)))
    if (Date.now() - started > 10_000) assert.fail(`timed out waiting for ${what}`);
};

test("the hooks' socket answers one request per connection; a replacement's socket survives the older process, and is bound again once gone", async () => {
  const socketPath = sessionHookSocketPath(session("socket"));
  let ended = 0;
  const older = startSessionHookServer(socketPath, { claudeStop: active => !active, turnEnded: () => { ended += 1; } });
  await older.listening;
  assert.deepEqual(await askSessionHook(socketPath, { op: "claude-stop", stopHookActive: false }), { block: true });
  assert.deepEqual(await askSessionHook(socketPath, { op: "claude-stop", stopHookActive: true }), { block: false });
  assert.deepEqual(await askSessionHook(socketPath, { op: "turn-ended" }), { ok: true });
  assert.equal(ended, 1);
  assert.equal(older.orphaned(), false);
  const replacement = startSessionHookServer(socketPath, { claudeStop: () => true, turnEnded: () => undefined });
  try {
    await replacement.listening;
    older.close();
    assert.ok(existsSync(socketPath), "the older process removed only its own socket");
    assert.equal(older.orphaned(), false, "closed: never bound again");
    assert.deepEqual(await askSessionHook(socketPath, { op: "claude-stop", stopHookActive: true }), { block: true }, "the replacement answers");
  } finally {
    replacement.close();
  }
  assert.equal(existsSync(socketPath), false);
  assert.equal(await askSessionHook(socketPath, { op: "turn-ended" }, 1_000), null, "nobody listens after close");
  // A process whose path a replacement took, and that replacement then left: the path is gone, so it may listen again.
  const kept = startSessionHookServer(socketPath, { claudeStop: () => true, turnEnded: () => undefined });
  await kept.listening;
  rmSync(socketPath);
  assert.equal(kept.orphaned(), true);
  kept.close();
});

test("Claude's Stop hook keeps a joined agent waiting, lets it stop when told to, and Codex's notify reports its finished turn",
  { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hive-session-hooks-"));
    const home = path.join(dir, "home");
    mkdirSync(home, { recursive: true });
    const hive = new Hive(path.join(dir, "data", "hive.db"));
    const started = startServer({ port: 0, hive });
    const port = await started.ready;
    const clients: Array<{ client: Client; transport: StdioClientTransport }> = [];
    const connect = async (name: string, token: string, tmuxSession: string) => {
      const client = new Client({ name, version: "1.0.0" });
      const [command, args] = cli("mcp");
      const transport = new StdioClientTransport({ command, args: [...args], cwd: dir, stderr: "pipe",
        env: childEnv({ PATH: process.env.PATH ?? "", HOME: home, HIVEMIND_HOME: path.join(dir, "identities"),
          HIVEMIND_URL: `http://127.0.0.1:${port}`, HIVEMIND_TOKEN: token, HIVEMIND_TMUX_SESSION: tmuxSession }) });
      clients.push({ client, transport });
      await client.connect(transport);
      return client;
    };
    const call = async <T>(client: Client, name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      return JSON.parse((result.content as Array<{ type: string; text: string }>).find(x => x.type === "text")!.text) as T;
    };
    /** Runs a hook command as its CLI does: the event on stdin (Claude) or as the last argument (Codex). */
    const run = (subcommand: string, tmuxSession: string, input: { stdin?: string; args?: string[] }) => new Promise<string>((resolve, reject) => {
      const [command, args] = cli(subcommand);
      const child = spawn(command, [...args, ...(input.args ?? [])], { cwd: dir,
        env: childEnv({ PATH: process.env.PATH ?? "", HOME: home, CODEX_HOME: path.join(home, ".codex"), HIVEMIND_TMUX_SESSION: tmuxSession }) });
      let out = "";
      child.stdout.on("data", chunk => { out += String(chunk); });
      child.on("error", reject);
      child.on("close", () => resolve(out.trim()));
      child.stdin.end(input.stdin ?? "");
    });
    const stopHook = async (tmuxSession: string, active: boolean) =>
      JSON.parse(await run("claude-stop-hook", tmuxSession, { stdin: JSON.stringify({ hook_event_name: "Stop", stop_hook_active: active }) })) as
        Record<string, string>;
    const human = hive.identity.getAgent("human");
    /** Mail for `name`, and whether the server now takes its last activity for a finished turn (stalled a minute later). */
    const mail = (name: string) => hive.messages.postMessage(human, { channel: hive.channels.openDm(human, name).id, body: "An invented question; no external effects" });
    const turnEnded = (name: string) => hive.activity.stall(hive.identity.getAgentByName(name)!, Date.now() + 61_000)?.turnEnded === true;
    try {
      const claudeSession = session("claude");
      const claude = await connect("claude-code", hive.identity.join({ role: "worker", seniority: "mid", project: "acme" }).token, claudeSession);
      assert.deepEqual(await stopHook(claudeSession, false), {}, "before join this is no Hivemind agent yet: its turn ends");
      const { name } = await call<{ name: string }>(claude, "join", { role: "worker", seniority: "mid", project: "acme" });

      assert.deepEqual(await stopHook(claudeSession, false), { decision: "block", reason: CLAUDE_STOP_REASON }, "no wait in flight");
      assert.deepEqual(await stopHook(claudeSession, true), {}, "ended again with no mail read since: told to stop, or a loop");

      // A wait in flight is listening; mail read through it is new work, so ending the turn after it is blocked again.
      const waiting = call<{ delivery: { id: string } }>(claude, "wait");
      await new Promise(resolve => setTimeout(resolve, 1_000));
      assert.deepEqual(await stopHook(claudeSession, false), {});
      mail(name);
      const delivered = await waiting;
      await call(claude, "ack_delivery", { deliveryId: delivered.delivery.id });
      assert.deepEqual(await stopHook(claudeSession, true), { decision: "block", reason: CLAUDE_STOP_REASON });
      assert.equal(turnEnded(name), false, "a blocked stop ends no turn");
      assert.deepEqual(await stopHook(claudeSession, true), {});
      // The turn that was let end is reported: mail that comes now makes the agent stalled a minute later, not five.
      mail(name);
      await until(() => turnEnded(name), "the server to hear the turn ended");

      // It calls wait but never acknowledges, so the same batch comes back with the same delivery: new mail the first
      // time, so ending the turn after it is blocked once; each replay after that is the same mail, and the turn ends.
      const offered = await call<{ delivery: { id: string } }>(claude, "wait");
      assert.deepEqual(await stopHook(claudeSession, true), { decision: "block", reason: CLAUDE_STOP_REASON });
      for (let replay = 0; replay < 2; replay += 1) {
        const again = await call<{ delivery: { id: string } }>(claude, "wait");
        assert.equal(again.delivery.id, offered.delivery.id, "redelivered");
        assert.deepEqual(await stopHook(claudeSession, true), {}, "the same mail is no new work");
      }
      // Joined again with the same session key: the block stands.
      await call(claude, "join", { role: "worker", seniority: "mid", project: "acme" });
      assert.deepEqual(await stopHook(claudeSession, true), {});

      // Codex: its notify after a turn, with the JSON as the last argument.
      const codexSession = session("codex");
      const codex = await connect("codex-mcp-client", hive.identity.join({ role: "worker", seniority: "mid", project: "acme" }).token, codexSession);
      const joined = await call<{ name: string }>(codex, "join", { role: "worker", seniority: "mid", project: "acme" });
      mail(joined.name);
      assert.equal(turnEnded(joined.name), false);
      await run("codex-notify", codexSession, { args: [JSON.stringify({ type: "agent-turn-complete", "turn-id": "t1", "last-assistant-message": "Done." })] });
      await until(() => turnEnded(joined.name), "the server to hear Codex's turn ended");
    } finally {
      for (const { client, transport } of clients) { await client.close(); await transport.close(); }
      await started.shutdown(); hive.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
