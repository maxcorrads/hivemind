import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Agent, Channel, Message, Project } from "../src/shared/types.ts";
import { launchBlockText, type LaunchContext } from "../src/shared/launch-prompt.ts";
import { ACCOUNT_LIMITS, type LaunchAccount } from "../src/shared/accounts.ts";
import type { DesktopNotifications } from "./desktop-notifications.ts";
import {
  appLinks, badgeSync, inNativeApp, nativeBridge, notifyNative, parseTerminalEvent, postNative, runNativeCommand,
  startHivemindServer, terminalLaunchItems, terminalSessionLaunchProblem, useNativeBridge,
  BROKER_UNAVAILABLE_HINT, NATIVE_EVENT, SERVER_UNVERIFIED_HINT, TERMINAL_EVENT,
  TMUX_INSTALL_HINT, type NativeCommandHandlers, type NativeMessage,
  type TerminalSessionLaunch,
} from "./native-bridge.ts";
import type { Sel } from "./selection.ts";

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage,
  CustomEvent: window.CustomEvent, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { useDesktopNotifications } = await import("./desktop-notifications.ts");
const { SettingsMenu } = await import("./SettingsMenu.tsx");
const { LaunchSheet } = await import("./LaunchSheet.tsx");
const { api } = await import("./api.ts");
const { createTerminalHub, resetTerminalHub } = await import("./use-terminal.ts");
after(() => window.happyDOM.close());

type Win = typeof window & { webkit?: unknown; Notification?: unknown };
const win = window as Win;
let posted: NativeMessage[] = [];
const installBridge = () => {
  win.webkit = { messageHandlers: { hivemind: { postMessage: (message: NativeMessage) => { posted.push(structuredClone(message)); } } } };
};

let focused = false;
let shown: Array<{ title: string; options: NotificationOptions }> = [];
let permissionAsks = 0;
class FakeNotification {
  static permission: NotificationPermission = "granted";
  static requestPermission = async () => { permissionAsks++; return FakeNotification.permission; };
  onclick: (() => void) | null = null;
  constructor(title: string, options: NotificationOptions) { shown.push({ title, options }); }
  close() {}
}
window.document.hasFocus = () => focused;

let unmounts: Array<() => void> = [];
beforeEach(() => {
  posted = [];
  shown = [];
  permissionAsks = 0;
  focused = false;
  delete win.webkit;
  resetTerminalHub();
  win.Notification = FakeNotification;
  (globalThis as { Notification?: unknown }).Notification = FakeNotification;
  localStorage.clear();
});
afterEach(() => {
  for (const unmount of unmounts.reverse()) unmount();
  unmounts = [];
  document.body.innerHTML = "";
});

async function mount(render: () => React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  const Harness = () => render();
  await act(async () => root.render(createElement(Harness)));
  let mounted = true;
  const unmount = () => { if (mounted) { mounted = false; act(() => root.unmount()); } };
  unmounts.push(unmount);
  return { host, rerender: () => act(async () => root.render(createElement(Harness))), unmount };
}

function recorder() {
  const calls: string[] = [];
  const handlers: NativeCommandHandlers = {
    jump: () => calls.push("jump"), forYou: () => calls.push("for-you"),
    settings: () => calls.push("settings"), toggleTheme: () => calls.push("toggle-theme"),
    navigate: sel => calls.push(`navigate ${JSON.stringify(sel)}`), start: () => calls.push("start"),
  };
  return { calls, handlers };
}

const channel: Channel = { id: "dm1", name: "Atlas", type: "dm", topic: null, createdBy: "human", createdAt: 0,
  memberIds: ["human", "a"], projectId: "p", project: "acme" };
const message = (patch: Partial<Message> = {}) => ({ type: "message", payload: {
  id: "m1", channelId: "dm1", threadId: "root", authorId: "a", authorName: "Atlas", kind: "chat", body: "hello", ...patch,
} as Message });

test("the bridge exists only where WebKit registered a hivemind handler", () => {
  assert.equal(nativeBridge(undefined), null);
  assert.equal(nativeBridge({}), null);
  assert.equal(nativeBridge({ webkit: {} }), null);
  assert.equal(nativeBridge({ webkit: { messageHandlers: { other: { postMessage() {} } } } }), null);
  assert.equal(nativeBridge({ webkit: { messageHandlers: { hivemind: { postMessage: "no" } } } }), null);
  assert.equal(inNativeApp(), false);
  assert.equal(postNative({ type: "ready" }), false);

  installBridge();
  assert.equal(inNativeApp(), true);
  assert.equal(postNative({ type: "ready" }), true);
  assert.deepEqual(posted, [{ type: "ready" }]);
  win.webkit = { messageHandlers: { hivemind: { postMessage() { throw new Error("DataCloneError"); } } } };
  assert.equal(postNative({ type: "ready" }), false);
});

test("a notice crosses as its hash route, the form the app hands back as navigate", () => {
  installBridge();
  const target: Sel = { kind: "channel", id: "c 1", thread: "t/2" };
  assert.equal(notifyNative({ title: "Atlas", body: "hi", tag: "m1", target }), true);
  assert.deepEqual(posted, [{ type: "notify", title: "Atlas", body: "hi", tag: "m1", target: "#/c/c%201/t/t%2F2" }]);
  // The round trip lands on the same selection.
  const { calls, handlers } = recorder();
  runNativeCommand({ command: "navigate", hash: (posted[0] as { target: string }).target }, handlers);
  assert.deepEqual(calls, [`navigate ${JSON.stringify(target)}`]);
});

test("the badge is sent only when it changes, and retried after a refused post", () => {
  const sent: string[] = [];
  let accept = true;
  const send = badgeSync(message => {
    if (!accept) return false;
    const { count, unread } = message as { count: number; unread: boolean };
    sent.push(`${count}${unread ? "•" : ""}`);
    return true;
  });
  const badge = (count: number, unread = false) => send({ count, unread });
  badge(0); badge(0); badge(3); badge(3); badge(1);
  accept = false; badge(5);
  accept = true; badge(5); badge(5);
  // The dot: no For you message, other unread ones.
  badge(0, true); badge(0, true); badge(0);
  assert.deepEqual(sent, ["0", "3", "1", "5", "0•", "0"]);
});

