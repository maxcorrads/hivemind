import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { PingRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { Hive } from "../server/hive.ts";
import { startServer } from "../server/serve.ts";
import { childEnv, stopProcessGroup } from "../test-support/child-process.ts";
import { MCP_PARENT_CHECK_MS } from "./client-watch.ts";

// A joined MCP process must exit once its client is gone, so its agent stops looking online with nobody listening (#439).

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const mcpArgs = ["--import", path.join(root, "node_modules/tsx/dist/loader.mjs"), path.join(root, "src/cli.ts"), "mcp"];
/**
 * `node -e LAUNCHER <label> <command> <args…>` starts the command on this process's stdio, reports `launched
 * <label>=<pid>` on stderr and stays alive. It then closes its own stdout and stderr, so the test's ends of those pipes
 * end exactly when the MCP process exits.
 */
const LAUNCHER = `const [label, command, ...args] = process.argv.slice(1);
const child = require("node:child_process").spawn(command, args, { stdio: "inherit" });
require("node:fs").writeSync(2, "launched " + label + "=" + child.pid + "\\n");
require("node:fs").closeSync(1);
require("node:fs").closeSync(2);
setInterval(() => {}, 60_000);`;

/** The client end of an MCP stdio connection over pipes the test owns, so the test decides how the client goes away. */
class PipeTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private readonly buffer = new ReadBuffer();
  constructor(private readonly input: Writable, private readonly output: Readable) {}
  async start() {
    this.output.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) this.onmessage?.(message);
    });
  }
  async send(message: JSONRPCMessage) { this.input.write(serializeMessage(message)); }
  async close() { this.onclose?.(); }
}

async function until(check: () => boolean, what: string, ms = 5_000) {
  const deadline = performance.now() + ms;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) => (result.content as Array<{ type: string; text: string }>)
  .filter(item => item.type === "text").map(item => item.text).join("\n");

/** A test-owned MCP client over the given pipes; it counts the pings the MCP process sends it. */
async function connect(t: TestContext, input: Writable, output: Readable) {
  const client = new Client({ name: "client-gone-fixture", version: "1" });
  const pings = { count: 0 };
  client.setRequestHandler(PingRequestSchema, () => { pings.count += 1; return {}; });
  t.after(() => client.close());
  await client.connect(new PipeTransport(input, output));
  return { client, pings };
}

/** Starts MCP processes in their own process groups and stops every group, launchers included, after the test. */
function processes(t: TestContext, cwd: string, env: NodeJS.ProcessEnv) {
  const groups: Array<{ pid: number; exited: Promise<unknown> }> = [];
  t.after(async () => { for (const group of groups) await stopProcessGroup(group.pid, group.exited, { graceMs: 2_000 }); });
  return (args: string[]) => {
    const child: ChildProcessWithoutNullStreams = spawn(process.execPath, args, { cwd, env: childEnv(env), stdio: "pipe", detached: true });
    const exited = once(child, "exit").catch(() => undefined);
    if (child.pid) groups.push({ pid: child.pid, exited });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    return { child, stderr: () => stderr };
  };
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-client-gone-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const server = startServer({ hive, port: 0, telegram: false });
  const port = await server.ready;
  // Hooks run in the order they are added: the processes stop before the server does.
  const launch = processes(t, dir, { PATH: process.env.PATH ?? "", HIVEMIND_HOME: path.join(dir, "client"),
    HIVEMIND_URL: `http://127.0.0.1:${port}` });
  t.after(async () => { await server.shutdown(); hive.close(); rmSync(dir, { recursive: true, force: true }); });
  const activity = (id: string) => hive.activity.forAgent(hive.identity.getAgent(id)).state;
  return {
    hive, activity,
    /** The MCP entry point as a direct child of the test, with pipes for stdio. */
    mcp: () => launch(mcpArgs),
    /**
     * The MCP entry point two launchers down: holder, then parent, then the MCP process, all on the test's pipes. When
     * the parent dies, the holder keeps the shared stdin open, as a client's other processes can.
     */
    async mcpThroughParent() {
      const holder = launch(["-e", LAUNCHER, "parent", process.execPath, "-e", LAUNCHER, "mcp", process.execPath, ...mcpArgs]);
      const pid = (label: string) => Number(new RegExp(`launched ${label}=(\\d+)`).exec(holder.stderr())?.[1]);
      await until(() => pid("parent") > 0 && pid("mcp") > 0, "the launchers start the MCP process");
      return { ...holder, parent: pid("parent"), mcp: pid("mcp") };
    },
    /** Joins as a worker and leaves a wait in flight, held by the server. */
    async joinAndWait(client: Client) {
      const joined = await client.callTool({ name: "join", arguments: { role: "worker", seniority: "mid", project: "acme" } });
      assert.notEqual(joined.isError, true, JSON.stringify(joined));
      const worker = hive.identity.getAgentByName((JSON.parse(textOf(joined)) as { name: string }).name)!;
      // The client gets no answer: the process exits, or the test closes the client.
      void client.callTool({ name: "wait", arguments: {} }).catch(() => undefined);
      await until(() => activity(worker.id) === "ready", "the server holds the wait");
      return worker;
    },
    /** The server ended the aborted wait, and the presence sweep marks the agent offline. */
    async assertGoneOffline(id: string) {
      await until(() => activity(id) !== "ready", "the server ends the aborted wait", 2_000);
      hive.identity.sweepPresence(0);
      assert.equal(hive.identity.getAgent(id).online, false, "no wait keeps the agent present");
      assert.equal(activity(id), "offline");
    },
  };
}

