import { useSyncExternalStore } from "react";
import type { Agent } from "../src/shared/types.ts";
import type { LaunchAccount } from "../src/shared/accounts.ts";
import type { CliConversation, ConversationAccount, ConversationHome } from "../src/shared/cli-conversations.ts";
import { HOST_ID_PATTERN } from "../src/shared/hosts.ts";
import { terminalSessionName } from "../src/shared/terminal-session.ts";
import { agentSessionLabel, expectedSession, recordedAgentSession, sameSession, type ExpectedSession } from "./agent-runtime.ts";
import {
  BROKER_UNAVAILABLE_HINT, SERVER_UNVERIFIED_HINT, TERMINAL_EVENT, TMUX_INSTALL_HINT, WAKE_TEXT, WAKE_TEXT_MAX, decodeTerminalData,
  encodeTerminalInput, inNativeApp, type WakeOutcome,
  launchAccountProblem, parseTerminalEvent, postNative, terminalDataLength, terminalLaunchItems,
  templateSecretNameProblem, templateSecretValueProblem, terminalSessionLaunchProblem, terminalSize,
  TERMINAL_BROKER_LIMITS, type ConversationAgent, type RecoveredSession, type TerminalEvent,
  type TerminalKillFailure, type TerminalMessage, type TerminalSessionInfo, type TerminalSessionLaunch,
} from "./native-bridge.ts";
import { trackUi } from "./ui-usage.ts";

// The page side of the apps' terminals (docs/terminal-broker.md#bridge):
// one hub per page holds the session list and the broker's status, matches
// answers to requests by id and routes each stream's output to its viewer. In
// a browser there is no hub, and every hook here reports "not native".

type Status = Extract<TerminalEvent, { type: "terminal-status" }>;
export type TerminalLaunched = Extract<TerminalEvent, { type: "terminal-launched" }>;
/** What an exact kill (Stop, Terminate, Terminate all) ended, by name, and why the rest did not. */
export type TerminalKilledMany = { sessions: string[]; errors: TerminalKillFailure[] };
/** What the app's Prepare found: whether the account is logged in, and, when not `ok`, what is wrong and its fix. */
export type AccountPreparation = { ok: boolean; loggedIn: boolean; error?: string };

export type TerminalState = {
  /** False in a browser: no terminal UI at all. */
  native: boolean;
  /** Null until the app reports them. */
  tmux: Status["tmux"] | null;
  broker: Status["broker"] | null;
  /** Every Hivemind session, sorted by name; null while unknown (no broker). */
  sessions: TerminalSessionInfo[] | null;
  /** Last complete broker list, retained only to label a reconnecting session. Never proves it is running. */
  lastKnownSessions?: TerminalSessionInfo[] | null;
  /** The latest error that answered no request of this page, e.g. Open in Terminal on a session that just ended. */
  lastError: { code: string; message: string } | null;
  /** The sessions a restart took (docs/terminal-broker.md#restart-recovery); null until the app answered or pushed them. */
  recovery?: RecoveredSession[] | null;
};

/** A refused request: `code` is the broker's (BrokerErrorCode), or "no-answer" / "not-sent" from the page. */
export class TerminalRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "TerminalRequestError";
  }
}

export type TerminalStreamHandlers = {
  /**
   * Raw bytes for xterm's write(). Call `drawn` once they are drawn (xterm's write callback): the hub acks them to
   * the app, which stops reading the broker while too much output is not acked (docs/terminal-broker.md).
   */
  output: (data: Uint8Array, drawn: () => void) => void;
  /**
   * The attach client exited with `status` (the session ended or was killed, or it was detached with tmux's own key),
   * or, with null, the stream ended without a status; the attachment is over.
   */
  exit: (status: number | null) => void;
  /**
   * The stream was lost, not ended: the app's connection to the broker dropped (a restart, a network blip, a session
   * that expired) or the broker forgot the stream, while the tmux session may well still run. The attachment is over;
   * attach again to the same session once the broker is connected and lists it as alive (TerminalView does). Without
   * this handler a lost stream is reported as exit(null).
   */
  lost?: () => void;
  /** The attach was refused (no-such-session, too-many-streams, …); the attachment is over. */
  error: (error: TerminalRequestError) => void;
  attached?: (stream: number) => void;
};

/**
 * One viewer's stream. Before the broker answers the attach, resizes are held (only the latest size) and keys are held
 * in order (at most HELD_INPUT_BYTES, the oldest dropped beyond): both go once the stream is attached, and held keys are
 * discarded if the attach fails or the viewer detaches first.
 */
export type TerminalAttachment = {
  readonly stream: number | null;
  /** Sends `data`, or holds it until the stream is attached; false once the attachment is over (nothing is sent). */
  input: (data: string | Uint8Array) => boolean;
  resize: (cols: number, rows: number) => void;
  detach: () => void;
};

