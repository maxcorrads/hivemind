import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, type ReactNode } from "react";
import type { Agent, Channel, Project } from "../src/shared/types.ts";
import type { UnreadTarget } from "./api.ts";
import type { NativeMessage, TerminalSessionInfo } from "./native-bridge.ts";
import type { ScreenFactory, TerminalScreen } from "./TerminalView.tsx";

// The terminal UI of Hivemind.app against a fake bridge (the app's side of
// docs/terminal-broker.md#bridge) and a fake screen in place of xterm.js: no
// app, broker, tmux or PTY.

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, MutationObserver: window.MutationObserver,
  KeyboardEvent: window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) });
window.HTMLElement.prototype.getClientRects = function () { return [{}] as unknown as DOMRectList; } as never;
const { createRoot } = await import("react-dom/client");
const { TERMINAL_EVENT, BROKER_UNAVAILABLE_HINT, SERVER_UNVERIFIED_HINT, TMUX_INSTALL_HINT, appLinks, parseTerminalEvent } = await import("./native-bridge.ts");
const opened: string[] = [];
appLinks.open = url => { opened.push(url); };
const terminal = await import("./use-terminal.ts");
const { createTerminalHub, resetTerminalHub, terminalBlocker, HELD_INPUT_BYTES, touchKey, withControl, agentTerminalSession, liveSession, rgbColor,
  TerminalRequestError } = terminal;
const { TerminalView, TerminalPanel } = await import("./TerminalView.tsx");
const { SessionsSheet, sessionOwner } = await import("./SessionsSheet.tsx");
const { useTerminalFor } = await import("./session-actions.tsx");
const { AgentList } = await import("./AgentList.tsx");
const { ChannelDesk } = await import("./ChannelDesk.tsx");
const { api } = await import("./api.ts");
after(() => window.happyDOM.close());

type Win = typeof window & { webkit?: unknown };
const win = window as Win;
let posted: NativeMessage[] = [];
const installBridge = () => {
  win.webkit = { messageHandlers: { hivemind: { postMessage: (message: NativeMessage) => { posted.push(structuredClone(message)); } } } };
};
const sent = <T extends NativeMessage["type"]>(type: T) => posted.filter((m): m is Extract<NativeMessage, { type: T }> => m.type === type);

/** An event from the app, dispatched as the app evaluates it (HivemindKit BridgeTerminalEvent.javaScript). */
const fromApp = (detail: object) => act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail })); });
const connected = { type: "terminal-status", tmux: "available", broker: "connected" } as const;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
/** Past a test's reconnectDelays of [QUICK]. */
const QUICK = 15;
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, QUICK * 3)); });
const bytes = (text: string) => [...new TextEncoder().encode(text)];
const base64 = (text: string) => Buffer.from(text).toString("base64");
const decode = (data: string) => Buffer.from(data, "base64").toString();

const session = (name: string, patch: Partial<TerminalSessionInfo> = {}): TerminalSessionInfo =>
  ({ name, project: "acme", agent: null, alive: true, attached: 0, createdAt: Date.now() - 120_000, ...patch });
const agent = (id: string, name: string, patch: Partial<Agent> & { terminalSession?: string | null } = {}): Agent =>
  ({ id, name, role: "brain", seniority: null, focus: "coord", online: true, lastSeenAt: 0, createdAt: 0, projectId: "p1",
    project: "acme", ...patch }) as Agent;
const project: Project = { id: "p1", slug: "acme", name: "Acme", worktree: "/Users/me/acme", createdAt: 0 };

let unmounts: Array<() => void> = [];
beforeEach(() => {
  posted = [];
  delete win.webkit;
  resetTerminalHub();
  document.documentElement.className = "";
});
afterEach(() => {
  for (const unmount of unmounts.reverse()) unmount();
  unmounts = [];
  document.body.innerHTML = "";
  resetTerminalHub();
});

async function mount(render: () => ReactNode) {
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

/** A TerminalScreen that records what the terminal would draw and lets the test type into it. */
function fakeScreen(size = { cols: 100, rows: 30 }) {
  const inputs = new Set<(data: string | Uint8Array) => void>();
  const resizes = new Set<(cols: number, rows: number) => void>();
  const record = { written: [] as number[], created: 0, focused: 0, disposed: 0, rethemed: 0, applicationCursor: false,
    host: null as HTMLElement | null, undrawn: [] as Array<() => void>, drawAtOnce: true };
  const screen: TerminalScreen = {
    get cols() { return size.cols; },
    get rows() { return size.rows; },
    get applicationCursor() { return record.applicationCursor; },
    write: (data, drawn) => {
      record.written.push(...data);
      if (!drawn) return;
      if (record.drawAtOnce) drawn(); else record.undrawn.push(drawn);
    },
    onInput: listener => { inputs.add(listener); return () => inputs.delete(listener); },
    onResize: listener => { resizes.add(listener); return () => resizes.delete(listener); },
    fit() {},
    focus: () => { record.focused++; },
    retheme: () => { record.rethemed++; },
    dispose: () => { record.disposed++; },
  };
  const load = async (): Promise<ScreenFactory> => async host => { record.created++; record.host = host; return screen; };
  return {
    record, load,
    type: (data: string | Uint8Array) => act(async () => { for (const listener of inputs) listener(data); }),
    resize: (cols: number, rows: number) => act(async () => { size = { cols, rows }; for (const listener of resizes) listener(cols, rows); }),
  };
}

// ---- The hub ----------------------------------------------------------------------------------------------------

function hub() {
  installBridge();
  const made = createTerminalHub(window as never, { request: 40, attach: 40, linger: 0 });
  unmounts.push(() => made.dispose());
  return made;
}

test("the session list is subscribed while anyone watches it, and follows the app's status", async () => {
  const h = hub();
  const off = [h.subscribe(() => {}), h.subscribe(() => {})];
  assert.deepEqual(posted, [{ type: "sessions-subscribe" }], "one subscription for every viewer");
  off[0]!();
  await flush();
  assert.equal(sent("sessions-unsubscribe").length, 0);
  off[1]!();
  await flush();
  assert.deepEqual(posted.slice(1), [{ type: "sessions-unsubscribe" }]);

  const state = () => h.state;
  assert.deepEqual(state(), { native: true, tmux: null, broker: null, sessions: null,
    lastKnownSessions: null, lastError: null });
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  assert.equal(state().sessions?.[0]?.name, "hm-acme-atlas");
  await fromApp({ type: "sessions", items: [{ name: "not-ours" }] });
  assert.equal(state().sessions?.length, 1, "a malformed event is dropped");
  // A session without a creation time is left out, not the whole list: what changed in the rest still counts.
  const { createdAt: _, ...untimed } = session("hm-acme-bea");
  await fromApp({ type: "sessions", items: [untimed, session("hm-acme-cleo")] });
  assert.deepEqual(state().sessions?.map(item => item.name), ["hm-acme-cleo"]);
  const provisional = session("hm-acme-dan", { host: "20000000-0000-4000-8000-000000000001", provisional: true });
  await fromApp({ type: "sessions", items: [provisional, { ...session("hm-acme-eve"), provisional: "yes" }] });
  assert.deepEqual(state().sessions?.map(item => [item.name, item.provisional]), [["hm-acme-dan", true], ["hm-acme-eve", undefined]],
    "only a provisional: true is one");
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "unavailable" });
  assert.equal(state().sessions, null, "no broker, no known sessions");
  assert.equal(state().lastKnownSessions?.[0]?.name, "hm-acme-dan", "the last list is only a reconnect hint");
});

test("a launch is answered by its own id; refusals, errors and silence reject it", async () => {
  const h = hub();
  const launch = { project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: null, command: "claude" };
  const first = h.launch([launch], true);
  const [message] = sent("terminal-launch");
  assert.deepEqual(message, { type: "terminal-launch", id: message!.id, openInTerminal: true,
    launches: [{ project: "acme", agent: "Atlas", title: "Acme - Atlas", command: "claude" }] });
  await fromApp({ type: "terminal-launched", id: "someone-else", names: [], created: [], errors: [] });
  await fromApp({ type: "terminal-launched", id: message!.id, names: ["hm-acme-atlas"], created: [], errors: [] });
  assert.deepEqual((await first).names, ["hm-acme-atlas"]);

  const refused = assert.rejects(h.launch([launch], false), (error: InstanceType<typeof TerminalRequestError>) => error.code === "tmux-missing");
  await fromApp({ type: "terminal-error", id: sent("terminal-launch")[1]!.id, code: "tmux-missing", message: "no tmux", stream: null });
  await refused;

  await assert.rejects(h.launch([launch], false), /did not answer/, "the app drops a throttled message without an answer");
  const before = posted.length;
  await assert.rejects(h.launch([{ ...launch, cwd: "relative" }], false), /absolute workspace path/);
  await assert.rejects(h.launch([], false), /Nothing to launch/);
  assert.equal(posted.length, before, "nothing the app would refuse is sent");
});