test("every native command reaches its handler; malformed ones are ignored", () => {
  const { calls, handlers } = recorder();
  for (const command of ["jump", "for-you", "settings", "toggle-theme", "start"])
    assert.equal(runNativeCommand({ command }, handlers), true);
  assert.equal(runNativeCommand({ command: "navigate", hash: "#/inbox/acme/all" }, handlers), true);
  assert.deepEqual(calls, ["jump", "for-you", "settings", "toggle-theme", "start",
    `navigate ${JSON.stringify({ kind: "inbox", project: "acme", box: "all" })}`]);

  for (const detail of [null, "jump", {}, { command: "reload" }, { command: "navigate" }, { command: "navigate", hash: 7 },
    { command: "navigate", hash: "/c/general" }, { command: "navigate", hash: "#/" }, { command: "navigate", hash: "#/c/a b" },
    { command: "navigate", hash: "https://example.com/#/c/x" }, { command: "ready", platform: "ios" },
    // An older Hivemind.app may still send the removed New Channel command (#473).
    { command: "new-channel" }])
    assert.equal(runNativeCommand(detail, handlers), false, JSON.stringify(detail));
  assert.equal(calls.length, 6);
});

test("inside the app the page listens for commands, reports ready once it has a snapshot, and mirrors the badge", async () => {
  installBridge();
  const { calls, handlers } = recorder();
  let props: { ready: boolean; badge: { count: number; unread: boolean } | null } = { ready: false, badge: null };
  const view = await mount(() => { useNativeBridge({ ...props, handlers }); return null; });
  assert.deepEqual(posted, []);

  props = { ready: true, badge: { count: 2, unread: true } };
  await view.rerender();
  props = { ready: true, badge: { count: 2, unread: true } };
  await view.rerender();
  props = { ready: true, badge: { count: 0, unread: true } };
  await view.rerender();
  assert.deepEqual(posted, [{ type: "badge", count: 2, unread: true }, { type: "ready" }, { type: "badge", count: 0, unread: true }]);

  window.dispatchEvent(new window.CustomEvent(NATIVE_EVENT, { detail: { command: "for-you" } }));
  window.dispatchEvent(new window.CustomEvent(NATIVE_EVENT, { detail: { command: "navigate", hash: "#/c/general" } }));
  assert.deepEqual(calls, ["for-you", `navigate ${JSON.stringify({ kind: "channel", id: "general" })}`]);
  view.unmount();
  window.dispatchEvent(new window.CustomEvent(NATIVE_EVENT, { detail: { command: "jump" } }));
  assert.equal(calls.length, 2);
});

test("in a browser the bridge hook sends nothing and ignores command events", async () => {
  const { calls, handlers } = recorder();
  await mount(() => { useNativeBridge({ ready: true, badge: { count: 4, unread: false }, handlers }); return null; });
  window.dispatchEvent(new window.CustomEvent(NATIVE_EVENT, { detail: { command: "jump" } }));
  assert.deepEqual(calls, []);
  assert.deepEqual(posted, []);
});

async function notificationsHook() {
  const went: Sel[] = [];
  let current!: DesktopNotifications;
  await mount(() => { current = useDesktopNotifications([channel], sel => { went.push(sel); }); return null; });
  return { get current() { return current; }, went };
}

test("inside the app notices go to the app, whatever the opt-in and focus, never to the Notification API", async () => {
  installBridge();
  focused = true;
  const hook = await notificationsHook();
  assert.equal(hook.current.native, true);
  assert.equal(hook.current.enabled, true);
  assert.equal(hook.current.blocked, false);
  await act(() => hook.current.toggle());
  assert.equal(permissionAsks, 0);

  hook.current.onLiveEvent(message());
  hook.current.onLiveEvent(message({ id: "m2", authorId: "human" }));
  hook.current.onLiveEvent({ type: "presence", payload: {} });
  assert.deepEqual(posted, [{ type: "notify", title: "Atlas", body: "hello", tag: "m1", target: "#/c/dm1/t/root" }]);
  assert.deepEqual(shown, []);
});

test("in a browser notices keep the opt-in, permission and focus rules of the Notification API", async () => {
  localStorage.setItem("hivemind-notifications", "on");
  const hook = await notificationsHook();
  assert.equal(hook.current.native, false);
  assert.equal(hook.current.supported, true);
  assert.equal(hook.current.enabled, true);

  focused = true;
  hook.current.onLiveEvent(message());
  assert.deepEqual(shown, []);
  focused = false;
  hook.current.onLiveEvent(message());
  assert.deepEqual(shown, [{ title: "Atlas", options: { body: "hello", tag: "m1", icon: "/icon.png" } }]);
  assert.deepEqual(posted, []);

  localStorage.setItem("hivemind-notifications", "off");
  const off = await notificationsHook();
  assert.equal(off.current.enabled, false);
  off.current.onLiveEvent(message());
  assert.equal(shown.length, 1);
  await act(() => off.current.toggle());
  assert.equal(permissionAsks, 0, "already granted");
  assert.equal(off.current.enabled, true);
  assert.equal(localStorage.getItem("hivemind-notifications"), "on");
});

const menuProps = (notifications: Partial<DesktopNotifications>, openRequest?: number) => ({
  theme: "light" as const, onToggleTheme() {}, layout: "rail" as const, onLayout() {},
  onAccounts() {}, onLaunch() {}, onHelp() {}, openRequest,
  notifications: { supported: true, native: false, enabled: false, blocked: false, toggle: async () => {}, onLiveEvent() {},
    ...notifications },
});

test("the Settings menu drops the browser opt-in inside the app", () => {
  assert.match(renderToStaticMarkup(createElement(SettingsMenu, menuProps({}))), /Desktop notifications: off/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(SettingsMenu, menuProps({ native: true, enabled: true }))),
    /notifications/i);
});

test("the app's Settings… command opens the menu, and a remounted copy does not replay it", async () => {
  let request = 0;
  const view = await mount(() => createElement(SettingsMenu, menuProps({}, request)));
  const details = () => view.host.querySelector("details") as unknown as HTMLDetailsElement;
  assert.equal(details().open, false);
  request = 1;
  await view.rerender();
  assert.equal(details().open, true);
  assert.equal(document.activeElement?.getAttribute("aria-checked"), "true");

  const fresh = await mount(() => createElement(SettingsMenu, menuProps({}, request)));
  assert.equal((fresh.host.querySelector("details") as unknown as HTMLDetailsElement).open, false);
});

