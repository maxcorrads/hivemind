import { useEffect, useRef, useState } from "react";
import { terminalSessionName } from "../src/shared/terminal-session.ts";
import { launchEnvironmentProblem } from "../src/shared/launch-environment.ts";
import { accountCommandProblem, accountPathProblem, accountSpecSchema, ACCOUNT_DRIVERS, ACCOUNT_LIMITS, type LaunchAccount } from "../src/shared/accounts.ts";
import { workerSecretNameProblem } from "../src/shared/worker-templates.ts";
import { HOST_ID_PATTERN } from "../src/shared/hosts.ts";
import { isTemplatePermissionProfile, type TemplatePermissionProfile } from "../src/shared/permission-profiles.ts";
import { MAX_CONVERSATION_ACCOUNTS, type CliConversation, type ConversationAccount, type ConversationHome } from "../src/shared/cli-conversations.ts";
import { hashFor, parseHash, type Sel } from "./selection.ts";
import { trackUi } from "./ui-usage.ts";

// Hivemind.app on the Mac (macos/) loads this UI in a WKWebView and registers
// window.webkit.messageHandlers.hivemind; the contract is HivemindKit/Bridge.swift.
// Everything here is inert in a browser: no handler, no messages, no listener.

/** The DOM event native commands arrive as: CustomEvent with detail {command, hash?}. */
export const NATIVE_EVENT = "hivemind:native";

type Poster = { postMessage(message: unknown): void };
type BridgeWindow = { webkit?: { messageHandlers?: { hivemind?: Poster } } };

/** The app's message handler, or null in a browser. */
export function nativeBridge(win: unknown = globalThis.window): Poster | null {
  const handler = (win as BridgeWindow | undefined)?.webkit?.messageHandlers?.hivemind;
  return typeof handler?.postMessage === "function" ? handler : null;
}

export const inNativeApp = (win?: unknown) => nativeBridge(win) !== null;

export type NativeMessage =
  | { type: "ready" }
  /** `target` is the hash route the notice opens; the app hands it back as a "navigate" command on click. */
  | { type: "notify"; title: string; body: string; tag: string; target: string }
  /** The Dock badge: `count` For you messages; `unread` asks for a dot when there are none but other unread messages. */
  | { type: "badge"; count: number; unread: boolean }
  | TerminalMessage;