type Win = Window & typeof globalThis;
type Pending =
  | { kind: "launch"; resolve: (event: TerminalLaunched) => void; reject: (error: TerminalRequestError) => void; timer: number }
  /** `targets`: the exact sessions it names, so its answer takes only those off the list, never a later one of a name. */
  | { kind: "kill"; resolve: (result: TerminalKilledMany) => void; reject: (error: TerminalRequestError) => void; timer: number;
      targets: readonly ExpectedSession[] }
  | { kind: "secrets"; resolve: (names: string[]) => void; reject: (error: TerminalRequestError) => void; timer: number }
  | { kind: "account"; resolve: (result: AccountPreparation) => void; reject: (error: TerminalRequestError) => void; timer: number }
  | { kind: "conversations"; resolve: (found: Record<string, CliConversation>) => void; reject: (error: TerminalRequestError) => void;
      timer: number }
  | { kind: "recovery"; resolve: (items: RecoveredSession[]) => void; reject: (error: TerminalRequestError) => void; timer: number }
  | { kind: "clone"; resolve: () => void; reject: (error: TerminalRequestError) => void; timer: number; progress: (text: string) => void }
  | { kind: "host-retry"; resolve: () => void; reject: (error: TerminalRequestError) => void; timer: number }
  | { kind: "wake"; resolve: (outcome: WakeOutcome) => void; reject: (error: TerminalRequestError) => void; timer: number }
  | { kind: "attach"; stream: StreamEntry };
type StreamEntry = {
  handlers: TerminalStreamHandlers;
  stream: number | null;
  closed: boolean;
  size: { cols: number; rows: number };
  sent: { cols: number; rows: number } | null;
  timer: number | null;
  /** Keys typed before the stream is attached, oldest first; `heldBytes` is their total. */
  held: Uint8Array[];
  heldBytes: number;
};

/**
 * How long the page waits for a wake's answer: past the broker's 10 seconds to start typing, a host's steps after it may
 * take a while (each SSH step up to 30 seconds). Without an answer by then the outcome is unknown, and the page says so.
 */
export const WAKE_TIMEOUT_MS = 75_000;

/** How much input typed before the stream is attached is kept for it (64 KiB); older keys beyond are dropped. */
export const HELD_INPUT_BYTES = 64 * 1024;

const BROWSER_STATE: TerminalState = { native: false, tmux: null, broker: null, sessions: null,
  lastKnownSessions: null, lastError: null };
const NO_ANSWER = "Hivemind did not answer. Is Hivemind Server running?";
/**
 * The app's answer to a terminal-launch (or -open, -kill…) posted within a second of the last one from the window, as
 * ClientTerminalRouter.throttledMessage says it: the message was refused before anything ran.
 */
export const THROTTLED_MESSAGE = "Hivemind is still handling the last request. Try again in a moment.";
/** How long a Prepare on a host may take (a copy of plugins over SSH), and a scan of a host's or this Mac's transcripts. */
const HOST_PREPARE_TIMEOUT = 16 * 60_000;
const SCAN_TIMEOUT = 60_000;
/** How many sessions the hub remembers after they stop being listed. */
const SEEN_SESSIONS = 512;
/** A clone on a host may run this long (HivemindKit RemoteHostScripts.cloneTimeout), plus a margin. */
const CLONE_TIMEOUT = 61 * 60_000;

export type TerminalHub = ReturnType<typeof createTerminalHub>;

/**
 * The hub for `win`'s bridge. `timeouts.request` bounds how long a launch, kill or attach waits for its
 * answer (the app answers a throttled one with an error, but drops a malformed one silently); `timeouts.linger` keeps the
 * sessions subscription a moment after the last viewer leaves, so remounts do not churn it; `timeouts.batchGap` spaces
 * the batches of a Terminate all of more sessions than one batch takes; `timeouts.scan` bounds a scan of transcripts.
 */
