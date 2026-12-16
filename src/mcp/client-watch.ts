import type { EventEmitter } from "node:events";

/**
 * Notices that the MCP client of this stdio process is gone (#439). The SDK's stdio transport listens only for stdin
 * data and errors, so it never learns that its client went away: a joined MCP process kept its `wait` polling and its
 * heartbeat going, and its agent stayed online with nobody reading its mail.
 */

/** How often the process checks that its parent, the client that started it, is still there. */
export const MCP_PARENT_CHECK_MS = 2_000;
/** How long a closing MCP process lets aborted requests reach the server before it exits. */
export const MCP_EXIT_GRACE_MS = 1_000;

export type ClientGoneReason = "stdin-end" | "stdin-close" | "stdin-error" | "stdout-error" | "parent-exit";

export type ClientWatchOptions = {
  stdin?: EventEmitter;
  stdout?: EventEmitter;
  /** The current parent pid (default `process.ppid`, which follows reparenting). */
  parentPid?: () => number;
  intervalMs?: number;
};

/**
 * Calls `gone` once, when stdin ends, closes or fails (the MCP spec's own shutdown is closing stdin), when writing to
 * stdout fails (EPIPE: nobody reads it), or when this process gets another parent (its client died and the OS
 * reparented it, usually to pid 1) — the backstop for a client that dies while something else keeps stdin open.
 * Stream errors stay handled afterwards, so a late EPIPE never crashes a closing process. Returns a function that stops
 * the parent check and any later call.
 */
export function watchClient(gone: (reason: ClientGoneReason) => void, options: ClientWatchOptions = {}): () => void {
  const stdin: EventEmitter = options.stdin ?? process.stdin;
  const stdout: EventEmitter = options.stdout ?? process.stdout;
  const parentPid = options.parentPid ?? (() => process.ppid);
  const parent = parentPid();
  let watching = true;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => { watching = false; clearInterval(timer); };
  const fire = (reason: ClientGoneReason) => { if (!watching) return; stop(); gone(reason); };
  stdin.on("end", () => fire("stdin-end"));
  stdin.on("close", () => fire("stdin-close"));
  stdin.on("error", () => fire("stdin-error"));
  stdout.on("error", () => fire("stdout-error"));
  timer = setInterval(() => { if (parentPid() !== parent) fire("parent-exit"); }, options.intervalMs ?? MCP_PARENT_CHECK_MS);
  timer.unref();
  return stop;
}