test("a stream carries keys and sizes to the broker and its output back, until it ends", async () => {
  const h = hub();
  await fromApp(connected);
  const events: string[] = [];
  const output: number[] = [];
  const stream = h.attach("hm-acme-atlas", 5000, 0.5, {
    output: data => output.push(...data), attached: id => events.push(`attached ${id}`),
    exit: status => events.push(`exit ${status}`), error: error => events.push(`error ${error.code}`),
  });
  const [attach] = sent("terminal-attach");
  assert.deepEqual(attach, { type: "terminal-attach", id: attach!.id, session: "hm-acme-atlas", cols: 1000, rows: 1 }, "clamped");
  assert.equal(stream.input("ec"), true, "keys before the stream exists are held");
  assert.equal(stream.input(new Uint8Array(bytes("ho\r"))), true);
  stream.resize(120, 40);
  assert.equal(sent("terminal-resize").length, 0, "held until attached");
  assert.equal(sent("terminal-input").length, 0, "held until attached");

  await fromApp({ type: "terminal-attached", id: attach!.id, stream: 3, session: "hm-acme-atlas" });
  assert.equal(stream.stream, 3);
  assert.deepEqual(sent("terminal-resize"), [{ type: "terminal-resize", stream: 3, cols: 120, rows: 40 }]);
  assert.deepEqual(posted.filter(m => m.type === "terminal-resize" || m.type === "terminal-input").map(m => m.type),
    ["terminal-resize", "terminal-input", "terminal-input"], "the size first, then the held keys");
  assert.deepEqual(sent("terminal-input").map(m => [m.stream, decode(m.data)]), [[3, "ec"], [3, "ho\r"]], "in order, once");
  stream.resize(120, 40);
  assert.equal(sent("terminal-resize").length, 1, "an unchanged size is not sent again");

  assert.equal(stream.input("ls\r"), true);
  assert.deepEqual(sent("terminal-input").map(m => [m.stream, decode(m.data)]), [[3, "ec"], [3, "ho\r"], [3, "ls\r"]]);
  await fromApp({ type: "terminal-output", stream: 3, data: base64("héllo") });
  await fromApp({ type: "terminal-output", stream: 9, data: base64("not mine") });
  assert.deepEqual(output, bytes("héllo"));

  await fromApp({ type: "terminal-exit", stream: 3, status: 0 });
  assert.deepEqual(events, ["attached 3", "exit 0"]);
  assert.equal(stream.stream, null);
  assert.equal(stream.input("x"), false);
  stream.detach();
  assert.equal(sent("terminal-detach").length, 0, "an ended stream needs no detach");
});

test("keys held before the stream is attached are bounded, oldest dropped first, and discarded when the attach fails", async () => {
  const h = hub();
  await fromApp(connected);
  const handlers = { output() {}, exit() {}, error() {}, lost() {} };
  const heldInput = () => sent("terminal-input").map(m => decode(m.data)).join("");
  const attachAs = (stream: number) =>
    fromApp({ type: "terminal-attached", id: sent("terminal-attach").at(-1)!.id, stream, session: "hm-acme-atlas" });

  // Past the bound, whole oldest chunks go; what is left is sent in order, split into the bridge's 64 KiB chunks.
  const bounded = h.attach("hm-acme-atlas", 80, 24, handlers);
  bounded.input("a".repeat(40 * 1024));
  bounded.input("b".repeat(30 * 1024));
  bounded.input("c");
  await attachAs(1);
  assert.equal(heldInput(), "b".repeat(30 * 1024) + "c", "the oldest chunk is dropped past 64 KiB");

  // One paste larger than the bound keeps its end.
  posted = [];
  const pasted = h.attach("hm-acme-atlas", 80, 24, handlers);
  pasted.input("x".repeat(10) + "y".repeat(HELD_INPUT_BYTES));
  await attachAs(2);
  assert.equal(heldInput(), "y".repeat(HELD_INPUT_BYTES));
  assert.equal(sent("terminal-input").length, 1);

  // Held keys never outlive their attach: refused, unanswered, lost with the broker, or left by the viewer.
  posted = [];
  const refused = h.attach("hm-acme-gone", 80, 24, handlers);
  refused.input("rm -rf nothing\r");
  await fromApp({ type: "terminal-error", id: sent("terminal-attach").at(-1)!.id, code: "no-such-session", message: "gone", stream: null });
  assert.equal(refused.input("more"), false, "a failed attach takes no more keys");
  const unanswered = h.attach("hm-acme-atlas", 80, 24, handlers);
  unanswered.input("late\r");
  await flush(); await flush(); await flush(); await flush(); await flush(); await flush(); await flush(); await flush(); await flush();
  await attachAs(5);
  const lost = h.attach("hm-acme-atlas", 80, 24, handlers);
  lost.input("lost\r");
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "connecting" });
  await fromApp(connected);
  await attachAs(6);
  const left = h.attach("hm-acme-atlas", 80, 24, handlers);
  left.input("left\r");
  left.detach();
  assert.equal(left.input("x"), false);
  await attachAs(7);
  assert.equal(sent("terminal-input").length, 0, "nothing held is sent for an attach that failed or was left");
  assert.deepEqual(sent("terminal-detach").map(m => m.stream), [5, 7], "late answers are detached (one from a lost broker is not its own)");
});

test("a viewer that leaves before the answer detaches the stream it gets; refusals and lost brokers end streams", async () => {
  const h = hub();
  await fromApp(connected);
  const handlers = (log: string[]) => ({ output() {}, exit: (status: number | null) => log.push(`exit ${status}`),
    error: (error: Error & { code?: string }) => log.push(`error ${error.code}`) });

  const early: string[] = [];
  const gone = h.attach("hm-acme-atlas", 80, 24, handlers(early));
  gone.detach();
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach")[0]!.id, stream: 1, session: "hm-acme-atlas" });
  assert.deepEqual(sent("terminal-detach"), [{ type: "terminal-detach", stream: 1 }]);
  assert.deepEqual(early, []);

  const refused: string[] = [];
  h.attach("hm-acme-gone", 80, 24, handlers(refused));
  await fromApp({ type: "terminal-error", id: sent("terminal-attach")[1]!.id, code: "no-such-session", message: "gone", stream: null });
  assert.deepEqual(refused, ["error no-such-session"]);

  const unanswered: string[] = [];
  h.attach("hm-acme-atlas", 80, 24, handlers(unanswered));
  await flush(); await flush(); await flush(); await flush(); await flush(); await flush(); await flush(); await flush(); await flush();
  assert.deepEqual(unanswered, ["error no-answer"]);

  const bad: string[] = [];
  h.attach("Not A Session", 80, 24, handlers(bad));
  await flush();
  assert.deepEqual(bad, ["error bad-message"]);

  const live: string[] = [];
  const stream = h.attach("hm-acme-atlas", 80, 24, handlers(live));
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach").at(-1)!.id, stream: 4, session: "hm-acme-atlas" });
  await fromApp({ type: "terminal-error", id: null, code: "bad-message", message: "input", stream: 4 });
  assert.equal(stream.stream, 4, "a refused input does not end the stream");
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "unavailable" });
  assert.deepEqual(live, ["exit null"], "the broker's streams end with its connection (exit null without a lost handler)");

  // With a lost handler: a stream (or an attach on its way) that goes with the connection is lost, not ended.
  await fromApp(connected);
  const events: string[] = [];
  const withLost = () => ({ ...handlers(events), lost: () => events.push("lost") });
  h.attach("hm-acme-atlas", 80, 24, withLost());
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach").at(-1)!.id, stream: 8, session: "hm-acme-atlas" });
  h.attach("hm-acme-atlas", 80, 24, withLost());
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "connecting" });
  assert.deepEqual(events, ["lost", "lost"]);
  await fromApp(connected);
  h.attach("hm-acme-atlas", 80, 24, withLost());
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach").at(-1)!.id, stream: 9, session: "hm-acme-atlas" });
  await fromApp({ type: "terminal-exit", stream: 9, status: null });
  assert.deepEqual(events, ["lost", "lost", "lost"], "an exit without a status the viewer did not ask for");
  h.attach("hm-acme-atlas", 80, 24, withLost());
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach").at(-1)!.id, stream: 10, session: "hm-acme-atlas" });
  await fromApp({ type: "terminal-exit", stream: 10, status: 1 });
  assert.deepEqual(events, ["lost", "lost", "lost", "exit 1"]);
});

/** A listed session as an exact kill names it. */
const exact = (item: TerminalSessionInfo) => ({ name: item.name, host: item.host ?? null, createdAt: item.createdAt });

test("a kill names exactly the session as listed, and its answer drops only that session from the list", async () => {
  const h = hub();
  await fromApp(connected);
  const atlas = session("hm-acme-atlas"), bea = session("hm-acme-bea", { host: "20000000-0000-4000-8000-000000000001" });
  await fromApp({ type: "sessions", items: [atlas, bea] });
  const killed = h.kill(exact(atlas));
  const [message] = sent("terminal-kill-exact");
  assert.deepEqual(message, { type: "terminal-kill-exact", id: message!.id, sessions: [exact(atlas)] }, "never a kill by name");
  await fromApp({ type: "terminal-killed", id: message!.id, sessions: ["hm-acme-atlas"], errors: [] });
  await killed;
  assert.deepEqual(h.state.sessions?.map(item => item.name), ["hm-acme-bea"]);

  // Its answer comes after the broker already listed a session that took the name since: that one stays listed.
  const again = h.kill(exact(bea));
  const replacement = { ...bea, createdAt: bea.createdAt + 5_000 };
  await fromApp({ type: "sessions", items: [replacement] });
  await fromApp({ type: "terminal-killed", id: sent("terminal-kill-exact")[1]!.id, sessions: ["hm-acme-bea"], errors: [] });
  await again;
  assert.deepEqual(h.state.sessions, [replacement], "a late answer takes off only the session it named");

  // Refused (it ended, or another took its name): the broker's words, and the list as it was.
  const refused = assert.rejects(h.kill(exact(bea)),
    (error: InstanceType<typeof TerminalRequestError>) => error.code === "no-such-session" && /no longer the session/.test(error.message));
  await fromApp({ type: "terminal-killed", id: sent("terminal-kill-exact")[2]!.id, sessions: [],
    errors: [{ session: "hm-acme-bea", code: "no-such-session", message: "hm-acme-bea is no longer the session you confirmed; nothing was stopped" }] });
  await refused;
  assert.deepEqual(h.state.sessions, [replacement]);
  // An answer to no request of this page takes nothing off.
  await fromApp({ type: "terminal-killed", id: "someone-else", sessions: ["hm-acme-bea"], errors: [] });
  assert.deepEqual(h.state.sessions, [replacement]);

  await assert.rejects(h.kill({ name: "../etc", host: null, createdAt: 1 }), /Not a Hivemind session/);
  await assert.rejects(h.kill({ name: "hm-acme-atlas", host: "mini.local", createdAt: 1 }), /Not a Hivemind session/);
  await assert.rejects(h.kill({ name: "hm-acme-atlas", host: null, createdAt: -1 }), /Not a Hivemind session/);
  assert.equal(h.open("hm-acme-bea"), true);
  assert.equal(h.open("bea"), false);
  assert.deepEqual(sent("terminal-open"), [{ type: "terminal-open", session: "hm-acme-bea" }]);
});