export function createTerminalHub(win: Win,
  timeouts: { request?: number; attach?: number; linger?: number; batchGap?: number; scan?: number; wake?: number } = {}) {
  const requestTimeout = timeouts.request ?? 15_000;
  const scanTimeout = timeouts.scan ?? SCAN_TIMEOUT;
  /** Between two batch kills: past the app's one-kill-a-second throttle. */
  const batchGap = timeouts.batchGap ?? 1_100;
  const attachTimeout = timeouts.attach ?? 10_000;
  const wakeTimeout = timeouts.wake ?? WAKE_TIMEOUT_MS;
  const linger = timeouts.linger ?? 1_000;
  let state: TerminalState = {
    native: true, tmux: null, broker: null, sessions: null,
    lastKnownSessions: null, lastError: null,
  };
  const listeners = new Set<() => void>();
  const pending = new Map<string, Pending>();
  /**
   * Every session this page has seen listed, by name, as last listed: where it ran once it is no longer listed, as a
   * session of a host that went offline is not (docs/terminal-broker.md#conversation-size). The newest SEEN_SESSIONS.
   */
  const seen = new Map<string, TerminalSessionInfo>();
  const remember = (session: TerminalSessionInfo) => {
    seen.delete(session.name);
    seen.set(session.name, session);
    if (seen.size > SEEN_SESSIONS) seen.delete(seen.keys().next().value!);
  };
  const streams = new Map<number, StreamEntry>();
  let nextId = 0;
  let subscribed = false;
  let releaseTimer: number | null = null;

  const post = (message: TerminalMessage) => postNative(message, win);
  const emit = () => { for (const listener of listeners) listener(); };
  const setState = (patch: Partial<TerminalState>) => { state = { ...state, ...patch }; emit(); };
  const newId = () => `p${++nextId}`;

  const dropHeld = (entry: StreamEntry) => { entry.held = []; entry.heldBytes = 0; };
  /** Keeps `data` for the stream being attached: whole chunks, oldest dropped past HELD_INPUT_BYTES (a larger one keeps its end). */
  const hold = (entry: StreamEntry, data: string | Uint8Array) => {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data.slice();
    if (bytes.length === 0) return;
    entry.held.push(bytes.length > HELD_INPUT_BYTES ? bytes.slice(bytes.length - HELD_INPUT_BYTES) : bytes);
    entry.heldBytes += Math.min(bytes.length, HELD_INPUT_BYTES);
    while (entry.heldBytes > HELD_INPUT_BYTES) entry.heldBytes -= entry.held.shift()!.length;
  };
  const sendInput = (entry: StreamEntry, data: string | Uint8Array) => {
    for (const chunk of encodeTerminalInput(data)) post({ type: "terminal-input", stream: entry.stream!, data: chunk });
  };
  const endStream = (entry: StreamEntry, status: number | null) => {
    if (entry.closed) return;
    entry.closed = true;
    dropHeld(entry);
    if (entry.timer !== null) win.clearTimeout(entry.timer);
    if (entry.stream !== null) streams.delete(entry.stream);
    entry.handlers.exit(status);
  };
  /** Over without the viewer asking and without an exit status: the session may still run (TerminalStreamHandlers.lost). */
  const loseStream = (entry: StreamEntry) => {
    if (entry.closed) return;
    entry.closed = true;
    dropHeld(entry);
    if (entry.timer !== null) win.clearTimeout(entry.timer);
    if (entry.stream !== null) streams.delete(entry.stream);
    if (entry.handlers.lost) entry.handlers.lost(); else entry.handlers.exit(null);
  };
  const failStream = (entry: StreamEntry, error: TerminalRequestError) => {
    if (entry.closed) return;
    entry.closed = true;
    dropHeld(entry);
    if (entry.timer !== null) win.clearTimeout(entry.timer);
    if (entry.stream !== null) streams.delete(entry.stream);
    entry.handlers.error(error);
  };
  const sendSize = (entry: StreamEntry) => {
    if (entry.stream === null || entry.closed) return;
    if (entry.sent && entry.sent.cols === entry.size.cols && entry.sent.rows === entry.size.rows) return;
    entry.sent = entry.size;
    post({ type: "terminal-resize", stream: entry.stream, ...entry.size });
  };

  /**
   * The broker's streams live on the app's connection; when it drops, every stream and request is over. Streams and
   * attaches still waiting are lost, not ended: their viewers attach again once the broker is back.
   */
  const brokerLost = () => {
    for (const entry of streams.values()) loseStream(entry);
    for (const [id, request] of pending) {
      pending.delete(id);
      if (request.kind === "attach") loseStream(request.stream);
      else { win.clearTimeout(request.timer); request.reject(new TerminalRequestError("no-answer", BROKER_UNAVAILABLE_HINT)); }
    }
  };

  const onEvent = (event: Event) => {
    const detail = parseTerminalEvent((event as CustomEvent).detail);
    if (!detail) return;
    switch (detail.type) {
      case "terminal-status": {
        const lost = state.broker === "connected" && detail.broker !== "connected";
        setState({ tmux: detail.tmux, broker: detail.broker,
          ...(detail.broker === "connected" ? {} : { sessions: null }),
          ...(detail.broker === "unverified" ? { lastKnownSessions: null } : {}) });
        if (lost) brokerLost();
        return;
      }
      case "sessions":
        for (const item of detail.items) remember(item);
        setState({ sessions: detail.items, lastKnownSessions: detail.items });
        return;
      case "terminal-launched": {
        const request = detail.id ? pending.get(detail.id) : undefined;
        if (request?.kind !== "launch") return;
        pending.delete(detail.id!);
        win.clearTimeout(request.timer);
        request.resolve(detail);
        return;
      }
      case "terminal-killed": {
        const request = detail.id ? pending.get(detail.id) : undefined;
        if (request?.kind !== "kill" || !("sessions" in detail)) return;
        pending.delete(detail.id!);
        win.clearTimeout(request.timer);
        // Only the sessions this request named, as it named them: a later session of the same name that the broker
        // already listed (an answer can come after the next list) stays listed.
        const ended = request.targets.filter(target => detail.sessions.includes(target.name));
        const gone = (item: TerminalSessionInfo) => ended.some(target => sameSession(target, expectedSession(item)));
        if (state.sessions?.some(gone)) {
          const remaining = state.sessions.filter(item => !gone(item));
          setState({ sessions: remaining, lastKnownSessions: remaining });
        }
        request.resolve({ sessions: detail.sessions, errors: detail.errors });
        return;
      }
      case "template-secrets": {
        const request = detail.id ? pending.get(detail.id) : undefined;
        if (request?.kind !== "secrets") return;
        pending.delete(detail.id!);
        win.clearTimeout(request.timer);
        request.resolve(detail.names);
        return;
      }
      case "account-prepared": {
        const request = detail.id ? pending.get(detail.id) : undefined;
        if (request?.kind !== "account") return;
        pending.delete(detail.id!);
        win.clearTimeout(request.timer);
        request.resolve({ ok: detail.ok, loggedIn: detail.loggedIn, ...(detail.error === undefined ? {} : { error: detail.error }) });
        return;
      }
      case "conversations-found": {
        const request = detail.id ? pending.get(detail.id) : undefined;
        if (request?.kind !== "conversations") return;
        pending.delete(detail.id!);
        win.clearTimeout(request.timer);
        request.resolve(detail.conversations);
        return;
      }
      case "recovery": {
        setState({ recovery: detail.items });
        const request = detail.id ? pending.get(detail.id) : undefined;
        if (request?.kind !== "recovery") return;
        pending.delete(detail.id!);
        win.clearTimeout(request.timer);
        request.resolve(detail.items);
        return;
      }
      case "clone-progress": {
        const request = pending.get(detail.id);
        if (request?.kind === "clone") request.progress(detail.text);
        return;
      }
      case "project-cloned": {
        const request = detail.id ? pending.get(detail.id) : undefined;
        if (request?.kind !== "clone") return;
        pending.delete(detail.id!);
        win.clearTimeout(request.timer);
        request.resolve();
        return;
      }
      case "terminal-woken": {
        const request = detail.id ? pending.get(detail.id) : undefined;
        if (request?.kind !== "wake") return;
        pending.delete(detail.id!);
        win.clearTimeout(request.timer);
        request.resolve(detail.outcome);
        return;
      }
      case "host-retried": {
        const request = detail.id ? pending.get(detail.id) : undefined;
        if (request?.kind !== "host-retry") return;
        pending.delete(detail.id!);
        win.clearTimeout(request.timer);
        request.resolve();
        return;
      }
      case "terminal-attached": {
        const request = detail.id ? pending.get(detail.id) : undefined;
        if (request?.kind !== "attach") return;
        pending.delete(detail.id!);
        const entry = request.stream;
        // The viewer left (or gave up) before the answer: the stream is not wanted.
        if (entry.closed) { post({ type: "terminal-detach", stream: detail.stream }); return; }
        if (entry.timer !== null) { win.clearTimeout(entry.timer); entry.timer = null; }
        entry.stream = detail.stream;
        streams.set(detail.stream, entry);
        entry.handlers.attached?.(detail.stream);
        // Attach carried the size of its time; a resize since then goes now, then the keys typed meanwhile, in order.
        sendSize(entry);
        const held = entry.held;
        dropHeld(entry);
        for (const bytes of held) {
          if (entry.closed) break;
          sendInput(entry, bytes);
        }
        return;
      }
      case "terminal-output": {
        const entry = streams.get(detail.stream);
        if (!entry) return;
        const stream = detail.stream;
        const bytes = terminalDataLength(detail.data);
        let acked = false;
        entry.handlers.output(decodeTerminalData(detail.data), () => {
          // Once, and only while the stream is still this viewer's: the app forgets a detached stream's output.
          if (acked || entry.closed || entry.stream !== stream || bytes === 0) return;
          acked = true;
          post({ type: "terminal-ack", stream, bytes });
        });
        return;
      }
      case "terminal-exit": {
        // A stream the viewer detached is no longer listed, so an exit without a status here was not asked for: the
        // app's connection to the broker went (it ends every stream so) or the broker detached it. The session may run.
        const entry = streams.get(detail.stream);
        if (entry && detail.status === null) loseStream(entry);
        else if (entry) endStream(entry, detail.status);
        return;
      }
      case "terminal-error": {
        const error = new TerminalRequestError(detail.code, detail.message);
        const request = detail.id ? pending.get(detail.id) : undefined;
        if (request) {
          pending.delete(detail.id!);
          if (request.kind === "attach") failStream(request.stream, error);
          else { win.clearTimeout(request.timer); request.reject(error); }
          return;
        }
        // A stream the broker no longer knows is over; other stream errors (a refused input) are not.
        const entry = detail.stream !== null ? streams.get(detail.stream) : undefined;
        if (entry && detail.code === "no-such-stream") loseStream(entry);
        if (!entry) setState({ lastError: { code: detail.code, message: detail.message } });
        return;
      }
    }
  };
  win.addEventListener(TERMINAL_EVENT, onEvent);

  const retain = () => {
    if (releaseTimer !== null) { win.clearTimeout(releaseTimer); releaseTimer = null; }
    if (!subscribed) subscribed = post({ type: "sessions-subscribe" });
  };
  const release = () => {
    if (releaseTimer !== null) win.clearTimeout(releaseTimer);
    releaseTimer = win.setTimeout(() => {
      releaseTimer = null;
      if (listeners.size === 0 && subscribed) { post({ type: "sessions-unsubscribe" }); subscribed = false; }
    }, linger);
  };

  function request<T>(kind: "launch" | "kill" | "secrets" | "account" | "conversations" | "recovery" | "clone" | "host-retry" |
    "wake",
    message: TerminalMessage & { id?: string }, timeout = requestTimeout, extra: Partial<Pending> = {}) {
    return new Promise<T>((resolve, reject) => {
      const id = message.id!;
      if (!post(message)) { reject(new TerminalRequestError("not-sent", "Terminals are available only in Hivemind.app")); return; }
      const timer = win.setTimeout(() => {
        pending.delete(id);
        reject(new TerminalRequestError("no-answer", NO_ANSWER));
      }, timeout);
      pending.set(id, { kind, resolve, reject, timer, ...extra } as Pending);
    });
  }

  /** The exact kills of `targets`, repeats dropped, in batches the app takes (see kill and killAll). */
  async function killExact(targets: readonly ExpectedSession[]): Promise<TerminalKilledMany> {
    const unique = targets.filter((target, index) => targets.findIndex(other => sameSession(other, target)) === index);
    if (unique.length === 0 || unique.some(target => !terminalSessionName(target.name) ||
        (target.host !== null && !HOST_ID_PATTERN.test(target.host)) || !Number.isSafeInteger(target.createdAt) || target.createdAt < 0)) {
      throw new TerminalRequestError("bad-message", "Not a Hivemind session");
    }
    const result: TerminalKilledMany = { sessions: [], errors: [] };
    for (let start = 0; start < unique.length; start += TERMINAL_BROKER_LIMITS.kills) {
      if (start > 0) await new Promise(resolve => win.setTimeout(resolve, batchGap));
      const batch = unique.slice(start, start + TERMINAL_BROKER_LIMITS.kills);
      // One kill after another in the app: give each its share of time on top of the usual wait.
      const answer = await request<TerminalKilledMany>("kill", { type: "terminal-kill-exact", id: newId(),
        sessions: batch.map(({ name, host, createdAt }) => ({ name, host, createdAt })) },
      requestTimeout + batch.length * 1_000, { targets: batch });
      result.sessions.push(...answer.sessions);
      result.errors.push(...answer.errors);
    }
    return result;
  }

  return {
    get state() { return state; },
    /** For useSyncExternalStore: the first listener subscribes to the session list, the last one unsubscribes. */
    subscribe(listener: () => void) {
      listeners.add(listener);
      retain();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) release();
      };
    },
    /**
     * Starts (or reuses) one session per launch; resolves with the session names, rejects when refused or unanswered.
     * `openInTerminal` asks for Terminal.app windows.
     */
    launch(launches: readonly TerminalSessionLaunch[], openInTerminal: boolean): Promise<TerminalLaunched> {
      const problem = terminalSessionLaunchProblem(launches);
      if (problem) return Promise.reject(new TerminalRequestError("bad-message", problem));
      // The UI usage counter (docs/ui-usage.md): one per launch request (a Launch or Resume, each relaunch of a restart
      // recovery, a launch again after a clone), whether one went to a remote host and whether Terminal.app opens.
      trackUi("action.agent.launch");
      if (launches.some(launch => launch.host)) trackUi("action.agent.launch.remote-host");
      if (openInTerminal) trackUi("action.agent.launch.terminal-app");
      const id = newId();
      return request<TerminalLaunched>("launch", {
        type: "terminal-launch", id, openInTerminal,
        launches: terminalLaunchItems(launches),
      });
    },
    /** Opens Terminal.app attached to a running session; false when the page could not ask. */
    open(session: string) {
      if (terminalSessionName(session) === null) return false;
      trackUi("action.terminal.open-in-terminal-app");
      return post({ type: "terminal-open", session });
    },
    /**
     * Stop and Terminate: ends exactly `target`, its host (null for this Mac), name and tmux creation time as the page saw
     * it listed. The broker lists it afresh and kills it in one tmux call only while it is still that session; it refuses
     * with no-such-session, killing nothing, when it ended or another session took its name. An app too old to know
     * terminal-kill-exact drops it (no-answer), and an older Hivemind Server.app refuses it: nothing is killed by name.
     */
    async kill(target: ExpectedSession): Promise<void> {
      trackUi("action.terminal.terminate");
      const result = await killExact([target]);
      if (result.sessions.includes(target.name)) return;
      const failure = result.errors.find(item => item.session === target.name) ?? result.errors[0];
      throw new TerminalRequestError(failure?.code ?? "no-answer", failure?.message ?? NO_ANSWER);
    },
    /** Needs you's Retry of one remote host (docs/needs-you.md); resolves once Hivemind Server took it. */
    retryHost(host: string): Promise<void> {
      if (!HOST_ID_PATTERN.test(host)) return Promise.reject(new TerminalRequestError("bad-message", "Not a host id"));
      trackUi("action.hosts.retry");
      return request<void>("host-retry", { type: "host-retry", id: newId(), host });
    },
    /**
     * Needs you's Wake up (docs/needs-you.md#wake-up): types `text` and one Return into exactly `session` as `expect` names
     * it (host, null for this Mac, and tmux creation time), which the broker lists afresh and must find running and
     * recorded for `owner`'s project and name (or for no agent), and only while its CLI waits at its composer. Each call
     * is one request (a fresh token, sent now): the broker types nothing for a repeat, or once the request is more than 10
     * seconds old by its clock when the line would go. Resolves with what came of the line once typed; rejects when nothing was typed (no-such-session,
     * not-ready with the reason in words), and with no-answer when no answer came in time, which leaves it unknown.
     */
    wake(session: string, expect: { host: string | null; createdAt: number }, owner: { project: string; agent: string },
      text: string): Promise<WakeOutcome> {
      if (!terminalSessionName(session)) return Promise.reject(new TerminalRequestError("bad-message", "Not a Hivemind session"));
      if (text.length > WAKE_TEXT_MAX || !WAKE_TEXT.test(text))
        return Promise.reject(new TerminalRequestError("bad-message", "Wake up types one line of printable ASCII"));
      trackUi("action.agent.wake-up");
      return request<WakeOutcome>("wake", { type: "terminal-wake", id: newId(), session,
        expect: { host: expect.host, createdAt: expect.createdAt }, project: owner.project, agent: owner.agent, text,
        token: crypto.randomUUID(), issuedAt: Date.now() }, wakeTimeout);
    },
    /**
     * Terminate all: ends exactly each of `targets` (as kill does) with batch terminal-kill-exacts of at most
     * TERMINAL_BROKER_LIMITS.kills, which the app runs one after another and counts as one throttled request, so none
     * is refused or dropped. More than one batch waits out the throttle between them. Resolves with what ended and
     * what did not.
     */
    killAll(targets: readonly ExpectedSession[]): Promise<TerminalKilledMany> {
      trackUi("action.terminal.terminate-all");
      return killExact(targets);
    },
    /** A worker template's secret names kept by Hivemind Server.app. An older app answers unknown-type. */
    templateSecrets(template: string): Promise<string[]> {
      return request<string[]>("secrets", { type: "template-secrets-list", id: newId(), template });
    },
    /** Adds or replaces one secret; resolves with the template's names. The value is checked here as the app checks it. */
    setTemplateSecret(template: string, name: string, value: string): Promise<string[]> {
      const problem = templateSecretNameProblem(name) ?? templateSecretValueProblem(value);
      if (problem) return Promise.reject(new TerminalRequestError("bad-message", problem));
      return request<string[]>("secrets", { type: "template-secrets-set", id: newId(), template, name, value });
    },
    /** Deletes one secret, or every secret of the template when `name` is null; resolves with the names left. */
    deleteTemplateSecrets(template: string, name: string | null): Promise<string[]> {
      return request<string[]>("secrets", { type: "template-secrets-delete", id: newId(), template, name });
    },
    /**
     * The Accounts sheet's Prepare: Hivemind Server.app builds the account's shadow before its login (a primary is only
     * checked). The account is checked here as the app checks it and sent with its five fields only, and its command
     * when it names one (the app's login hints and same-account check run it). An older app answers unknown-type.
     */
    prepareAccount(account: LaunchAccount, host?: string): Promise<AccountPreparation> {
      const problem = launchAccountProblem(account);
      if (problem) return Promise.reject(new TerminalRequestError("bad-message", problem));
      const { driver, label, homePath, shadowPath, command } = account;
      // On a host (docs/remote-hosts.md#accounts) Prepare copies this Mac's configuration over SSH: it may take minutes.
      return request<AccountPreparation>("account",
        { type: "account-prepare", id: newId(),
          account: { id: account.id, driver, label, homePath, shadowPath, ...(command && command !== driver ? { command } : {}) },
          ...(host ? { host } : {}) },
        host ? HOST_PREPARE_TIMEOUT : requestTimeout);
    },
    /**
     * Find last conversations where they live: on a remote host (docs/remote-hosts.md#conversations), each one carrying
     * the host, or with `host` null on this Mac, none carrying one (docs/terminal-broker.md#conversation-size). `homes`
     * are account homes to read besides `~/.claude*` and `~/.codex*`; with the catalog's `accounts`, each conversation names
     * the ones whose config folder holds it there; `since` (Unix ms) looks further back than the last week (restart
     * recovery). An answer from anywhere else is refused. An older app drops a find with no host, and nothing answers.
     */
    async findConversations(host: string | null, agents: ConversationAgent[],
      scan: { homes?: readonly ConversationHome[]; accounts?: readonly ConversationAccount[]; since?: number } = {}):
      Promise<Record<string, CliConversation>> {
      const { homes = [], accounts = [], since } = scan;
      const found = await request<Record<string, CliConversation>>("conversations",
        { type: "conversations-find", id: newId(), ...(host ? { host } : {}), agents, ...(homes.length ? { homes: [...homes] } : {}),
          ...(accounts.length ? { accounts: [...accounts] } : {}), ...(since === undefined ? {} : { since: Math.max(0, Math.floor(since)) }) },
        scanTimeout);
      if (Object.values(found).some(conversation => (conversation.host ?? null) !== host)) {
        throw new TerminalRequestError("bad-message", "The conversations are not from where they were asked for");
      }
      return found;
    },
    /** The session `name` as this page last saw it listed, listed now or not; undefined when it never was. */
    seenSession(name: string): TerminalSessionInfo | undefined {
      return seen.get(name);
    },
    /** The sessions a restart took (docs/terminal-broker.md#restart-recovery), also kept in `state.recovery`. */
    recovery(): Promise<RecoveredSession[]> {
      return request<RecoveredSession[]>("recovery", { type: "recovery-list", id: newId() });
    },
    /** Human resumed or dismissed these lost sessions; resolves with what is left. */
    dismissRecovery(sessions: readonly string[]): Promise<RecoveredSession[]> {
      const names = [...new Set(sessions)].filter(name => terminalSessionName(name));
      if (names.length === 0) return Promise.resolve(state.recovery ?? []);
      return request<RecoveredSession[]>("recovery", { type: "recovery-dismiss", id: newId(), sessions: names.slice(0, 64) });
    },
    /**
     * Clones a project folder missing on a remote host, after Human confirmed it (docs/remote-hosts.md#launch). `progress`
     * gets each line of git's progress; `cancel` stops it, and the host removes what it cloned.
     */
    clone(host: string, cwd: string, progress: (text: string) => void): { done: Promise<void>; cancel: () => void } {
      const id = newId();
      const done = request<void>("clone", { type: "project-clone", id, host, cwd }, CLONE_TIMEOUT, { progress } as Partial<Pending>);
      return { done, cancel: () => { post({ type: "project-clone-cancel", id }); } };
    },
    attach(session: string, cols: number, rows: number, handlers: TerminalStreamHandlers): TerminalAttachment {
      const entry: StreamEntry = {
        handlers, stream: null, closed: false, size: terminalSize(cols, rows), sent: null, timer: null, held: [], heldBytes: 0,
      };
      const id = newId();
      const fail = (code: string, message: string) => {
        // Reported after attach() returns, as an answer would be.
        queueMicrotask(() => failStream(entry, new TerminalRequestError(code, message)));
      };
      if (!terminalSessionName(session)) fail("bad-message", "Not a Hivemind session");
      else if (!post({ type: "terminal-attach", id, session, ...entry.size })) fail("not-sent", "Terminals are available only in Hivemind.app");
      else {
        entry.sent = entry.size;
        pending.set(id, { kind: "attach", stream: entry });
        entry.timer = win.setTimeout(() => { entry.timer = null; failStream(entry, new TerminalRequestError("no-answer", NO_ANSWER)); }, attachTimeout);
      }
      return {
        get stream() { return entry.closed ? null : entry.stream; },
        input(data) {
          if (entry.closed) return false;
          if (entry.stream === null) hold(entry, data);
          else sendInput(entry, data);
          return true;
        },
        resize(nextCols, nextRows) {
          entry.size = terminalSize(nextCols, nextRows);
          sendSize(entry);
        },
        detach() {
          if (entry.closed) return;
          const stream = entry.stream;
          entry.closed = true;
          dropHeld(entry);
          if (entry.timer !== null) { win.clearTimeout(entry.timer); entry.timer = null; }
          if (stream !== null) { streams.delete(stream); post({ type: "terminal-detach", stream }); }
        },
      };
    },
    dispose() {
      win.removeEventListener(TERMINAL_EVENT, onEvent);
      if (releaseTimer !== null) win.clearTimeout(releaseTimer);
      for (const request of pending.values()) {
        if (request.kind !== "attach") win.clearTimeout(request.timer);
        else {
          if (request.stream.timer !== null) win.clearTimeout(request.stream.timer);
          dropHeld(request.stream);
        }
      }
      pending.clear();
      listeners.clear();
    },
  };
}

