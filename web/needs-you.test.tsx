import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import type { NeedsYouProject, NeedsYouView } from "../src/shared/needs-you.ts";
import type { TaskSnapshot } from "../src/shared/tasks.ts";
import { createApp } from "../src/server/app.ts";
import { Hive } from "../src/server/hive.ts";
import { markInboxRead, updateRows } from "../src/server/test-fixtures.ts";
import { App } from "./App.tsx";
import { appLinks, TERMINAL_EVENT, type NativeMessage } from "./native-bridge.ts";
import { needsYouGroups, runningLine } from "./NeedsYou.tsx";
import { resetTerminalHub } from "./use-terminal.ts";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, location: window.location,
  localStorage: window.localStorage, HTMLElement: window.HTMLElement, CustomEvent: window.CustomEvent,
  HTMLSelectElement: window.HTMLSelectElement, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
const { createRoot } = await import("react-dom/client");
after(() => window.happyDOM.close());

const HOUR = 60 * 60_000;
const HOST = "4f1c2b8e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";

const group = (slug: string, patch: Partial<NeedsYouProject> = {}): NeedsYouProject => ({
  project: { id: slug, slug, name: slug.toUpperCase() }, items: [], moreQuestions: 0,
  running: { tasks: 0, paused: 0, brains: 0, workers: 0, checkpoint: null }, ...patch });

test("projects with something to show come first, the sidebar's project before the rest; quiet ones are only named", () => {
  const view = { projects: [group("quiet"), group("busy", { running: { tasks: 2, paused: 1, brains: 1, workers: 0, checkpoint: null } }),
    group("waiting", { moreQuestions: 3 }), group("current", { running: { tasks: 1, paused: 0, brains: 0, workers: 1, checkpoint: null } })] } as NeedsYouView;
  const { shown, quiet } = needsYouGroups(view, "current");
  assert.deepEqual(shown.map(entry => entry.project.slug), ["current", "waiting", "busy"]);
  assert.deepEqual(quiet.map(entry => entry.project.slug), ["quiet"]);
  assert.equal(runningLine(shown[2]!), "2 active tasks · 1 paused · 0 workers and 1 brain online");
  assert.equal(runningLine(shown[0]!), "1 active task · 1 worker and 0 brains online");
});

class SocketFixture {
  static instances: SocketFixture[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) { SocketFixture.instances.push(this); }
  close() { this.onclose?.(); }
  emit(type: string, payload: unknown) { this.onmessage?.({ data: JSON.stringify({ type, payload }) }); }
}

/** The whole Human UI on a real hive inside Hivemind.app, with the server's live events forwarded when the test says. */
async function mount(t: TestContext, hive: Hive, hash: string, dir: string) {
  window.localStorage.clear(); SocketFixture.instances = [];
  window.happyDOM.setURL(`http://localhost/${hash}`);
  const app = createApp(hive);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    return app.request(url, init);
  });
  const nativeSocket = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: SocketFixture });
  const posted: NativeMessage[] = [];
  const page = window as typeof window & { webkit?: unknown };
  page.webkit = { messageHandlers: { hivemind: { postMessage: (message: NativeMessage) => { posted.push(structuredClone(message)); } } } };
  const opened: string[] = [];
  const open = appLinks.open;
  appLinks.open = url => { opened.push(url); };
  resetTerminalHub();
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const pending: Array<[string, unknown]> = [];
  const forward = (["message", "question", "needs-you"] as const).map(type => [type, (payload: unknown) => { pending.push([type, payload]); }] as const);
  for (const [type, listener] of forward) hive.bus.on(type, listener);
  t.after(async () => {
    for (const [type, listener] of forward) hive.bus.off(type, listener);
    try { await act(async () => root.unmount()); }
    finally {
      host.remove(); delete page.webkit; resetTerminalHub(); appLinks.open = open; hive.db.close();
      rmSync(dir, { recursive: true, force: true }); Object.assign(globalThis, { WebSocket: nativeSocket });
    }
  });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const until = async (ready: () => boolean, what: string) => {
    for (let i = 0; i < 100 && !ready(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(ready(), what);
  };
  const deliver = async () => {
    await act(async () => { for (const [type, payload] of pending.splice(0)) SocketFixture.instances[0]!.emit(type, payload); });
    await settle();
  };
  const fromApp = async (detail: object) => { await act(async () => window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail }))); };
  const button = (label: string, scope: ParentNode = host) =>
    Array.from(scope.querySelectorAll("button")).find(item => item.textContent?.trim() === label) as unknown as HTMLButtonElement | undefined;
  const click = async (label: string, scope?: ParentNode) => {
    const found = button(label, scope);
    assert.ok(found, label);
    await act(async () => found.click());
    await settle();
  };
  await act(async () => root.render(createElement(App)));
  await settle();
  return { host, posted, opened, requests, settle, until, deliver, fromApp, button, click };
}

