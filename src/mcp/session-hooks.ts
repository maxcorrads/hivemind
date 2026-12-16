import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { CODEX_NOTIFY_COMMAND } from "../shared/launch-prompt.ts";
import { terminalSessionName } from "../shared/terminal-session.ts";
import { cursorIdleDirectory, privateDirectory } from "./cursor-idle.ts";

/**
 * Keeping agents listening (docs/agent-connection.md#keeping-agents-listening). An agent that ends its turn without
 * calling `wait` stops reading its mail. A Hivemind MCP process that joined in a Hivemind tmux session therefore serves a
 * private Unix socket, named by the session, that the session's CLI hooks ask:
 *
 * - Claude Code's Stop hook (`hivemind claude-stop-hook`, in the settings file of every Claude launch) asks whether the
 *   turn may end. With no `wait` in flight it answers `decision: block`, so Claude calls `wait` instead of stopping.
 * - Codex's `notify` (`hivemind codex-notify`, on the command line of every Codex launch) says a turn ended, and the MCP
 *   process tells the server, which then marks the agent stalled a minute after its mail instead of five.
 *
 * The session key never leaves the MCP process: the hooks only ask it, and it alone talks to the server.
 */

export { CODEX_NOTIFY_COMMAND };
/** The CLI subcommand Claude Code's Stop hook runs. */
export const CLAUDE_STOP_HOOK_COMMAND = "claude-stop-hook";
/** Claude's timeout for the Stop hook, in seconds: it only asks a local socket. */
export const CLAUDE_STOP_HOOK_TIMEOUT_SEC = 30;
/** How long a hook waits for the MCP process's answer before letting the turn end as it would without Hivemind. */
export const SESSION_HOOK_ANSWER_MS = 10_000;
/** Set for the home's own `notify` that `codex-notify` runs, so a Hivemind command there does not run itself again. */
export const CODEX_NOTIFY_CHAINED = "HIVEMIND_CODEX_NOTIFY_CHAINED";
/** A Codex config.toml is a few kilobytes; only this much is read for its `notify`. */
const MAX_CODEX_CONFIG_BYTES = 1024 * 1024;

/** What Claude reads when its Stop hook blocks the end of the turn. */
export const CLAUDE_STOP_REASON = "Hivemind: you ended your turn with no wait in flight, so nobody reads your mail. " +
  "Call the Hivemind wait tool now and keep waiting for mail. If you were explicitly told to stop, end your turn again instead.";

/** The hooks' socket of one Hivemind tmux session, beside Cursor's idle sockets but never the same file. */
export function sessionHookSocketPath(session: string, dir = cursorIdleDirectory()): string {
  return path.join(dir, `${createHash("sha256").update(`hooks:${session}`).digest("hex").slice(0, 24)}.sock`);
}

/** What the MCP process knows of its own listening when a Stop hook asks. */
export type ListeningState = {
  /** This process joined: it holds a session key. */
  joined: boolean;
  /** `wait` calls in flight in this process. */
  waits: number;
  /** The last `wait` failed for good: the inbox session was superseded, the identity is gone or the protocol changed. */
  ended: boolean;
  /** This process blocked a stop, and no `wait` has returned new mail since. */
  blocked: boolean;
};

/**
 * Whether Claude's turn may end (docs/agent-connection.md#claude-code-the-stop-hook). It may when the process never
 * joined or its wait failed for good (the standing orders say to stop), or while a `wait` is in flight. Otherwise it is
 * blocked once: `stop_hook_active` (the turn goes on because a Stop hook blocked it) with no new mail read since this
 * process blocked lets it end, so the hook cannot loop, and an agent told to stop ends its turn a second time. New mail
 * read since the block is new work: ending the turn after it is blocked again. `turnEnded`: the turn ends with the agent
 * joined and not waiting, which the server hears of.
 */
export function claudeStopDecision(stopHookActive: boolean, state: ListeningState): { block: boolean; turnEnded: boolean } {
  if (!state.joined || state.ended || state.waits > 0) return { block: false, turnEnded: false };
  if (stopHookActive && state.blocked) return { block: false, turnEnded: true };
  return { block: true, turnEnded: false };
}

/**
 * One MCP process's listening, which its Stop hook asks about (claudeStopDecision). Only new mail rearms the hook after
 * a block: a delivery that `wait` returns again because it was not acknowledged is the same mail (also when a new
 * session is offered it again), so an agent that keeps ending its turn on it is blocked once, not on every replay. Only
 * a new session key starts afresh; the same key joined again leaves a block standing.
 */