test("helpers: blockers, session mapping, keys and colors", () => {
  const state = (patch: Partial<ReturnType<typeof createTerminalHub>["state"]>) =>
    ({ native: true, tmux: null, broker: null, sessions: null, lastError: null, ...patch });
  assert.equal(terminalBlocker({ ...state({}), native: false }), null);
  assert.equal(terminalBlocker(state({}))?.kind, "connecting");
  assert.equal(terminalBlocker(state({ broker: "unavailable", tmux: "unknown" }))?.message, BROKER_UNAVAILABLE_HINT);
  // A window opened on a server the app could not verify has no terminals, whatever tmux does.
  assert.deepEqual(terminalBlocker(state({ broker: "unverified", tmux: "unknown" })), { kind: "unverified", message: SERVER_UNVERIFIED_HINT });
  assert.equal(terminalBlocker(state({ broker: "connected", tmux: "missing" }))?.message, TMUX_INSTALL_HINT);
  assert.equal(terminalBlocker(state({ broker: "connected", tmux: "available" })), null);

  assert.equal(agentTerminalSession(agent("a", "Atlas", { terminalSession: "hm-acme-atlas" })), "hm-acme-atlas");
  assert.equal(agentTerminalSession(agent("a", "Atlas", { terminalSession: "rm -rf" })), null);
  assert.equal(agentTerminalSession(agent("a", "Atlas")), null);
  const listed = state({ sessions: [session("hm-acme-atlas"), session("hm-acme-dead", { alive: false })] });
  assert.equal(liveSession(listed, "hm-acme-atlas")?.name, "hm-acme-atlas");
  assert.equal(liveSession(listed, "hm-acme-dead"), null);
  assert.equal(liveSession(state({}), "hm-acme-atlas"), null);

  assert.equal(withControl("c"), "\x03");
  assert.equal(withControl("C"), "\x03");
  assert.equal(withControl("["), "\x1b");
  assert.equal(withControl("1"), "1");
  assert.equal(withControl("ab"), "ab", "a paste is not a key");
  assert.equal(touchKey("up"), "\x1b[A");
  assert.equal(touchKey("up", true), "\x1bOA");
  assert.equal(touchKey("esc"), "\x1b");
  // happy-dom has no canvas: the token is passed through for xterm to read.
  assert.equal(rgbColor("#ffffff"), "#ffffff");

  const [atlas, owner] = [agent("a", "Atlas", { terminalSession: "hm-acme-atlas" }), sessionOwner];
  assert.deepEqual(owner(session("hm-acme-atlas"), [atlas], [project]).label, "Atlas");
  assert.deepEqual(owner(session("hm-acme-new-1"), [atlas], [project]), { agent: null, label: "New agent", detail: ["not joined", "Acme"] });
  const bea = agent("b", "Bea");
  const recorded = session("hm-acme-bea", { agent: "Bea" });
  assert.equal(owner(recorded, [atlas, bea], [project], state({ broker: "connected", sessions: [recorded] })).agent?.id, bea.id,
    "the session sheet uses the same unique recorded fallback as the roster");
});

// ---- The terminal ------------------------------------------------------------------------------------------------

test("the terminal attaches at its size, sends keys, draws output, and detaches when it goes", async () => {
  installBridge();
  const fake = fakeScreen();
  const view = await mount(() => <TerminalView session="hm-acme-atlas" loadScreen={fake.load} />);
  await flush();
  const [attach] = sent("terminal-attach");
  assert.deepEqual({ ...attach, id: undefined }, { type: "terminal-attach", id: undefined, session: "hm-acme-atlas", cols: 100, rows: 30 });
  assert.match(view.host.querySelector(".term-note")?.textContent ?? "", /Connecting to hm-acme-atlas/);
  // Keys typed while it says Connecting to … are held, and sent in order once attached.
  await fake.type("pw");
  await fake.type("d\r");
  assert.equal(sent("terminal-input").length, 0);
  await fromApp({ type: "terminal-attached", id: attach!.id, stream: 2, session: "hm-acme-atlas" });
  assert.equal(view.host.querySelector(".term-note"), null);
  assert.equal(fake.record.focused, 1);

  await fake.type("echo hi\r");
  await fake.type("\x03");
  await fake.type(new Uint8Array([0x1b, 0x5b, 0x4d]));
  assert.deepEqual(sent("terminal-input").map(m => decode(m.data)), ["pw", "d\r", "echo hi\r", "\x03", "\x1b[M"]);
  await fake.resize(90, 20);
  assert.deepEqual(sent("terminal-resize"), [{ type: "terminal-resize", stream: 2, cols: 90, rows: 20 }]);
  await fromApp({ type: "terminal-output", stream: 2, data: base64("\x1b[1mhi\x1b[0m") });
  assert.deepEqual(fake.record.written, bytes("\x1b[1mhi\x1b[0m"));

  // Keys stay in the terminal: Escape must not reach a dialog's window listener.
  let reached = 0;
  const onKey = () => { reached++; };
  window.addEventListener("keydown", onKey);
  const screen = view.host.querySelector(".term-screen")!;
  screen.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event);
  screen.dispatchEvent(new window.KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }) as unknown as Event);
  window.removeEventListener("keydown", onKey);
  assert.equal(reached, 1, "only the ⌘ shortcut passes");

  document.documentElement.classList.add("dark");
  await flush();
  assert.equal(fake.record.rethemed, 1, "follows the light/dark switch");

  view.unmount();
  assert.deepEqual(sent("terminal-detach"), [{ type: "terminal-detach", stream: 2 }]);
  assert.equal(fake.record.disposed, 1);
});

test("xterm opens in an unpadded box inside the framed screen, so the fit addon sizes the grid to the room it has", async () => {
  installBridge();
  const fake = fakeScreen();
  const view = await mount(() => <TerminalView session="hm-acme-atlas" loadScreen={fake.load} autoFocus={false} />);
  await flush();
  const host = fake.record.host!;
  assert.equal(host.className, "term-fit");
  assert.equal(host.parentElement, view.host.querySelector(".term-screen"));
  // The fit addon reads its parent's computed width and height, which under border-box include padding and border.
  const css = readFileSync(new URL("./styles/terminal.css", import.meta.url), "utf8");
  const rule = (selector: string) => css.match(new RegExp(`^\\${selector} \\{([^}]*)\\}`, "m"))?.[1] ?? "";
  assert.match(rule(".term-screen"), /padding:/, "the frame is the outer box's");
  assert.doesNotMatch(rule(".term-fit"), /padding|border/);
  assert.match(rule(".term-fit"), /flex: 1 1 auto/);
});

test("the page acks each output once drawn, so the app can hold the broker back while it is behind", async () => {
  installBridge();
  const fake = fakeScreen();
  const view = await mount(() => <TerminalView session="hm-acme-atlas" loadScreen={fake.load} autoFocus={false} />);
  await flush();
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach")[0]!.id, stream: 4, session: "hm-acme-atlas" });
  await fromApp({ type: "terminal-output", stream: 4, data: base64("hello") });
  assert.deepEqual(sent("terminal-ack"), [{ type: "terminal-ack", stream: 4, bytes: 5 }]);

  // Not before xterm has drawn it.
  fake.record.drawAtOnce = false;
  await fromApp({ type: "terminal-output", stream: 4, data: base64("abcdef") });
  await fromApp({ type: "terminal-output", stream: 9, data: base64("not ours") });
  assert.equal(sent("terminal-ack").length, 1);
  fake.record.undrawn.shift()!();
  fake.record.undrawn.length = 0;
  assert.deepEqual(sent("terminal-ack").at(-1), { type: "terminal-ack", stream: 4, bytes: 6 });

  // Output drawn after the viewer left is not acked: the app has already forgotten it.
  await fromApp({ type: "terminal-output", stream: 4, data: base64("late") });
  view.unmount();
  for (const drawn of fake.record.undrawn) drawn();
  assert.equal(sent("terminal-ack").length, 2);
});