function seed() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "needs-you-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 }), human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" }).agent;
  const worker = hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  const idle = hive.identity.join({ role: "worker", seniority: "mid", terminalSession: "hm-acme-idle" }).agent;
  const task = hive.tasks.assign(brain, { requestId: randomUUID(), worker: worker.name, contract: { objective: "Ship the settings page",
    scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] } }).task as TaskSnapshot;
  const event = (action: unknown) => hive.tasks.event(worker, task.id, { requestId: randomUUID(),
    expectedRevision: hive.tasks.get(human, task.id).revision, action });
  event({ type: "accept" });
  event({ type: "block", needed: "Which settings backend should I use?" });
  const asked = hive.questions.ask(brain, { questions: [{ question: "Ship the release today?", header: "Release",
    options: [{ label: "Ship", description: "Tag and publish now" }, { label: "Hold", description: "Wait for the fix" }] }] });
  updateRows(hive, "agents", { last_seen_at: Date.now() - 8 * HOUR, online: 0 }, { id: idle.id });
  hive.terminalSessions.replace({ sessions: [{ name: "hm-acme-idle", project: "acme", agent: idle.name }] });
  hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: false,
    problem: { kind: "unreachable", message: "ssh: connect to host port 22: Operation timed out", since: Date.now() - 10 * 60_000 } }] });
  markInboxRead(hive);
  return { dir, hive, human, brain, worker, idle, task, asked };
}

test("mounted app: Needs you shows the count in the sidebar and every item with its action, and follows live changes", async t => {
  const f = seed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const desk = () => ui.host.querySelector("main.desk")!;
  await ui.until(() => Boolean(desk().querySelector(".needs-you-card")), "the view loads");
  const entry = Array.from(ui.host.querySelectorAll("aside.rail button.nav")).find(item => item.textContent?.includes("Needs you"))!;
  assert.equal(entry.getAttribute("aria-current"), "page");
  assert.equal(entry.querySelector("em")?.textContent, "4");
  assert.match(desk().querySelector("h1 + p")!.textContent!, /4 items wait for you/);

  const card = (label: string) => desk().querySelector(`article[aria-label^="${label}"]`)!;
  assert.match(card("Blocked task").textContent!, new RegExp(`${f.worker.name} needs: Which settings backend should I use\\?`));
  assert.match(card("Host Build Mac").textContent!, /Build Mac cannot be reached.*Operation timed out/);
  assert.match(card("Disconnected").textContent!, /Session hm-acme-idle/);
  assert.ok(card("Question").querySelector("section.question-card"), "the question set is answerable on its card");
  assert.match(desk().querySelector(".needs-you-group-head p")!.textContent!, /1 active task · 1 worker and 1 brain online/);

  // Retry asks Hivemind Server to reconnect its hosts, through the app.
  await ui.click("Retry", card("Host Build Mac"));
  assert.deepEqual(ui.opened, ["hivemind-server://reconnect-hosts"]);

  // Answered inline, the set leaves; the live count follows.
  const option = Array.from(card("Question").querySelectorAll("label")).find(item => item.querySelector("strong")?.textContent === "Hold")!
    .querySelector("input") as unknown as HTMLInputElement;
  await act(async () => option.click());
  await act(async () => card("Question").querySelector("form")!.dispatchEvent(
    new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event));
  await ui.settle();
  assert.equal(f.hive.messageQueries.getMessageById(f.asked.id).questionSet?.status, "answered");
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => !desk().querySelector('article[aria-label^="Question"]'), "the answered set leaves the view");
  assert.equal(entry.querySelector("em")?.textContent, "3");

  // Open thread goes to the blocked task's thread.
  await ui.click("Open thread", card("Blocked task"));
  assert.equal(location.hash, `#/c/${encodeURIComponent(f.task.channelId)}/t/${encodeURIComponent(f.task.id)}`);
});

test("mounted app: a disconnected agent's session is stopped through the broker, and Resume stops it before Launch agent", async t => {
  const f = seed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const desk = () => ui.host.querySelector("main.desk")!;
  await ui.until(() => Boolean(desk().querySelector('article[aria-label^="Disconnected"]')), "the view loads");
  const card = () => desk().querySelector('article[aria-label^="Disconnected"]')!;
  assert.equal(ui.button("Stop…", card())!.disabled, true, "without the broker's list nothing vouches for the session");

  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  await ui.fromApp({ type: "sessions", items: [{ name: "hm-acme-idle", project: "acme", agent: f.idle.name, alive: true, attached: 0, createdAt: 0 }] });
  assert.equal(ui.button("Stop…", card())!.disabled, false);
  await ui.click("Stop…", card());
  assert.match(card().querySelector('[aria-label="Confirm session stop"]')!.textContent!, /Stop hm-acme-idle\?/);
  await ui.click("Keep running", card());
  assert.equal(ui.posted.filter(message => message.type === "terminal-kill").length, 0, "keeping it sends nothing");

  // Resume: confirmed, the stale session ends first, then Launch agent opens to resume the agent.
  await ui.click("Resume…", card());
  await ui.click("Stop and resume", card());
  const kill = ui.posted.find(message => message.type === "terminal-kill") as Extract<NativeMessage, { type: "terminal-kill" }> | undefined;
  assert.ok(kill && "session" in kill);
  assert.equal(kill.session, "hm-acme-idle");
  assert.equal(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]'), null, "Launch agent waits for the stop");
  await ui.fromApp({ type: "terminal-killed", id: kill.id, session: "hm-acme-idle" });
  await ui.until(() => Boolean(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]')), "Launch agent opens to resume");
  assert.ok(ui.requests.some(request => request.endsWith(`/api/ui/agents/${f.idle.id}/runtime-event`)), "the stop is in the lifecycle log");
});