test("a joined MCP process exits when its client closes stdin, and its wait ends on the server", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const { child, stderr } = f.mcp();
  const { client } = await connect(t, child.stdin, child.stdout);
  const worker = await f.joinAndWait(client);
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  const started = performance.now();
  child.stdin.end();
  const [code, signal] = await exited.catch(error => assert.fail(`still running 5 s after stdin closed: ${error}\n${stderr()}`));
  assert.deepEqual([code, signal], [0, null], stderr());
  assert.ok(performance.now() - started < 3_000, "exits within the shutdown grace");
  assert.doesNotMatch(stderr(), /client is gone/, "closing stdin is the normal shutdown: nothing to report");
  await f.assertGoneOffline(worker.id);
});

test("a joined MCP process keeps serving when only a launcher between it and its client exits", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const mcp = await f.mcpThroughParent();
  const { client, pings } = await connect(t, mcp.child.stdin, mcp.child.stdout);
  const worker = await f.joinAndWait(client);
  process.kill(mcp.parent, "SIGKILL");
  await until(() => pings.count === 1, "the MCP process asks its client after its parent changed");
  assert.match(textOf(await client.callTool({ name: "whoami", arguments: {} })), new RegExp(worker.name), "it still serves tools");
  // A whole check later: the new parent was adopted, so nothing asks again and nothing exits.
  await new Promise(resolve => setTimeout(resolve, MCP_PARENT_CHECK_MS + 500));
  assert.equal(pings.count, 1);
  assert.doesNotThrow(() => process.kill(mcp.mcp, 0), "the MCP process is still running");
  assert.equal(f.activity(worker.id), "ready", "its wait is still held");
  assert.equal(mcp.child.stdout.readableEnded, false);
});

test("a joined MCP process exits when its parent dies and its client no longer reads, while stdin stays open", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const mcp = await f.mcpThroughParent();
  const { client } = await connect(t, mcp.child.stdin, mcp.child.stdout);
  const worker = await f.joinAndWait(client);
  // The client is gone but something still holds stdin: only the parent check, and the ping it sends, can tell.
  mcp.child.stdout.destroy();
  const exited = once(mcp.child.stderr, "end", { signal: AbortSignal.timeout(10_000) });
  process.kill(mcp.parent, "SIGKILL");
  await exited.catch(error => assert.fail(`still running 10 s after its parent died: ${error}\n${mcp.stderr()}`));
  assert.match(mcp.stderr(), /the MCP client is gone \(stdout-error\)/, "the ping found nobody reading");
  await f.assertGoneOffline(worker.id);
});

test("a joined MCP process exits cleanly, without a crash, when writing to its client fails", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const { child, stderr } = f.mcp();
  const { client } = await connect(t, child.stdin, child.stdout);
  const worker = await f.joinAndWait(client);
  // The client stops reading: the wait's answer to the next mail hits a closed pipe (EPIPE).
  child.stdout.destroy();
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  const human = f.hive.identity.getAgent("human");
  f.hive.messages.postMessage(human, { channel: f.hive.channels.openDm(human, worker.name).id, body: "Mail nobody reads" });
  const [code, signal] = await exited.catch(error => assert.fail(`still running 5 s after its stdout broke: ${error}\n${stderr()}`));
  assert.deepEqual([code, signal], [0, null], stderr());
  assert.match(stderr(), /the MCP client is gone \(stdout-error\)/);
  assert.equal(f.hive.inbox.status(worker.id).acknowledgedMessages, 0, "the undelivered mail stays unacknowledged for the next session");
});

test("a join queued behind another never starts once the client is gone, and the one in flight is aborted", { timeout: 30_000 }, async t => {
  // A stand-in hive that holds the first join and counts every join it is asked for.
  const joins: Array<{ body: string; aborted: boolean; response: ServerResponse }> = [];
  const hive = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/api/agent/join") { response.writeHead(404).end("{}"); return; }
    let body = "";
    request.on("data", chunk => { body += String(chunk); });
    request.on("end", () => {
      const join = { body, aborted: false, response };
      response.on("close", () => { if (!response.writableEnded) join.aborted = true; });
      joins.push(join);
    });
  });
  await new Promise<void>(resolve => hive.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-client-gone-join-"));
  const launch = processes(t, dir, { PATH: process.env.PATH ?? "", HIVEMIND_HOME: path.join(dir, "client"),
    HIVEMIND_URL: `http://127.0.0.1:${(hive.address() as AddressInfo).port}` });
  t.after(async () => {
    await new Promise(resolve => { hive.closeAllConnections(); hive.close(resolve); });
    rmSync(dir, { recursive: true, force: true });
  });
  const { child, stderr } = launch(mcpArgs);
  const { client } = await connect(t, child.stdin, child.stdout);
  void client.callTool({ name: "join", arguments: { role: "worker" } }).catch(() => undefined);
  await until(() => joins.length === 1, "the first join reaches the hive");
  // Queued behind the first: started late, it could replace a live session or spend a claim while this process exits.
  void client.callTool({ name: "join", arguments: { role: "worker", resume: "Someone" } }).catch(() => undefined);
  await new Promise(resolve => setTimeout(resolve, 100));
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  child.stdin.end();
  // Give an unaborted first join the chance to fail, which is when a queued join would start.
  await until(() => joins[0]!.aborted, "the join in flight is aborted", 500).catch(() => joins[0]!.response.writeHead(500).end("{}"));
  const [code] = await exited.catch(error => assert.fail(`still running 5 s after stdin closed: ${error}\n${stderr()}`));
  assert.equal(code, 0, stderr());
  assert.equal(joins.length, 1, "the queued join never reached the hive");
  assert.equal(joins[0]!.aborted, true, "the join in flight was aborted");
});