let opened: string[] = [];
appLinks.open = url => { opened.push(url); };

test("Start Hivemind Server opens the app's hivemind-server://start, and only inside it", () => {
  opened = [];
  assert.equal(startHivemindServer(), false);
  assert.deepEqual(opened, []);
  installBridge();
  assert.equal(startHivemindServer(), true);
  assert.deepEqual(opened, ["hivemind-server://start"]);
  assert.deepEqual(posted, []);
});

const project: Project = { id: "p1", slug: "acme", name: "Acme", worktree: "/Users/me/My Acme", createdAt: 0 };
const launchContext: LaunchContext = { project: { id: "p1", slug: "acme" },
  hivemindMcp: { command: "hivemind", args: ["mcp"], env: {} } };
const seat = (id: string, name: string, role: "brain" | "worker"): Agent => ({ id, name, role, seniority: role === "worker" ? "mid" : null,
  focus: role === "brain" ? "coord" : "frontend", online: false, lastSeenAt: 0, createdAt: 0, projectId: "p1", project: "acme" });

async function mountLaunchSheet(agents: Agent[] = []) {
  const original = { launchContext: api.launchContext, accounts: api.accounts, hosts: api.hosts, launchPermissions: api.launchPermissions };
  api.launchContext = async () => launchContext;
  // No task-bound worker, whose profile is read right before each launch (docs/worker-templates.md#launch-agent).
  api.launchPermissions = async () => ({ workers: {} });
  // A loaded catalog with no account and no hosts: a launch of codex or claude waits for the catalog, then runs as before
  // accounts, on this Mac.
  api.accounts = async () => ({ accounts: [], policies: { codex: "sequential", claude: "sequential" }, usage: [] });
  api.hosts = async () => ({ hosts: [] });
  const view = await mount(() => createElement(LaunchSheet, { projects: [project], agents, defaultProject: "acme", onClose() {} }));
  await act(async () => {});
  unmounts.push(() => { Object.assign(api, original); });
  const buttons = () => Array.from(view.host.querySelectorAll(".launch-footer button")) as unknown as HTMLButtonElement[];
  const button = (label: RegExp) => buttons().find(b => label.test(b.textContent ?? ""));
  const blocks = () => Array.from(view.host.querySelectorAll(".launch-pre")).map(pre => pre.textContent ?? "");
  return { view, button, blocks };
}

/** What the app sends the page (HivemindKit BridgeTerminalEvent), as the app delivers it. */
const fromApp = (detail: unknown) => act(async () => {
  window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: detail as object }));
});
const ready = () => fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
const launchesPosted = () => posted.filter((m): m is Extract<NativeMessage, { type: "terminal-launch" }> => m.type === "terminal-launch");

test("in a browser the Launch agent sheet only says that launching needs the macOS app", async () => {
  const browser = await mountLaunchSheet();
  const host = browser.view.host;
  assert.equal(host.querySelector("[role=dialog]")?.getAttribute("aria-label"), "Launch agent");
  assert.match(host.textContent ?? "", /Launching needs the Hivemind macOS app/);
  assert.match(host.textContent ?? "", /Hivemind\.app starts each agent in its own tmux session/);
  assert.match(host.textContent ?? "", /joins through MCP by calling join: see Connecting agents in the guide/);
  assert.deepEqual(Array.from(host.querySelectorAll("button")).map(b => b.textContent?.trim() || b.getAttribute("aria-label")),
    ["Close dialog", "Close"]);
  assert.equal(host.querySelector("input, select, textarea, .launch-pre"), null, "no form and no command to paste");
  assert.deepEqual(posted, [], "a browser sends nothing");
});

test("the Launch agent sheet starts the command it previews in a tmux session", async () => {
  installBridge();
  const sheet = await mountLaunchSheet();
  assert.deepEqual(posted, [{ type: "sessions-subscribe" }]);
  await ready();
  assert.equal(Array.from(sheet.view.host.querySelectorAll("button")).some(b => /Copy/.test(b.textContent ?? "")), false,
    "launching is the sheet's only action");
  const open = sheet.button(/^Open in Terminal$/)!;
  assert.equal(open.disabled, false);
  await act(async () => { open.click(); });
  const [message] = launchesPosted();
  assert.equal(message.openInTerminal, true);
  assert.equal(message.launches.length, 1);
  const [launch] = message.launches;
  assert.deepEqual({ project: launch.project, agent: launch.agent, title: launch.title, cwd: launch.cwd },
    { project: "acme", agent: null, title: "Acme - new brain", cwd: "/Users/me/My Acme" });
  assert.match(launch.command, /^HIVEMIND_ROLE='brain' codex /);
  // One source of truth: the preview is this launch with its cd.
  assert.equal(launchBlockText({ cwd: launch.cwd ?? null, command: launch.command }), sheet.blocks()[0]);
  assert.ok(sheet.button(/^Launching…$/)?.disabled);
  await fromApp({ type: "terminal-launched", id: message.id, names: ["hm-acme-new-1"], created: ["hm-acme-new-1"], errors: [] });
  assert.ok(sheet.button(/^Opened$/));

  posted = [];
  const background = sheet.button(/^Start in background$/)!;
  await act(async () => { background.click(); });
  assert.equal(launchesPosted()[0].openInTerminal, false);
  await fromApp({ type: "terminal-launched", id: launchesPosted()[0].id, names: [null],  created: [],
    errors: [{ index: 0, code: "cwd-missing", message: "No such folder" }] });
  assert.match(sheet.view.host.querySelector("[role=alert]")?.textContent ?? "", /Acme - new brain: No such folder/);
});