let shared: TerminalHub | null = null;

/** The page's hub, created on first use inside either app; null in a browser. */
export function terminalHub(): TerminalHub | null {
  if (!shared && typeof window !== "undefined" && inNativeApp(window)) shared = createTerminalHub(window);
  return shared;
}

/** Tests only: forget the page's hub (the next terminalHub() makes a new one). */
export function resetTerminalHub() {
  shared?.dispose();
  shared = null;
}

const noop = () => () => {};
const browserState = () => BROWSER_STATE;

/** Terminal status and sessions, kept current while mounted; `native` false (and nothing sent) in a browser. */
export function useTerminalState(): TerminalState {
  const hub = terminalHub();
  return useSyncExternalStore(hub ? hub.subscribe : noop, hub ? () => hub.state : browserState, browserState);
}

/** The session an agent reported on join, when it is a Hivemind session name. */
export function agentTerminalSession(agent: Pick<Agent, "terminalSession"> | undefined | null): string | null {
  return agentSessionLabel(agent);
}

/** The running session of that name, if the broker lists it. */
export function liveSession(state: TerminalState, name: string | null): TerminalSessionInfo | null {
  if (!name || !state.sessions) return null;
  return state.sessions.find(item => item.name === name && item.alive) ?? null;
}

type SessionAgent = Pick<Agent, "name" | "project" | "removedAt" | "terminalSession">;

