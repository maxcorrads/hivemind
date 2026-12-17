import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, lstatSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";

/**
 * The files of the sockets an MCP process serves in this user's idle directory (`/tmp/hivemind-idle-<uid>/`,
 * ./cursor-idle.ts): the hooks' socket of its Hivemind tmux session, Cursor's idle socket and Claude's prompt socket
 * (#537).
 *
 * A listener binds a name of its process alone, `<path>.<pid>.<random>` (its own name), and the socket is then
 * published at its path as a second name of the same file: the hooks connect there. A newer process of the session
 * publishes its own socket at the path in its place. The own name says whose the file at the path is, as the same file,
 * and by its pid whether that process still runs; and closing a listener unlinks only the name it bound (libuv does, also
 * when the process ends on its own), never a socket published at the path since.
 *
 * A process removes its files when it ends: on exit (`process.exit` and a natural end included) and on SIGHUP, SIGINT or
 * SIGTERM (a killed tmux session sends SIGHUP, the CLI SIGTERM), which never end it otherwise. An MCP process that
 * starts in a Hivemind session removes the files of processes that ended without a chance to (SIGKILL, a crash).
 */

/** The names sockets are published at: `<digest>.sock` (the hooks', Cursor's) and `<digest>.prompt.sock`. */
const PUBLISHED = String.raw`[0-9a-f]{24}(?:\.prompt)?\.sock`;
/** A process's names beside a published one: its own name, and that name's link while it publishes (`.new`) or checks (`.old`). */
const OWN = new RegExp(String.raw`^(${PUBLISHED})\.([1-9][0-9]{0,9})\.[0-9a-f]{8}(?:\.(new|old))?$`);
/** The signals that end an MCP process by default, and that it gets when its tmux session or its CLI goes away. */
const ENDING_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

type Served = { socketPath: string; own: string; published: boolean };
/** The sockets this process serves, bound or about to be. */
const served = new Set<Served>();
let hooked = false;

type FileId = { dev: number; ino: number };

function fileAt(file: string): FileId | undefined {
  try {
    const { dev, ino } = lstatSync(file);
    return { dev, ino };
  } catch {
    return undefined;
  }
}

const same = (a: FileId | undefined, b: FileId | undefined) => a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;

function unlink(file: string): void {
  try { unlinkSync(file); } catch { /* gone already */ }
}