/** Posts to the app; false in a browser or when WebKit refuses the message. */
export function postNative(message: NativeMessage, win?: unknown): boolean {
  const bridge = nativeBridge(win);
  if (!bridge) return false;
  try {
    bridge.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

export function notifyNative(notice: { title: string; body: string; tag: string; target: Sel }, win?: unknown) {
  return postNative({ type: "notify", title: notice.title, body: notice.body, tag: notice.tag,
    target: `#${hashFor(notice.target)}` }, win);
}

export type DockBadge = { count: number; unread: boolean };

/** A badge sender that crosses the bridge only when the badge changes, not on every snapshot. */
export function badgeSync(post: (message: NativeMessage) => boolean = message => postNative(message)) {
  let last: string | null = null;
  return ({ count, unread }: DockBadge) => {
    const key = `${count}:${unread}`;
    if (key === last) return;
    if (post({ type: "badge", count, unread })) last = key;
  };
}

export type NativeCommandHandlers = {
  jump: () => void;
  forYou: () => void;
  settings: () => void;
  toggleTheme: () => void;
  navigate: (sel: Sel) => void;
  /** The app just started with this window: Needs you when something waits there (docs/needs-you.md#the-view). */
  start: () => void;
};

/** Runs one native command; false for anything unknown or malformed. */
export function runNativeCommand(detail: unknown, handlers: NativeCommandHandlers): boolean {
  if (!detail || typeof detail !== "object") return false;
  const { command, hash } = detail as { command?: unknown; hash?: unknown };
  switch (command) {
    case "jump": handlers.jump(); return true;
    case "for-you": handlers.forYou(); return true;
    case "settings": handlers.settings(); return true;
    case "toggle-theme": handlers.toggleTheme(); return true;
    case "start": handlers.start(); return true;
    case "navigate":
      // Only in-app routes: parseHash reads anything else as #general.
      if (typeof hash !== "string" || !/^#\/\S+$/.test(hash)) return false;
      handlers.navigate(parseHash(hash));
      return true;
    default:
      return false;
  }
}

/**
 * Wires the page to the app: native commands to `handlers`, the attention
 * total (and whether to show a dot without one) to the Dock badge, and "ready"
 * once the page can act on commands. `badge` is null until there is a
 * snapshot, so a reload does not clear the Dock badge on the way.
 */
export function useNativeBridge({ ready, badge, handlers }: {
  ready: boolean; badge: DockBadge | null; handlers: NativeCommandHandlers;
}) {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const [sendBadge] = useState(() => badgeSync());
  // Declared before "ready" so the listener is attached when the app starts sending.
  useEffect(() => {
    if (!inNativeApp()) return;
    const onCommand = (event: Event) => { runNativeCommand((event as CustomEvent).detail, handlersRef.current); };
    window.addEventListener(NATIVE_EVENT, onCommand);
    return () => window.removeEventListener(NATIVE_EVENT, onCommand);
  }, []);
  const count = badge?.count ?? null, unread = badge?.unread ?? false;
  useEffect(() => { if (count !== null) sendBadge({ count, unread }); }, [count, unread, sendBadge]);
  useEffect(() => { if (ready) postNative({ type: "ready" }); }, [ready]);
}

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/** What the connect screen's Start Hivemind Server opens; the app intercepts it from the page too and cancels the navigation. */
export const SERVER_START_URL = "hivemind-server://start";

/** Asks Hivemind Server to show its Hosts log (Needs you's host card); the app forwards it there. It changes nothing. */
export const SERVER_HOSTS_LOG_URL = "hivemind-server://hosts-log";

/** How the page opens a URL the app intercepts. Tests, which have no app to cancel it, replace `open`. */
export const appLinks = { open(url: string) { window.location.assign(url); } };

/**
 * Asks Hivemind.app to start Hivemind Server (the terminal broker lives in it): the app launches the
 * server app, or asks the running one to start its server. False in a browser, which is never offered it.
 */
export function startHivemindServer(win?: unknown): boolean {
  if (!nativeBridge(win)) return false;
  trackUi("action.server.start");
  try {
    appLinks.open(SERVER_START_URL);
    return true;
  } catch {
    return false;
  }
}

/**
 * Asks Hivemind Server, through Hivemind.app, to show its Hosts log, as the Hosts menu's Show Hosts Log does. False in
 * a browser, which is never offered it.
 */
export function showHostsLog(win?: unknown): boolean {
  if (!nativeBridge(win)) return false;
  trackUi("action.hosts.show-log");
  try {
    appLinks.open(SERVER_HOSTS_LOG_URL);
    return true;
  } catch {
    return false;
  }
}

// Terminals (the apps only; docs/terminal-broker.md#bridge). Agents launched
// from Hivemind run in tmux sessions that Hivemind Server.app's broker owns on
// the Mac; the app relays these messages to it over a Unix socket. The page side
// (requests, streams, the session list) is web/use-terminal.ts.

/** The DOM event terminal events arrive as: CustomEvent with detail {type, …}. */
export const TERMINAL_EVENT = "hivemind:terminal";

export const TMUX_INSTALL_COMMAND = "brew install tmux";
export const TMUX_INSTALL_HINT = `Install tmux: ${TMUX_INSTALL_COMMAND}`;
export const BROKER_UNAVAILABLE_HINT = "Start Hivemind Server to use terminals";
/**
 * Broker `unverified`: Hivemind.app could not prove this server is the one Hivemind Server started (a `hivemind
 * serve` run by hand, or something else on the port), so this window was opened without terminals
 * (docs/macos.md#verifying-the-server).
 */
export const SERVER_UNVERIFIED_HINT =
  "Terminals are off in this window: Hivemind couldn't verify that Hivemind Server started this server. Start the server from Hivemind Server, then reload.";

/** The broker's limits (HivemindKit BrokerLimits); the app drops a message that breaks any. */
export const TERMINAL_BROKER_LIMITS = {
  launches: 24, kills: 24, commandBytes: 8 * 1024, titleChars: 200, pathBytes: 1024, agentChars: 64, requestIdChars: 64,
  inputBytes: 64 * 1024, streams: 16, cols: { min: 2, max: 1000 }, rows: { min: 1, max: 500 },
  /** One client → broker line (BrokerLimits.maxRequestBytes): the whole launch message has to fit. */
  requestBytes: 1024 * 1024,
} as const;

/** A template secret's value (HivemindKit TemplateSecretValue): 1–512 printable ASCII characters, no space, tab, newline or NUL. */
const SECRET_VALUE = /^[\x21-\x7e]{1,512}$/;

/** One agent session to start, or reuse when it already runs (the same project + agent). */
export type TerminalSessionLaunch = {
  /** Project slug. */
  project: string;
  /** The agent's name; null for a new agent (the broker picks hm-<project>-new-<n>). */
  agent: string | null;
  /** tmux window / Terminal.app title, e.g. "Acme - Atlas". */
  title: string;
  /** Absolute, "~" or "~/…"; null or absent: the home folder. */
  cwd?: string | null;
  /** Shell text run by /bin/zsh -lic in the folder. */
  command: string;
  /**
   * The session the agent last reported (agent.terminalSession): the broker reuses it while it runs, so an agent
   * first launched as hm-<project>-new-<n> keeps it on Resume. A hint only; the broker never creates a session by it.
   */
  session?: string | null;
  /**
   * The sheet's Environment variables (src/shared/launch-environment.ts), handed to the agent's shell through a
   * private file, never argv. Ignored when the launch reuses a running session. Absent when none.
   */
  environment?: Record<string, string>;
  /** The worker template launched: Hivemind Server adds the template's secrets from its Keychain (docs/terminal-broker.md#template-secrets). */
  template?: string;
  /**
   * The account the server resolved for this launch (docs/accounts.md), paths as stored: the broker expands their
   * `~/`. Its `command`, when it names one, is the word `command` above runs (docs/accounts.md#command). Ignored when
   * the launch reuses a running session, which keeps its account. Absent: no account.
   */
  account?: LaunchAccount;
  /**
   * The remote host to run on (docs/remote-hosts.md#launch), a host id from the server's catalog. Absent: this Mac,
   * as before hosts. A launch that reuses a running session goes to the session's own host.
   */
  host?: string;
  /**
   * The permission profile its command was built with (docs/worker-templates.md#launch-agent): a label the broker
   * records with the session it creates, so restart recovery resumes it with the same one. It changes nothing that runs.
   */
  profile?: TemplatePermissionProfile;
};

/** Page → app. `id` is the page's own request id (1–64 chars), echoed on the answer. */
export type TerminalMessage =
  /** Answered with terminal-launched. openInTerminal: also open a Terminal.app window attached to each (the Mac only). */
  | { type: "terminal-launch"; id?: string; launches: TerminalSessionLaunch[]; openInTerminal: boolean }
  /** Open a Terminal.app window attached to a running session (the Mac only). */
  | { type: "terminal-open"; session: string }
  /** Answered with terminal-attached, then terminal-output until terminal-exit. */
  | { type: "terminal-attach"; id?: string; session: string; cols: number; rows: number }
  /** `data` is base64, 1–64 KiB decoded (encodeTerminalInput splits a paste). */
  | { type: "terminal-input"; stream: number; data: string }
  | { type: "terminal-resize"; stream: number; cols: number; rows: number }
  /** Closes the stream; the session keeps running. */
  | { type: "terminal-detach"; stream: number }
  /**
   * The page drew `bytes` (decoded) of the stream's terminal-output. The app stops reading the broker while
   * more than 1 MiB of a window's output is not acked, and reads again at 256 KiB (HivemindKit TerminalOutputFlow).
   */
  | { type: "terminal-ack"; stream: number; bytes: number }
  /**
   * Stop, Terminate and Terminate all, after the page confirmed with the user: 1–24 sessions (TERMINAL_BROKER_LIMITS.kills),
   * each exactly as the page saw it listed (its host, null for this Mac, name and tmux creation time). The app asks the
   * broker's kill.exact for each, one after another, counted as one request against its kill throttle, and answers once
   * with terminal-killed carrying `sessions` and `errors`; one that ended or that another session replaced under its
   * name is an error (no-such-session), never killed. The page no longer kills by name (terminal-kill): an app that
   * does not know this message drops it.
   */
  | { type: "terminal-kill-exact"; id?: string; sessions: { name: string; host: string | null; createdAt: number }[] }
  /** terminal-status and sessions now, then sessions on every change. */
  | { type: "sessions-subscribe" }
  | { type: "sessions-unsubscribe" }
  /**
   * Worker template secrets, kept by Hivemind Server.app in the Keychain (docs/worker-templates.md#secrets). Each is
   * answered with template-secrets (the template's secret names, never a value) or terminal-error.
   */
  | { type: "template-secrets-list"; id: string; template: string }
  | { type: "template-secrets-set"; id: string; template: string; name: string; value: string }
  /** `name` null: every secret of the template. */
  | { type: "template-secrets-delete"; id: string; template: string; name: string | null }
  /**
   * The Accounts sheet's Prepare (docs/accounts.md#sheet): Hivemind Server.app builds a shadow's folder and links before
   * its login, and checks a primary's login. Paths as stored: the app expands their `~/`. Answered with account-prepared.
   * With `host`, on that remote host (docs/remote-hosts.md#accounts): its directories get this Mac's configuration, and
   * its login there is checked against this Mac's.
   */
  | { type: "account-prepare"; id: string; account: LaunchAccount; host?: string }
  /**
   * Find last conversations on a remote host (docs/remote-hosts.md#conversations), or with no `host` on this Mac, which
   * the agent panel asks for its conversation's size (docs/terminal-broker.md#conversation-size); answered with
   * conversations-found. `homes`: account homes the scan reads besides `~/.claude*` and `~/.codex*`. With the catalog's
   * `accounts`, each conversation names the ones whose config folder holds it there; `since` (Unix ms) looks further
   * back than the last week (restart recovery).
   */
  | { type: "conversations-find"; id: string; host?: string; agents: ConversationAgent[]; homes?: ConversationHome[];
      accounts?: ConversationAccount[]; since?: number }
  /** The sessions a restart took (docs/terminal-broker.md#restart-recovery); answered with recovery. */
  | { type: "recovery-list"; id: string }
  /** Human resumed or dismissed these lost sessions (1–64 names); answered with recovery, what is left. */
  | { type: "recovery-dismiss"; id: string; sessions: string[] }
  /**
   * Clone a project folder missing on a remote host from this Mac's origin, once Human confirmed it
   * (docs/remote-hosts.md#launch): answered with project-cloned or terminal-error, its progress coming as clone-progress
   * with the same id.
   */
  | { type: "project-clone"; id: string; host: string; cwd: string }
  /** Stop that clone: the host stops it and removes what it cloned. */
  | { type: "project-clone-cancel"; id: string }
  /**
   * Needs you's Retry of one remote host (docs/needs-you.md): a failed list is asked again over its connection, a host
   * that cannot be reached reconnects. Answered with host-retried.
   */
  | { type: "host-retry"; id: string; host: string }
  /**
   * Needs you's Wake up (docs/needs-you.md#wake-up): `text` (one line of printable ASCII, at most WAKE_TEXT_MAX
   * characters), then Return, typed into exactly the session `expect` names, which the broker must list afresh, running
   * and recorded for `project` and `agent` (or for no agent), and only while its CLI waits at its composer. `token` names
   * this one request (a repeat types nothing) and `issuedAt` (Unix ms) bounds how late it may still type. Answered with
   * terminal-woken; refused with no-such-session (another session now) or not-ready (a prompt on screen, a turn running…).
   */
  | { type: "terminal-wake"; id: string; session: string; expect: { host: string | null; createdAt: number }; project: string;
      agent: string; text: string; token: string; issuedAt: number }
  /**
   * Text tmux copied in an in-app terminal (a mouse selection), which reached xterm as OSC 52 right after the user's
   * copy gesture in that view (web/terminal-clipboard.ts): Hivemind.app puts it on the Mac's clipboard. Never relayed
   * to the broker, never answered. 1 byte to TERMINAL_COPY_MAX_BYTES of UTF-8. See docs/terminal-broker.md#copying.
   */
  | { type: "terminal-copy"; text: string };

/**
 * What a wake came to once its line was typed: `sent` (in the composer, and Return pressed), `not-sent` (typed, but
 * Return held back: the composer did not show exactly the line, or a prompt appeared), `unknown` (a host stopped
 * answering meanwhile).
 */
export type WakeOutcome = "sent" | "not-sent" | "unknown";

/** The longest line Wake up types (HivemindKit BrokerWake.maxText). */
export const WAKE_TEXT_MAX = 300;
/** What Wake up may type: printable ASCII only, so no control key, escape sequence or newline (BrokerWake). */
export const WAKE_TEXT = /^[\x20-\x7e]+$/;

/**
 * Bytes (UTF-8) of one terminal copy, at most (HivemindKit BridgeMessage.maxCopyBytes): 1 MiB, some 13,000 full lines
 * of 80 columns. A larger copy is dropped whole, never cut.
 */
export const TERMINAL_COPY_MAX_BYTES = 1024 * 1024;

/** An agent Find last conversations looks for: the server's `lastConversations` input. */
export type ConversationAgent = { id: string; name: string; worktree: string | null };

export type TerminalSessionInfo = {
  name: string;
  /** Project slug and agent name recorded at launch; labels only. Map agents by agent.terminalSession, else these (recordedSession). */
  project: string | null;
  agent: string | null;
  alive: boolean;
  /** tmux clients attached: Terminal.app windows and in-app terminals alike. */
  attached: number;
  /** Unix ms, when tmux created it (to the second); the broker's estimate while `provisional`. */
  createdAt: number;
  /** The remote host the session runs on (docs/remote-hosts.md#sessions-and-terminals); absent on this Mac. */
  host?: string;
  /**
   * Just started on a host and not listed there yet: `createdAt` is only the broker's estimate, so nothing that ends or
   * types into exactly this session (Stop, Terminate, Wake up) is offered until a list has it. Absent otherwise.
   */
  provisional?: true;
};

/** A project folder missing on a remote host, which a clone from this Mac's origin can fill (code clone-required). */
export type CloneOffer = { host: string; cwd: string; bytes: number | null };
export type TerminalLaunchFailure = { index: number; code: string; message: string; clone?: CloneOffer };
/**
 * A session a restart took (HivemindKit RecordedSession): where it ran, and the account and permission profile it started
 * under, when known.
 */
export type RecoveredSession = {
  name: string;
  project: string | null;
  agent: string | null;
  host?: string;
  account?: string;
  driver?: "codex" | "claude";
  profile?: TemplatePermissionProfile;
  /** Unix ms. */
  createdAt: number;
  lostAt?: number;
};
/** A session of a batch terminal-kill that did not end; `code` no-such-session when it had already gone. */
export type TerminalKillFailure = { session: string; code: string; message: string };

/** App → page, as the detail of a TERMINAL_EVENT. */
export type TerminalEvent =
  | { type: "terminal-status"; tmux: "available" | "missing" | "unknown"; broker: "connected" | "connecting" | "unavailable" | "unverified" }
  | { type: "sessions"; items: TerminalSessionInfo[] }
  /** names[i] is launches[i]'s session, or null when it failed (see errors). */
  | { type: "terminal-launched"; id: string | null; names: (string | null)[]; created: string[]; errors: TerminalLaunchFailure[] }
  | { type: "terminal-attached"; id: string | null; stream: number; session: string }
  /** `data` is base64: decodeTerminalData, then xterm's write(Uint8Array). */
  | { type: "terminal-output"; stream: number; data: string }
  | { type: "terminal-exit"; stream: number; status: number | null }
  | { type: "terminal-killed"; id: string | null; session: string }
  /** The answer to a batch terminal-kill: the sessions that ended, in order, and why the others did not. */
  | { type: "terminal-killed"; id: string | null; sessions: string[]; errors: TerminalKillFailure[] }
  /** A template's secret names, answering a template-secrets-* message. */
  | { type: "template-secrets"; id: string | null; template: string; names: string[] }
  /** The answer to account-prepare: `error` (never a token or file contents) exactly when not `ok`. */
  | { type: "account-prepared"; id: string | null; ok: boolean; loggedIn: boolean; error?: string }
  /** The answer to conversations-find: each agent's last conversation, by agent id; a host's carries the host, this Mac's none. */
  | { type: "conversations-found"; id: string | null; conversations: Record<string, CliConversation> }
  /** The sessions a restart took: answering recovery-list or recovery-dismiss, or pushed (id null) when they change. */
  | { type: "recovery"; id: string | null; items: RecoveredSession[] }
  /** The answer to project-clone: the folder is there now. */
  | { type: "project-cloned"; id: string | null; host: string; cwd: string }
  /** A line of a project-clone's progress. */
  | { type: "clone-progress"; id: string; text: string }
  /** The answer to host-retry. */
  | { type: "host-retried"; id: string | null; host: string }
  /** The answer to terminal-wake once its line was typed: whether its Return was pressed (WakeOutcome). */
  | { type: "terminal-woken"; id: string | null; session: string; outcome: WakeOutcome }
  /** `code` is a BrokerErrorCode (bad-message, no-such-session, tmux-missing, …). */
  | { type: "terminal-error"; id: string | null; code: string; message: string; stream: number | null };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isStream = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1;
const nullableString = (value: unknown) => value === null || value === undefined ? null : typeof value === "string" ? value : undefined;
const nullableStream = (value: unknown) => value === null || value === undefined ? null : isStream(value) ? value : undefined;

/** A session as the app relays it; null when malformed, "untimed" when only its creation time is missing or not a number. */
function sessionInfo(value: unknown): TerminalSessionInfo | null | "untimed" {
  if (!isRecord(value)) return null;
  const name = terminalSessionName(value.name);
  const project = nullableString(value.project);
  const agent = nullableString(value.agent);
  if (!name || project === undefined || agent === undefined || typeof value.alive !== "boolean" ||
      !Number.isInteger(value.attached) || (value.attached as number) < 0) return null;
  if (value.host !== undefined && value.host !== null && (typeof value.host !== "string" || !HOST_ID_PATTERN.test(value.host))) return null;
  if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return "untimed";
  return { name, project, agent, alive: value.alive, attached: value.attached as number, createdAt: value.createdAt,
    ...(typeof value.host === "string" ? { host: value.host } : {}), ...(value.provisional === true ? { provisional: true as const } : {}) };
}

const CLIS = new Set(["claude", "codex", "cursor"]);

/**
 * A conversation as the app relays it (HivemindKit BrokerConversation), or null: a host's with its `host`, this Mac's
 * with none; `size` in whole bytes when the scan gave one.
 */
function brokerConversation(value: unknown): CliConversation | null {
  if (!isRecord(value)) return null;
  const { cli, software, id, cwd, at, host, size, folder, accounts } = value;
  if (typeof cli !== "string" || !CLIS.has(cli) || typeof software !== "string" || !software || typeof id !== "string" || !id) return null;
  if (!(cwd === null || typeof cwd === "string") || typeof at !== "number" || !Number.isFinite(at)) return null;
  if (host !== undefined && host !== null && (typeof host !== "string" || !HOST_ID_PATTERN.test(host))) return null;
  if (size !== undefined && size !== null && (!Number.isSafeInteger(size) || (size as number) < 0)) return null;
  if (folder !== undefined && typeof folder !== "string") return null;
  if (accounts !== undefined && !(Array.isArray(accounts) && accounts.length <= MAX_CONVERSATION_ACCOUNTS &&
      accounts.every(item => typeof item === "string" && item))) return null;
  return { cli: cli as CliConversation["cli"], software, id, cwd, at,
    ...(typeof size === "number" ? { size } : {}), ...(typeof host === "string" ? { host } : {}),
    ...(typeof folder === "string" ? { folder } : {}), ...(Array.isArray(accounts) ? { accounts: accounts as string[] } : {}) };
}

/** A clone-required failure's offer, or null when it is malformed; undefined when there is none. */
function cloneOffer(value: unknown): CloneOffer | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const { host, cwd, bytes } = value;
  if (typeof host !== "string" || !HOST_ID_PATTERN.test(host) || typeof cwd !== "string" || !cwd.startsWith("/")) return null;
  if (!(bytes === null || bytes === undefined || (typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0))) return null;
  return { host, cwd, bytes: typeof bytes === "number" ? bytes : null };
}

/** A lost session as the app relays it (HivemindKit RecordedSession), or null. */
function recoveredSession(value: unknown): RecoveredSession | null {
  if (!isRecord(value)) return null;
  const name = terminalSessionName(value.name);
  const project = nullableString(value.project);
  const agent = nullableString(value.agent);
  const { host, account, driver, profile, createdAt, lostAt } = value;
  if (!name || project === undefined || agent === undefined || typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
  if (host !== undefined && (typeof host !== "string" || !HOST_ID_PATTERN.test(host))) return null;
  if (account !== undefined && (typeof account !== "string" || !account)) return null;
  if (driver !== undefined && driver !== "codex" && driver !== "claude") return null;
  if (lostAt !== undefined && (typeof lostAt !== "number" || !Number.isFinite(lostAt))) return null;
  // A profile this page does not know (a later app's) is left out, not the session: it then resumes as one without.
  return { name, project, agent, createdAt, ...(typeof host === "string" ? { host } : {}), ...(typeof account === "string" ? { account } : {}),
    ...(driver ? { driver } : {}), ...(isTemplatePermissionProfile(profile) ? { profile } : {}), ...(typeof lostAt === "number" ? { lostAt } : {}) };
}

/** A worker template's id as the server issues it (crypto.randomUUID). */
const TEMPLATE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Why a template secret's name would be refused (the app's TemplateSecrets.isValidName), or null. */
export const templateSecretNameProblem = workerSecretNameProblem;

/** Why the app would refuse a template secret's value, or null. Never quotes it. */
export function templateSecretValueProblem(value: string): string | null {
  return SECRET_VALUE.test(value) ? null : "A secret is 1–512 printable ASCII characters, without spaces.";
}

/** A terminal event the page can act on, or null for anything unknown or malformed. */
export function parseTerminalEvent(detail: unknown): TerminalEvent | null {
  if (!isRecord(detail)) return null;
  const id = nullableString(detail.id);
  if (id === undefined) return null;
  switch (detail.type) {
    case "terminal-status": {
      const { tmux, broker } = detail;
      if (tmux !== "available" && tmux !== "missing" && tmux !== "unknown") return null;
      if (broker !== "connected" && broker !== "connecting" && broker !== "unavailable" && broker !== "unverified") return null;
      return { type: "terminal-status", tmux, broker };
    }
    case "sessions": {
      if (!Array.isArray(detail.items)) return null;
      const items = detail.items.map(sessionInfo);
      if (items.some(item => item === null)) return null;
      // A session without a creation time is left out, not the whole list: nothing may act on its exact identity, and
      // what changed in the rest (a replaced or ended session above all) still withdraws what the page asked about it.
      return { type: "sessions", items: items.filter((item): item is TerminalSessionInfo => item !== null && item !== "untimed") };
    }
    case "terminal-launched": {
      const { names, created, errors } = detail;
      if (!Array.isArray(names) || !names.every(name => name === null || terminalSessionName(name))) return null;
      if (!Array.isArray(created) || !created.every(name => terminalSessionName(name))) return null;
      if (!Array.isArray(errors) || !errors.every(e => isRecord(e) && Number.isInteger(e.index) &&
          typeof e.code === "string" && typeof e.message === "string" && cloneOffer(e.clone) !== null)) return null;
      return { type: "terminal-launched", id, names: names as (string | null)[], created: created as string[],
        errors: (errors as TerminalLaunchFailure[]).map(({ index, code, message, clone }) => {
          const offer = cloneOffer(clone);
          return { index, code, message, ...(offer ? { clone: offer } : {}) };
        }) };
    }
    case "terminal-attached": {
      const session = terminalSessionName(detail.session);
      return isStream(detail.stream) && session ? { type: "terminal-attached", id, stream: detail.stream, session } : null;
    }
    case "terminal-output":
      return isStream(detail.stream) && typeof detail.data === "string" && detail.data
        ? { type: "terminal-output", stream: detail.stream, data: detail.data } : null;
    case "terminal-exit": {
      const status = detail.status === null || detail.status === undefined ? null
        : Number.isInteger(detail.status) ? detail.status as number : undefined;
      return isStream(detail.stream) && status !== undefined ? { type: "terminal-exit", stream: detail.stream, status } : null;
    }
    case "terminal-killed": {
      if (detail.sessions !== undefined) {
        const { sessions, errors } = detail;
        if (detail.session !== undefined || !Array.isArray(sessions) || !sessions.every(name => terminalSessionName(name))) return null;
        if (!Array.isArray(errors) || !errors.every(e => isRecord(e) && terminalSessionName(e.session) &&
            typeof e.code === "string" && typeof e.message === "string")) return null;
        return { type: "terminal-killed", id, sessions: sessions as string[],
          errors: (errors as TerminalKillFailure[]).map(({ session, code, message }) => ({ session, code, message })) };
      }
      const session = terminalSessionName(detail.session);
      return session ? { type: "terminal-killed", id, session } : null;
    }
    case "template-secrets": {
      const { template, names } = detail;
      if (typeof template !== "string" || !TEMPLATE_ID.test(template)) return null;
      if (!Array.isArray(names) || !names.every(name => typeof name === "string" && templateSecretNameProblem(name) === null)) return null;
      return { type: "template-secrets", id, template, names: names as string[] };
    }
    case "account-prepared": {
      const { ok, loggedIn, error } = detail;
      if (typeof ok !== "boolean" || typeof loggedIn !== "boolean") return null;
      if (ok) return error === undefined || error === null ? { type: "account-prepared", id, ok, loggedIn } : null;
      return typeof error === "string" ? { type: "account-prepared", id, ok, loggedIn, error } : null;
    }
    case "conversations-found": {
      if (!isRecord(detail.conversations)) return null;
      const entries = Object.entries(detail.conversations).map(([agent, value]) => [agent, brokerConversation(value)] as const);
      if (!entries.every(([, value]) => value !== null)) return null;
      return { type: "conversations-found", id, conversations: Object.fromEntries(entries) as Record<string, CliConversation> };
    }
    case "recovery": {
      if (!Array.isArray(detail.items)) return null;
      const items = detail.items.map(recoveredSession);
      return items.every(item => item !== null) ? { type: "recovery", id, items: items as RecoveredSession[] } : null;
    }
    case "project-cloned":
      return typeof detail.host === "string" && HOST_ID_PATTERN.test(detail.host) && typeof detail.cwd === "string"
        ? { type: "project-cloned", id, host: detail.host, cwd: detail.cwd } : null;
    case "clone-progress":
      return id && typeof detail.text === "string" ? { type: "clone-progress", id, text: detail.text } : null;
    case "host-retried":
      return typeof detail.host === "string" && HOST_ID_PATTERN.test(detail.host) ? { type: "host-retried", id, host: detail.host } : null;
    case "terminal-woken": {
      const session = terminalSessionName(detail.session);
      const outcome = detail.outcome;
      return session && (outcome === "sent" || outcome === "not-sent" || outcome === "unknown")
        ? { type: "terminal-woken", id, session, outcome } : null;
    }
    case "terminal-error": {
      const stream = nullableStream(detail.stream);
      return typeof detail.code === "string" && typeof detail.message === "string" && stream !== undefined
        ? { type: "terminal-error", id, code: detail.code, message: detail.message, stream } : null;
    }
    default:
      return null;
  }
}

/** Base64 of bytes, in slices so a large paste does not overflow the call stack. */
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * terminal-input payloads for what xterm reported (onData's string, as UTF-8,
 * or onBinary's bytes): base64, each at most the broker's input limit decoded.
 */
export function encodeTerminalInput(input: string | Uint8Array): string[] {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += TERMINAL_BROKER_LIMITS.inputBytes) {
    chunks.push(toBase64(bytes.subarray(i, i + TERMINAL_BROKER_LIMITS.inputBytes)));
  }
  return chunks;
}

/** How many bytes base64 `data` decodes to (padded, as the app sends it): what a terminal-ack acks. */
export function terminalDataLength(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor(data.length / 4) * 3 - padding);
}

/** The bytes of a terminal-output event; empty for data that is not base64. */
export function decodeTerminalData(data: string): Uint8Array {
  try {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return new Uint8Array(0);
  }
}

/** A size the broker takes: whole columns and rows within its limits, clamped. */
export function terminalSize(cols: number, rows: number): { cols: number; rows: number } {
  const clamp = (value: number, { min, max }: { min: number; max: number }) =>
    Math.min(max, Math.max(min, Number.isFinite(value) ? Math.floor(value) : min));
  return { cols: clamp(cols, TERMINAL_BROKER_LIMITS.cols), rows: clamp(rows, TERMINAL_BROKER_LIMITS.rows) };
}

const PROJECT_SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** What Swift's CharacterSet.controlCharacters plus newlines refuse: Cc, Cf, line and paragraph separators. */
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** Bytes of an account id, at most (HivemindKit LaunchAccount.maxIDBytes). */
const ACCOUNT_ID_MAX_BYTES = 64;

/** Why the app would refuse a launch's or a Prepare's account (HivemindKit LaunchAccount.validate), or null. */
export function launchAccountProblem(value: unknown): string | null {
  if (!isRecord(value)) return "Not a Codex or Claude account";
  const { id, driver, label, homePath, shadowPath, command } = value;
  if (typeof id !== "string" || !id || utf8Length(id) > ACCOUNT_ID_MAX_BYTES || typeof driver !== "string" ||
      !(ACCOUNT_DRIVERS as readonly string[]).includes(driver) || typeof label !== "string" ||
      typeof homePath !== "string" || typeof shadowPath !== "string" ||
      (command !== undefined && typeof command !== "string")) return "Not a Codex or Claude account";
  // UTF-16 code units, as the app counts them.
  if (!label.trim() || label.length > ACCOUNT_LIMITS.label) return `An account's label is 1–${ACCOUNT_LIMITS.label} characters`;
  // The paths, then the catalog's own rule left: a shadow is not the shared tree. Then the command, when it names one.
  const problem = accountPathProblem(homePath) ?? accountPathProblem(shadowPath) ??
    accountSpecSchema.safeParse({ driver, label, homePath, shadowPath }).error?.issues[0]?.message ??
    accountCommandProblem(command ?? "");
  return problem ? `The account ${label}: ${problem}` : null;
}

/** Why the app would refuse these session launches, or null when it takes them. */
export function terminalSessionLaunchProblem(launches: readonly TerminalSessionLaunch[]): string | null {
  const limits = TERMINAL_BROKER_LIMITS;
  if (launches.length === 0) return "Nothing to launch";
  if (launches.length > limits.launches) return `At most ${limits.launches} agents at once`;
  for (const launch of launches) {
    if (!PROJECT_SLUG.test(launch.project)) return "The project has no valid slug";
    const agent = launch.agent;
    if (agent !== null && (!agent.trim() || [...agent].length > limits.agentChars || CONTROL.test(agent))) {
      return "The agent name cannot name a terminal session";
    }
    if ([...launch.title].length > limits.titleChars || launch.title.includes("\0")) return "The title is too long";
    if (!launch.command.trim() || launch.command.includes("\0")) return "The command is empty";
    if (utf8Length(launch.command) > limits.commandBytes) return "The command is too long to launch";
    if (launch.session != null && !terminalSessionName(launch.session)) return "Not a Hivemind session";
    if (launch.environment !== undefined) {
      const problem = launchEnvironmentProblem(launch.environment);
      if (problem) return problem;
    }
    if (launch.template !== undefined && !TEMPLATE_ID.test(launch.template)) return "Not a worker template";
    if (launch.host !== undefined && !HOST_ID_PATTERN.test(launch.host)) return "Not a host";
    if (launch.profile !== undefined && !isTemplatePermissionProfile(launch.profile)) return "Not a permission profile";
    if (launch.account !== undefined) {
      const problem = launchAccountProblem(launch.account);
      if (problem) return problem;
    }
    const cwd = launch.cwd;
    if (cwd && (!(cwd.startsWith("/") || cwd === "~" || cwd.startsWith("~/")) || cwd.includes("\0") ||
        utf8Length(cwd) > limits.pathBytes)) {
      return "Launching needs an absolute workspace path (/… or ~/…)";
    }
  }
  // The app sends the launches to the broker in one line; each launch's variables count once per employee. The
  // margin covers what the app adds (a home folder for "~", the frame's own keys).
  if (utf8Length(JSON.stringify(terminalLaunchItems(launches))) + 64 * 1024 > limits.requestBytes) {
    return "Too much to launch at once: start fewer agents or shorten the environment variables";
  }
  return null;
}

/** The launches as a terminal-launch message carries them: absent fields left out. */
export function terminalLaunchItems(launches: readonly TerminalSessionLaunch[]) {
  return launches.map(({ project, agent, title, cwd, command, session, environment, template, account, host, profile }) =>
    ({ project, agent, title, ...(cwd ? { cwd } : {}), command, ...(session ? { session } : {}),
      ...(environment ? { environment } : {}), ...(template ? { template } : {}), ...(account ? { account } : {}),
      ...(host ? { host } : {}), ...(profile ? { profile } : {}) }));
}