test("the touch row sends Esc, Tab, ^C, arrows in the program's cursor mode, and a sticky Ctrl", async () => {
  installBridge();
  const fake = fakeScreen();
  const view = await mount(() => <TerminalView session="hm-acme-atlas" loadScreen={fake.load} autoFocus={false} />);
  await flush();
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach")[0]!.id, stream: 1, session: "hm-acme-atlas" });
  const key = (label: string) => Array.from(view.host.querySelectorAll(".term-keys button"))
    .find(button => (button.getAttribute("aria-label") ?? button.textContent) === label) as unknown as HTMLButtonElement;
  await act(async () => { key("Esc").click(); key("Tab").click(); key("Ctrl+C").click(); key("Up").click(); });
  fake.record.applicationCursor = true;
  await act(async () => { key("Left").click(); });
  await act(async () => { key("Ctrl").click(); });
  assert.equal(key("Ctrl").getAttribute("aria-pressed"), "true");
  await fake.type("d");
  assert.equal(key("Ctrl").getAttribute("aria-pressed"), "false", "Ctrl holds for one key");
  await fake.type("d");
  assert.deepEqual(sent("terminal-input").map(m => decode(m.data)), ["\x1b", "\t", "\x03", "\x1b[A", "\x1bOD", "\x04", "d"]);
});

test("a detached or refused terminal says so and reconnects on request", async () => {
  installBridge();
  const fake = fakeScreen();
  const view = await mount(() => <TerminalView session="hm-acme-atlas" loadScreen={fake.load} />);
  await flush();
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach")[0]!.id, stream: 1, session: "hm-acme-atlas" });
  await fromApp({ type: "terminal-exit", stream: 1, status: 0 });
  assert.match(view.host.querySelector(".term-note")?.textContent ?? "", /Detached from hm-acme-atlas/);
  const reconnect = view.host.querySelector(".term-note button") as unknown as HTMLButtonElement;
  await act(async () => { reconnect.click(); });
  await flush();
  assert.equal(sent("terminal-attach").length, 2);
  assert.equal(fake.record.disposed, 1, "the old screen is gone");
  await fromApp({ type: "terminal-error", id: sent("terminal-attach")[1]!.id, code: "no-such-session", message: "No session hm-acme-atlas", stream: null });
  assert.equal(view.host.querySelector("[role=alert]")?.textContent?.startsWith("No session hm-acme-atlas"), true);
});

test("a lost stream keeps its screen under Reconnecting… and attaches the same session again once the broker is back", async () => {
  installBridge();
  const fake = fakeScreen();
  const view = await mount(() => <TerminalView session="hm-acme-atlas" loadScreen={fake.load} autoFocus={false} reconnectDelays={[QUICK]} />);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  await flush();
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach")[0]!.id, stream: 1, session: "hm-acme-atlas" });
  await fromApp({ type: "terminal-output", stream: 1, data: base64("before") });
  const note = () => view.host.querySelector(".term-note")?.textContent ?? "";
  const phase = () => view.host.querySelector(".term")?.getAttribute("data-phase");

  // The app's broker connection drops (Hivemind Server restarted, a session expired, the network blinked).
  await fromApp({ type: "terminal-exit", stream: 1, status: null });
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "connecting" });
  assert.equal(phase(), "reconnecting");
  assert.equal(note(), "Reconnecting…");
  assert.equal(view.host.querySelector(".term-note button"), null, "nothing to click: it reconnects by itself");
  assert.equal(fake.record.disposed, 0, "the screen stays");
  assert.equal(sent("terminal-attach").length, 1);
  assert.equal(await fake.type("lost"), undefined);
  assert.equal(sent("terminal-input").length, 0, "keys go nowhere meanwhile");

  await fromApp(connected);
  assert.equal(sent("terminal-attach").length, 1, "waits for the session list");
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  await settle();
  const again = sent("terminal-attach")[1]!;
  assert.deepEqual({ ...again, id: undefined }, { type: "terminal-attach", id: undefined, session: "hm-acme-atlas", cols: 100, rows: 30 });
  assert.equal(note(), "Reconnecting…");
  await fromApp({ type: "terminal-attached", id: again.id, stream: 5, session: "hm-acme-atlas" });
  assert.equal(phase(), "live");
  assert.equal(view.host.querySelector(".term-note"), null);
  assert.equal(fake.record.created, 1, "the same screen, which tmux redraws");
  await fromApp({ type: "terminal-output", stream: 5, data: base64(" after") });
  assert.deepEqual(fake.record.written, bytes("before\x18 after"),
    "a CAN when the stream was lost, so a sequence it cut short is dropped, not ended by the redraw");
  await fake.type("x");
  assert.deepEqual(sent("terminal-input").map(m => [m.stream, decode(m.data)]), [[5, "x"]], "keys go to the new stream");

  // Again, now with the broker's own status first (the hub ends the streams), and a stream the broker forgot.
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "unavailable" });
  assert.equal(phase(), "reconnecting");
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  await settle();
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach")[2]!.id, stream: 6, session: "hm-acme-atlas" });
  assert.equal(phase(), "live");
  await fromApp({ type: "terminal-error", id: null, code: "no-such-stream", message: "no stream 6", stream: 6 });
  await settle();
  assert.equal(sent("terminal-attach").length, 4, "the broker is connected and lists it: after the first wait");
  assert.equal(fake.record.disposed, 0);

  // The broker refuses the attach (not quite back): wait and try again rather than fail.
  await fromApp({ type: "terminal-error", id: sent("terminal-attach")[3]!.id, code: "internal", message: "not running", stream: null });
  assert.equal(phase(), "reconnecting");
  await settle();
  assert.equal(sent("terminal-attach").length, 5);

  // Leaving while an attach is on its way: the late stream is detached, nothing else is sent.
  view.unmount();
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach")[4]!.id, stream: 7, session: "hm-acme-atlas" });
  assert.deepEqual(sent("terminal-detach"), [{ type: "terminal-detach", stream: 7 }]);
  assert.equal(fake.record.disposed, 1);
});

test("a lost stream whose session is gone once the broker is back says the session ended", async () => {
  installBridge();
  const fake = fakeScreen();
  const view = await mount(() => <TerminalView session="hm-acme-atlas" loadScreen={fake.load} autoFocus={false} reconnectDelays={[QUICK]} />);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  await flush();
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach")[0]!.id, stream: 1, session: "hm-acme-atlas" });
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "connecting" });
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas", { alive: false })] });
  await settle();
  assert.equal(sent("terminal-attach").length, 1, "nothing to attach to");
  assert.equal(view.host.querySelector(".term")?.getAttribute("data-phase"), "ended");
  assert.match(view.host.querySelector(".term-note")?.textContent ?? "", /^Session ended\./);
  assert.ok(view.host.querySelector(".term-note button"), "Reconnect is offered");
});

test("an exit with a status says Session ended when the session is gone, Detached while it still runs", async () => {
  installBridge();
  const fake = fakeScreen();
  const view = await mount(() => <TerminalView session="hm-acme-atlas" loadScreen={fake.load} autoFocus={false} reconnectDelays={[QUICK]} />);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  await flush();
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach")[0]!.id, stream: 1, session: "hm-acme-atlas" });
  const note = () => view.host.querySelector(".term-note")?.textContent ?? "";
  await fromApp({ type: "terminal-exit", stream: 1, status: 0 });
  assert.match(note(), /Detached from hm-acme-atlas/, "tmux's detach key: the session runs on");
  await fromApp({ type: "sessions", items: [] });
  assert.match(note(), /^Session ended\./, "the session exited");
  await settle();
  assert.equal(sent("terminal-attach").length, 1, "an ended session is not attached again by itself");
});

test("the panel keeps a shown terminal through a broker blip, and replaces it when the session stops", async () => {
  installBridge();
  const fake = fakeScreen();
  const view = await mount(() => <TerminalPanel session="hm-acme-atlas" loadScreen={fake.load} reconnectDelays={[QUICK]} />);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  await flush();
  await fromApp({ type: "terminal-attached", id: sent("terminal-attach")[0]!.id, stream: 1, session: "hm-acme-atlas" });
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "unavailable" });
  assert.ok(view.host.querySelector(".term"), "still the terminal, not the Start Hivemind Server notice");
  assert.equal(view.host.querySelector(".term-note")?.textContent, "Reconnecting…");
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "connecting" });
  await fromApp(connected);
  assert.ok(view.host.querySelector(".term"), "the session list is not known yet");
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  await settle();
  assert.equal(sent("terminal-attach").length, 2);
  assert.equal(fake.record.created, 1);
  assert.equal(fake.record.disposed, 0);

  await fromApp({ type: "sessions", items: [] });
  assert.match(view.host.textContent ?? "", /hm-acme-atlas is not running/);
  assert.equal(fake.record.disposed, 1);
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "unverified" });
  assert.match(view.host.textContent ?? "", /couldn't verify/);
});

test("the Terminal sessions entry shows in Hivemind.app only, and not on phone widths", async () => {
  const css = readFileSync(new URL("./styles/terminal.css", import.meta.url), "utf8");
  const phone = css.slice(css.indexOf("@media (max-width: 960px)"));
  assert.match(phone, /\.rail > \.sessions-cta \{ display: none; \}/);
  const { Sidebar } = await import("./Sidebar.tsx");
  const render = () => <Sidebar snap={{ projects: [], agents: [], channels: [] } as never} sel={{ kind: "inbox", project: "" } as never}
    go={() => {}} live unified={false} query="" setQuery={() => {}} onSearchNow={() => {}} onLaunch={() => {}} selectedProject=""
    onSwitcher={() => {}} onProjectSwitcher={() => {}} inboxBox={"open" as never} projectSheets={{} as never}
    dms={{} as never} agentActions={{} as never} agentWork={{}} onUnread={() => {}} />;
  const browser = await mount(render);
  assert.equal(browser.host.querySelector(".sessions-cta"), null, "no terminals in a browser");
  browser.unmount();
  installBridge();
  const mac = await mount(render);
  assert.ok(mac.host.querySelector(".sessions-cta"), "the entry in Hivemind.app");
});