function missing(file: string): boolean {
  try {
    lstatSync(file);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** A name beside `socketPath` for process `pid` alone: short enough to bind (sun_path holds 104 bytes on macOS). */
export function ownName(socketPath: string, pid = process.pid): string {
  return `${socketPath}.${pid}.${randomBytes(4).toString("hex")}`;
}

/** Puts the file at `moved` back at `socketPath`, unless a newer socket took the path meanwhile, and drops `moved`. */
function putBack(moved: string, socketPath: string): void {
  try { linkSync(moved, socketPath); } catch { /* a newer socket holds the path */ }
  unlink(moved);
}

/**
 * Removes the file at `socketPath` only if it is the file that `own` names. No call removes a file by identity, and
 * another process may publish at the path at any moment, so the file is first moved to `trash`, a name of this process
 * alone, and checked there: it goes if it is still the file `own` names, and is put back otherwise. While `own` names the
 * file, its inode cannot pass to another file, so the same device and inode mean the same file.
 */
function removeIfOwned(socketPath: string, own: string, trash: string): boolean {
  const file = fileAt(own);
  if (!same(fileAt(socketPath), file)) return false;
  try { renameSync(socketPath, trash); } catch { return false; }
  if (same(fileAt(trash), file) && same(fileAt(own), file)) {
    unlink(trash);
    return true;
  }
  putBack(trash, socketPath);
  return false;
}

function publish(entry: Served): boolean {
  if (!served.has(entry) || entry.published) return entry.published;
  const staging = `${entry.own}.new`;
  try {
    chmodSync(entry.own, 0o600);
    linkSync(entry.own, staging);
    renameSync(staging, entry.socketPath);
    entry.published = true;
  } catch {
    unlink(staging);
  }
  return entry.published;
}

function withdraw(entry: Served): void {
  if (!served.delete(entry)) return;
  // The path first: the own name keeps the file's inode from passing to another file while it is checked.
  if (entry.published) removeIfOwned(entry.socketPath, entry.own, `${entry.own}.old`);
  unlink(entry.own);
  if (served.size === 0) unhook();
}

function withdrawAll(): void {
  for (const entry of served) withdraw(entry);
}

/**
 * A signal that ends the process: its socket files go first, then the signal takes its default action again, so the
 * process ends as it would have, killed by that signal. This listener runs before any other (it is prepended), so a
 * listener of the process for that signal, a one-shot one too, is still there to see: such a signal is left to it, and
 * the process may go on serving; should it exit later, the exit hook removes the files.
 */
function onEndingSignal(signal: NodeJS.Signals): void {
  if (process.listenerCount(signal) > 1) return;
  withdrawAll();
  process.kill(process.pid, signal);
}

function hook(): void {
  if (hooked) return;
  hooked = true;
  process.on("exit", withdrawAll);
  for (const signal of ENDING_SIGNALS) process.prependListener(signal, onEndingSignal);
}

/** With no socket left to remove, the process's signals are its own again. */
function unhook(): void {
  if (!hooked) return;
  hooked = false;
  process.removeListener("exit", withdrawAll);
  for (const signal of ENDING_SIGNALS) process.removeListener(signal, onEndingSignal);
}

/**
 * A socket this process is about to serve at `socketPath`: bind the listener at `bindPath`, the own name, and call
 * `publish()` once it is bound. From now on the process removes its files when it ends, also before the listener is up.
 * `withdraw()` removes them now: the file at the path only while it is still this socket. `gone()`: published, and the
 * path holds nothing any more (a process that replaced this one has ended), so the caller may serve it again.
 */
export function serveSocket(socketPath: string): { bindPath: string; publish(): boolean; gone(): boolean; withdraw(): void } {
  const entry: Served = { socketPath, own: ownName(socketPath), published: false };
  served.add(entry);
  hook();
  return {
    bindPath: entry.own,
    publish: () => publish(entry),
    gone: () => entry.published && missing(socketPath),
    withdraw: () => withdraw(entry),
  };
}

/** Whether process `pid` runs: one this user may not signal runs too. */
function running(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Removes the socket files in `dir` of processes that have ended, and returns the published paths it removed. Only in
 * this user's private directory (no link, this user's, no one else let in; it is never made here), and only by the
 * pid in a file's own name: a connection refused proves nothing (macOS refuses one to a listener whose queue is full),
 * so a socket whose process runs stays, and so does one without an own name (an older Hivemind's). It connects to
 * nothing and runs at once, so a sweep holds no descriptor while the process starts its own listeners.
 */
export function removeStaleSockets(dir: string): string[] {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  let names: string[];
  try {
    const folder = lstatSync(dir);
    if (!folder.isDirectory() || folder.isSymbolicLink() || (uid !== undefined && folder.uid !== uid) || (folder.mode & 0o077) !== 0) return [];
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const owned = names.flatMap(name => {
    const match = OWN.exec(name);
    return match ? [{ file: path.join(dir, name), socketPath: path.join(dir, match[1]!), pid: Number(match[2]), link: match[3] }] : [];
  });
  const runs = new Map<number, boolean>();
  const ended = (pid: number) => {
    if (!runs.has(pid)) runs.set(pid, running(pid));
    return !runs.get(pid);
  };
  // What a process killed while publishing (`.new`) or checking (`.old`) left. A checked file goes back to its path if
  // a running process's own name holds it, unless a newer socket took the path; otherwise it goes.
  for (const left of owned) {
    if (!left.link || !ended(left.pid)) continue;
    if (left.link === "old") {
      const file = fileAt(left.file);
      const owner = owned.find(other => !other.link && other.socketPath === left.socketPath && !ended(other.pid) && same(fileAt(other.file), file));
      if (owner) { putBack(left.file, left.socketPath); continue; }
    }
    unlink(left.file);
  }
  const removed: string[] = [];
  for (const owner of owned) {
    if (owner.link || !ended(owner.pid)) continue;
    if (removeIfOwned(owner.socketPath, owner.file, `${ownName(owner.socketPath)}.old`)) removed.push(owner.socketPath);
    unlink(owner.file);
  }
  return removed.sort();
}

/**
 * Sweeps the idle directory that `directory()` names (`removeStaleSockets`) once this turn of the event loop is over,
 * so the process starts first. It never throws: a directory that cannot be named or read leaves nothing to sweep.
 */
export function sweepLater(directory: () => string): Promise<string[]> {
  return new Promise(resolve => setImmediate(() => {
    try {
      resolve(removeStaleSockets(directory()));
    } catch {
      resolve([]);
    }
  }));
}