/**
 * The fallback for an agent that reported no session (a Codex config without env_vars, docs/agent-connection.md):
 * the one live session the broker recorded at launch for its project and name (case-insensitive). None when several
 * match, and none that another agent's label claims (that agent joined from it since).
 */
export function recordedSession(state: TerminalState, agent: SessionAgent | undefined | null,
  agents: readonly SessionAgent[] = []): TerminalSessionInfo | null {
  return agent && state.sessions ? recordedAgentSession(agent, { agents }, state.sessions) : null;
}

/** The live session an agent runs in: the one it reported on join when it has that label, else recordedSession. */
export function agentLiveSession(state: TerminalState, agent: SessionAgent | undefined | null,
  agents: readonly SessionAgent[] = []): TerminalSessionInfo | null {
  const label = agentTerminalSession(agent);
  return label ? liveSession(state, label) : recordedSession(state, agent, agents);
}

/** `server` offers Start Hivemind Server. */
export type TerminalBlocker = {
  kind: "server" | "unverified" | "tmux" | "connecting";
  message: string;
};

/** Why terminals cannot be used right now, or null when they can. */
export function terminalBlocker(state: TerminalState): TerminalBlocker | null {
  if (!state.native) return null;
  if (state.broker === "unverified") return { kind: "unverified", message: SERVER_UNVERIFIED_HINT };
  if (state.broker === "unavailable") return { kind: "server", message: BROKER_UNAVAILABLE_HINT };
  if (state.broker !== "connected") return { kind: "connecting", message: "Connecting to Hivemind Server…" };
  if (state.tmux === "missing") return { kind: "tmux", message: TMUX_INSTALL_HINT };
  if (state.tmux !== "available") return { kind: "connecting", message: "Looking for tmux…" };
  return null;
}

