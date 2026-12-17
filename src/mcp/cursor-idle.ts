import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { terminalSessionName } from "../shared/terminal-session.ts";
import { serveSocket } from "./idle-sockets.ts";

/**
 * Zero-token idle listening for Cursor (docs/agent-connection.md, "Cursor"). Cursor's CLI ends every MCP tool call after
 * 60 s and lets no setting raise that, so a Cursor worker cannot keep `wait` in flight the way Codex and Claude do.
 * Instead it ends its turn, and Cursor's stop hook (`hivemind cursor-stop-hook`) asks this MCP process, over a private
 * Unix socket, to wait for mail. The wait runs here, outside the model, with the session key that never leaves this
 * process; the hook hands the mail back to Cursor as its follow-up message, which opens the next turn.
 */

/** The name Cursor's MCP client sends in `initialize`. */
export const CURSOR_CLIENT_NAME = "Cursor";
/** The CLI subcommand Cursor's stop hook runs; also how the MCP process recognizes the hook in hooks.json. */
export const CURSOR_STOP_HOOK_COMMAND = "cursor-stop-hook";
/** The stop hook's `timeout` in hooks.json, in seconds (Cursor's own default is 60). */
export const CURSOR_HOOK_TIMEOUT_SEC = 86_400;
/** How long one hook wait lasts before it re-arms the session, safely under the hook timeout. */
export const CURSOR_HOOK_WAIT_MS = (CURSOR_HOOK_TIMEOUT_SEC - 600) * 1000;

/** What a Cursor session in hook mode does after handling mail. */
export const CURSOR_HOOK_NEXT = "Call ack_delivery with delivery.id before acting. A digest is summarized, not handled: read it with history using its history object. " +
  "Reply with channelId as channel and rootId as threadId. " +
  "Then end your turn without calling wait and output no text: Hivemind wakes this session with the next mail. " +
  "Follow standing orders for explicit stops and interruptions.";
/** What `wait` answers a Cursor session in hook mode when no mail is pending. */
export const CURSOR_IDLE_NEXT = "No mail now. End your turn without output and do not call wait again: in this Cursor session " +
  "Hivemind waits outside the model and opens your next turn with the mail.";
/** What the stop hook sends when a whole hook wait passed without mail, so the session keeps listening. */
export const CURSOR_REARM_MESSAGE = "Hivemind: no mail for a long while. End your turn again without output; Hivemind keeps waiting for you.";

/**
 * The private directory for this user's idle sockets: short, so socket paths stay under the 104-byte limit. Named by
 * the effective uid as the system gives it, so that a uid with no entry in the user database names one too.
 * HIVEMIND_IDLE_DIR names another, for the MCP process and the hooks alike (tests keep to their own).
 */
export function cursorIdleDirectory(uid?: number): string {
  if (uid === undefined && process.env.HIVEMIND_IDLE_DIR) return process.env.HIVEMIND_IDLE_DIR;
  return `/tmp/hivemind-idle-${uid ?? process.geteuid?.() ?? os.userInfo().uid}`;
}

/** The socket of one Hivemind tmux session, named by a digest of the session name. */
export function cursorIdleSocketPath(session: string, dir = cursorIdleDirectory()): string {
  return path.join(dir, `${createHash("sha256").update(session).digest("hex").slice(0, 24)}.sock`);
}

/** The Hivemind tmux session this process runs in, or null outside one. */
export function cursorIdleSession(env: NodeJS.ProcessEnv = process.env): string | null {
  return terminalSessionName(env.HIVEMIND_TMUX_SESSION);
}

/**
 * Whether Cursor will run Hivemind's stop hook here: a `stop` entry whose command runs `cursor-stop-hook` in the user's
 * `~/.cursor/hooks.json` or in a project `.cursor/hooks.json` at `cwd` or above it. Without one the session keeps the
 * ordinary `wait` loop, since ending its turn would stop it listening.
 */
export function cursorStopHookConfigured(cwd = process.cwd(), home = os.homedir()): boolean {
  const files = [path.join(home, ".cursor", "hooks.json")];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    files.push(path.join(dir, ".cursor", "hooks.json"));
    if (dir === path.dirname(dir)) break;
  }
  return files.some(file => {
    try {
      const config = JSON.parse(readFileSync(file, "utf8")) as { hooks?: { stop?: Array<{ command?: unknown }> } };
      return (config.hooks?.stop ?? []).some(hook => typeof hook.command === "string" && hook.command.includes(CURSOR_STOP_HOOK_COMMAND));
    } catch {
      return false;
    }
  });
}