test("Resume same agents starts one session per agent at once, each named for its agent", async () => {
  localStorage.setItem("hivemind-launch", JSON.stringify({ resume: true }));
  installBridge();
  // Atlas was first launched as a new agent and still runs in that session: resuming reuses it.
  const sheet = await mountLaunchSheet([{ ...seat("a1", "Atlas", "brain"), terminalSession: "hm-acme-new-1" }, seat("a2", "Bea", "worker")]);
  await ready();
  assert.ok(sheet.button(/^Start 2 in background$/));
  const open = sheet.button(/^Open 2 terminals$/)!;
  await act(async () => { open.click(); });
  const [{ id, launches }] = launchesPosted();
  assert.deepEqual(launches.map((l: TerminalSessionLaunch) => [l.project, l.agent, l.title]),
    [["acme", "Atlas", "Acme - Atlas"], ["acme", "Bea", "Acme - Bea"]]);
  assert.deepEqual(launches.map(l => l.session ?? null), ["hm-acme-new-1", null], "the session hint travels only when known");
  assert.deepEqual(launches.map(l => launchBlockText({ cwd: l.cwd ?? null, command: l.command })), sheet.blocks());
  assert.ok(launches.every(l => l.cwd === "/Users/me/My Acme"));
  await fromApp({ type: "terminal-launched", id, names: ["hm-acme-new-1", "hm-acme-bea"], created: ["hm-acme-bea"], errors: [] });
  assert.match(sheet.view.host.querySelector(".launch-note")?.textContent ?? "", /1 already running/);
  assert.ok(sheet.button(/^Opened$/));
});

test("the launch buttons wait for Hivemind Server and tmux, and say what is missing", async () => {
  installBridge();
  const sheet = await mountLaunchSheet();
  const open = () => sheet.button(/^Open in Terminal$/)!;
  assert.equal(open().disabled, true, "no status from the app yet");

  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "unavailable" });
  assert.equal(open().disabled, true);
  assert.equal(open().title, BROKER_UNAVAILABLE_HINT);
  assert.match(sheet.view.host.querySelector(".term-notice")?.textContent ?? "", /Start Hivemind Server to use terminals/);
  const start = Array.from(sheet.view.host.querySelectorAll(".term-notice button"))[0] as unknown as HTMLButtonElement;
  opened = [];
  await act(async () => { start.click(); });
  assert.deepEqual(opened, ["hivemind-server://start"]);

  // A window opened without terminals on an unverified server: disabled, explained, no Start button.
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "unverified" });
  assert.equal(open().disabled, true);
  assert.equal(open().title, SERVER_UNVERIFIED_HINT);
  assert.match(sheet.view.host.querySelector(".term-notice.unverified")?.textContent ?? "", /couldn't verify/);
  assert.equal(sheet.view.host.querySelectorAll(".term-notice button").length, 0);

  await fromApp({ type: "terminal-status", tmux: "missing", broker: "connected" });
  assert.equal(open().disabled, true);
  assert.equal(open().title, TMUX_INSTALL_HINT);
  assert.equal(sheet.button(/background/)!.disabled, true);
  assert.match(sheet.view.host.querySelector(".term-notice")?.textContent ?? "", /brew install tmux/);

  await ready();
  assert.equal(open().disabled, false);
  assert.equal(sheet.view.host.querySelector(".term-notice"), null);
});

test("a workspace path the app cannot cd into disables the launch buttons and says why", async () => {
  installBridge();
  const sheet = await mountLaunchSheet();
  await ready();
  const input = sheet.view.host.querySelector(".launch-workspace input") as unknown as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
    setter.call(input, "relative/dir");
    input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  });
  const open = sheet.button(/^Open in Terminal$/)!;
  assert.equal(open.disabled, true);
  assert.match(open.title, /absolute workspace path/);
  assert.equal(sheet.button(/^Start in background$/)!.disabled, true);
});


async function typeInto(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  });
}
test("the Codex env_vars hint shows under Software for Codex only", async () => {
  const hint = (host: ParentNode) => host.querySelector(".launch-codex-env")?.textContent ?? null;
  installBridge();
  for (const software of ["codex", "", "/opt/homebrew/bin/codex"]) {
    localStorage.setItem("hivemind-launch", JSON.stringify({ software }));
    const sheet = await mountLaunchSheet();
    assert.equal(hint(sheet.view.host), "Codex passes the session label and generated role to MCP servers only if its config lists them. Add "
      + 'env_vars = ["HIVEMIND_TMUX_SESSION", "HIVEMIND_ROLE"] under [mcp_servers.hivemind] in each CODEX_HOME’s config.toml — '
      + "hivemind mcp-config --codex prints the block.", JSON.stringify(software));
    const field = sheet.view.host.querySelector("input[list='launch-software']")!.closest("label")!;
    assert.equal(field.nextElementSibling?.nextElementSibling?.className, "help-p launch-codex-env", "right under the Software field");
    for (const other of ["claude", "agent", "gemini"]) {
      await typeInto(sheet.view.host.querySelector("input[list='launch-software']") as unknown as HTMLInputElement, other);
      assert.equal(hint(sheet.view.host), null, other);
    }
    for (const unmount of unmounts.splice(0).reverse()) unmount();
  }
});

// Environment variables (docs/terminal-broker.md#launch-environment): remembered per software, shown before the command
// in the preview, and sent beside the command (never in it).
const envInput = (host: ParentNode) => host.querySelector(".launch-env textarea") as unknown as HTMLTextAreaElement;
const softwareInput = (host: ParentNode) => host.querySelector("input[list='launch-software']") as unknown as HTMLInputElement;
const savedEnvironments = () => JSON.parse(localStorage.getItem("hivemind-launch") ?? "{}").environments as Record<string, string> | undefined;
const ENV_MARKER = "V4LUE_MARKER";
const ENV_TEXT = [
  "# Claude",
  "TOOL_DISABLE_CACHE=1",
  `TOOL_CONFIG_CONTENT={"snapshot":false,"x":"${ENV_MARKER}"}`,
  "QUOTE=it's $HOME `id` 😀",
].join("\n");
const ENV = { TOOL_DISABLE_CACHE: "1", TOOL_CONFIG_CONTENT: `{"snapshot":false,"x":"${ENV_MARKER}"}`, QUOTE: "it's $HOME `id` 😀" };

