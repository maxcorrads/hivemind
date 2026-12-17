import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync,
  writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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
import { cursorIdleDirectory } from "./cursor-idle.ts";
import { ownName, removeStaleSockets, sweepLater } from "./idle-sockets.ts";
import { promptSocketPath } from "./prompt-hook.ts";
import { askSessionHook, sessionHookSocketPath, startSessionHookServer } from "./session-hooks.ts";

// Idle sockets outlive no process (#537): an MCP process removes its sockets when it ends, by a signal too, never a
// socket a newer process published at the path, and one that starts in a Hivemind session removes those of processes
// that have ended.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const loader = path.join(root, "node_modules/tsx/dist/loader.mjs");
const session = (cli: string) => `hm-acme-${cli}-${randomUUID().slice(0, 8)}`;
/** A socket name as Hivemind gives one, in `dir`. */
const named = (dir: string, suffix = ".sock") => path.join(dir, `${createHash("sha256").update(randomUUID()).digest("hex").slice(0, 24)}${suffix}`);
/** The three kinds of idle socket a process serves: the hooks', Cursor's and the prompt hook's. */
const three = (dir: string): [string, string, string] => [named(dir), named(dir), named(dir, ".prompt.sock")];
/** A folder as private as the idle directory, under /tmp so socket paths stay short. */
const privateFolder = () => mkdtempSync("/tmp/hm-idle-test-");
const listing = (dir: string) => readdirSync(dir).sort();
const until = async (check: () => boolean, what: string) => {
  for (const started = Date.now(); !check(); await new Promise(resolve => setTimeout(resolve, 50)))
    if (Date.now() - started > 10_000) assert.fail(`timed out waiting for ${what}`);
};
const longAgo = (file: string) => { const then = new Date(Date.now() - 3_600_000); utimesSync(file, then, then); };
const hooks = (block: boolean) => ({ claudeStop: () => block, turnEnded: () => undefined });
const asked = (socketPath: string) => askSessionHook(socketPath, { op: "claude-stop", stopHookActive: false }, 2_000);

/** A socket file nobody listens on. */
async function deadSocket(file: string): Promise<void> {
  const bound = `${file}.binding`;
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(bound, resolve));
  renameSync(bound, file);
  await new Promise(resolve => server.close(resolve));
}

/** The pid of a process that has ended. */
async function endedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", env: childEnv() });
  await new Promise(resolve => child.on("exit", resolve));
  return child.pid!;
}

/** What process `pid`, killed outright, leaves of the socket it published at `socketPath`: the file, also under its own name. */
async function leftBehind(socketPath: string, pid: number): Promise<string> {
  const own = ownName(socketPath, pid);
  await deadSocket(own);
  linkSync(own, socketPath);
  return own;
}

/** Wraps node:fs's lstatSync, for the named imports of the code under test too, until the returned function restores it. */
function wrapLstat(wrap: (original: typeof fs.lstatSync) => (...args: Parameters<typeof fs.lstatSync>) => ReturnType<typeof fs.lstatSync>): () => void {
  const mutable = fs as unknown as { lstatSync: unknown };
  const original = fs.lstatSync;
  mutable.lstatSync = wrap(original);
  syncBuiltinESMExports();
  return () => { mutable.lstatSync = original; syncBuiltinESMExports(); };
}

type Ended = { code: number | null; signal: NodeJS.Signals | null };

/**
 * A process that serves the three kinds of idle socket at `sockets` until it is ended. `sigterm`: its own SIGTERM
 * listener, lasting or one-shot, added before its sockets start (`handlerFirst`) or once they listen. `onStdinEnd`: what
 * it does when its stdin ends, exit or let its event loop run out.
 */