test("the panel shows why there is no terminal, and nothing at all in a browser", async () => {
  const fake = fakeScreen();
  const browser = await mount(() => <TerminalPanel session="hm-acme-atlas" loadScreen={fake.load} />);
  assert.equal(browser.host.innerHTML, "");
  assert.deepEqual(posted, []);
  browser.unmount();

  installBridge();
  const view = await mount(() => <TerminalPanel session="hm-acme-atlas" loadScreen={fake.load} />);
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "unavailable" });
  assert.match(view.host.textContent ?? "", /Start Hivemind Server to use terminals/);
  await act(async () => { (view.host.querySelector(".term-notice button") as unknown as HTMLButtonElement).click(); });
  assert.deepEqual(opened, ["hivemind-server://start"]);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [] });
  assert.match(view.host.textContent ?? "", /hm-acme-atlas is not running/);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  await flush();
  assert.equal(sent("terminal-attach").length, 1);
  assert.equal(fake.record.created, 1);
});

// ---- Sessions sheet, roster and DM tab ---------------------------------------------------------------------------

const rowsOf = (host: ParentNode) => Array.from(host.querySelectorAll(".term-row"));
const byLabel = (host: ParentNode, label: string) => host.querySelector(`[aria-label="${label}"]`) as unknown as HTMLButtonElement;
const byText = (host: ParentNode, text: string | RegExp) => Array.from(host.querySelectorAll("button"))
  .find(b => typeof text === "string" ? b.textContent?.trim() === text : text.test(b.textContent ?? "")) as unknown as HTMLButtonElement;
const killSessions = (m: NativeMessage) => (m as { sessions?: { name: string }[] }).sessions?.map(item => item.name);
const beta: Project = { id: "p2", slug: "beta", name: "Beta", worktree: "/Users/me/beta", createdAt: 0 };

test("the sessions sheet maps sessions to agents, opens them here or in Terminal, and terminates after confirming", async () => {
  installBridge();
  const fake = fakeScreen();
  const atlas = agent("a1", "Atlas", { terminalSession: "hm-acme-atlas" });
  const view = await mount(() => <SessionsSheet agents={[atlas]} projects={[project]} project="acme" onClose={() => {}} loadScreen={fake.load} />);
  assert.deepEqual(sent("sessions-subscribe").length, 1);
  await fromApp(connected);
  const listedAtlas = session("hm-acme-atlas", { attached: 2 });
  await fromApp({ type: "sessions", items: [listedAtlas, session("hm-acme-new-1", { agent: null })] });
  const rows = () => rowsOf(view.host);
  assert.equal(rows().length, 2);
  assert.equal(view.host.querySelector(".sheet-head h2")?.textContent, "Terminals");
  assert.equal(view.host.querySelector(".sheet-head p")?.textContent, "Acme · 2 sessions · closing a view keeps the agent running");
  assert.match(rows()[0]!.textContent ?? "", /^AtAtlasbrainhm-acme-atlasRunningstarted 2m ago · 2 attached/);
  assert.ok(rows()[0]!.querySelector(".avatar"), "the agent's avatar");
  assert.match(rows()[1]!.textContent ?? "", /New agent.*hm-acme-new-1.*Waiting to join.*not joined yet/);
  assert.equal(view.host.querySelector(".term-foot"), null, "no other projects, no footer");
  const button = (label: string) => byLabel(view.host, label);

  await act(async () => { button("Open hm-acme-new-1 in Terminal").click(); });
  assert.deepEqual(sent("terminal-open"), [{ type: "terminal-open", session: "hm-acme-new-1" }]);
  await fromApp({ type: "terminal-error", id: null, code: "no-such-session", message: "hm-acme-new-1 is not running", stream: null });
  assert.equal(view.host.querySelector("[role=alert]")?.textContent, "hm-acme-new-1 is not running");

  assert.equal(rows().some(row => row.getAttribute("aria-current")), false, "nothing opened yet");
  await act(async () => { button("Open hm-acme-atlas").click(); });
  await flush();
  assert.equal(sent("terminal-attach")[0]?.session, "hm-acme-atlas");
  assert.match(view.host.querySelector(".sheet-head h2")?.textContent ?? "", /Atlas/);
  await act(async () => { button("All sessions").click(); });
  assert.deepEqual(sent("terminal-detach").length, 0, "never attached, nothing to detach");
  assert.equal(rows().length, 2);
  assert.deepEqual(rows().map(row => row.getAttribute("aria-current")), ["true", null], "the session just shown is highlighted");

  await act(async () => { button("More actions for hm-acme-atlas").click(); });
  const menu = view.host.querySelector("[role=menu]")!;
  assert.equal(button("More actions for hm-acme-atlas").getAttribute("aria-expanded"), "true");
  await act(async () => { byText(menu, "Terminate").click(); });
  assert.equal(view.host.querySelector("[role=menu]"), null, "the menu closes");
  const confirm = document.querySelector("[role=alertdialog]")!;
  assert.match(confirm.textContent ?? "", /Terminate Atlas\?.*hm-acme-atlas.*Atlas’s CLI/);
  assert.equal(sent("terminal-kill-exact").length, 0, "nothing is killed before the confirmation");
  await act(async () => { byText(confirm, "Terminate").click(); });
  const [kill] = sent("terminal-kill-exact");
  assert.deepEqual(kill?.sessions, [exact(listedAtlas)], "exactly the session as it was listed when Terminate was chosen");
  await fromApp({ type: "terminal-killed", id: kill!.id, sessions: ["hm-acme-atlas"], errors: [] });
  await flush();
  assert.equal(document.querySelector("[role=alertdialog]"), null);
  assert.equal(rows().length, 1);
});

test("the sheet shows only the current project's sessions, counts the others, and shows them all on request", async () => {
  installBridge();
  const bea = agent("a2", "Bea", { role: "worker", seniority: "senior", project: "beta", terminalSession: "hm-beta-bea" });
  const view = await mount(() => <SessionsSheet agents={[bea]} projects={[project, beta]} project="acme" onClose={() => {}} />);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [
    session("hm-acme-atlas"), session("hm-beta-bea", { project: "beta" }), session("hm-beta-cleo", { project: "beta" }),
    session("hm-gone-dan", { project: null }), session("hm-acme-new-1"),
    // No project recorded and no agent joined from it: the name alone does not make it Beta's.
    session("hm-beta-new-2", { project: null }),
  ] });
  assert.deepEqual(rowsOf(view.host).map(row => row.querySelector(".term-session")?.textContent), ["hm-acme-atlas", "hm-acme-new-1"]);
  assert.match(view.host.querySelector(".sheet-head p")?.textContent ?? "", /^Acme · 2 sessions ·/);
  const foot = view.host.querySelector(".term-foot")!;
  assert.equal(foot.querySelector("span")?.textContent,
    "Only this project's sessions are shown. Other projects have 4: Beta (2), Unknown project (2).");
  const toggle = byText(foot, "Show all projects");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");

  await act(async () => { toggle.click(); });
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(toggle.textContent?.trim(), "Hide other projects");
  assert.equal(document.getElementById(toggle.getAttribute("aria-controls")!)?.className, "term-others");
  const groups = Array.from(view.host.querySelectorAll(".term-group")).map(group => [
    group.getAttribute("aria-label"), Array.from(group.querySelectorAll(".term-session")).map(code => code.textContent)]);
  assert.deepEqual(groups, [
    ["Acme sessions", ["hm-acme-atlas", "hm-acme-new-1"]],
    ["Beta sessions", ["hm-beta-bea", "hm-beta-cleo"]],
    ["Unknown project sessions", ["hm-gone-dan", "hm-beta-new-2"]],
  ]);
  assert.match(view.host.querySelector(".term-others h3")?.textContent ?? "", /^Beta 2$/);
  const beaRow = rowsOf(view.host).find(row => row.textContent?.includes("hm-beta-bea"))!;
  assert.match(beaRow.textContent ?? "", /Beaworker · Senior.*Running/, "another project's rows work the same");
  assert.match(view.host.querySelector(".sheet-head p")?.textContent ?? "", /^Acme · 2 sessions ·/, "the count stays the project's");

  await act(async () => { toggle.click(); });
  assert.equal(view.host.querySelector(".term-others"), null);
  // The agent's project stands in for a session that recorded none.
  await fromApp({ type: "sessions", items: [session("hm-beta-bea", { project: null }), session("hm-acme-atlas")] });
  assert.equal(foot.querySelector("span")?.textContent, "Only this project's sessions are shown. Other projects have 1: Beta (1).");
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  assert.equal(view.host.querySelector(".term-foot"), null, "no other project has sessions");
});

