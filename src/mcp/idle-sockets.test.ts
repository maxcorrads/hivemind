import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Hive } from "../server/hive.ts";
import { startServer } from "../server/serve.ts";
import { childEnv, stopChild } from "../test-support/child-process.ts";
import { cursorIdleDirectory, privateDirectory } from "./cursor-idle.ts";
import { STALE_SOCKET_MIN_AGE_MS, removeStaleSockets } from "./idle-sockets.ts";
import { promptSocketPath } from "./prompt-hook.ts";
import { askSessionHook, sessionHookSocketPath, startSessionHookServer } from "./session-hooks.ts";

// Idle sockets outlive no process (#537): an MCP process removes its sockets when it ends, by a signal too, and one that
// starts in a Hivemind session removes those whose process is gone.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const loader = path.join(root, "node_modules/tsx/dist/loader.mjs");
const session = (cli: string) => `hm-acme-${cli}-${randomUUID().slice(0, 8)}`;
/** A socket name as Hivemind gives one, in `dir`. */
const named = (dir: string, suffix = ".sock") => path.join(dir, `${createHash("sha256").update(randomUUID()).digest("hex").slice(0, 24)}${suffix}`);
/** A folder as private as the idle directory, under /tmp so socket paths stay short. */
const privateFolder = () => mkdtempSync("/tmp/hm-idle-test-");
const until = async (check: () => boolean, what: string) => {
  for (const started = Date.now(); !check(); await new Promise(resolve => setTimeout(resolve, 50)))
    if (Date.now() - started > 10_000) assert.fail(`timed out waiting for ${what}`);
};
const longAgo = (file: string) => { const then = new Date(Date.now() - STALE_SOCKET_MIN_AGE_MS - 60_000); utimesSync(file, then, then); };

/** A socket file nobody listens on, as an MCP process killed outright leaves it. */
async function staleSocket(file: string): Promise<void> {
  const bound = `${file}.binding`;
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(bound, resolve));
  renameSync(bound, file);
  await new Promise(resolve => server.close(resolve));
}

/** A process that serves the three kinds of idle socket at `sockets` (hooks, Cursor's, prompt) until it is ended. */
function serving(sockets: [string, string, string], options: { exit?: number; handleSigterm?: boolean } = {}):
  { child: ChildProcess; ready: Promise<void>; ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }> } {
  const module = (name: string) => JSON.stringify(pathToFileURL(path.join(root, "src/mcp", name)).href);
  const code = `
    const { startSessionHookServer } = await import(${module("session-hooks.ts")});
    const { startCursorIdleServer } = await import(${module("cursor-idle.ts")});
    const { startPromptListener } = await import(${module("prompt-hook.ts")});
    const [hooks, cursor, prompt] = ${JSON.stringify(sockets)};
    const servers = [startSessionHookServer(hooks, { claudeStop: () => true, turnEnded: () => undefined }),
      startCursorIdleServer(cursor, async () => null), startPromptListener(prompt, async () => undefined)];
    await Promise.all(servers.map(server => server.listening));
    ${options.handleSigterm ? `process.on("SIGTERM", () => console.log("handled"));` : ""}
    ${options.exit !== undefined ? `process.exit(${options.exit});` : ""}
    console.log("ready");
    setInterval(() => undefined, 1_000);`;
  const child = spawn(process.execPath, ["--import", loader, "--input-type=module", "-e", code],
    { env: childEnv({ PATH: process.env.PATH ?? "" }), stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", chunk => { out += String(chunk); if (out.includes("ready")) resolve(); });
    child.on("exit", () => reject(new Error("exited before it was ready")));
  });
  ready.catch(() => undefined);
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
    child.on("exit", (code, signal) => resolve({ code, signal })));
  return { child, ready, ended };
}

test("a process ended by SIGHUP, SIGINT, SIGTERM or process.exit removes the sockets it serves, and ends as it would have", { timeout: 60_000 }, async t => {
  const dir = privateFolder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
    const sockets: [string, string, string] = [named(dir), named(dir), named(dir, ".prompt.sock")];
    const served = serving(sockets);
    t.after(() => stopChild(served.child, { signal: "SIGKILL" }));
    await served.ready;
    assert.ok(sockets.every(file => existsSync(file)), `${signal}: listening`);
    served.child.kill(signal);
    assert.deepEqual(await served.ended, { code: null, signal }, `${signal}: still killed by the signal`);
    assert.deepEqual(sockets.filter(file => existsSync(file)), [], `${signal}: no socket left`);
  }
  const sockets: [string, string, string] = [named(dir), named(dir), named(dir, ".prompt.sock")];
  const exiting = serving(sockets, { exit: 3 });
  assert.deepEqual(await exiting.ended, { code: 3, signal: null });
  assert.deepEqual(sockets.filter(file => existsSync(file)), [], "process.exit: no socket left");
});