function serving(sockets: [string, string, string], options: { exit?: number; exitAtOnce?: boolean; sigterm?: "on" | "once";
  handlerFirst?: boolean; onStdinEnd?: "exit" | "return" } = {}):
  { child: ChildProcess; ready: Promise<void>; said(text: string): Promise<void>; ended: Promise<Ended> } {
  const module = (name: string) => JSON.stringify(pathToFileURL(path.join(root, "src/mcp", name)).href);
  const handler = options.sigterm ? `process.${options.sigterm}("SIGTERM", () => console.log("handled"));` : "";
  const code = `
    ${options.handlerFirst ? handler : ""}
    const { startSessionHookServer } = await import(${module("session-hooks.ts")});
    const { startCursorIdleServer } = await import(${module("cursor-idle.ts")});
    const { startPromptListener } = await import(${module("prompt-hook.ts")});
    const [hooks, cursor, prompt] = ${JSON.stringify(sockets)};
    const servers = [startSessionHookServer(hooks, { claudeStop: () => true, turnEnded: () => undefined }),
      startCursorIdleServer(cursor, async () => null), startPromptListener(prompt, async () => undefined)];
    ${options.exitAtOnce ? "process.exit(0);" : ""}
    await Promise.all(servers.map(server => server.listening));
    ${options.handlerFirst ? "" : handler}
    ${options.exit !== undefined ? `process.exit(${options.exit});` : ""}
    console.log("ready");
    const alive = setInterval(() => undefined, 1_000);
    ${options.onStdinEnd === "exit" ? `process.stdin.on("end", () => process.exit(0)); process.stdin.resume();` : ""}
    ${options.onStdinEnd === "return" ? `process.stdin.on("end", () => clearInterval(alive)); process.stdin.resume();` : ""}`;
  const child = spawn(process.execPath, ["--import", loader, "--input-type=module", "-e", code],
    { env: childEnv({ PATH: process.env.PATH ?? "" }), stdio: [options.onStdinEnd ? "pipe" : "ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout!.on("data", chunk => { out += String(chunk); });
  const said = (text: string) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`it did not say "${text}" within 10 s`)), 10_000);
    const check = () => { if (out.includes(text)) { clearTimeout(timer); resolve(); } };
    child.stdout!.on("data", check);
    child.on("close", () => { clearTimeout(timer); if (!out.includes(text)) reject(new Error(`it ended before it said "${text}"`)); });
    check();
  });
  const ready = said("ready");
  ready.catch(() => undefined);
  const ended = new Promise<Ended>(resolve => child.on("exit", (code, signal) => resolve({ code, signal })));
  return { child, ready, said, ended };
}

test("a process ended by SIGHUP, SIGINT, SIGTERM or process.exit removes the files of the sockets it serves, and ends as it would have",
  { timeout: 60_000 }, async t => {
    const dir = privateFolder();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
      const sockets = three(dir);
      const served = serving(sockets);
      t.after(() => stopChild(served.child, { signal: "SIGKILL" }));
      await served.ready;
      assert.ok(sockets.every(file => existsSync(file)), `${signal}: listening`);
      served.child.kill(signal);
      assert.deepEqual(await served.ended, { code: null, signal }, `${signal}: still killed by the signal`);
      assert.deepEqual(listing(dir), [], `${signal}: no file left`);
    }
    const exiting = serving(three(dir), { exit: 3 });
    assert.deepEqual(await exiting.ended, { code: 3, signal: null });
    assert.deepEqual(listing(dir), [], "process.exit: no file left");
    // Its listeners bound their files at once, and come up only on a later tick.
    const early = serving(three(dir), { exitAtOnce: true });
    assert.deepEqual(await early.ended, { code: 0, signal: null });
    assert.deepEqual(listing(dir), [], "process.exit before its listeners are up: no file left");
  });

test("a process with its own SIGTERM listener, lasting or one-shot, added before or after its sockets, keeps serving them on SIGTERM",
  { timeout: 60_000 }, async t => {
    const dir = privateFolder();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const sigterm of ["on", "once"] as const) for (const handlerFirst of [true, false]) {
      const what = `process.${sigterm}, ${handlerFirst ? "before" : "after"} its sockets`;
      const sockets = three(dir);
      const served = serving(sockets, { sigterm, handlerFirst });
      t.after(() => stopChild(served.child, { signal: "SIGKILL" }));
      await served.ready;
      served.child.kill("SIGTERM");
      await served.said("handled");
      assert.deepEqual(await asked(sockets[0]), { block: true }, `${what}: it still answers`);
      assert.ok(sockets.every(file => existsSync(file)), `${what}: its sockets stay`);
      served.child.kill("SIGHUP");
      assert.deepEqual(await served.ended, { code: null, signal: "SIGHUP" }, what);
      assert.deepEqual(listing(dir), [], `${what}: no file left after SIGHUP`);
    }
  });