test("Terminate all confirms, then ends only this project's sessions in one batch message", async () => {
  installBridge();
  const view = await mount(() => <SessionsSheet agents={[]} projects={[project, beta]} project="acme" onClose={() => {}} />);
  await fromApp(connected);
  const acme = ["hm-acme-atlas", "hm-acme-bea", "hm-acme-cleo", "hm-acme-dan"];
  await fromApp({ type: "sessions", items: [...acme.map(name => session(name)), session("hm-beta-eve", { project: "beta" })] });
  await act(async () => { byText(view.host, "Terminate all").click(); });
  const dialog = () => document.querySelector("[role=alertdialog]");
  assert.equal(dialog()?.getAttribute("aria-label"), "Terminate all sessions");
  assert.equal(dialog()?.querySelector("h2")?.textContent, "Terminate all 4 sessions in Acme?");
  assert.match(dialog()?.textContent ?? "", /Every agent in these sessions stops at once and unsaved work in their terminals is lost\. Other projects' sessions\s+are not touched\./);
  assert.deepEqual(Array.from(dialog()!.querySelectorAll("li")).map(li => li.textContent),
    ["hm-acme-atlas", "hm-acme-bea", "hm-acme-cleo", "+ 1 more"]);
  assert.equal(sent("terminal-kill-exact").length, 0, "nothing before the confirmation");

  await act(async () => { byText(dialog()!, "Cancel").click(); });
  assert.equal(dialog(), null);
  assert.equal(sent("terminal-kill-exact").length, 0);

  await act(async () => { byText(view.host, "Terminate all").click(); });
  await act(async () => { byText(dialog()!, "Terminate 4 sessions").click(); });
  const [kill] = sent("terminal-kill-exact");
  assert.deepEqual(killSessions(kill!), acme, "one message, this project's only");
  assert.ok(kill!.sessions.every(item => item.host === null && Number.isInteger(item.createdAt)), "each exactly as listed");
  assert.equal(byText(dialog()!, "Terminating…").disabled, true);
  await fromApp({ type: "terminal-killed", id: kill!.id, sessions: acme.slice(0, 3),
    errors: [{ session: "hm-acme-dan", code: "no-such-session", message: "hm-acme-dan is not running" }] });
  await flush();
  assert.equal(dialog(), null);
  assert.equal(view.host.querySelector("[role=alert]"), null, "a session that had already ended is not a failure");
  assert.deepEqual(rowsOf(view.host).map(row => row.querySelector(".term-session")?.textContent), ["hm-acme-dan"]);

  // A real failure is reported.
  await act(async () => { byText(view.host, "Terminate all").click(); });
  assert.equal(dialog()?.querySelector("h2")?.textContent, "Terminate the 1 session in Acme?");
  await act(async () => { byText(dialog()!, "Terminate 1 session").click(); });
  const again = sent("terminal-kill-exact")[1]!;
  await fromApp({ type: "terminal-killed", id: again.id, sessions: [],
    errors: [{ session: "hm-acme-dan", code: "tmux-failed", message: "server exited" }] });
  await flush();
  assert.equal(view.host.querySelector("[role=alert]")?.textContent, "Could not terminate hm-acme-dan: server exited");
});

test("a session just started on a host is not terminated until its host's list gives its creation time", async () => {
  installBridge();
  const view = await mount(() => <SessionsSheet agents={[]} projects={[project]} project="acme" onClose={() => {}} />);
  await fromApp(connected);
  const host = "20000000-0000-4000-8000-000000000001";
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas"), session("hm-acme-bea", { host, provisional: true })] });
  assert.equal(byText(view.host, "Terminate all").disabled, true, "not while one of them has only an estimate");
  assert.match(byText(view.host, "Terminate all").title, /just started on its host/);
  await act(async () => { byLabel(view.host, "More actions for hm-acme-bea").click(); });
  assert.equal(byText(view.host.querySelector("[role=menu]")!, "Terminate").disabled, true);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas"), session("hm-acme-bea", { host })] });
  assert.equal(byText(view.host, "Terminate all").disabled, false);
});

test("a Terminate all of more sessions than one batch takes goes in batches past the app's throttle", async () => {
  installBridge();
  const h = createTerminalHub(window as never, { request: 40, attach: 40, linger: 0, batchGap: 5 });
  unmounts.push(() => h.dispose());
  await fromApp(connected);
  const names = Array.from({ length: 26 }, (_, i) => `hm-acme-a${i}`);
  const target = (name: string) => ({ name, host: null, createdAt: 1_700_000_000_000 });
  const done = h.killAll([...names.map(target), target(names[0]!)]);
  const [first] = sent("terminal-kill-exact");
  assert.deepEqual(killSessions(first!), names.slice(0, 24), "at most 24 at once, repeats dropped");
  await fromApp({ type: "terminal-killed", id: first!.id, sessions: names.slice(0, 24), errors: [] });
  await flush();
  const second = sent("terminal-kill-exact")[1]!;
  assert.deepEqual(killSessions(second), names.slice(24));
  await fromApp({ type: "terminal-killed", id: second.id, sessions: names.slice(24), errors: [] });
  assert.deepEqual((await done).sessions, names);

  const before = posted.length;
  await assert.rejects(h.killAll([target("hm-acme-a0"), target("../etc")]), /Not a Hivemind session/);
  await assert.rejects(h.killAll([]), /Not a Hivemind session/);
  assert.equal(posted.length, before, "nothing the app would refuse is sent");
  // An answer by name alone (an older app's) settles no exact kill: nothing is known of it.
  const single = h.kill(target("hm-acme-a0"));
  const [kill] = sent("terminal-kill-exact").slice(-1);
  await fromApp({ type: "terminal-killed", id: kill!.id, session: "hm-acme-a0" });
  await assert.rejects(single, /did not answer/);
});

test("with no sessions in the project the sheet says so and offers Launch agent", async () => {
  installBridge();
  let launched = 0;
  const view = await mount(() => <SessionsSheet agents={[]} projects={[project, beta]} project="acme" onClose={() => {}}
    onLaunch={() => { launched++; }} />);
  await fromApp(connected);
  assert.equal(view.host.querySelector(".term-empty-state"), null, "not before the list is known");
  await fromApp({ type: "sessions", items: [session("hm-beta-eve", { project: "beta" })] });
  const empty = view.host.querySelector(".term-empty-state")!;
  assert.equal(empty.querySelector("strong")?.textContent, "No terminals in Acme yet");
  assert.equal(empty.querySelector("span")?.textContent, "Launch an agent and its tmux session appears here.");
  assert.equal(byText(view.host, "Terminate all").disabled, true);
  assert.match(view.host.querySelector(".sheet-head p")?.textContent ?? "", /^Acme · 0 sessions ·/);
  assert.match(view.host.querySelector(".term-foot")?.textContent ?? "", /Other projects have 1: Beta \(1\)/);
  await act(async () => { byText(empty, "Launch agent").click(); });
  await act(async () => { byText(view.host.querySelector(".term-head-actions")!, "Launch agent").click(); });
  assert.equal(launched, 2);
});

test("rows say Running, Waiting to join, Ended, and Reconnecting while the broker is away", async () => {
  installBridge();
  const atlas = agent("a1", "Atlas", { terminalSession: "hm-acme-atlas" });
  const view = await mount(() => <SessionsSheet agents={[atlas]} projects={[project]} project="acme" onClose={() => {}} />);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas", { attached: 1 }), session("hm-acme-new-1", { agent: "Kerf" }),
    session("hm-acme-plum", { alive: false })] });
  const states = () => rowsOf(view.host).map(row => [row.getAttribute("data-status"), row.querySelector(".tone-chip")?.textContent,
    row.querySelector(".tone-chip")?.className]);
  assert.deepEqual(states(), [
    ["running", "Running", "tone-chip ok"], ["waiting", "Waiting to join", "tone-chip accent"], ["ended", "Ended", "tone-chip muted"]]);
  assert.match(rowsOf(view.host)[1]!.textContent ?? "", /Kerf/, "the launch's agent name until one joins");
  assert.equal(byLabel(view.host, "Open hm-acme-plum").disabled, true, "an ended session has nothing to show");
  assert.equal(byLabel(view.host, "Open hm-acme-plum in Terminal").disabled, true);
  assert.match(rowsOf(view.host)[2]!.querySelector(".term-meta")?.textContent ?? "", /· ended$/);

  // Hivemind Server restarted: the list stays, every row Reconnecting, nothing that needs the broker offered.
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "connecting" });
  assert.deepEqual(states().map(state => state[1]), ["Reconnecting", "Reconnecting", "Reconnecting"]);
  assert.match(rowsOf(view.host)[0]!.querySelector(".term-meta")?.textContent ?? "", /the agent keeps running/);
  assert.equal(byText(view.host, "Terminate all").disabled, true);
  assert.equal(byLabel(view.host, "Open hm-acme-atlas").disabled, false, "the terminal reconnects by itself");
  assert.equal(byLabel(view.host, "Open hm-acme-atlas in Terminal").disabled, true);
  assert.match(view.host.querySelector(".term-notice")?.textContent ?? "", /Connecting to Hivemind Server/);
  await fromApp(connected);
  assert.equal(states()[0]![1], "Reconnecting", "until the list is back");
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  assert.deepEqual(states(), [["running", "Running", "tone-chip ok"]]);

  // An unverified server has no terminals: no list at all.
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "unverified" });
  assert.equal(rowsOf(view.host).length, 0);
});

test("the row menu copies the attach command and works from the keyboard", async () => {
  installBridge();
  const copies: string[] = [];
  const nav = globalThis.navigator as unknown as { clipboard?: unknown };
  const original = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true,
    value: { writeText: async (text: string) => { copies.push(text); } } });
  unmounts.push(() => {
    if (original) Object.defineProperty(globalThis.navigator, "clipboard", original); else delete nav.clipboard;
  });
  let closed = 0;
  const view = await mount(() => <SessionsSheet agents={[]} projects={[project]} project="acme" onClose={() => { closed++; }} />);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  const trigger = byLabel(view.host, "More actions for hm-acme-atlas");
  assert.equal(trigger.getAttribute("aria-haspopup"), "menu");
  await act(async () => { trigger.click(); });
  const items = () => Array.from(view.host.querySelectorAll("[role=menuitem]")) as unknown as HTMLButtonElement[];
  assert.deepEqual(items().map(item => item.textContent?.trim()), ["Copy attach command", "Terminate"]);
  assert.equal(document.activeElement, items()[0], "the first item takes the focus");
  const key = (target: Element, name: string) => act(async () => {
    target.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }) as unknown as Event);
  });
  await key(items()[0]!, "ArrowDown");
  assert.equal(document.activeElement, items()[1]);
  await key(items()[1]!, "ArrowDown");
  assert.equal(document.activeElement, items()[0], "wraps");
  await key(items()[0]!, "Escape");
  assert.equal(view.host.querySelector("[role=menu]"), null);
  assert.equal(document.activeElement, trigger, "back on the trigger");
  assert.equal(closed, 0, "Escape closes the menu, not the sheet");

  await act(async () => { trigger.click(); });
  await act(async () => { items()[0]!.click(); });
  await flush();
  assert.deepEqual(copies, ["tmux -L hivemind attach -t hm-acme-atlas"]);
  assert.equal(view.host.querySelector(".term-copied")?.textContent, "Copied tmux -L hivemind attach -t hm-acme-atlas");
});