// ---- Look ----------------------------------------------------------------------------------------------------------

/** ANSI colors readable on --surface; the rest of the theme comes from the design tokens. */
const ANSI = {
  light: {
    black: "#16171b", red: "#c4312f", green: "#1f7a45", yellow: "#8a6100", blue: "#2957c4", magenta: "#8b3fb8", cyan: "#0f7580",
    white: "#676a73", brightBlack: "#8b8e97", brightRed: "#d9453f", brightGreen: "#2a9357", brightYellow: "#a37500",
    brightBlue: "#3a6ee0", brightMagenta: "#a052d0", brightCyan: "#16909c", brightWhite: "#3b3d44",
  },
  dark: {
    black: "#3b3d44", red: "#ef6b6b", green: "#5fc88f", yellow: "#e0b25c", blue: "#6ea8ff", magenta: "#c58af9", cyan: "#4fc4cf",
    white: "#c2c4ca", brightBlack: "#676a73", brightRed: "#ff8a8a", brightGreen: "#7ee2a8", brightYellow: "#f2cc7a",
    brightBlue: "#93bfff", brightMagenta: "#d8a8ff", brightCyan: "#7adbe3", brightWhite: "#ececef",
  },
} as const;

/**
 * A token's color as rgb()/rgba(), which xterm parses (it does not read oklch). Drawn on a 1×1 canvas;
 * where there is no canvas the value is returned unchanged.
 */