test("a socket a replacement published at the path stays when the older process ends: by a signal, by exiting or on its own",
  { timeout: 60_000 }, async t => {
    const dir = privateFolder();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const end of ["SIGHUP", "exit", "return"] as const) {
      const sockets = three(dir);
      const older = serving(sockets, { onStdinEnd: end === "SIGHUP" ? undefined : end });
      t.after(() => stopChild(older.child, { signal: "SIGKILL" }));
      await older.ready;
      const replacement = startSessionHookServer(sockets[0], hooks(false));
      t.after(() => replacement.close());
      await replacement.listening;
      if (end === "SIGHUP") older.child.kill("SIGHUP");
      else older.child.stdin!.end();
      assert.deepEqual(await older.ended, end === "SIGHUP" ? { code: null, signal: "SIGHUP" } : { code: 0, signal: null }, end);
      assert.deepEqual(sockets.filter(file => existsSync(file)), [sockets[0]], `${end}: only the replacement's socket`);
      assert.deepEqual(await asked(sockets[0]), { block: false }, `${end}: it answers`);
      replacement.close();
      assert.deepEqual(listing(dir), [], `${end}: the replacement's files go when it closes`);
    }
  });

test("listeners started in the same tick for one path each hold their own socket: the later one keeps the path", async t => {
  const dir = privateFolder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = named(dir);
  const first = startSessionHookServer(socketPath, hooks(true));
  const second = startSessionHookServer(socketPath, hooks(false));
  t.after(() => { first.close(); second.close(); });
  await Promise.all([first.listening, second.listening]);
  assert.deepEqual(await asked(socketPath), { block: false }, "the later one answers");
  first.close();
  assert.deepEqual(await asked(socketPath), { block: false }, "closing the first leaves the later one's socket");
  assert.equal(second.orphaned(), false);
  second.close();
  assert.deepEqual(listing(dir), []);
});

test("a socket published at the path between the check that it holds this one's and its removal stays", async t => {
  const dir = privateFolder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = named(dir);
  const older = startSessionHookServer(socketPath, hooks(true));
  t.after(() => older.close());
  await older.listening;
  // Another process's socket, ready to be published at the path.
  const elsewhere = named(dir);
  const newer = startSessionHookServer(elsewhere, hooks(false));
  t.after(() => newer.close());
  await newer.listening;
  let published = false;
  const restore = wrapLstat(original => (...args) => {
    const stats = original(...args);
    if (!published && args[0] === socketPath) {
      published = true;
      linkSync(elsewhere, `${elsewhere}.staging`);
      renameSync(`${elsewhere}.staging`, socketPath);
    }
    return stats;
  });
  try {
    older.close();
  } finally {
    restore();
  }
  assert.ok(published, "the newer socket was published while the older one checked the path");
  assert.deepEqual(await asked(socketPath), { block: false }, "the newer socket answers at the path");
  assert.deepEqual(listing(dir).filter(name => name.endsWith(".old")), [], "nothing left aside");
});

test("the exit and signal hooks are there only while the process serves a socket", async t => {
  const dir = privateFolder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = ["exit", "SIGHUP", "SIGINT", "SIGTERM"] as const;
  const counts = () => events.map(event => process.listenerCount(event));
  const before = counts();
  const hooked = before.map(count => count + 1);
  const first = startSessionHookServer(named(dir), hooks(true));
  t.after(() => first.close());
  assert.deepEqual(counts(), hooked, "from the moment it binds");
  const second = startSessionHookServer(named(dir), hooks(true));
  t.after(() => second.close());
  await Promise.all([first.listening, second.listening]);
  assert.deepEqual(counts(), hooked, "once for all its sockets");
  first.close();
  assert.deepEqual(counts(), hooked, "while one is left");
  second.close();
  assert.deepEqual(counts(), before, "and gone with the last");
});

