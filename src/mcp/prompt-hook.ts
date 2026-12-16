import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { cursorIdleDirectory, cursorIdleSession, listenPrivately } from "./cursor-idle.ts";

/**
 * Claude Code's prompt hook (docs/needs-you.md#waiting-at-its-terminal). The Hivemind settings file of a Claude launch
 * (`hivemind claude-settings`) has a Notification hook, matcher `permission_prompt`, that runs `hivemind prompt-hook`
 * when Claude shows a permission prompt. The hook holds no credential: it hands the prompt's words to the MCP process
 * of the same session over a private Unix socket, and that process, which holds the session key, tells the server
 * (`POST /api/agent/prompt`). Needs you then lists the agent as waiting at its terminal.
 */

/** The `matcher` of the Notification hook, and the `notification_type` it is called with. */
export const PROMPT_HOOK_MATCHER = "permission_prompt";
/** The CLI subcommand the hook runs. */
export const PROMPT_HOOK_COMMAND = "prompt-hook";
/** The hook's `timeout` in the settings file, in seconds. */
export const PROMPT_HOOK_TIMEOUT_SEC = 10;
/** How long the hook waits for the MCP process to take the prompt. */
const HOOK_ANSWER_MS = 5_000;
/** The most the hook reads of Claude's input, and the most a request line may hold. */
export const PROMPT_HOOK_INPUT_MAX = 64 * 1024;
const REQUEST_MAX = 16 * 1024;

/** The socket of one Hivemind tmux session's MCP process, beside Cursor's idle sockets. */
export function promptSocketPath(session: string, dir = cursorIdleDirectory()): string {
  return path.join(dir, `${createHash("sha256").update(session).digest("hex").slice(0, 24)}.prompt.sock`);
}

/**
 * The words of a permission prompt from Claude Code's Notification hook input (`{hook_event_name: "Notification",
 * notification_type: "permission_prompt", message}`), or null for any other input. Claude's own words, such as "Claude
 * needs your permission to use Bash".
 */
export function permissionPrompt(input: string): string | null {
  let event: unknown;
  try { event = JSON.parse(input); } catch { return null; }
  if (event === null || typeof event !== "object") return null;
  const { hook_event_name: name, notification_type: type, message } = event as Record<string, unknown>;
  if (name !== undefined && name !== "Notification") return null;
  if (typeof message !== "string" || !message.trim()) return null;
  // A Claude that names no type is one that ran the hook for every notification: only a permission request counts.
  if (type === undefined ? !/permission/i.test(message) : type !== PROMPT_HOOK_MATCHER) return null;
  return message.trim().slice(0, REQUEST_MAX / 2);
}

/** What the MCP process answers the hook. */
export type PromptHookReply = { ok: true } | { ok: false; error: string };

/**
 * Takes the hook's reports on `socketPath` until closed: one JSON line `{op: "prompt", text}` per connection, answered
 * once `report` settled. A malformed request is dropped unanswered.
 */
export function startPromptListener(socketPath: string, report: (text: string) => Promise<void>): { close(): void; listening: Promise<void> } {
  const connections = new Set<net.Socket>();
  const listener = listenPrivately(socketPath, connection => {
    connections.add(connection);
    connection.setEncoding("utf8");
    connection.on("close", () => connections.delete(connection));
    connection.on("error", () => undefined);
    let buffer = "";
    let started = false;
    connection.on("data", chunk => {
      if (started) return;
      buffer += chunk;
      if (buffer.length > REQUEST_MAX) return connection.destroy();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      started = true;
      let text: unknown;
      try {
        const request = JSON.parse(buffer.slice(0, end)) as { op?: unknown; text?: unknown };
        if (request.op !== "prompt") return connection.destroy();
        text = request.text;
      } catch {
        return connection.destroy();
      }
      if (typeof text !== "string" || !text.trim()) return connection.destroy();
      const reply = (value: PromptHookReply) => { if (!connection.destroyed) connection.end(`${JSON.stringify(value)}\n`); };
      report(text).then(() => reply({ ok: true }),
        (error: unknown) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    });
  });
  return {
    listening: listener.listening,
    close() {
      for (const connection of connections) connection.destroy();
      listener.close();
    },
  };
}

/**
 * Whether `socketPath` is a socket of this user's in this user's private directory, as the MCP process makes it
 * (`listenPrivately`): a directory that is no symbolic link, belongs to this user and lets no one else in. The folder's
 * name is predictable, so another user could have made it first: the MCP process then refuses to listen there, and
 * the hook must not hand a prompt to whatever listens there instead.
 */
export function privateSocket(socketPath: string): boolean {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  try {
    const folder = lstatSync(path.dirname(socketPath));
    if (!folder.isDirectory() || folder.isSymbolicLink() || (uid !== undefined && folder.uid !== uid) || (folder.mode & 0o077) !== 0) return false;
    const socket = lstatSync(socketPath);
    return socket.isSocket() && (uid === undefined || socket.uid === uid);
  } catch {
    return false;
  }
}

/**
 * The hook's side: hands `text` to the MCP process at `socketPath`. Null when none listens there, it did not answer, or
 * the socket is not this user's own private one (`privateSocket`): then nothing is sent.
 */
export function sendPrompt(socketPath: string, text: string, timeoutMs = HOOK_ANSWER_MS): Promise<PromptHookReply | null> {
  if (!privateSocket(socketPath)) return Promise.resolve(null);
  return new Promise(resolve => {
    let buffer = "";
    let settled = false;
    const done = (value: PromptHookReply | null) => { if (!settled) { settled = true; clearTimeout(timer); socket.destroy(); resolve(value); } };
    const timer = setTimeout(() => done(null), timeoutMs);
    const socket = net.createConnection(socketPath);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ op: "prompt", text })}\n`));
    socket.on("data", chunk => { buffer += chunk; });
    socket.on("error", () => done(null));
    socket.on("close", () => {
      try {
        const reply = JSON.parse(buffer.split("\n", 1)[0] ?? "") as PromptHookReply;
        done(reply && typeof reply === "object" && typeof reply.ok === "boolean" ? reply : null);
      } catch {
        done(null);
      }
    });
  });
}

/**
 * `hivemind prompt-hook`: Claude Code's Notification hook. Reads the hook's input and, for a permission prompt in a
 * Hivemind session (HIVEMIND_TMUX_SESSION), hands its words to that session's MCP process. Never in Claude's way: it
 * prints nothing, and does nothing outside a Hivemind session, for other notifications, or when no MCP process listens.
 * Gives what happened, for the tests.
 */
export async function promptHook(input: string, env: NodeJS.ProcessEnv = process.env,
  send: (socketPath: string, text: string) => Promise<PromptHookReply | null> = sendPrompt): Promise<"sent" | "ignored" | "unheard"> {
  const session = cursorIdleSession(env);
  const text = permissionPrompt(input);
  if (!session || !text) return "ignored";
  const reply = await send(promptSocketPath(session), text);
  return reply?.ok ? "sent" : "unheard";
}