export class Listening {
  /** `wait` calls in flight in this process. */
  waits = 0;
  /** The last `wait` failed for good (ListeningState.ended). */
  ended = false;
  /** This process blocked a stop, and no `wait` has returned new mail since. */
  blocked = false;
  /** The delivery of the last mail a `wait` returned here: a redelivery repeats it. */
  private delivery: string | null = null;

  /** A successful join; `newSession` when it gave this process another session key than the one it held. */
  joined(newSession: boolean): void {
    this.ended = false;
    if (newSession) this.blocked = false;
  }

  /** A `wait` returned mail, `deliveryId` its delivery: new mail unless it is the delivery the last one returned. */
  mailRead(deliveryId: string | undefined): void {
    this.ended = false;
    if (deliveryId !== undefined && deliveryId === this.delivery) return;
    this.delivery = deliveryId ?? null;
    this.blocked = false;
  }

  /** A `wait` failed for good: the inbox session was superseded, the identity is gone or the protocol changed. */
  waitFailed(): void { this.ended = true; }

  /** Claude's Stop hook asks whether the turn may end (claudeStopDecision); a block is remembered. */
  stop(joined: boolean, stopHookActive: boolean): { block: boolean; turnEnded: boolean } {
    const decision = claudeStopDecision(stopHookActive, { joined, waits: this.waits, ended: this.ended, blocked: this.blocked });
    if (decision.block) this.blocked = true;
    return decision;
  }
}

export type SessionHookRequest = { op: "claude-stop"; stopHookActive: boolean } | { op: "turn-ended" };
export type SessionHookHandlers = {
  /** Whether Claude's Stop hook blocks the end of the turn. */
  claudeStop(stopHookActive: boolean): boolean;
  /** Codex finished a turn. */
  turnEnded(): void;
};

function parseRequest(line: string): SessionHookRequest | null {
  try {
    const request = JSON.parse(line) as { op?: unknown; stopHookActive?: unknown };
    if (request.op === "claude-stop") return { op: "claude-stop", stopHookActive: request.stopHookActive === true };
    if (request.op === "turn-ended") return { op: "turn-ended" };
  } catch { /* refused below */ }
  return null;
}

/**
 * Serves the session's hooks on `socketPath` until closed: one JSON line in, one out. As Cursor's idle socket: the file
 * is 0600 in a private folder, a replacement process for the session binds the path afresh, and closing removes only a
 * socket this server still holds. `orphaned()`: the path is gone (a process that replaced this one has exited), so the
 * caller may bind it again.
 */