test("a sweep removes the files of processes that have ended, and only those, in a private folder", { timeout: 60_000 }, async t => {
  const dir = privateFolder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A process killed outright: its sockets stay, under its own names too.
  const killedSockets = three(dir);
  const killed = serving(killedSockets);
  await killed.ready;
  killed.child.kill("SIGKILL");
  await killed.ended;
  assert.ok(killedSockets.every(file => existsSync(file)));
  const killedNames = () => listing(dir).filter(name => name.includes(`.${killed.child.pid}.`));
  assert.equal(killedNames().length, 3);
  // A process that runs, serving its socket.
  const live = named(dir);
  const server = startSessionHookServer(live, hooks(true));
  t.after(() => server.close());
  await server.listening;
  // Whose process runs, though it takes no connection (macOS refuses one to a listener whose queue is full).
  const refusing = named(dir);
  const refusingOwn = await leftBehind(refusing, process.pid);
  // Bound at the path by an older Hivemind, with no own name: whether its process runs cannot be told.
  const unnamed = named(dir, ".prompt.sock");
  await deadSocket(unnamed);
  // A process killed while it published a socket, and one killed while it checked a running process's socket.
  const gone = await endedPid();
  const publishing = `${ownName(named(dir), gone)}.new`;
  await deadSocket(publishing);
  const checked = named(dir);
  const checkedServer = startSessionHookServer(checked, hooks(false));
  t.after(() => checkedServer.close());
  await checkedServer.listening;
  const aside = `${ownName(checked, gone)}.old`;
  renameSync(checked, aside);
  // A name Hivemind does not give, and a file that is no socket.
  const other = path.join(dir, "notes.sock");
  await deadSocket(other);
  const plain = named(dir);
  writeFileSync(plain, "not a socket");
  for (const file of [live, refusing, unnamed, other, plain]) longAgo(file);

  assert.deepEqual(removeStaleSockets(dir), [...killedSockets].sort());
  assert.deepEqual(killedNames(), [], "nor its own names");
  assert.deepEqual([publishing, aside].filter(file => existsSync(file)), [], "nor what the other ended processes left");
  assert.deepEqual(await asked(checked), { block: false }, "the checked socket is back at its path");
  assert.deepEqual([live, refusing, refusingOwn, unnamed, other, plain].filter(file => !existsSync(file)), [], "the rest stays");
  assert.deepEqual(await asked(live), { block: true }, "the live socket still answers");
  assert.deepEqual(removeStaleSockets(dir), [], "nothing more to remove");

  // Never outside this user's private folder, and never one made for the sweep.
  const open = privateFolder();
  t.after(() => rmSync(open, { recursive: true, force: true }));
  const exposed = named(open);
  await leftBehind(exposed, gone);
  chmodSync(open, 0o755);
  assert.deepEqual(removeStaleSockets(open), []);
  const linked = `${open}-link`;
  symlinkSync(open, linked);
  t.after(() => rmSync(linked, { force: true }));
  chmodSync(open, 0o700);
  assert.deepEqual(removeStaleSockets(linked), [], "a link to the folder");
  assert.ok(existsSync(exposed));
  const missing = path.join(dir, "missing");
  assert.deepEqual(removeStaleSockets(missing), []);
  assert.equal(existsSync(missing), false, "the sweep makes no folder");
});

test("a socket published at a path while a sweep checks it stays, even with the inode number of the one whose process ended", async t => {
  const dir = privateFolder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = named(dir);
  const gone = await leftBehind(socketPath, await endedPid());
  const goneInode = lstatSync(gone).ino;
  // A new process's socket, ready to be published at the path.
  const elsewhere = named(dir);
  const fresh = startSessionHookServer(elsewhere, hooks(false));
  t.after(() => fresh.close());
  await fresh.listening;
  const freshInode = lstatSync(elsewhere).ino;
  let replaced = false;
  const restore = wrapLstat(original => (...args) => {
    if (!replaced && args[0] === socketPath) {
      // Meanwhile another sweep removed the ended process's files, and the new process published its socket at the
      // path, where the system gave it the inode number the removed one had.
      replaced = true;
      fs.unlinkSync(socketPath);
      fs.unlinkSync(gone);
      linkSync(elsewhere, `${elsewhere}.staging`);
      renameSync(`${elsewhere}.staging`, socketPath);
    }
    const stats = original(...args);
    if (stats?.ino !== freshInode) return stats;
    return Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as fs.Stats, stats, { ino: goneInode });
  });
  try {
    assert.deepEqual(removeStaleSockets(dir), []);
  } finally {
    restore();
  }
  assert.ok(replaced);
  assert.deepEqual(await asked(socketPath), { block: false }, "the new socket answers at the path");
});

test("a sweep connects to nothing, however many sockets it looks at", { timeout: 30_000 }, async t => {
  const dir = privateFolder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pid = await endedPid();
  const sockets: string[] = [];
  for (let i = 0; i < 80; i++) {
    const socketPath = named(dir, i % 2 ? ".prompt.sock" : ".sock");
    await leftBehind(socketPath, pid);
    sockets.push(socketPath);
  }
  let connects = 0;
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    connects += 1;
    return Reflect.apply(connect, this, args) as net.Socket;
  } as typeof connect;
  try {
    assert.deepEqual(removeStaleSockets(dir), sockets.sort());
  } finally {
    net.Socket.prototype.connect = connect;
  }
  assert.equal(connects, 0);
  assert.deepEqual(listing(dir), []);
});