export function rgbColor(value: string, alpha = 1, doc: Document = document): string {
  try {
    const canvas = doc.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return value;
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = "#000";
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
    const opacity = Math.round((a! / 255) * alpha * 1000) / 1000;
    return opacity >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${opacity})`;
  } catch {
    return value;
  }
}

export const isDarkTheme = (doc: Document = document) => doc.documentElement.classList.contains("dark");

/** xterm's theme for the current light/dark tokens (html.dark, web/use-theme.ts). */
export function terminalTheme(doc: Document = document) {
  const style = doc.defaultView?.getComputedStyle(doc.documentElement);
  const token = (name: string, fallback: string) => style?.getPropertyValue(name).trim() || fallback;
  const dark = isDarkTheme(doc);
  const background = rgbColor(token("--surface", dark ? "#17181c" : "#ffffff"), 1, doc);
  const foreground = rgbColor(token("--ink", dark ? "#ececef" : "#16171b"), 1, doc);
  return {
    background, foreground, cursor: foreground, cursorAccent: background,
    selectionBackground: rgbColor(token("--accent", "#4b6fd6"), 0.3, doc),
    ...(dark ? ANSI.dark : ANSI.light),
  };
}

/** The terminal font: the UI's mono stack (--mono). */
export function terminalFont(doc: Document = document) {
  return doc.defaultView?.getComputedStyle(doc.documentElement).getPropertyValue("--mono").trim() || "ui-monospace, monospace";
}

// ---- Keys ----------------------------------------------------------------------------------------------------------

/** What a key of the touch row sends. Arrows follow the application cursor mode the program asked for. */
export function touchKey(key: "esc" | "tab" | "ctrl-c" | "up" | "down" | "left" | "right", applicationCursor = false): string {
  const arrow = (code: string) => (applicationCursor ? "\x1bO" : "\x1b[") + code;
  switch (key) {
    case "esc": return "\x1b";
    case "tab": return "\t";
    case "ctrl-c": return "\x03";
    case "up": return arrow("A");
    case "down": return arrow("B");
    case "right": return arrow("C");
    case "left": return arrow("D");
  }
}

/** Typed text with Ctrl held (the touch row's sticky Ctrl): a letter or @[\]^_ becomes its control code; other text is unchanged. */
export function withControl(data: string): string {
  if (data.length !== 1) return data;
  if (data === " ") return "\0";
  if (data === "?") return "\x7f";
  const code = data.toUpperCase().charCodeAt(0);
  return code >= 0x40 && code <= 0x5f ? String.fromCharCode(code - 0x40) : data;
}