export function startSessionHookServer(socketPath: string, handlers: SessionHookHandlers):
  { close(): void; listening: Promise<void>; orphaned(): boolean } {
  privateDirectory(path.dirname(socketPath));
  rmSync(socketPath, { force: true });
  let own: { dev: number; ino: number } | undefined;
  let closed = false;
  const stillOwn = () => {
    try {
      const file = lstatSync(socketPath);
      return own !== undefined && file.dev === own.dev && file.ino === own.ino;
    } catch { return false; }
  };
  let listened!: () => void;
  const listening = new Promise<void>(resolve => { listened = resolve; });
  const server = net.createServer(connection => {
    let buffer = "";
    let answered = false;
    connection.setEncoding("utf8");
    connection.on("error", () => undefined);
    connection.setTimeout(SESSION_HOOK_ANSWER_MS, () => connection.destroy());
    connection.on("data", chunk => {
      if (answered) return;
      buffer += chunk;
      if (buffer.length > 4096) return connection.destroy();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      answered = true;
      const request = parseRequest(buffer.slice(0, end));
      if (!request) return connection.destroy();
      try {
        const reply = request.op === "claude-stop" ? { block: handlers.claudeStop(request.stopHookActive) } : (handlers.turnEnded(), { ok: true });
        connection.end(`${JSON.stringify(reply)}\n`);
      } catch {
        connection.destroy();
      }
    });
  });
  server.on("error", () => undefined);
  server.listen(socketPath, () => {
    try { chmodSync(socketPath, 0o600); } catch { /* the directory is private anyway */ }
    try { const { dev, ino } = lstatSync(socketPath); own = { dev, ino }; } catch { /* already replaced */ }
    listened();
    if (closed && stillOwn()) server.close();
  });
  server.unref();
  return {
    listening,
    orphaned() {
      if (closed || own === undefined) return false;
      try { lstatSync(socketPath); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
    },
    close() {
      closed = true;
      if (stillOwn()) server.close();
    },
  };
}

/**
 * The hook's side: one request to the session's MCP process. Null when none answers in time (a session outside Hivemind,
 * an MCP process that has gone or never joined): the hook then does what the CLI would do without Hivemind.
 */
export function askSessionHook(socketPath: string, request: SessionHookRequest,
  timeoutMs = SESSION_HOOK_ANSWER_MS): Promise<Record<string, unknown> | null> {
  return new Promise(resolve => {
    let buffer = "";
    let settled = false;
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => done(null), timeoutMs);
    const done = (value: Record<string, unknown> | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", chunk => { buffer += chunk; });
    socket.on("error", () => done(null));
    socket.on("close", () => {
      try {
        const reply = JSON.parse(buffer.split("\n", 1)[0] ?? "") as unknown;
        done(reply !== null && typeof reply === "object" && !Array.isArray(reply) ? reply as Record<string, unknown> : null);
      } catch {
        done(null);
      }
    });
  });
}

type Ask = (socketPath: string, request: SessionHookRequest) => Promise<Record<string, unknown> | null>;

/**
 * Claude Code's Stop hook (docs/agent-connection.md#claude-code-the-stop-hook): what to print for one Stop event,
 * `{decision: "block", reason}` or `{}` (the turn ends). Only in a Hivemind tmux session whose MCP process answers.
 */
export async function claudeStopHookOutput(input: string, env: NodeJS.ProcessEnv = process.env,
  ask: Ask = askSessionHook): Promise<Record<string, string>> {
  let event: { hook_event_name?: unknown; stop_hook_active?: unknown } = {};
  try {
    const parsed = JSON.parse(input || "{}") as unknown;
    if (parsed !== null && typeof parsed === "object") event = parsed as typeof event;
  } catch { /* an event that cannot be read stops as usual */ return {}; }
  if (event.hook_event_name !== undefined && event.hook_event_name !== "Stop") return {};
  const session = terminalSessionName(env.HIVEMIND_TMUX_SESSION);
  if (!session) return {};
  const reply = await ask(sessionHookSocketPath(session), { op: "claude-stop", stopHookActive: event.stop_hook_active === true });
  return reply?.block === true ? { decision: "block", reason: CLAUDE_STOP_REASON } : {};
}

/** The text of a config file, or "" when it cannot be read or is too large to be one. */
function readConfig(file: string): string {
  try {
    return statSync(file).size > MAX_CODEX_CONFIG_BYTES ? "" : readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** A bare TOML key, read where the cursor is. */
const BARE_KEY = /[A-Za-z0-9_-]+/y;

/** A cursor over TOML text, for the little `codexOwnNotify` needs: keys, strings, arrays, and skipping anything else. */
class Toml {
  i = 0;
  constructor(readonly text: string) {}
  get char(): string | undefined { return this.text[this.i]; }
  /** Spaces and tabs; with `lines`, also newlines and comments (inside an array). */
  skip(lines: boolean): void {
    for (;;) {
      const c = this.char;
      if (c === " " || c === "\t" || (lines && (c === "\n" || c === "\r"))) this.i += 1;
      else if (lines && c === "#") this.toLineEnd();
      else return;
    }
  }
  toLineEnd(): void {
    const end = this.text.indexOf("\n", this.i);
    this.i = end < 0 ? this.text.length : end;
  }
  /** A string at the cursor: basic, literal, or either multi-line form. Null when it is malformed. */
  string(): string | null {
    const quote = this.char!;
    const multi = this.text.startsWith(quote.repeat(3), this.i);
    this.i += multi ? 3 : 1;
    if (multi && this.text.startsWith("\r\n", this.i)) this.i += 2;
    else if (multi && this.char === "\n") this.i += 1;
    let out = "";
    for (;;) {
      const c = this.char;
      if (c === undefined || (!multi && (c === "\n" || c === "\r"))) return null;
      if (!multi && c === quote) { this.i += 1; return out; }
      if (multi && this.text.startsWith(quote.repeat(3), this.i)) {
        // A multi-line string may end with one or two more quotes of its kind, which are its own.
        let run = 3;
        while (run < 5 && this.text[this.i + run] === quote) run += 1;
        this.i += run;
        return out + quote.repeat(run - 3);
      }
      if (c === "\\" && quote === '"') {
        const escape = this.text[this.i + 1];
        const simple: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };
        if (escape !== undefined && escape in simple) { out += simple[escape]; this.i += 2; continue; }
        const width = escape === "u" ? 4 : escape === "U" ? 8 : escape === "x" ? 2 : 0;
        if (width) {
          const hex = this.text.slice(this.i + 2, this.i + 2 + width);
          if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== width) return null;
          const code = Number.parseInt(hex, 16);
          if (code > 0x10ffff) return null;
          out += String.fromCodePoint(code);
          this.i += 2 + width;
          continue;
        }
        if (multi && /^[ \t]*\r?\n/.test(this.text.slice(this.i + 1))) {
          // A line-ending backslash: the newline and the whitespace after it are left out.
          this.i += 1;
          while (this.char !== undefined && /[ \t\r\n]/.test(this.char)) this.i += 1;
          continue;
        }
        return null;
      }
      out += c;
      this.i += 1;
    }
  }
  /**
   * A key at the cursor, as its parts: bare, basic or literal, dotted with optional spaces around the dots
   * (`features.shell_tool`, `"a b" . 'c'`). Null when it is malformed.
   */
  key(): string[] | null {
    const parts: string[] = [];
    for (;;) {
      this.skip(false);
      const c = this.char;
      let part: string | null = null;
      if (c === '"' || c === "'") {
        if (!this.text.startsWith(c.repeat(3), this.i)) part = this.string();
      } else {
        BARE_KEY.lastIndex = this.i;
        part = BARE_KEY.exec(this.text)?.[0] ?? null;
        if (part !== null) this.i += part.length;
      }
      if (part === null) return null;
      parts.push(part);
      this.skip(false);
      if (this.char !== ".") return parts;
      this.i += 1;
    }
  }
  /** A value: strings and arrays as read, anything else (numbers, dates, inline tables) skipped as `undefined`. */
  value(): unknown {
    const c = this.char;
    if (c === '"' || c === "'") return this.string();
    if (c === "[") {
      this.i += 1;
      const items: unknown[] = [];
      for (;;) {
        this.skip(true);
        if (this.char === "]") { this.i += 1; return items; }
        if (this.char === undefined) return null;
        const item = this.value();
        if (item === null) return null;
        items.push(item);
        this.skip(true);
        if (this.char === ",") this.i += 1;
        else if (this.char !== "]") return null;
      }
    }
    if (c === "{") {
      let depth = 0;
      for (; this.char !== undefined; this.i += 1) {
        if (this.char === '"' || this.char === "'") { if (this.string() === null) return null; this.i -= 1; continue; }
        if (this.char === "{") depth += 1;
        if (this.char === "}" && --depth === 0) { this.i += 1; return undefined; }
      }
      return null;
    }
    while (this.char !== undefined && !/[,\]}\n\r#]/.test(this.char)) this.i += 1;
    return undefined;
  }
}

/**
 * The `notify` command of a Codex config.toml: the top-level key's array of strings, the program first (not empty; its
 * arguments may be), or null when there is none or it cannot be read. Only what comes before the first table counts,
 * as in TOML; dotted keys on the way (`features.shell_tool = true`) are other keys.
 */
export function codexOwnNotify(text: string): string[] | null {
  const toml = new Toml(text);
  while (toml.char !== undefined) {
    toml.skip(true);
    const c = toml.char;
    if (c === undefined || c === "[") return null;
    const key = toml.key();
    if (!key || toml.text.charAt(toml.i) !== "=") return null;
    toml.i += 1;
    toml.skip(false);
    const value = toml.value();
    if (value === null) return null;
    if (key.length === 1 && key[0] === "notify")
      return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "string") && value[0] !== "" ? value as string[] : null;
    toml.skip(false);
    if (toml.char === "#") toml.toLineEnd();
    if (toml.char !== undefined && toml.char !== "\n" && toml.char !== "\r") return null;
  }
  return null;
}