test("a session on a remote host shows its host and opens here, in Terminal.app and by copy as this Mac's do", async () => {
  installBridge();
  const buildMac = "20000000-0000-4000-8000-000000000001";
  const originalHosts = api.hosts;
  let asked = 0;
  api.hosts = async () => { asked++; return { hosts: [{ id: buildMac, label: "Build Mac", online: true }] }; };
  const copies: string[] = [];
  const nav = globalThis.navigator as unknown as { clipboard?: unknown };
  const original = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true,
    value: { writeText: async (text: string) => { copies.push(text); } } });
  unmounts.push(() => {
    api.hosts = originalHosts;
    if (original) Object.defineProperty(globalThis.navigator, "clipboard", original); else delete nav.clipboard;
  });
  const fake = fakeScreen();
  const view = await mount(() => <SessionsSheet agents={[]} projects={[project]} project="acme" onClose={() => {}} loadScreen={fake.load} />);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-new-1")] });
  await flush();
  assert.equal(asked, 0, "no session on a host: no catalog asked for, as before hosts");
  assert.doesNotMatch(rowsOf(view.host)[0]!.textContent ?? "", / on /);

  await fromApp({ type: "sessions", items: [session("hm-acme-atlas", { host: buildMac }), session("hm-acme-new-1")] });
  await flush();
  assert.equal(asked, 1);
  const [remote, local] = rowsOf(view.host);
  assert.match(remote!.textContent ?? "", /on Build Mac · started 2m ago/);
  assert.doesNotMatch(local!.textContent ?? "", /Build Mac/);
  const button = (label: string) => byLabel(view.host, label);
  assert.equal(button("Open hm-acme-atlas").disabled, false);
  assert.equal(button("Open hm-acme-atlas in Terminal").disabled, false);
  assert.equal(button("Open hm-acme-atlas in Terminal").title, "Open in Terminal.app, over SSH to Build Mac");
  await act(async () => { button("Open hm-acme-atlas in Terminal").click(); });
  assert.deepEqual(sent("terminal-open"), [{ type: "terminal-open", session: "hm-acme-atlas" }], "the app asks Hivemind Server for the line");

  await act(async () => { button("More actions for hm-acme-atlas").click(); });
  await act(async () => { byText(view.host.querySelector("[role=menu]")!, "Copy attach command").click(); });
  await flush();
  assert.deepEqual(copies, ["tmux -L hivemind attach -t hm-acme-atlas"]);
  assert.equal(view.host.querySelector(".term-copied")?.textContent, "Copied tmux -L hivemind attach -t hm-acme-atlas: run it on Build Mac");

  await act(async () => { button("Open hm-acme-atlas").click(); });
  await flush();
  assert.equal(sent("terminal-attach")[0]?.session, "hm-acme-atlas", "attached as this Mac's: the broker runs ssh");
  assert.equal(view.host.querySelector(".sheet-head p")?.textContent, "hm-acme-atlas on Build Mac");
});

test("the roster marks agents running in a live session, inside the app only", async () => {
  const agents = [agent("a1", "Atlas", { terminalSession: "hm-acme-atlas" }), agent("a2", "Bea", { role: "worker", seniority: "mid" }),
    agent("a3", "Cleo", { terminalSession: "hm-acme-cleo" })];
  const render = () => <AgentList agents={agents} projectName="Acme" queued={{}} onOpen={() => {}}
    onAskRemove={() => {}} />;
  const browser = await mount(render);
  assert.equal(browser.host.querySelectorAll(".person-term").length, 0);
  assert.deepEqual(posted, []);
  browser.unmount();

  installBridge();
  const view = await mount(render);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  const marked = Array.from(view.host.querySelectorAll(".person")).filter(row => row.querySelector(".person-term"))
    .map(row => row.querySelector(".pn")?.textContent);
  assert.deepEqual(marked, ["Atlas"], "Cleo's session is not running");
  assert.equal(view.host.querySelector(".person-term")?.getAttribute("title"), "Running in tmux session hm-acme-atlas");
});

test("a DM with an agent whose session runs has a Terminal tab, inside the app only", async () => {
  const original = api.channelTasks;
  api.channelTasks = (async () => ({ items: [], hasMore: false, open: 0 })) as unknown as typeof api.channelTasks;
  unmounts.push(() => { api.channelTasks = original; });
  const human = agent("human", "Human", { role: "human" });
  const atlas = agent("a1", "Atlas", { terminalSession: "hm-acme-atlas" });
  const dm: Channel = { id: "dm1", name: "Atlas", type: "dm", topic: null, createdBy: "human", createdAt: 0, memberIds: ["human", "a1"],
    projectId: "p1", project: "acme" };
  const ref = <T,>(current: T) => ({ current });
  let unreadTarget: UnreadTarget | null = null;
  const render = () => <ChannelDesk channelId="dm1" activeChannel={dm} agents={[human, atlas]} projectAgents={[human, atlas]}
    channel={{ pane: null, setPane() {}, channelStream: ref(null), channelJournal: ref(new Map()), loadChannel: async () => {} } as never}
    threadPaneId={null} stickBottom={ref(true)} threadOpenAnchor={ref(null)} go={() => {}} channelTick={0}
    onInvite={() => {}} unreadTarget={unreadTarget}
    compose={{ sendChannel: async () => true } as never} onMarkUnread={async () => {}} setErr={() => {}} onBack={() => {}} />;
  const tabs = (host: HTMLElement) => Array.from(host.querySelectorAll("[role=tab]")).map(tab => tab.textContent);

  const browser = await mount(render);
  assert.deepEqual(tabs(browser.host as unknown as HTMLElement), [], "a channel shows its messages, with no tabs");
  browser.unmount();

  installBridge();
  const view = await mount(render);
  const host = view.host as unknown as HTMLElement;
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [] });
  assert.deepEqual(tabs(host), [], "no running session, no tab");
  assert.equal(host.querySelector("#channel-panel-messages")?.getAttribute("role"), null, "no tabs, no tab panel");
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  assert.deepEqual(tabs(host), ["Messages", "Terminal"]);
  assert.equal(host.querySelector("#channel-panel-messages")?.getAttribute("role"), "tabpanel");
  const terminalTab = Array.from(host.querySelectorAll("[role=tab]")).find(tab => tab.textContent === "Terminal") as unknown as HTMLButtonElement;
  await act(async () => { terminalTab.click(); });
  assert.equal(terminalTab.getAttribute("aria-selected"), "true");
  assert.ok(host.querySelector("#channel-panel-terminal .term"), "the terminal replaces the messages");
  assert.equal((host.querySelector("#channel-panel-messages") as unknown as HTMLElement).hidden, true, "which stay mounted");

  // A broker reconnecting (sessions not known for a moment) keeps the tab and its terminal.
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "connecting" });
  assert.deepEqual(tabs(host), ["Messages", "Terminal"], "the list is only unknown");
  assert.ok(host.querySelector("#channel-panel-terminal .term"));
  await fromApp(connected);

  // Repeated jumps to this DM's last unread message, a root and then a reply, each reveal Messages from the Terminal
  // tab and keep the composer's draft; Terminal stays selectable after each.
  const draft = host.querySelector("#channel-panel-messages textarea") as unknown as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(draft, "Keep my draft");
    draft.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  });
  const pickTerminal = () => act(async () => {
    (Array.from(host.querySelectorAll("[role=tab]")).find(tab => tab.textContent === "Terminal") as unknown as HTMLButtonElement).click();
  });
  for (const threadId of [null, "root", null, "root"]) {
    await pickTerminal();
    assert.ok(host.querySelector("#channel-panel-terminal"));
    assert.equal((host.querySelector("#channel-panel-messages") as unknown as HTMLElement).hidden, true);
    unreadTarget = { channelId: "dm1", threadId, seq: 5 };
    await view.rerender();
    assert.equal((host.querySelector("#channel-panel-messages") as unknown as HTMLElement).hidden, false, `jump to ${threadId ?? "a root"}`);
    assert.equal(host.querySelector("#channel-panel-terminal"), null);
    assert.equal((host.querySelector("#channel-panel-messages textarea") as unknown as HTMLTextAreaElement).value, "Keep my draft");
  }
  await pickTerminal();
  assert.equal(Array.from(host.querySelectorAll("[role=tab]")).find(tab => tab.textContent === "Terminal")?.getAttribute("aria-selected"), "true");

  await fromApp({ type: "sessions", items: [] });
  assert.deepEqual(tabs(host), [], "the session ended");
  assert.equal(host.querySelector("#channel-panel-terminal"), null);
});

// ---- Broker loss, the sessions sheet's initial session, touch keys -----------------------------------------------