test("a process that handles the signal itself keeps serving, and a socket a replacement bound at the path stays", { timeout: 30_000 }, async t => {
  const dir = privateFolder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sockets: [string, string, string] = [named(dir), named(dir), named(dir, ".prompt.sock")];
  const served = serving(sockets, { handleSigterm: true });
  t.after(() => stopChild(served.child, { signal: "SIGKILL" }));
  await served.ready;
  served.child.kill("SIGTERM");
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(served.child.exitCode ?? served.child.signalCode, null, "its own handler kept it running");
  assert.deepEqual(await askSessionHook(sockets[0], { op: "claude-stop", stopHookActive: false }, 2_000), { block: true }, "and serving");
  // A replacement process for the session binds the hooks' path afresh; the older one's end leaves that socket.
  const replacement = startSessionHookServer(sockets[0], { claudeStop: () => false, turnEnded: () => undefined });
  t.after(() => replacement.close());
  await replacement.listening;
  served.child.kill("SIGHUP");
  assert.deepEqual(await served.ended, { code: null, signal: "SIGHUP" });
  assert.deepEqual(sockets.filter(file => existsSync(file)), [sockets[0]], "only the replacement's socket");
  assert.deepEqual(await askSessionHook(sockets[0], { op: "claude-stop", stopHookActive: false }, 2_000), { block: false }, "it answers");
});

test("a sweep removes only Hivemind's sockets that nobody listens on, at least a minute old, in a private folder", async t => {
  const dir = privateFolder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const live = named(dir);
  const server = startSessionHookServer(live, { claudeStop: () => true, turnEnded: () => undefined });
  t.after(() => server.close());
  await server.listening;
  const stale = named(dir), stalePrompt = named(dir, ".prompt.sock"), young = named(dir), other = path.join(dir, "notes.sock");
  const plain = named(dir);
  for (const file of [stale, stalePrompt, young, other]) await staleSocket(file);
  writeFileSync(plain, "not a socket");
  for (const file of [live, stale, stalePrompt, other, plain]) longAgo(file);

  assert.deepEqual(await removeStaleSockets(dir), [stale, stalePrompt].sort());
  assert.deepEqual([live, young, other, plain].filter(file => existsSync(file)), [live, young, other, plain], "the rest stays");
  assert.deepEqual(await askSessionHook(live, { op: "claude-stop", stopHookActive: false }, 2_000), { block: true }, "the live socket still answers");
  assert.deepEqual(await removeStaleSockets(dir), [], "nothing more to remove");

  // Never outside this user's private folder, and never one made for the sweep.
  const open = privateFolder();
  t.after(() => rmSync(open, { recursive: true, force: true }));
  const exposed = named(open);
  await staleSocket(exposed);
  longAgo(exposed);
  chmodSync(open, 0o755);
  assert.deepEqual(await removeStaleSockets(open), []);
  const linked = `${open}-link`;
  symlinkSync(open, linked);
  t.after(() => rmSync(linked, { force: true }));
  chmodSync(open, 0o700);
  assert.deepEqual(await removeStaleSockets(linked), [], "a link to the folder");
  assert.ok(existsSync(exposed));
  const missing = path.join(dir, "missing");
  assert.deepEqual(await removeStaleSockets(missing), []);
  assert.equal(existsSync(missing), false, "the sweep makes no folder");
});

test("an MCP process removes stale sockets when it starts in a Hivemind session, and its own when tmux's SIGHUP ends it",
  { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hive-idle-sockets-"));
    const home = path.join(dir, "home");
    mkdirSync(home, { recursive: true });
    const hive = new Hive(path.join(dir, "data", "hive.db"));
    const started = startServer({ port: 0, hive });
    const port = await started.ready;
    // What an MCP process of another session, killed outright, left in this user's idle directory.
    privateDirectory(cursorIdleDirectory());
    const gone = sessionHookSocketPath(session("gone"));
    await staleSocket(gone);
    longAgo(gone);
    const tmuxSession = session("claude");
    const own = [sessionHookSocketPath(tmuxSession), promptSocketPath(tmuxSession)];
    const client = new Client({ name: "claude-code", version: "1.0.0" });
    const transport = new StdioClientTransport({ command: process.execPath,
      args: ["--import", loader, path.join(root, "src/cli.ts"), "mcp"], cwd: dir, stderr: "pipe",
      env: childEnv({ PATH: process.env.PATH ?? "", HOME: home, HIVEMIND_HOME: path.join(dir, "identities"),
        HIVEMIND_URL: `http://127.0.0.1:${port}`, HIVEMIND_TOKEN: hive.identity.join({ role: "worker", seniority: "mid", project: "acme" }).token,
        HIVEMIND_TMUX_SESSION: tmuxSession }) });
    try {
      await client.connect(transport);
      await until(() => !existsSync(gone), "the stale socket to be removed");
      const joined = await client.callTool({ name: "join", arguments: { role: "worker", seniority: "mid", project: "acme" } });
      assert.notEqual(joined.isError, true, JSON.stringify(joined));
      await until(() => own.every(file => existsSync(file)), "the session's sockets");
      const pid = transport.pid!;
      process.kill(pid, "SIGHUP");
      await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, "the MCP process to end");
      assert.deepEqual(own.filter(file => existsSync(file)), [], "it removed its sockets");
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      for (const file of [gone, ...own]) rmSync(file, { force: true });
      await started.shutdown(); hive.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