test("environment variables are remembered per software in this browser and come back with that software", async () => {
  installBridge();
  const sheet = await mountLaunchSheet();
  const host = sheet.view.host;
  assert.equal(envInput(host).value, "");
  assert.match(host.querySelector("#launch-env-help")?.textContent ?? "",
    /Remembered for codex in this browser\. Don't put secrets here\./);
  await typeInto(envInput(host), "CODEX_ONLY=1");
  assert.deepEqual(savedEnvironments(), { codex: "CODEX_ONLY=1" });

  await typeInto(softwareInput(host), "  claude ");
  assert.equal(envInput(host).value, "", "another software starts empty");
  assert.match(host.querySelector("#launch-env-help")?.textContent ?? "", /Remembered for claude in this browser/);
  await typeInto(envInput(host), ENV_TEXT);
  assert.deepEqual(savedEnvironments(), { claude: ENV_TEXT, codex: "CODEX_ONLY=1" }, "keyed by the trimmed software");
  await typeInto(softwareInput(host), "codex");
  assert.equal(envInput(host).value, "CODEX_ONLY=1");
  assert.match(host.querySelector(".settings-disclosure summary small")?.textContent ?? "", /1 env variable/);
  // Emptying the field forgets it for that software only.
  await typeInto(envInput(host), "");
  assert.deepEqual(savedEnvironments(), { claude: ENV_TEXT });
  for (const unmount of unmounts.splice(0).reverse()) unmount();

  localStorage.setItem("hivemind-launch", JSON.stringify({ software: "claude", environments: {
    claude: ENV_TEXT, constructor: "X=1", junk: 7, "": "Y=1", __proto__: "Z=1" } }));
  const again = await mountLaunchSheet();
  assert.equal(envInput(again.view.host).value, ENV_TEXT, "restored on the next visit");
  assert.match(again.view.host.querySelector(".settings-disclosure summary small")?.textContent ?? "", /3 env variables/);
  await typeInto(softwareInput(again.view.host), "hasOwnProperty");
  assert.equal(envInput(again.view.host).value, "", "an inherited name is no saved field");
});

test("storage that throws never breaks the environment field", async () => {
  const proto = Object.getPrototypeOf(localStorage) as Storage;
  const { getItem, setItem } = proto;
  proto.getItem = () => { throw new Error("denied"); };
  proto.setItem = () => { throw new Error("quota"); };
  try {
    installBridge();
    const sheet = await mountLaunchSheet();
    await typeInto(envInput(sheet.view.host), "A=1");
    assert.equal(envInput(sheet.view.host).value, "A=1");
    assert.match(sheet.blocks()[0]!, /&& A='1' HIVEMIND_ROLE='brain' codex /);
  } finally {
    proto.getItem = getItem;
    proto.setItem = setItem;
  }
});

test("the preview starts the command with the variables, single-quoted", async () => {
  localStorage.setItem("hivemind-launch", JSON.stringify({ software: "claude", environments: { claude: ENV_TEXT } }));
  installBridge();
  const sheet = await mountLaunchSheet();
  const [block] = sheet.blocks();
  // After Claude's settings step (#463), so the variables go with the command that starts Claude.
  assert.ok(block!.startsWith(`cd -- '/Users/me/My Acme' && hivemind_claude_settings="$(` ), block);
  assert.ok(block!.includes(` claude-settings)" && TOOL_DISABLE_CACHE='1' ` +
    `TOOL_CONFIG_CONTENT='{"snapshot":false,"x":"${ENV_MARKER}"}' QUOTE='it'\\''s $HOME \`id\` 😀' HIVEMIND_ROLE='brain' claude `), block);
});

test("a refused line blocks launching and says why without quoting it; a repeated name warns", async () => {
  installBridge();
  const sheet = await mountLaunchSheet();
  await ready();
  const host = sheet.view.host;
  await typeInto(envInput(host), `A=1\nPATH=/tmp/${ENV_MARKER}\nA=2`);
  assert.equal(host.querySelector(".launch-env-errors")?.getAttribute("role"), "alert");
  assert.match(host.querySelector(".launch-env-errors")?.textContent ?? "", /Line 2: PATH belongs to the shell/);
  assert.equal(envInput(host).getAttribute("aria-invalid"), "true");
  assert.equal(sheet.button(/^Start in background$/)!.disabled, true);
  assert.equal(sheet.button(/^Open in Terminal$/)!.disabled, true);
  assert.match(host.textContent ?? "", /Fix the environment variables first/);
  assert.match(host.querySelector(".launch-env-warnings")?.textContent ?? "", /A is set on lines 1, 3; line 3 wins/);
  assert.ok(!(host.querySelector(".launch-env-errors")?.textContent ?? "").includes(ENV_MARKER));

  await typeInto(envInput(host), "A=1\nA=2");
  assert.equal(host.querySelector(".launch-env-errors"), null);
  assert.equal(sheet.button(/^Open in Terminal$/)!.disabled, false);
  assert.match(sheet.blocks()[0]!, /&& A='2' HIVEMIND_ROLE='brain' codex /, "the last one wins");
});

test("the apps send the variables beside the command, never in it, and Resume gives every agent the same", async () => {
  localStorage.setItem("hivemind-launch", JSON.stringify({ software: "claude", environments: { claude: ENV_TEXT } }));
  installBridge();
  const sheet = await mountLaunchSheet();
  await ready();
  await act(async () => { sheet.button(/^Start in background$/)!.click(); });
  const [message] = launchesPosted();
  assert.deepEqual(message.launches[0]!.environment, ENV);
  assert.ok(!message.launches[0]!.command.includes(ENV_MARKER), "never part of the command");
  assert.ok(!message.launches[0]!.command.includes("TOOL_DISABLE_CACHE"));
  // The preview shows them before the command.
  assert.equal(launchBlockText({ cwd: message.launches[0]!.cwd ?? null, command: message.launches[0]!.command }, ENV), sheet.blocks()[0]);
  for (const unmount of unmounts.splice(0).reverse()) unmount();

  posted = [];
  resetTerminalHub();
  localStorage.setItem("hivemind-launch", JSON.stringify({ software: "claude", resume: true, environments: { claude: ENV_TEXT } }));
  const resumed = await mountLaunchSheet([seat("a1", "Atlas", "brain"), seat("a2", "Bea", "worker")]);
  await ready();
  assert.match(resumed.view.host.querySelector("#launch-env-help")?.textContent ?? "", /still running keeps the variables it started with/);
  await act(async () => { resumed.button(/^Start 2 in background$/)!.click(); });
  const [resume] = launchesPosted();
  assert.deepEqual(resume.launches.map(l => l.environment), [ENV, ENV]);
  assert.ok(resume.launches.every(l => !l.command.includes(ENV_MARKER)));
  assert.equal(resumed.blocks().length, 2);
  assert.ok(resumed.blocks().every(block => block.includes(` claude-settings)" && TOOL_DISABLE_CACHE='1' `) &&
    (block.includes("😀' HIVEMIND_ROLE='brain' claude ") || block.includes("😀' HIVEMIND_ROLE='worker' claude "))),
    "each card's preview shows them too");

  // No variables, no environment.
  for (const unmount of unmounts.splice(0).reverse()) unmount();
  posted = [];
  resetTerminalHub();
  localStorage.setItem("hivemind-launch", JSON.stringify({ software: "claude" }));
  const plain = await mountLaunchSheet();
  await ready();
  await act(async () => { plain.button(/^Start in background$/)!.click(); });
  assert.ok(!("environment" in launchesPosted()[0]!.launches[0]!));
});

test("a launch's account is checked as the app checks it and goes beside the command, unchanged", () => {
  const launch: TerminalSessionLaunch = { project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: "~/acme", command: "claude" };
  const account: LaunchAccount = { id: "a1", driver: "claude", label: "Claude work", homePath: "", shadowPath: "~/.claude-work" };
  const accounts: LaunchAccount[] = [account, { ...account, driver: "codex", homePath: "/Volumes/x/.codex", shadowPath: "" },
    { ...account, label: "é".repeat(ACCOUNT_LIMITS.label), shadowPath: "" }, { ...account, id: "i".repeat(64) },
    // The command the account names (docs/accounts.md#command): one plain word, or an absolute path; "" is the driver's own.
    { ...account, command: "claude-work" }, { ...account, command: "/opt/tools/claude-work" }, { ...account, command: "" },
    { ...account, command: "c".repeat(ACCOUNT_LIMITS.command) }];
  for (const item of accounts) assert.equal(terminalSessionLaunchProblem([launch, { ...launch, account: item }]), null, JSON.stringify(item));

  const refused: [unknown, RegExp][] = [
    [null, /Not a Codex or Claude account/],
    ["a1", /Not a Codex or Claude account/],
    [{ ...account, driver: "cursor" }, /Not a Codex or Claude account/],
    [{ ...account, id: "" }, /Not a Codex or Claude account/],
    [{ ...account, id: "é".repeat(33) }, /Not a Codex or Claude account/],
    [{ ...account, homePath: undefined }, /Not a Codex or Claude account/],
    [{ ...account, shadowPath: null }, /Not a Codex or Claude account/],
    [{ ...account, label: "  " }, /label is 1–80 characters/],
    [{ ...account, label: "😀".repeat(ACCOUNT_LIMITS.label / 2 + 1) }, /label is 1–80 characters/],
    [{ ...account, homePath: ".claude" }, /^The account Claude work: a path starts with \/ or ~\/$/],
    [{ ...account, shadowPath: "~/.claude-work/" }, /^The account Claude work: a path cannot end with \/$/],
    [{ ...account, shadowPath: "~/a/../b" }, /a \. or \.\. segment/],
    [{ ...account, shadowPath: "~/.claude" }, /^The account Claude work: a shadow is its own directory, not the shared tree$/],
    [{ ...account, driver: "codex", homePath: "/x/.codex", shadowPath: "/x/.codex" }, /a shadow is its own directory/],
    [{ ...account, command: 7 }, /Not a Codex or Claude account/],
    [{ ...account, command: null }, /Not a Codex or Claude account/],
    [{ ...account, command: "claude work" }, /^The account Claude work: a command is one name or path \(letters, digits, \. _ \+ - \/\)$/],
    [{ ...account, command: "claude; rm -rf ~" }, /a command is one name or path/],
    [{ ...account, command: "~/bin/claude" }, /a command is one name or path/],
    [{ ...account, command: " claude-work" }, /a command is one name or path/],
    [{ ...account, command: "c".repeat(ACCOUNT_LIMITS.command + 1) }, /^The account Claude work: a command is at most 200 characters$/],
    [{ ...account, command: "opencode" }, /^The account Claude work: OpenCode is no longer supported$/],
    [{ ...account, command: "tools/claude-work" }, /^The account Claude work: a command is a name or an absolute path, not a relative path$/],
  ];
  for (const [item, problem] of refused) {
    assert.match(terminalSessionLaunchProblem([launch, { ...launch, account: item as LaunchAccount }]) ?? "", problem, JSON.stringify(item));
  }

  // As the server resolved it: the app, not the page, expands its "~/".
  const [plain, withAccount] = terminalLaunchItems([launch, { ...launch, account }]);
  assert.ok(!("account" in plain!));
  assert.deepEqual(withAccount, { ...launch, account });
  assert.deepEqual(JSON.parse(JSON.stringify(withAccount)).account, account);
  const wrapped = { ...account, command: "claude-work" };
  assert.deepEqual(JSON.parse(JSON.stringify(terminalLaunchItems([{ ...launch, account: wrapped }])[0])).account, wrapped, "its command goes with it");
});

test("Prepare sends the account as the app checks it, and the answer says ok exactly when it carries no error", async () => {
  installBridge();
  const hub = createTerminalHub(window as never, { request: 40 });
  unmounts.push(() => hub.dispose());
  const account: LaunchAccount = { id: "a1", driver: "codex", label: "Codex work", homePath: "", shadowPath: "~/.codex_work" };
  const prepares = () => posted.filter((m): m is Extract<NativeMessage, { type: "account-prepare" }> => m.type === "account-prepare");

  // Only the five fields go, paths as stored: the app expands their "~/". The driver's own command is not a sixth.
  const ready = hub.prepareAccount({ ...account, command: "codex", order: 0 } as LaunchAccount);
  const [first] = prepares();
  assert.deepEqual(first, { type: "account-prepare", id: first!.id, account });
  await fromApp({ type: "account-prepared", id: first!.id, ok: true, loggedIn: false });
  assert.deepEqual(await ready, { ok: true, loggedIn: false });

  const conflict = hub.prepareAccount(account);
  const error = "`/Users/me/.codex_work/sessions` is a real file; Hivemind shares it from `/Users/me/.codex`. Move it away, then launch again.";
  await fromApp({ type: "account-prepared", id: prepares()[1]!.id, ok: false, loggedIn: true, error });
  assert.deepEqual(await conflict, { ok: false, loggedIn: true, error });

  // An app that predates Prepare answers unknown-type; nothing answers when the app is gone.
  const old = assert.rejects(hub.prepareAccount(account), { name: "TerminalRequestError", code: "unknown-type" });
  await fromApp({ type: "terminal-error", id: prepares()[2]!.id, code: "unknown-type", message: "unknown message type \"account.prepare\"", stream: null });
  await old;
  await assert.rejects(hub.prepareAccount(account), { code: "no-answer" });

  // Refused before it is posted, as the app would drop it.
  await assert.rejects(hub.prepareAccount({ ...account, shadowPath: "~/.codex" }),
    { code: "bad-message", message: "The account Codex work: a shadow is its own directory, not the shared tree" });
  await assert.rejects(hub.prepareAccount({ ...account, driver: "cursor" } as unknown as LaunchAccount), { code: "bad-message" });
  await assert.rejects(hub.prepareAccount({ ...account, command: "codex --yolo" }),
    { code: "bad-message", message: "The account Codex work: a command is one name or path (letters, digits, . _ + - /)" });
  assert.equal(prepares().length, 4);
  // A command the account names goes with it: the app's login hints and its same-account check on a host run it.
  void hub.prepareAccount({ ...account, command: "codex-work" }).catch(() => undefined);
  assert.deepEqual(prepares()[4]!.account, { ...account, command: "codex-work" });

  assert.deepEqual(parseTerminalEvent({ type: "account-prepared", id: null, ok: true, loggedIn: true, error: null }),
    { type: "account-prepared", id: null, ok: true, loggedIn: true });
  for (const detail of [
    { type: "account-prepared", id: "p1", ok: true, loggedIn: false, error: "x" },
    { type: "account-prepared", id: "p1", ok: false, loggedIn: false },
    { type: "account-prepared", id: "p1", ok: false, loggedIn: false, error: 7 },
    { type: "account-prepared", id: "p1", ok: "yes", loggedIn: false },
    { type: "account-prepared", id: "p1", ok: true },
  ]) assert.equal(parseTerminalEvent(detail), null, JSON.stringify(detail));
});

test("in a browser Prepare is never posted", async () => {
  const hub = createTerminalHub(window as never, { request: 40 });
  unmounts.push(() => hub.dispose());
  await assert.rejects(hub.prepareAccount({ id: "a1", driver: "codex", label: "Codex", homePath: "", shadowPath: "" }), { code: "not-sent" });
  assert.deepEqual(posted, []);
});

test("on a host, Prepare names it, and Find last conversations asks it and takes only conversations that carry that host", async () => {
  // docs/remote-hosts.md#accounts and #conversations.
  installBridge();
  const hub = createTerminalHub(window as never, { request: 40 });
  unmounts.push(() => hub.dispose());
  const host = "20000000-0000-4000-8000-000000000001";
  const account: LaunchAccount = { id: "a1", driver: "codex", label: "Codex work", homePath: "~/.codex2", shadowPath: "" };
  const prepared = hub.prepareAccount(account, host);
  const prepare = posted.find((m): m is Extract<NativeMessage, { type: "account-prepare" }> => m.type === "account-prepare")!;
  assert.deepEqual(prepare, { type: "account-prepare", id: prepare.id, account, host });
  await fromApp({ type: "account-prepared", id: prepare.id, ok: true, loggedIn: false });
  assert.deepEqual(await prepared, { ok: true, loggedIn: false });

  const agents = [{ id: "atlas", name: "Atlas", worktree: "/Users/me/acme" }];
  const found = hub.findConversations(host, agents);
  const find = posted.find((m): m is Extract<NativeMessage, { type: "conversations-find" }> => m.type === "conversations-find")!;
  assert.deepEqual(find, { type: "conversations-find", id: find.id, host, agents });
  const conversation = { cli: "codex", software: "codex2", id: "01a13757-5872-7e90-8bde-22d6bdb43926", cwd: null, at: 5, host };
  await fromApp({ type: "conversations-found", id: find.id, conversations: { atlas: conversation } });
  assert.deepEqual(await found, { atlas: conversation });

  // An answer from somewhere else than the host asked is refused whole: this Mac's, or another host's.
  const finds = () => posted.filter((m): m is Extract<NativeMessage, { type: "conversations-find" }> => m.type === "conversations-find");
  for (const elsewhere of [undefined, "20000000-0000-4000-8000-000000000002"]) {
    const refused = assert.rejects(hub.findConversations(host, agents), { name: "TerminalRequestError", code: "bad-message" });
    await fromApp({ type: "conversations-found", id: finds().at(-1)!.id, conversations: { atlas: { ...conversation, host: elsewhere } } });
    await refused;
  }

  for (const bad of [
    { atlas: { ...conversation, host: "Build Mac" } },
    { atlas: { ...conversation, host: 7 } },
    { atlas: { ...conversation, cli: "gemini" } },
    { atlas: { ...conversation, at: "5" } },
    { atlas: { ...conversation, cwd: 3 } },
    { atlas: { ...conversation, size: -1 } },
    { atlas: { ...conversation, size: 1.5 } },
    { atlas: { ...conversation, size: "12" } },
  ]) assert.equal(parseTerminalEvent({ type: "conversations-found", id: "c1", conversations: bad }), null, JSON.stringify(bad));
  assert.equal(parseTerminalEvent({ type: "conversations-found", id: "c1", conversations: [] }), null);

  // Restart recovery looks back further than the week: `since`, whole milliseconds.
  void hub.findConversations(host, agents, { since: 1_700_000_000_000.7 }).catch(() => undefined);
  const back = finds().at(-1)!;
  assert.equal(back.since, 1_700_000_000_000);
});

test("restart recovery and a clone on a host go through the hub: lists, dismissals, git's progress and a cancel", async () => {
  // docs/terminal-broker.md#restart-recovery and docs/remote-hosts.md#launch.
  installBridge();
  const hub = createTerminalHub(window as never, { request: 40 });
  unmounts.push(() => hub.dispose());
  const of = <T extends NativeMessage["type"]>(type: T) => posted.filter((m): m is Extract<NativeMessage, { type: T }> => m.type === type);
  const item = { name: "hm-acme-atlas", project: "acme", agent: "Atlas", createdAt: 1 };
  const listed = hub.recovery();
  const list = of("recovery-list")[0]!;
  await fromApp({ type: "recovery", id: list.id, items: [item] });
  assert.deepEqual(await listed, [item]);
  assert.deepEqual(hub.state.recovery, [item], "kept for every view");
  // A push (no id) replaces it too.
  await fromApp({ type: "recovery", id: null, items: [] });
  assert.deepEqual(hub.state.recovery, []);

  const left = hub.dismissRecovery(["hm-acme-atlas", "hm-acme-atlas", "not a session"]);
  const dismiss = of("recovery-dismiss")[0]!;
  assert.deepEqual(dismiss.sessions, ["hm-acme-atlas"], "each valid name once");
  await fromApp({ type: "recovery", id: dismiss.id, items: [] });
  assert.deepEqual(await left, []);
  assert.deepEqual(await hub.dismissRecovery([]), [], "nothing to dismiss asks nothing");
  assert.equal(of("recovery-dismiss").length, 1);

  const host = "20000000-0000-4000-8000-000000000001";
  const lines: string[] = [];
  const run = hub.clone(host, "/Users/me/acme", text => lines.push(text));
  const clone = of("project-clone")[0]!;
  assert.deepEqual(clone, { type: "project-clone", id: clone.id, host, cwd: "/Users/me/acme" });
  await fromApp({ type: "clone-progress", id: clone.id, text: "Receiving objects:  45%" });
  await fromApp({ type: "clone-progress", id: "other", text: "not ours" });
  assert.deepEqual(lines, ["Receiving objects:  45%"]);
  run.cancel();
  assert.deepEqual(of("project-clone-cancel"), [{ type: "project-clone-cancel", id: clone.id }]);
  const refused = assert.rejects(run.done, /The clone was cancelled/);
  await fromApp({ type: "terminal-error", id: clone.id, code: "internal", message: "The clone was cancelled", stream: null });
  await refused;

  const second = hub.clone(host, "/Users/me/other", () => undefined);
  const again = of("project-clone")[1]!;
  await fromApp({ type: "project-cloned", id: again.id, host, cwd: "/Users/me/other" });
  await second.done;
});

test("with no host, Find last conversations asks this Mac, and a conversation carries its transcript's size", async () => {
  // The agent panel's conversation size (docs/terminal-broker.md#conversation-size).
  installBridge();
  const hub = createTerminalHub(window as never, { request: 40, scan: 40 });
  unmounts.push(() => hub.dispose());
  const agents = [{ id: "atlas", name: "Atlas", worktree: null }];
  const finds = () => posted.filter((m): m is Extract<NativeMessage, { type: "conversations-find" }> => m.type === "conversations-find");
  const found = hub.findConversations(null, agents);
  assert.deepEqual(finds()[0], { type: "conversations-find", id: finds()[0]!.id, agents }, "no host key: this Mac");
  const conversation = { cli: "claude", software: "claude2", id: "c1a2b3c4-0000-4000-8000-000000000001", cwd: "/Users/me/acme", at: 5,
    size: 12_345_678 };
  await fromApp({ type: "conversations-found", id: finds()[0]!.id, conversations: { atlas: conversation } });
  assert.deepEqual(await found, { atlas: conversation });

  // A host's conversation is not this Mac's.
  const refused = assert.rejects(hub.findConversations(null, agents), { code: "bad-message" });
  await fromApp({ type: "conversations-found", id: finds()[1]!.id,
    conversations: { atlas: { ...conversation, host: "20000000-0000-4000-8000-000000000001" } } });
  await refused;

  // A size is whole bytes, zero included; a Cursor chat has none, and a null host or size reads as absent.
  assert.deepEqual(parseTerminalEvent({ type: "conversations-found", id: "c1", conversations: { atlas: { ...conversation, size: 0 } } }),
    { type: "conversations-found", id: "c1", conversations: { atlas: { ...conversation, size: 0 } } });
  const chat = { cli: "cursor", software: "agent", id: "b14326cc-7c9d-455d-8960-ada07cb85589", cwd: null, at: 6 };
  assert.deepEqual(parseTerminalEvent({ type: "conversations-found", id: "c1", conversations: { cy: { ...chat, host: null, size: null } } }),
    { type: "conversations-found", id: "c1", conversations: { cy: chat } });

  // The broker's own refusal reaches the caller; an app that predates this drops the message, and nothing answers.
  const failed = assert.rejects(hub.findConversations(null, agents), { code: "internal", message: "This Mac: the scan failed" });
  await fromApp({ type: "terminal-error", id: finds()[2]!.id, code: "internal", message: "This Mac: the scan failed", stream: null });
  await failed;
  await assert.rejects(hub.findConversations(null, agents), { code: "no-answer" });

  // Account homes go along as the catalog stores them, and no key at all when there is none.
  const homes = [{ driver: "claude" as const, path: "~/accounts/claude" }];
  const withHomes = hub.findConversations(null, agents, { homes });
  assert.deepEqual(finds().at(-1), { type: "conversations-find", id: finds().at(-1)!.id, agents, homes });
  await fromApp({ type: "conversations-found", id: finds().at(-1)!.id, conversations: {} });
  assert.deepEqual(await withHomes, {});
  assert.equal("homes" in finds()[0]!, false);
});

test("the hub remembers where each session it saw listed ran, after it is no longer listed", async () => {
  // The agent panel's conversation of a session whose host went offline (docs/terminal-broker.md#conversation-size).
  installBridge();
  const hub = createTerminalHub(window as never, { request: 40 });
  unmounts.push(() => hub.dispose());
  const remote = { name: "hm-acme-atlas", project: "acme", agent: "Atlas", alive: true, attached: 0, createdAt: 5,
    host: "20000000-0000-4000-8000-000000000001" };
  assert.equal(hub.seenSession("hm-acme-atlas"), undefined);
  await fromApp({ type: "sessions", items: [remote] });
  await fromApp({ type: "sessions", items: [] });
  assert.equal(hub.state.sessions?.length, 0);
  assert.deepEqual(hub.seenSession("hm-acme-atlas"), remote);
  // Listed again elsewhere: the newest listing counts.
  const { host: _host, ...here } = { ...remote, createdAt: 9 };
  await fromApp({ type: "sessions", items: [here] });
  assert.deepEqual(hub.seenSession("hm-acme-atlas"), here);
});