/** Makes the socket directory, or refuses one that is not this user's private directory. */
export function privateDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${dir} is not a directory`);
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
  if ((info.mode & 0o077) !== 0) throw new Error(`${dir} is readable by other users`);
}

/** One wait for the hook: the mail as the model should read it, or null when `maxMs` passed without mail. */
export type CursorIdleWait = (signal: AbortSignal, maxMs: number) => Promise<string | null>;

export type CursorIdleReply = { mail: string } | { idle: true } | { error: string };

/**
 * Serves the stop hook's waits on `socketPath` until closed. One waiter at a time: a new hook connection cancels the
 * previous wait, and a hook that goes away (Cursor killed or interrupted it) cancels its own.
 */
export function startCursorIdleServer(socketPath: string, wait: CursorIdleWait): { close(): void; listening: Promise<void> } {
  let active: AbortController | undefined;
  const connections = new Set<net.Socket>();
  const listener = listenPrivately(socketPath, connection => {
    const controller = new AbortController();
    connections.add(connection);
    // A cancelled wait answers nothing: the hook that asked lets its turn end.
    controller.signal.addEventListener("abort", () => { if (!connection.destroyed) connection.end(); }, { once: true });
    let buffer = "";
    let started = false;
    connection.setEncoding("utf8");
    connection.on("close", () => { connections.delete(connection); controller.abort(); });
    connection.on("error", () => controller.abort());
    connection.on("data", chunk => {
      if (started) return;
      buffer += chunk;
      if (buffer.length > 4096) return connection.destroy();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      started = true;
      let maxMs = CURSOR_HOOK_WAIT_MS;
      try {
        const request = JSON.parse(buffer.slice(0, end)) as { op?: unknown; maxMs?: unknown };
        if (request.op !== "wait") return connection.destroy();
        if (typeof request.maxMs === "number" && Number.isFinite(request.maxMs) && request.maxMs > 0) maxMs = Math.min(request.maxMs, CURSOR_HOOK_WAIT_MS);
      } catch {
        return connection.destroy();
      }
      active?.abort();
      active = controller;
      const reply = (value: CursorIdleReply) => { if (!connection.destroyed) connection.end(`${JSON.stringify(value)}\n`); };
      wait(controller.signal, maxMs).then(
        mail => reply(mail === null ? { idle: true } : { mail }),
        (error: unknown) => { if (!controller.signal.aborted) reply({ error: error instanceof Error ? error.message : String(error) }); },
      ).finally(() => { if (active === controller) active = undefined; });
    });
  });
  return {
    listening: listener.listening,
    close() {
      active?.abort();
      for (const connection of connections) connection.destroy();
      listener.close();
    },
  };
}

/**
 * A Unix socket server at `socketPath`, in this user's private directory, for a hook of the agent's own session to
 * reach this MCP process (Cursor's stop hook here, Claude Code's prompt hook in ./prompt-hook.ts, the session's hooks in
 * ./session-hooks.ts). The listener binds a name of this process alone and the socket is then published at the path,
 * in place of whatever file was there (./idle-sockets.ts). The socket is 0600, the listener does not keep the process
 * alive, and its files go when it closes or the process ends, also by a signal; a socket that a replacement process for
 * the same session published at the path since stays. `orphaned()`: the path is gone (a process that replaced this one
 * has ended), so the caller may serve it again.
 */
export function listenPrivately(socketPath: string, onConnection: (connection: net.Socket) => void):
  { close(): void; listening: Promise<void>; orphaned(): boolean } {
  privateDirectory(path.dirname(socketPath));
  const socket = serveSocket(socketPath);
  let closed = false;
  let up = false;
  let listened!: () => void;
  const listening = new Promise<void>(resolve => { listened = resolve; });
  const server = net.createServer(onConnection);
  server.on("error", () => { if (!up) socket.withdraw(); });
  server.listen(socket.bindPath, () => {
    up = true;
    if (closed) server.close();
    else socket.publish();
    listened();
  });
  server.unref();
  return {
    listening,
    orphaned: () => !closed && socket.gone(),
    close() {
      if (closed) return;
      closed = true;
      socket.withdraw();
      // Closing unlinks the name the listener bound, its own: the path is withdrawn above, and only if still its socket.
      if (up) server.close();
    },
  };
}

/**
 * The hook's side: asks the MCP process at `socketPath` to wait. Null when no Hivemind MCP process listens there (a
 * Cursor session outside Hivemind, or one whose MCP process has gone), so the hook lets the turn end as usual.
 */
export function requestCursorIdleWait(socketPath: string, maxMs = CURSOR_HOOK_WAIT_MS): Promise<CursorIdleReply | null> {
  return new Promise(resolve => {
    let buffer = "";
    let settled = false;
    const done = (value: CursorIdleReply | null) => { if (!settled) { settled = true; resolve(value); } };
    const socket = net.createConnection(socketPath);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ op: "wait", maxMs })}\n`));
    socket.on("data", chunk => { buffer += chunk; });
    socket.on("error", () => done(null));
    socket.on("close", () => {
      const line = buffer.split("\n", 1)[0];
      try {
        const reply = JSON.parse(line ?? "") as CursorIdleReply;
        done(reply && typeof reply === "object" ? reply : null);
      } catch {
        done(null);
      }
    });
  });
}

/** Cursor's stop hook: what to print for one stop event (docs/agent-connection.md, "Cursor"). */
export async function cursorStopHookOutput(input: string, env: NodeJS.ProcessEnv = process.env,
  request: (socketPath: string) => Promise<CursorIdleReply | null> = requestCursorIdleWait): Promise<Record<string, string>> {
  let status: unknown;
  try { status = (JSON.parse(input || "{}") as { status?: unknown }).status; } catch { status = undefined; }
  // Only a turn that finished on its own: an interrupted or failed turn is Human's or the host's to handle.
  if (status !== undefined && status !== "completed") return {};
  const session = cursorIdleSession(env);
  if (!session) return {};
  const reply = await request(cursorIdleSocketPath(session));
  if (!reply) return {};
  if ("mail" in reply) return { followup_message: `Hivemind mail:\n${reply.mail}` };
  if ("idle" in reply) return { followup_message: CURSOR_REARM_MESSAGE };
  return { followup_message: `Hivemind could not wait for mail: ${reply.error.slice(0, 300)}. Call wait once to check your mail.` };
}