test("a dropped broker ends the page's requests with its hint; an attach on its way is lost, to try again", async () => {
  const h = hub();
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas")] });
  const killed = h.kill(exact(session("hm-acme-atlas"))).then(() => "killed", (error: Error) => error.message);
  const attached = new Promise<string>(resolve => {
    h.attach("hm-acme-atlas", 80, 24, { output() {}, exit() {}, lost: () => resolve("lost"), error: error => resolve(error.message) });
  });
  await fromApp({ ...connected, broker: "unavailable" });
  assert.equal(await killed, BROKER_UNAVAILABLE_HINT);
  assert.equal(await attached, "lost");
});

test("the sessions sheet can open straight on one session, and goes back to that session's project", async () => {
  installBridge();
  const fake = fakeScreen();
  const atlas = agent("a1", "Atlas", { terminalSession: "hm-acme-atlas" });
  const view = await mount(() => <SessionsSheet agents={[atlas]} projects={[project, beta]} onClose={() => {}} loadScreen={fake.load}
    initialSession="hm-acme-atlas" />);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas"), session("hm-acme-new-1"), session("hm-beta-eve", { project: "beta" })] });
  await flush();
  assert.equal(sent("terminal-attach")[0]?.session, "hm-acme-atlas", "the initial session's terminal is shown");
  assert.match(view.host.querySelector(".sheet-head h2")?.textContent ?? "", /Atlas/);

  const back = view.host.querySelector('[aria-label="All sessions"]') as unknown as HTMLButtonElement;
  await act(async () => { back.click(); });
  assert.equal(rowsOf(view.host).length, 2, "without a project given, the initial session's project");
  assert.match(view.host.querySelector(".sheet-head p")?.textContent ?? "", /^Acme · 2 sessions/);
  assert.equal(rowsOf(view.host)[0]!.getAttribute("aria-current"), "true");
  assert.ok(view.host.querySelector('[aria-label="Open hm-acme-atlas in Terminal"]'), "Terminal.app in Hivemind.app");
});

test("a sheet opened on an exact session attaches to it only, also after a lost stream, never to one made since under its name", async () => {
  installBridge();
  const fake = fakeScreen();
  const created = 1_700_000_000_000;
  const atlas = agent("a1", "Atlas", { terminalSession: "hm-acme-atlas" });
  const view = await mount(() => <SessionsSheet agents={[atlas]} projects={[project]} onClose={() => {}} loadScreen={fake.load}
    initialSession={{ name: "hm-acme-atlas", host: null, createdAt: created }} />);
  const phase = () => view.host.querySelector(".term")?.getAttribute("data-phase");
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas", { createdAt: created })] });
  await flush();
  const [first] = sent("terminal-attach");
  assert.deepEqual({ ...first, id: undefined }, { type: "terminal-attach", id: undefined, session: "hm-acme-atlas", cols: 100, rows: 30,
    expect: { host: null, createdAt: created } }, "the broker checks it is still that session");
  // The session was made again under its name after the page's last list: the broker refuses, and nothing is shown.
  await fromApp({ type: "terminal-error", id: first!.id, code: "no-such-session",
    message: "hm-acme-atlas is no longer the session you opened; nothing was attached", stream: null });
  assert.equal(phase(), "error");
  assert.match(view.host.querySelector("[role=alert]")?.textContent ?? "", /no longer the session you opened/);
  assert.equal(sent("terminal-attach").length, 1, "never attached again by name");

  // Reconnect on request: the same exact session, attached; then the broker connection drops.
  await act(async () => { (view.host.querySelector(".term-note button") as unknown as HTMLButtonElement).click(); });
  await flush();
  const second = sent("terminal-attach")[1]!;
  assert.deepEqual(second.expect, { host: null, createdAt: created });
  await fromApp({ type: "terminal-attached", id: second.id, stream: 3, session: "hm-acme-atlas" });
  assert.equal(phase(), "live");
  await fromApp({ type: "terminal-status", tmux: "unknown", broker: "connecting" });
  assert.equal(phase(), "reconnecting");
  // Back, with another session under its name: not that one, so the view goes rather than attach to it.
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas", { createdAt: created + 5_000 })] });
  await settle();
  assert.equal(sent("terminal-attach").length, 2, "nothing attached to the replacement");
  assert.equal(view.host.querySelector(".term"), null);
  assert.match(view.host.textContent ?? "", /hm-acme-atlas is another session now: the one opened here ended\./);
  // Its own session listed again (a list that had missed it): shown again, exactly that one.
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas", { createdAt: created })] });
  await settle();
  assert.deepEqual(sent("terminal-attach").map(message => message.expect), [1, 2, 3].map(() => ({ host: null, createdAt: created })));

  // From the list, a row shows the session its name holds now, by name.
  await act(async () => { (view.host.querySelector('[aria-label="All sessions"]') as unknown as HTMLButtonElement).click(); });
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas", { createdAt: created + 5_000 })] });
  await act(async () => { (view.host.querySelector('[aria-label="Open hm-acme-atlas"]') as unknown as HTMLButtonElement).click(); });
  await flush();
  assert.equal(sent("terminal-attach").length, 4);
  assert.equal(sent("terminal-attach").at(-1)!.expect, undefined);
});

test("Open terminal of a card hands the sheet the exact session it names, which its terminal attaches to and no other", async () => {
  installBridge();
  const fake = fakeScreen();
  const created = 1_700_000_000_000;
  const expected = { name: "hm-acme-new-1", host: null, createdAt: created };
  function Card() {
    const terminals = terminal.useTerminalState();
    const [open, show] = useTerminalFor({ terminals, expected, listedExact: terminals.sessions?.some(item => item.createdAt === created) ?? false });
    return <>
      <button type="button" onClick={() => show(expected.name)}>Open terminal</button>
      {open && <SessionsSheet agents={[]} projects={[project]} project="acme" initialSession={open} loadScreen={fake.load} onClose={() => show(null)} />}
    </>;
  }
  const view = await mount(() => <Card />);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-new-1", { createdAt: created })] });
  await act(async () => { (Array.from(view.host.querySelectorAll("button")).find(item => item.textContent === "Open terminal") as unknown as HTMLButtonElement).click(); });
  await flush();
  assert.deepEqual(sent("terminal-attach").map(message => [message.session, message.expect]), [["hm-acme-new-1", { host: null, createdAt: created }]]);
});

test("the panel of an exact session says when another one holds its name", async () => {
  installBridge();
  const created = 1_700_000_000_000;
  const view = await mount(() => <TerminalPanel session="hm-acme-atlas" expect={{ host: null, createdAt: created }} loadScreen={fakeScreen().load} />);
  await fromApp(connected);
  await fromApp({ type: "sessions", items: [session("hm-acme-atlas", { createdAt: created + 1_000 })] });
  await flush();
  assert.equal(sent("terminal-attach").length, 0, "nothing attached to the session made since");
  assert.match(view.host.textContent ?? "", /hm-acme-atlas is another session now: the one opened here ended\./);
});

test("a touch key tap keeps the focus in the terminal", async () => {
  installBridge();
  const h = terminal.terminalHub()!;
  await fromApp(connected);
  const fake = fakeScreen();
  const view = await mount(() => <TerminalView session="hm-acme-atlas" hub={h} loadScreen={fake.load} autoFocus={false} />);
  await flush();
  const esc = Array.from(view.host.querySelectorAll(".term-keys button")).find(b => b.textContent === "Esc")!;
  for (const type of ["pointerdown", "mousedown"]) {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    esc.dispatchEvent(event as unknown as Event);
    assert.equal(event.defaultPrevented, true, `${type} must not move focus off xterm`);
  }
});

// ---- Worker template secrets are gone ------------------------------------------------------------------------------

test("the page has no template secrets: an answer about them is not an event it knows", () => {
  assert.equal(parseTerminalEvent({ type: "template-secrets", id: "p1", template: "0f8fad5b-d9cb-469f-a165-70867728950e",
    names: ["GITHUB_TOKEN"] }), null);
});

test("a wake goes as one request with its own token and time, and an answer that never comes leaves it unknown", async () => {
  installBridge();
  const h = createTerminalHub(window as never, { request: 40, attach: 40, linger: 0, wake: 40 });
  unmounts.push(() => h.dispose());
  const line = "Hivemind: you have 1 queued message and no wait in flight.";
  const before = Date.now();
  const first = h.wake("hm-acme-atlas", { host: null, createdAt: 5 }, { project: "acme", agent: "Atlas" }, line);
  const second = h.wake("hm-acme-atlas", { host: null, createdAt: 5 }, { project: "acme", agent: "Atlas" }, line);
  const [one, two] = sent("terminal-wake");
  assert.deepEqual({ ...one!, id: "", token: "", issuedAt: 0 }, { type: "terminal-wake", id: "", session: "hm-acme-atlas",
    expect: { host: null, createdAt: 5 }, project: "acme", agent: "Atlas", text: line, token: "", issuedAt: 0 });
  assert.match(one!.token, /^[0-9a-f-]{36}$/);
  assert.notEqual(one!.token, two!.token, "each click is a request of its own");
  assert.ok(one!.issuedAt >= before && one!.issuedAt <= Date.now());
  await fromApp({ type: "terminal-woken", id: one!.id, session: "hm-acme-atlas", outcome: "not-sent" });
  assert.equal(await first, "not-sent");
  await assert.rejects(second, (error: Error & { code?: string }) => error.code === "no-answer", "no answer: unknown, said so");
  await assert.rejects(h.wake("hm-acme-atlas", { host: null, createdAt: 5 }, { project: "acme", agent: "Atlas" }, "two\nlines"),
    /one line of printable ASCII/);
  assert.equal(parseTerminalEvent({ type: "terminal-woken", id: "x", session: "hm-acme-atlas", outcome: "maybe" }), null);
});
