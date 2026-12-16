import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { Hive } from "../server/hive.ts";
import { startServer } from "../server/serve.ts";
import { childEnv } from "../test-support/child-process.ts";

// A joined MCP process must exit once its client is gone, so its agent stops looking online with nobody listening (#439).

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const mcpArgs = ["--import", path.join(root, "node_modules/tsx/dist/loader.mjs"), path.join(root, "src/cli.ts"), "mcp"];
/**
 * Starts the command in its arguments on this process's stdio, reports its pid on stderr and stays alive. It closes its
 * own stdout, so the test's end of that pipe ends exactly when the MCP process exits.
 */
const LAUNCHER = `const [command, ...args] = process.argv.slice(1);
const child = require("node:child_process").spawn(command, args, { stdio: "inherit" });
require("node:fs").closeSync(1);
process.stderr.write("launched=" + child.pid + "\\n");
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

async function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-client-gone-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const server = startServer({ hive, port: 0, telegram: false });
  const port = await server.ready;
  const env = childEnv({ PATH: process.env.PATH ?? "", HIVEMIND_HOME: path.join(dir, "client"), HIVEMIND_URL: `http://127.0.0.1:${port}` });
  const clients: Client[] = [];
  const processes: number[] = [];
  let stderr = "";
  t.after(async () => {
    for (const pid of processes) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    for (const client of clients) await client.close();
    await server.shutdown(); hive.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const watch = (child: ChildProcessWithoutNullStreams) => {
    processes.push(child.pid!);
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    return child;
  };
  const activity = (id: string) => hive.activity.forAgent(hive.identity.getAgent(id)).state;
  return {
    hive, activity,
    get stderr() { return stderr; },
    /** The MCP entry point as a direct child of the test, with pipes for stdio. */
    mcp: () => watch(spawn(process.execPath, mcpArgs, { cwd: dir, env, stdio: "pipe" })),
    /**
     * The MCP entry point two launchers down: holder, then parent, then the MCP process, all on the test's pipes. When
     * the parent dies, the holder keeps the shared stdin open, as a client's other processes can.
     */
    async mcpThroughParent() {
      const holder = watch(spawn(process.execPath, ["-e", LAUNCHER, process.execPath, "-e", LAUNCHER, process.execPath, ...mcpArgs],
        { cwd: dir, env, stdio: "pipe" }));
      await until(() => (stderr.match(/launched=\d+/g) ?? []).length === 2, "the launchers start the MCP process");
      const [parent, mcp] = [...stderr.matchAll(/launched=(\d+)/g)].map(match => Number(match[1]));
      processes.push(parent!, mcp!);
      return { holder, parent: parent! };
    },
    /** Joins as a worker over the given pipes and leaves a wait in flight, held by the server. */
    async joinAndWait(input: Writable, output: Readable) {
      const client = new Client({ name: "client-gone-fixture", version: "1" });
      clients.push(client);
      await client.connect(new PipeTransport(input, output));
      const joined = await client.callTool({ name: "join", arguments: { role: "worker", seniority: "mid", project: "acme" } });
      assert.notEqual(joined.isError, true, JSON.stringify(joined));
      const name = (JSON.parse((joined.content as Array<{ text: string }>)[0]!.text) as { name: string }).name;
      const worker = hive.identity.getAgentByName(name)!;
      // The client never gets an answer: the process exits, or the test closes the client.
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
  const child = f.mcp();
  const worker = await f.joinAndWait(child.stdin, child.stdout);
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  const started = performance.now();
  child.stdin.end();
  const [code, signal] = await exited.catch(error => assert.fail(`still running 5 s after stdin closed: ${error}\n${f.stderr}`));
  assert.deepEqual([code, signal], [0, null], f.stderr);
  assert.ok(performance.now() - started < 3_000, "exits within the shutdown grace");
  assert.doesNotMatch(f.stderr, /client is gone/, "closing stdin is the normal shutdown: nothing to report");
  await f.assertGoneOffline(worker.id);
});

test("a joined MCP process exits when its parent dies while stdin stays open", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const { holder, parent } = await f.mcpThroughParent();
  const worker = await f.joinAndWait(holder.stdin, holder.stdout);
  const exited = once(holder.stdout, "end", { signal: AbortSignal.timeout(10_000) });
  process.kill(parent, "SIGKILL");
  await exited.catch(error => assert.fail(`still running 10 s after its parent died: ${error}\n${f.stderr}`));
  assert.match(f.stderr, /the MCP client is gone \(parent-exit\)/, "stdin stayed open: the parent check noticed");
  await f.assertGoneOffline(worker.id);
  holder.stdin.end();
});

test("a joined MCP process exits cleanly, without a crash, when writing to its client fails", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const child = f.mcp();
  const worker = await f.joinAndWait(child.stdin, child.stdout);
  // The client stops reading: the wait's answer to the next mail hits a closed pipe (EPIPE).
  child.stdout.destroy();
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  const human = f.hive.identity.getAgent("human");
  f.hive.messages.postMessage(human, { channel: f.hive.channels.openDm(human, worker.name).id, body: "Mail nobody reads" });
  const [code, signal] = await exited.catch(error => assert.fail(`still running 5 s after its stdout broke: ${error}\n${f.stderr}`));
  assert.deepEqual([code, signal], [0, null], f.stderr);
  assert.match(f.stderr, /the MCP client is gone \(stdout-error\)/);
  assert.equal(f.hive.inbox.status(worker.id).acknowledgedMessages, 0, "the undelivered mail stays unacknowledged for the next session");
  child.stdin.end();
});