/** Starts a program without waiting for it; a program that cannot start is ignored. */
function startDetached(command: string, args: string[], env: NodeJS.ProcessEnv): void {
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", env });
    child.on("error", () => undefined);
    child.unref();
  } catch { /* the home's own notify is not Hivemind's to fix */ }
}

/**
 * Codex's `notify` in a Hivemind launch (docs/agent-connection.md#codex-turn-ends), with Codex's JSON as the last
 * argument. The launch's `-c notify=…` replaces the home's own `notify`, so this first runs that one (read from
 * `$CODEX_HOME/config.toml`, else `~/.codex/config.toml`, each time) with the same arguments, then tells the session's
 * MCP process that the turn ended.
 */
export async function codexNotify(args: string[], env: NodeJS.ProcessEnv = process.env,
  ask: Ask = askSessionHook, start: typeof startDetached = startDetached): Promise<void> {
  const payload = args.at(-1) ?? "";
  if (!env[CODEX_NOTIFY_CHAINED]) {
    const home = env.CODEX_HOME || path.join(env.HOME || os.homedir(), ".codex");
    const own = codexOwnNotify(readConfig(path.join(home, "config.toml")));
    if (own) start(own[0]!, [...own.slice(1), payload], { ...env, [CODEX_NOTIFY_CHAINED]: "1" });
  }
  let type: unknown;
  try { type = (JSON.parse(payload) as { type?: unknown }).type; } catch { return; }
  if (type !== "agent-turn-complete") return;
  const session = terminalSessionName(env.HIVEMIND_TMUX_SESSION);
  if (session) await ask(sessionHookSocketPath(session), { op: "turn-ended" });
}
