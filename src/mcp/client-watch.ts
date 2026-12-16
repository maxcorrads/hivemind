import type { EventEmitter } from "node:events";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

/**
 * Notices that the MCP client of this stdio process is gone (#439). The SDK's stdio transport listens only for stdin
 * data and errors, so it never learns that its client went away: a joined MCP process kept its `wait` polling and its
 * heartbeat going, and its agent stayed online with nobody reading its mail.
 */

/** How often the process checks that its parent, the client that started it, is still there. */
export const MCP_PARENT_CHECK_MS = 2_000;
/** How long the client has to answer a ping after this process got a new parent. */
export const MCP_CLIENT_PING_MS = 10_000;
/** How long a closing MCP process lets aborted requests reach the server before it exits. */
export const MCP_EXIT_GRACE_MS = 1_000;

export type ClientGoneReason = "stdin-end" | "stdin-close" | "stdin-error" | "stdout-error" | "parent-exit";

export type ClientWatchOptions = {
  stdin?: EventEmitter;
  stdout?: EventEmitter;
  /** The current parent pid (default `process.ppid`, which follows reparenting). */
  parentPid?: () => number;
  /** Whether the client still answers (default: it does not); asked only after the parent changed. */
  clientAnswers?: () => Promise<boolean>;
  intervalMs?: number;
};

/**
 * Calls `gone` once, when stdin ends, closes or fails (the MCP spec's own shutdown is closing stdin), when writing to
 * stdout fails (EPIPE: nobody reads it), or when this process got another parent and the client no longer answers. A
 * new parent alone proves nothing: a launcher between the client and this process may exit while the client lives on,
 * so the client is asked first and, when it answers, the new parent is kept. That check is the backstop for a client
 * that dies while something else keeps stdin open. Stream errors stay handled afterwards, so a late EPIPE never crashes
 * a closing process. Returns a function that stops the parent check and any later call.
 */
export function watchClient(gone: (reason: ClientGoneReason) => void, options: ClientWatchOptions = {}): () => void {
  const stdin: EventEmitter = options.stdin ?? process.stdin;
  const stdout: EventEmitter = options.stdout ?? process.stdout;
  const parentPid = options.parentPid ?? (() => process.ppid);
  const clientAnswers = options.clientAnswers ?? (async () => false);
  let parent = parentPid();
  let watching = true;
  let asking = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => { watching = false; clearInterval(timer); };
  const fire = (reason: ClientGoneReason) => { if (!watching) return; stop(); gone(reason); };
  stdin.on("end", () => fire("stdin-end"));
  stdin.on("close", () => fire("stdin-close"));
  stdin.on("error", () => fire("stdin-error"));
  stdout.on("error", () => fire("stdout-error"));
  timer = setInterval(() => {
    const current = parentPid();
    if (asking || current === parent) return;
    asking = true;
    clientAnswers().catch(() => false).then(answered => {
      asking = false;
      if (answered) parent = current;
      else fire("parent-exit");
    });
  }, options.intervalMs ?? MCP_PARENT_CHECK_MS);
  timer.unref();
  return stop;
}

/**
 * Whether a ping reached a live client: any answer does, an error reply included (a client that does not implement
 * ping still replied); only a timeout or a closed connection means nobody is there.
 */
export async function pingAnswered(ping: () => Promise<unknown>): Promise<boolean> {
  try {
    await ping();
    return true;
  } catch (error) {
    return error instanceof McpError && error.code !== ErrorCode.RequestTimeout && error.code !== ErrorCode.ConnectionClosed;
  }
}