test("the idle directory is named without the user database, and a sweep that cannot name its directory throws nothing", async t => {
  const system = os as unknown as { userInfo: typeof os.userInfo };
  const userInfo = system.userInfo;
  const configured = process.env.HIVEMIND_IDLE_DIR;
  t.after(() => {
    system.userInfo = userInfo;
    if (configured === undefined) delete process.env.HIVEMIND_IDLE_DIR;
    else process.env.HIVEMIND_IDLE_DIR = configured;
  });
  delete process.env.HIVEMIND_IDLE_DIR;
  // A uid with no entry in the user database, as in a container started with an arbitrary uid.
  system.userInfo = () => { throw new Error("no passwd entry for this uid"); };
  assert.equal(cursorIdleDirectory(), `/tmp/hivemind-idle-${process.geteuid!()}`);
  assert.equal(cursorIdleDirectory(1234), "/tmp/hivemind-idle-1234");
  const longest = ownName(promptSocketPath("hm-acme-x", cursorIdleDirectory(4_294_967_294)), 4_194_304);
  assert.ok(Buffer.byteLength(longest) < 104, `the name a listener binds fits macOS sun_path: ${longest}`);
  process.env.HIVEMIND_IDLE_DIR = "/tmp/hm-idle-elsewhere";
  assert.equal(cursorIdleDirectory(), "/tmp/hm-idle-elsewhere", "named by HIVEMIND_IDLE_DIR");
  let swept: Promise<string[]> | undefined;
  assert.doesNotThrow(() => { swept = sweepLater(() => { throw new Error("no passwd entry for this uid"); }); });
  assert.deepEqual(await swept, []);
});

test("an MCP process sweeps its idle directory when it starts in a Hivemind session, and removes its own sockets when tmux's SIGHUP ends it",
  { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hive-idle-sockets-"));
    const idle = privateFolder();
    const home = path.join(dir, "home");
    mkdirSync(home, { recursive: true });
    const hive = new Hive(path.join(dir, "data", "hive.db"));
    const started = startServer({ port: 0, hive });
    const port = await started.ready;
    // What an MCP process of another session, killed outright, left in the idle directory.
    const killedSockets = three(idle);
    const killed = serving(killedSockets);
    await killed.ready;
    killed.child.kill("SIGKILL");
    await killed.ended;
    const tmuxSession = session("claude");
    const own = [sessionHookSocketPath(tmuxSession, idle), promptSocketPath(tmuxSession, idle)];
    // Started for a uid with no entry in the user database: it starts all the same.
    const noUser = `data:text/javascript,${encodeURIComponent('import os from "node:os"; os.userInfo = () => { throw new Error("no passwd entry"); };')}`;
    const client = new Client({ name: "claude-code", version: "1.0.0" });
    const transport = new StdioClientTransport({ command: process.execPath,
      args: ["--import", loader, "--import", noUser, path.join(root, "src/cli.ts"), "mcp"], cwd: dir, stderr: "pipe",
      env: childEnv({ PATH: process.env.PATH ?? "", HOME: home, HIVEMIND_HOME: path.join(dir, "identities"),
        HIVEMIND_URL: `http://127.0.0.1:${port}`, HIVEMIND_TOKEN: hive.identity.join({ role: "worker", seniority: "mid", project: "acme" }).token,
        HIVEMIND_TMUX_SESSION: tmuxSession, HIVEMIND_IDLE_DIR: idle }) });
    try {
      await client.connect(transport);
      await until(() => killedSockets.every(file => !existsSync(file)), "the ended process's sockets to be removed");
      const joined = await client.callTool({ name: "join", arguments: { role: "worker", seniority: "mid", project: "acme" } });
      assert.notEqual(joined.isError, true, JSON.stringify(joined));
      await until(() => own.every(file => existsSync(file)), "the session's sockets");
      const pid = transport.pid!;
      process.kill(pid, "SIGHUP");
      await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, "the MCP process to end");
      assert.deepEqual(listing(idle), [], "it removed its files, and nothing of the ended process is left");
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await started.shutdown(); hive.db.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(idle, { recursive: true, force: true });
    }
  });
