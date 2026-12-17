import { lstatSync, readdirSync, unlinkSync, type Stats } from "node:fs";
import net from "node:net";
import path from "node:path";

/**
 * The files of the sockets an MCP process serves in this user's idle directory (`/tmp/hivemind-idle-<uid>/`,
 * ./cursor-idle.ts): the hooks' socket of its Hivemind tmux session, Cursor's idle socket and Claude's prompt socket
 * (#537). A socket file outlives the process that bound it: closing the listener removes it, but a process that a
 * signal ends (tmux's SIGHUP when its session is killed, its CLI's SIGTERM) or that calls `process.exit` never closes
 * one. So a process removes the files it still holds when it ends, and an MCP process that starts in a Hivemind session
 * removes those of processes that are gone without a chance to (SIGKILL, a crash of the machine).
 */

/** One file, by device and inode: a path that a newer process bound afresh holds another file. */
export type SocketFile = { dev: number; ino: number };

/** The files this process bound and still serves, by path. */
const held = new Map<string, SocketFile>();
/** The signals that end an MCP process by default, and that it gets when its tmux session or its CLI goes away. */
const ENDING_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
let hooked = false;

function sameFile(socketPath: string, file: SocketFile): boolean {
  try {
    const now = lstatSync(socketPath);
    return now.dev === file.dev && now.ino === file.ino;
  } catch {
    return false;
  }
}

/** Removes the file at `socketPath` only while it is still `file`: a newer process's socket at that path stays. */
function removeIfSame(socketPath: string, file: SocketFile): boolean {
  if (!sameFile(socketPath, file)) return false;
  try {
    unlinkSync(socketPath);
    return true;
  } catch {
    return false;
  }
}

function removeHeld(): void {
  for (const [socketPath, file] of held) removeIfSame(socketPath, file);
  held.clear();
}

/**
 * A signal that ends the process: its socket files go first, then the signal takes its default action again, so the
 * process ends as it would have, killed by that signal. A signal that another listener of this process handles is left
 * to it: the process may go on serving, and should it exit later, the exit hook removes the files.
 */
function onEndingSignal(signal: NodeJS.Signals): void {
  if (process.listenerCount(signal) > 1) return;
  removeHeld();
  process.removeListener(signal, onEndingSignal);
  process.kill(process.pid, signal);
}

/**
 * Removes `socketPath` when this process ends while it still holds `file` there: on exit (`process.exit` included) and
 * on SIGHUP, SIGINT or SIGTERM. Returns the function that forgets it, for a listener that closed: closing removes the
 * file itself.
 */
export function removeOnExit(socketPath: string, file: SocketFile): () => void {
  held.set(socketPath, file);
  if (!hooked) {
    hooked = true;
    process.once("exit", removeHeld);
    for (const signal of ENDING_SIGNALS) process.on(signal, onEndingSignal);
  }
  return () => { if (held.get(socketPath) === file) held.delete(socketPath); };
}

/**
 * How old a socket file must be before a sweep may take it for stale. A process binds its socket and listens a moment
 * later, and in between a connection is refused as if nobody were there.
 */
export const STALE_SOCKET_MIN_AGE_MS = 60_000;
/** How long a sweep waits for a socket to take a connection; one that does not answer by then is left alone. */
const PROBE_MS = 2_000;
/** The names Hivemind gives its sockets there: `<digest>.sock` (the hooks', Cursor's) and `<digest>.prompt.sock`. */
const SOCKET_NAME = /^[0-9a-f]{24}(?:\.prompt)?\.sock$/;

/**
 * Whether connecting to `socketPath` is refused: nobody listens on it any more. A socket whose process still runs takes
 * the connection, even while that process is busy (the system queues it), so any other outcome keeps the socket.
 */
function refused(socketPath: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => done(false), PROBE_MS);
    const done = (value: boolean) => { clearTimeout(timer); socket.destroy(); resolve(value); };
    socket.on("connect", () => done(false));
    socket.on("error", error => done((error as NodeJS.ErrnoException).code === "ECONNREFUSED"));
  });
}

/**
 * Removes the sockets in `dir` whose process is gone, and resolves with their paths. Only in this user's private
 * directory (no link, this user's, no one else let in; it is never made here), and only files named as Hivemind names
 * its sockets that are this user's sockets, at least STALE_SOCKET_MIN_AGE_MS old, and refuse a connection. A file
 * replaced while it was being checked stays.
 */
export async function removeStaleSockets(dir: string): Promise<string[]> {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  let names: string[];
  try {
    const folder = lstatSync(dir);
    if (!folder.isDirectory() || folder.isSymbolicLink() || (uid !== undefined && folder.uid !== uid) || (folder.mode & 0o077) !== 0) return [];
    names = readdirSync(dir).filter(name => SOCKET_NAME.test(name));
  } catch {
    return [];
  }
  const removed: string[] = [];
  await Promise.all(names.map(async name => {
    const socketPath = path.join(dir, name);
    let file: Stats;
    try { file = lstatSync(socketPath); } catch { return; }
    if (!file.isSocket() || (uid !== undefined && file.uid !== uid) || Date.now() - file.mtimeMs < STALE_SOCKET_MIN_AGE_MS) return;
    if (await refused(socketPath) && removeIfSame(socketPath, file)) removed.push(socketPath);
  }));
  return removed.sort();
}
