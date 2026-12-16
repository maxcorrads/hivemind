import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { ACTIVITY_STALL_MS } from "../src/shared/agent-activity.ts";
import { wakeUpLine, type NeedsYouProject, type NeedsYouView } from "../src/shared/needs-you.ts";
import type { TaskSnapshot } from "../src/shared/tasks.ts";
import type { Message } from "../src/shared/types.ts";
import { createApp } from "../src/server/app.ts";
import { Hive } from "../src/server/hive.ts";
import { markInboxRead, updateRows } from "../src/server/test-fixtures.ts";
import { App } from "./App.tsx";
import { appLinks, TERMINAL_EVENT, type NativeMessage } from "./native-bridge.ts";
import { api } from "./api.ts";
import { NeedsYou, needsYouGroups, needsYouHeadline, oldestFirst, presentKinds, queuedMail, runningBrief, runningLine, waitedFor,
  WAKE_PAUSE_MS, withLoaded } from "./NeedsYou.tsx";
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
  project: { id: slug, slug, name: slug.toUpperCase() }, items: [], moreQuestions: 0, moreAuthorizations: 0,
  running: { tasks: 0, paused: 0, brains: 0, workers: 0, checkpoint: null }, ...patch });

test("projects with something waiting get a group, the sidebar's first; those with only running work are named; quiet ones are left out", () => {
  const view = { projects: [group("quiet"), group("busy", { running: { tasks: 2, paused: 1, brains: 1, workers: 0, checkpoint: null } }),
    group("waiting", { moreQuestions: 3 }), group("current", { running: { tasks: 1, paused: 0, brains: 0, workers: 1, checkpoint: null } }),
    group("later", { moreQuestions: 1 })] } as NeedsYouView;
  const { shown, runningOnly } = needsYouGroups(view, "current");
  assert.deepEqual(shown.map(entry => entry.project.slug), ["waiting", "later"]);
  assert.deepEqual(runningOnly.map(entry => entry.project.slug), ["current", "busy"]);
  assert.equal(runningLine(runningOnly[1]!), "2 active tasks · 1 paused · 0 workers and 1 brain online");
  assert.equal(runningLine(runningOnly[0]!), "1 active task · 1 worker and 0 brains online");
  assert.equal(runningBrief(runningOnly[1]!), "2 active tasks, 1 paused, 1 agent online");
  assert.deepEqual(needsYouGroups(view, "later").shown.map(entry => entry.project.slug), ["later", "waiting"]);
});

test("question sets loaded on demand take their place by age, and the unloaded ones are offered by kind", () => {
  const now = 10 * HOUR;
  const blocked = (id: string, since: number) => ({ kind: "blocked", id, since }) as NeedsYouProject["items"][number];
  const set = (id: string, at: number, authorization = false) => ({ id, seq: at, createdAt: at, authorName: "Forge",
    questionSet: authorization ? { authorization: { action: "merge_pull_request", request: "Merge #12" } } : {} }) as unknown as Message;
  // Alpha lists 1 set inline and has 2 more, one of them its only authorization request; Beta's blocked task is in between.
  const view = { count: 4, hosts: [], projects: [
    group("alpha", { items: [{ kind: "question", id: "question:q1", since: now - 60 * 60_000, message: set("q1", now - 60 * 60_000) }],
      moreQuestions: 2, moreAuthorizations: 1 }),
    group("beta", { items: [blocked("b1", now - 30 * 60_000)] })] } as unknown as NeedsYouView;
  const before = withLoaded(view, {});
  assert.deepEqual(before[0]!.left, { authorization: 1, question: 1 });
  assert.ok(presentKinds(view, before).has("authorization"), "the Authorizations chip is there before the set is loaded");
  // Loaded, the older authorization request sorts above Beta's newer blocked task, in its project and in the one list.
  const after = withLoaded(view, { alpha: { messages: [set("q2", now - 45 * 60_000, true), set("q3", now - 5 * 60_000)], hasMore: false } });
  assert.deepEqual(after[0]!.items.map(item => item.id), ["question:q1", "question:q2", "question:q3"]);
  assert.deepEqual(after[0]!.left, { authorization: 0, question: 0 });
  assert.deepEqual(oldestFirst({ projects: after }).map(({ item }) => item.id), ["question:q1", "question:q2", "b1", "question:q3"]);
  assert.ok(presentKinds(view, after).has("authorization"));
});

test("picking another project shows everything again, and a kind that left the view takes its chip for good", async t => {
  const now = Date.now();
  const blocked = (id: string) => ({ kind: "blocked", id, since: now - HOUR, task: { id, channelId: "c", objective: `Task ${id}`, revision: 1 },
    worker: { id: "w", name: "Forge" }, brain: { id: "b", name: "Atlas" }, needed: "A decision" }) as NeedsYouProject["items"][number];
  const host = (id: string) => ({ kind: "host", id: `host:${id}`, since: now - HOUR, host: { id, label: "Build Mac" },
    problem: { kind: "unreachable", message: "The SSH connection timed out." } }) as NeedsYouView["hosts"][number];
  let view = { count: 2, revision: "r.1", hosts: [host("h1")], projects: [group("alpha", { items: [blocked("a1")] }), group("beta")],
    settings: { disconnectedAfterMs: 6 * HOUR, stalledAfterMs: 10 * 60_000 }, sessionsKnown: true, at: now } as unknown as NeedsYouView;
  const original = api.needsYou;
  api.needsYou = async () => view;
  const root = createRoot(document.body.appendChild(document.createElement("div")) as unknown as Element);
  t.after(async () => { api.needsYou = original; await act(async () => root.unmount()); });
  const render = (current: string, revision: string) => act(async () => root.render(createElement(NeedsYou, { revision, current, agents: [],
    projects: [], onOpenThread() {}, onMessageBrain() {}, onResume() {}, onOpenAgent() {}, onOpenTasks() {} })));
  const chip = (label: string) => Array.from(document.querySelectorAll('[aria-label="Item type"] button'))
    .find(item => item.textContent === label) as unknown as HTMLButtonElement | undefined;
  const pressed = () => Array.from(document.querySelectorAll('[aria-label="Item type"] button[aria-pressed="true"]')).map(item => item.textContent);
  await render("alpha", "r.1");
  await act(async () => chip("Blocked")!.click());
  assert.deepEqual(pressed(), ["Blocked"]);
  await render("beta", "r.1");
  assert.deepEqual(pressed(), ["All"], "a project picked: everything again");
  await act(async () => chip("Hosts")!.click());
  // The host is fine again: its chip goes, and the filter with it, also when a host fails later.
  view = { ...view, count: 1, revision: "r.2", hosts: [] };
  await render("beta", "r.2");
  assert.deepEqual(pressed(), ["All"]);
  view = { ...view, count: 2, revision: "r.3", hosts: [host("h2")] };
  await render("beta", "r.3");
  assert.deepEqual(pressed(), ["All"], "not back to Hosts on its own");
});

test("a disconnected agent's queued mail is said as exactly as the server counted it", () => {
  assert.equal(queuedMail({ atLeast: 0, exact: true }, "Forge"), "no mail queued");
  assert.equal(queuedMail({ atLeast: 2, exact: true }, "Forge"), "2 messages queued for Forge");
  assert.equal(queuedMail({ atLeast: 3, exact: false }, "Forge"), "at least 3 messages queued for Forge");
  assert.equal(queuedMail({ atLeast: 0, exact: false }, "Forge"), "mail queued for Forge not counted");
});

test("the header counts what waits and says how long the oldest has waited; every item can be listed oldest first", () => {
  const now = 10 * HOUR;
  const blocked = (id: string, since: number) => ({ kind: "blocked", id, since }) as NeedsYouProject["items"][number];
  const view = { count: 4, projects: [group("alpha", { items: [blocked("a2", now - 52 * 60_000), blocked("a1", now - 3 * 60_000)] }),
    group("beta", { items: [blocked("b1", now - 20 * 60_000)], moreQuestions: 1 })], hosts: [] } as unknown as NeedsYouView;
  assert.equal(needsYouHeadline(view, now), "4 things need you · oldest 52 min");
  assert.deepEqual(oldestFirst(view).map(({ item, group: entry }) => `${entry.project.slug}:${item.id}`), ["alpha:a2", "beta:b1", "alpha:a1"]);
  assert.equal(needsYouHeadline({ ...view, count: 1, projects: [group("beta", { items: [blocked("b1", now - 30_000)] })] }, now),
    "1 thing needs you · waiting under a minute");
  assert.equal(needsYouHeadline({ ...view, count: 0, projects: [] }, now), "Nothing waits for you.");
  assert.equal(needsYouHeadline(null, now), "What waits for you, in every project.");
  assert.deepEqual([waitedFor(59_000), waitedFor(52 * 60_000), waitedFor(8 * HOUR + 1), waitedFor(73 * HOUR)],
    ["under a minute", "52 min", "8 h", "3 days"]);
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

/**
 * The whole Human UI on a real hive inside Hivemind.app, with the server's live events forwarded when the test says.
 * `hold` may delay a response that the server has already computed (an old snapshot still on its way).
 */
async function mount(t: TestContext, hive: Hive, hash: string, dir: string,
  hold: (url: string) => Promise<void> | null = () => null) {
  window.localStorage.clear(); SocketFixture.instances = [];
  window.happyDOM.setURL(`http://localhost/${hash}`);
  const app = createApp(hive);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    // Launch agent, opened by a Resume, looks up the agent's last conversation: never in this machine's own transcripts.
    if (url.startsWith("/api/ui/agents/conversations")) return Response.json({ conversations: {} });
    const response = await app.request(url, init);
    await hold(url);
    return response;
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
  const forward = (["message", "question", "needs-you", "agent"] as const).map(type => [type, (payload: unknown) => { pending.push([type, payload]); }] as const);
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
  hive.terminalSessions.replace({ sessions: [{ name: "hm-acme-idle", project: "acme", agent: idle.name, createdAt: 0 }] });
  hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: false,
    problem: { kind: "unreachable", message: "The SSH connection timed out.", since: Date.now() - 10 * 60_000 } }] });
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
  assert.equal(desk().querySelector("h1 + p")!.textContent, "4 things need you · oldest 8 h");
  assert.equal(Array.from(desk().querySelectorAll("button")).some(item => item.textContent === "Refresh"), false, "it updates live");

  const card = (label: string) => desk().querySelector(`[aria-label^="${label}"]`)!;
  assert.match(card("Blocked task").textContent!, new RegExp(`${f.worker.name} needs: Which settings backend should I use\\?`));
  assert.match(card("Host Build Mac").textContent!, /Build Mac cannot be reached.*The SSH connection timed out\./);
  assert.ok(card("Host Build Mac").closest('article[aria-label="Hosts"]'), "hosts share one card");
  assert.match(card("Disconnected").textContent!, /Session hm-acme-idle/);
  assert.ok(card("Question").querySelector("section.question-card"), "the question set is answerable on its card");
  assert.match(desk().querySelector(".needs-you-group-head p")!.textContent!, /1 active task · 1 worker and 1 brain online/);

  // Retry asks Hivemind Server, over the broker's connection, to retry this host only; the log only opens a file.
  assert.equal(ui.button("Retry", card("Host Build Mac"))!.disabled, true, "no broker, no retry");
  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  await ui.click("Retry", card("Host Build Mac"));
  const retry = ui.posted.find(message => message.type === "host-retry") as Extract<NativeMessage, { type: "host-retry" }> | undefined;
  assert.equal(retry?.host, HOST);
  await ui.fromApp({ type: "host-retried", id: retry!.id, host: HOST });
  assert.equal(ui.button("Retrying…", card("Host Build Mac"))!.disabled, true);
  await ui.click("Show Hosts Log", desk().querySelector('article[aria-label="Hosts"]')!);
  assert.deepEqual(ui.opened, ["hivemind-server://hosts-log"], "no URL changes what runs");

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
  assert.equal(ui.button("Stop session…", card())!.disabled, true, "without the broker's list nothing vouches for the session");

  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  await ui.fromApp({ type: "sessions", items: [{ name: "hm-acme-idle", project: "acme", agent: f.idle.name, alive: true, attached: 0, createdAt: 0 }] });
  assert.equal(ui.button("Stop session…", card())!.disabled, false);
  await ui.click("Stop session…", card());
  assert.match(card().querySelector('[aria-label="Confirm session stop"]')!.textContent!, /Stop hm-acme-idle\?/);
  await ui.click("Keep running", card());
  assert.equal(ui.posted.filter(message => message.type === "terminal-kill").length, 0, "keeping it sends nothing");

  // Resume: confirmed, the stale session ends first, then Launch agent opens to resume the agent.
  await ui.click("Resume…", card());
  await ui.click("Stop and resume", card());
  await ui.until(() => ui.posted.some(message => message.type === "terminal-kill"), "the kill is sent");
  const kill = ui.posted.find(message => message.type === "terminal-kill") as Extract<NativeMessage, { type: "terminal-kill" }> | undefined;
  assert.ok(kill && "session" in kill);
  assert.equal(kill.session, "hm-acme-idle");
  assert.deepEqual(kill.expect, { host: null, createdAt: 0 }, "only the exact session the card named");
  assert.equal(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]'), null, "Launch agent waits for the stop");
  await ui.fromApp({ type: "terminal-killed", id: kill.id, session: "hm-acme-idle" });
  await ui.until(() => Boolean(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]')), "Launch agent opens to resume");
  assert.ok(ui.requests.some(request => request.endsWith(`/api/ui/agents/${f.idle.id}/runtime-event`)), "the stop is in the lifecycle log");
});

const killOf = (posted: NativeMessage[]) =>
  posted.filter(message => message.type === "terminal-kill") as Array<Extract<NativeMessage, { type: "terminal-kill"; session: string }>>;

test("mounted app: a confirmation goes stale when the session changes, and the broker's refusal stops nothing", async t => {
  const f = seed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector('main.desk article[aria-label^="Disconnected"]')!;
  await ui.until(() => Boolean(card()), "the view loads");
  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  const listed = (createdAt: number) => ui.fromApp({ type: "sessions",
    items: [{ name: "hm-acme-idle", project: "acme", agent: f.idle.name, alive: true, attached: 0, createdAt }] });
  await listed(0);
  await ui.click("Stop session…", card());
  assert.ok(card().querySelector('[aria-label="Confirm session stop"]'));
  // Another session took the name meanwhile: the question no longer stands, and Stop no longer applies.
  await listed(5_000);
  await ui.settle();
  assert.equal(card().querySelector('[aria-label="Confirm session stop"]'), null);
  assert.match(card().textContent!, /The session changed while you were asked/);
  assert.equal(ui.button("Stop session…", card())!.disabled, true);
  assert.equal(ui.button("Open terminal", card())!.disabled, true, "nor is the new session's terminal opened for the old one");
  assert.deepEqual(killOf(ui.posted), [], "nothing was sent");

  // Confirmed against the right session, the broker still checks: a refusal is reported and nothing else happens.
  await listed(0);
  await ui.click("Stop session…", card());
  await ui.click("Confirm stop", card());
  await ui.until(() => killOf(ui.posted).length === 1, "the kill is sent");
  const [kill] = killOf(ui.posted);
  await ui.fromApp({ type: "terminal-error", id: kill!.id, code: "no-such-session", stream: null,
    message: "hm-acme-idle is no longer the session you confirmed; nothing was stopped" });
  await ui.until(() => /Could not stop the session: hm-acme-idle is no longer/.test(card().textContent!), "the refusal is shown");
});

test("mounted app: a session launched as a new agent can be stopped and resumed after Human confirms that exact session", async t => {
  const f = seed();
  // Launch agent's new agent: the broker recorded the project only, and the agent reported the session when it joined.
  updateRows(f.hive, "agents", { terminal_session: "hm-acme-new-1" }, { id: f.idle.id });
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-acme-new-1", project: "acme", agent: null, createdAt: 0 }] });
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector('main.desk article[aria-label^="Disconnected"]')!;
  await ui.until(() => Boolean(card()), "the view loads");
  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  await ui.fromApp({ type: "sessions", items: [{ name: "hm-acme-new-1", project: "acme", agent: null, alive: true, attached: 0, createdAt: 0 }] });
  assert.equal(ui.button("Stop session…", card())!.disabled, false);
  await ui.click("Resume…", card());
  assert.match(card().querySelector('[aria-label="Confirm resume"]')!.textContent!,
    new RegExp(`Hivemind cannot confirm that hm-acme-new-1 is ${f.idle.name}'s: it was launched as a new agent`));
  await ui.click("Stop and resume", card());
  await ui.until(() => killOf(ui.posted).length === 1, "the kill is sent");
  const [kill] = killOf(ui.posted);
  assert.deepEqual([kill!.session, kill!.expect], ["hm-acme-new-1", { host: null, createdAt: 0 }]);
  await ui.fromApp({ type: "terminal-killed", id: kill!.id, session: "hm-acme-new-1" });
  await ui.until(() => Boolean(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]')), "Launch agent opens to resume");
  assert.doesNotMatch(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]')!.textContent!, /already has a running session/,
    "the stopped session no longer holds the resume back");

  // Another agent holding the label makes the session nobody's to stop from here.
  await act(async () => (ui.host.querySelector('[role="dialog"] button[aria-label="Close dialog"]') as HTMLButtonElement | null)?.click());
});

test("mounted app: a remote agent resumes on its host, and nothing is stopped while that host is offline", async t => {
  const f = seed();
  f.hive.terminalSessions.replace({ sessions: [{ name: "hm-acme-idle", host: HOST, project: "acme", agent: f.idle.name, createdAt: 0 }] });
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector('main.desk article[aria-label^="Disconnected"]')!;
  await ui.until(() => Boolean(card()), "the view loads");
  assert.match(card().textContent!, /Session hm-acme-idle on Build Mac/);
  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  await ui.fromApp({ type: "sessions", items: [{ name: "hm-acme-idle", project: "acme", agent: f.idle.name, alive: true, attached: 0,
    createdAt: 0, host: HOST }] });
  await ui.click("Resume…", card());
  await ui.click("Stop and resume", card());
  await ui.until(() => /Build Mac is offline: nothing was stopped/.test(card().textContent!), "the destination is checked first");
  assert.deepEqual(killOf(ui.posted), []);

  f.hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: true }] });
  await ui.click("Resume…", card());
  await ui.click("Stop and resume", card());
  await ui.until(() => killOf(ui.posted).length === 1, "the kill is sent");
  const [kill] = killOf(ui.posted);
  assert.deepEqual(kill!.expect, { host: HOST, createdAt: 0 });
  await ui.fromApp({ type: "terminal-killed", id: kill!.id, session: "hm-acme-idle" });
  const hostField = () => Array.from(ui.host.querySelectorAll('[role="dialog"][aria-label="Launch agent"] label'))
    .find(label => label.textContent?.trim().startsWith("Host"))?.querySelector("select") as unknown as HTMLSelectElement | undefined;
  await ui.until(() => Boolean(hostField()), "Launch agent opens with its Host field");
  assert.equal(hostField()!.value, HOST, "on the host the session ran on, not the saved pick");
});

test("mounted app: an empty hive still shows Needs you with a failing host", async t => {
  const saved = process.env.HIVEMIND_FIXTURE_PROJECT;
  delete process.env.HIVEMIND_FIXTURE_PROJECT;
  const dir = mkdtempSync(path.join(os.tmpdir(), "needs-you-empty-"));
  let hive: Hive;
  try { hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 }); } finally {
    if (saved === undefined) delete process.env.HIVEMIND_FIXTURE_PROJECT; else process.env.HIVEMIND_FIXTURE_PROJECT = saved;
  }
  assert.deepEqual(hive.projects.listProjects(), []);
  hive.hosts.replace({ hosts: [{ id: HOST, label: "Build Mac", online: false,
    problem: { kind: "unreachable", message: "The SSH connection timed out.", since: Date.now() - 10 * 60_000 } }] });
  const ui = await mount(t, hive, "#/needs-you", dir);
  await ui.until(() => Boolean(ui.host.querySelector('main.desk [aria-label="Host Build Mac"]')), "the host is listed");
  const entry = Array.from(ui.host.querySelectorAll("aside.rail button.nav")).find(item => item.textContent?.includes("Needs you"))!;
  assert.equal(entry.getAttribute("aria-current"), "page");
  assert.equal(entry.querySelector("em")?.textContent, "1");
  assert.equal(location.hash, "#/needs-you");
});

test("mounted app: a needs-you event that arrives while a snapshot is on its way outlives that snapshot", async t => {
  const f = seed();
  let release: (() => void) | null = null;
  const gate = () => new Promise<void>(resolve => { release = resolve; });
  let holding = true;
  const ui = await mount(t, f.hive, "#/needs-you", f.dir, url => url === "/api/ui/snapshot" && holding ? gate() : null);
  const count = () => Array.from(ui.host.querySelectorAll("aside.rail button.nav"))
    .find(item => item.textContent?.includes("Needs you"))?.querySelector("em")?.textContent;
  // The first snapshot was computed with 4 items; while it is held, a task blocks and the event says 5.
  await ui.until(() => release !== null && SocketFixture.instances.length > 0, "the first snapshot is on its way");
  const extra = f.hive.tasks.assign(f.brain, { requestId: randomUUID(), worker: f.worker.name, contract: { objective: "Write the docs",
    scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] } }).task as TaskSnapshot;
  const step = (action: unknown) => f.hive.tasks.event(f.worker, extra.id, { requestId: randomUUID(),
    expectedRevision: f.hive.tasks.get(f.human, extra.id).revision, action });
  step({ type: "accept" });
  step({ type: "block", needed: "The docs outline" });
  f.hive.needsYou.refresh();
  await ui.deliver();
  holding = false;
  await act(async () => release!());
  await ui.until(() => count() === "5", "the event's count stays");

  // The same after a reconnect: the hello's snapshot is held, an answer brings the count down meanwhile.
  holding = true; release = null;
  await act(async () => SocketFixture.instances[0]!.emit("hello", null));
  await ui.until(() => release !== null, "the reconnect snapshot is on its way");
  f.hive.questions.answer(f.human, f.asked.id, { answers: [{ selected: ["Hold"] }] });
  f.hive.needsYou.refresh();
  await ui.deliver();
  holding = false;
  await act(async () => release!());
  await ui.settle();
  assert.equal(count(), "4");
});

test("mounted app: an authorization request waits in Needs you as one, and Human approves it inline", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "needs-you-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 });
  const brain = hive.identity.join({ role: "brain" }).agent, worker = hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  const task = hive.tasks.assign(brain, { requestId: randomUUID(), worker: worker.name, contract: { objective: "Ship the importer",
    scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] } }).task as TaskSnapshot;
  const asked = hive.questions.ask(worker, { authorization: { action: "push_branch", request: "Push the importer branch" },
    channel: task.channelId, threadId: task.id });
  markInboxRead(hive);
  const ui = await mount(t, hive, "#/needs-you", dir);
  const desk = () => ui.host.querySelector("main.desk")!;
  await ui.until(() => Boolean(desk().querySelector(".needs-you-card")), "the view loads");
  const card = desk().querySelector(`article[aria-label="Authorization from ${worker.name}"]`)!;
  assert.ok(card, "the request is listed as an authorization");
  assert.equal(card.querySelector(".needs-you-card-top .tone-chip")!.textContent, "Authorization");
  assert.match(card.querySelector("section.question-card .tone-chip")!.textContent!, /Needs your decision/);
  assert.match(card.textContent!, /Push to a branch other than the default branch: Push the importer branch/);
  const approve = Array.from(card.querySelectorAll("label")).find(item => item.querySelector("strong")?.textContent === "Approve")!
    .querySelector("input") as unknown as HTMLInputElement;
  await act(async () => approve.click());
  await act(async () => card.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event));
  await ui.settle();
  const answered = hive.messageQueries.getMessageById(asked.id).questionSet!;
  assert.deepEqual([answered.status, answered.answers], ["answered", [{ selected: ["Approve"] }]]);
  assert.equal(hive.messageQueries.getMessageById(answered.answerMessageId!).questionAnswer!.authorization!.decision, "approved");
});

/**
 * A brain online in its session hm-acme-atlas that stopped listening: Human's DM waits for it, and the activity projection
 * has seen it stalled (mail queued, no wait in flight) for 15 minutes, past the default threshold.
 */
function stalledSeed(session = true) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "needs-you-stalled-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 }), human = hive.identity.getAgent("human");
  const atlas = hive.identity.join({ role: "brain", terminalSession: "hm-acme-atlas" }).agent;
  markInboxRead(hive);
  const dm = hive.channels.openDm(human, atlas.name);
  hive.messages.postMessage(human, { channel: dm.id, body: "Where is the release?" });
  const past = Date.now() - 20 * 60_000;
  hive.activity.queueChanged(atlas.id, 0, past - 1);
  hive.activity.queueChanged(atlas.id, 1, past);
  hive.activity.sweep(past + ACTIVITY_STALL_MS);
  if (session) hive.terminalSessions.replace({ sessions: [{ name: "hm-acme-atlas", project: "acme", agent: atlas.name, createdAt: 0 }] });
  return { dir, hive, human, atlas };
}

const wakesOf = (posted: NativeMessage[]) =>
  posted.filter(message => message.type === "terminal-wake") as Array<Extract<NativeMessage, { type: "terminal-wake" }>>;

test("mounted app: an agent not listening is listed with its mail, and one click of Wake up asks the broker to type its line", async t => {
  const f = stalledSeed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector(`main.desk article[aria-label="Not listening: ${f.atlas.name}"]`)!;
  await ui.until(() => Boolean(card()), "the view loads");
  assert.match(card().textContent!, new RegExp(`1 message queued for ${f.atlas.name}, and no wait in flight\\.`));
  assert.match(card().textContent!, /Session hm-acme-atlas/);
  // No broker yet: nothing vouches for the session, so nothing can be typed into it, stopped or shown; the card says why.
  for (const label of ["Wake up", "Open terminal", "Resume…", "Stop session…"]) assert.equal(ui.button(label, card())!.disabled, true, label);
  assert.equal(ui.button("Open agent", card())!.disabled, false);
  assert.equal(card().querySelector(".agent-action-reasons")!.textContent,
    "Wake up, Open terminal, Resume, Stop session: Hivemind Server's terminal broker is not connected.");
  assert.equal(ui.button("Wake up", card())!.getAttribute("aria-describedby"), card().querySelector(".agent-action-reasons li")!.id);

  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  const listed = (createdAt: number, more: object[] = []) => ui.fromApp({ type: "sessions",
    items: [{ name: "hm-acme-atlas", project: "acme", agent: f.atlas.name, alive: true, attached: 0, createdAt }, ...more] });
  await listed(0);
  for (const label of ["Wake up", "Resume…", "Open terminal", "Stop session…"]) assert.equal(ui.button(label, card())!.disabled, false, label);
  assert.match(ui.button("Wake up", card())!.title, /only while it waits at its prompt/);
  assert.equal(card().querySelector(".agent-action-reasons"), null, "nothing is off, nothing to explain");
  // The actions come in the order every view shares, the destructive one last.
  assert.deepEqual(Array.from(card().querySelectorAll(".needs-you-actions button")).map(item => item.textContent),
    ["Wake up", "Open terminal", "Resume…", "Open agent", "Stop session…"]);

  // A session made again under the name is not the card's: nothing to wake, stop or show.
  await listed(5_000);
  for (const label of ["Wake up", "Resume…", "Open terminal"]) assert.equal(ui.button(label, card())!.disabled, true, label);
  await listed(0);
  // Another session of that name on a host: the Terminals sheet, which opens by name, could show either.
  await listed(0, [{ name: "hm-acme-atlas", project: "acme", agent: f.atlas.name, alive: true, attached: 0, createdAt: 9, host: HOST }]);
  assert.equal(ui.button("Open terminal", card())!.disabled, true);
  assert.equal(ui.button("Open terminal", card())!.title, "another session named hm-acme-atlas is listed too: open it from Terminals instead");
  await listed(0);

  // One click, no question: the broker types only while the CLI waits at its prompt, and says so when it does not.
  await ui.click("Wake up", card());
  await ui.until(() => wakesOf(ui.posted).length === 1, "the wake is sent");
  const [first] = wakesOf(ui.posted);
  assert.deepEqual({ ...first, id: undefined, token: undefined, issuedAt: undefined }, { type: "terminal-wake", id: undefined,
    session: "hm-acme-atlas", expect: { host: null, createdAt: 0 }, project: "acme", agent: f.atlas.name, text: wakeUpLine(1),
    token: undefined, issuedAt: undefined });
  assert.match(first!.token, /^[0-9a-f-]{36}$/);
  assert.equal(ui.button("Waking…", card())!.disabled, true);
  await ui.fromApp({ type: "terminal-error", id: first!.id, code: "not-ready", stream: null,
    message: `${f.atlas.name} is showing a prompt in its terminal: open it to answer` });
  await ui.until(() => card().textContent!.includes(`${f.atlas.name} is showing a prompt in its terminal: open it to answer.`),
    "the reason is shown, as the broker gave it");
  assert.equal(ui.button("Wake up", card())!.disabled, false, "nothing was typed: no pause");
  assert.equal(ui.button("Open terminal", card())!.disabled, false, "the terminal to answer it is one click away");

  // Refused because the session changed under the broker: reported, nothing typed.
  await ui.click("Wake up", card());
  await ui.until(() => wakesOf(ui.posted).length === 2, "the second wake is sent");
  await ui.fromApp({ type: "terminal-error", id: wakesOf(ui.posted)[1]!.id, code: "no-such-session", stream: null,
    message: `hm-acme-atlas is no longer ${f.atlas.name}'s session you saw; nothing was typed` });
  await ui.until(() => new RegExp(`Could not wake ${f.atlas.name}: hm-acme-atlas is no longer`).test(card().textContent!), "the refusal is shown");

  // Typed and sent: the card says so, and Wake up pauses so one click sends one line.
  await ui.click("Wake up", card());
  await ui.until(() => wakesOf(ui.posted).length === 3, "the third wake is sent");
  assert.notEqual(wakesOf(ui.posted)[2]!.token, wakesOf(ui.posted)[1]!.token, "each click is a request of its own");
  await ui.fromApp({ type: "terminal-woken", id: wakesOf(ui.posted)[2]!.id, session: "hm-acme-atlas", outcome: "sent" });
  await ui.until(() => /Typed the wake-up line into hm-acme-atlas and pressed Return/.test(card().textContent!), "the card says it was sent");
  assert.equal(ui.button("Woken", card())!.disabled, true, `paused for ${WAKE_PAUSE_MS} ms`);
  // The pause is the session's, not the card's: the card mounted again by another order still holds it.
  await ui.click("All, oldest first", ui.host.querySelector('main.desk [aria-label="Order"]')!);
  assert.equal(ui.button("Woken", card())!.disabled, true, "still paused in the other order");
  await ui.click("By project", ui.host.querySelector('main.desk [aria-label="Order"]')!);

  // Listening again, the agent leaves the view.
  f.hive.activity.waitStarted(f.atlas.id, "session-1");
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => !card(), "the agent that listens again leaves Needs you");
  assert.match(ui.host.querySelector("main.desk h1 + p")!.textContent!, /Nothing waits for you/);
});

test("mounted app: Resume stops a stalled agent's session before Launch agent, and Open terminal shows that session", async t => {
  const f = stalledSeed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector(`main.desk article[aria-label="Not listening: ${f.atlas.name}"]`)!;
  await ui.until(() => Boolean(card()), "the view loads");
  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  await ui.fromApp({ type: "sessions", items: [{ name: "hm-acme-atlas", project: "acme", agent: f.atlas.name, alive: true, attached: 0, createdAt: 0 }] });

  await ui.click("Open terminal", card());
  const sheet = () => ui.host.querySelector('[role="dialog"][aria-label="Terminals"]');
  await ui.until(() => Boolean(sheet()), "the Terminals sheet opens");
  assert.match(sheet()!.querySelector(".sheet-head h2")!.textContent!, new RegExp(f.atlas.name), "on the agent's own session");
  await act(async () => (sheet()!.querySelector('button[aria-label="Close dialog"]') as HTMLButtonElement | null)?.click());
  await ui.settle();

  // Typed but not sent: the composer did not show exactly the line, or a prompt appeared before Return.
  await ui.click("Wake up", card());
  await ui.until(() => wakesOf(ui.posted).length === 1, "the wake is sent");
  await ui.fromApp({ type: "terminal-woken", id: wakesOf(ui.posted)[0]!.id, session: "hm-acme-atlas", outcome: "not-sent" });
  await ui.until(() => /Typed the line into hm-acme-atlas but did not press Return/.test(card().textContent!), "the card says so");
  assert.equal(ui.button("Woken", card())!.disabled, true, "the line may be there: paused all the same");

  await ui.click("Resume…", card());
  assert.match(card().querySelector('[aria-label="Confirm resume"]')!.textContent!,
    new RegExp(`Resuming stops hm-acme-atlas first, then opens Launch agent for ${f.atlas.name}, which looks up its last conversation`));
  await ui.click("Stop and resume", card());
  await ui.until(() => killOf(ui.posted).length === 1, "the kill is sent");
  const [kill] = killOf(ui.posted);
  assert.deepEqual([kill!.session, kill!.expect], ["hm-acme-atlas", { host: null, createdAt: 0 }], "only the exact session");
  assert.equal(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]'), null, "Launch agent waits for the stop");
  await ui.fromApp({ type: "terminal-killed", id: kill!.id, session: "hm-acme-atlas" });
  await ui.until(() => Boolean(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]')), "Launch agent opens to resume it");
  // It looks up the agent's last conversation and the account that holds it at once, as Find last conversations does.
  await ui.until(() => ui.requests.some(request => request === "GET /api/ui/agents/conversations"), "the conversation is looked up");
  await ui.until(() => /Found the last conversation of 0 of 1 employees/.test(
    ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]')!.textContent!), "and the sheet says what it found");
});

test("mounted app: with no session known, a stalled agent's actions say why they are off, and its threshold is set in the view", async t => {
  const f = stalledSeed(false);
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector(`main.desk article[aria-label="Not listening: ${f.atlas.name}"]`)!;
  await ui.until(() => Boolean(card()), "the view loads");
  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  await ui.fromApp({ type: "sessions", items: [] });
  assert.match(card().textContent!, /No terminal session known/);
  for (const label of ["Wake up", "Resume…", "Open terminal", "Stop session…"]) {
    assert.equal(ui.button(label, card())!.disabled, true, label);
    assert.match(ui.button(label, card())!.title, new RegExp(`Hivemind knows no terminal session of ${f.atlas.name}`));
  }
  assert.match(card().querySelector(".agent-action-reasons")!.textContent!,
    new RegExp(`^Wake up, Open terminal, Resume, Stop session: Hivemind knows no terminal session of ${f.atlas.name}`));

  const settings = ui.host.querySelector('section[aria-label="Needs you settings"]')!;
  const [stalled, disconnected] = Array.from(settings.querySelectorAll("select")) as unknown as HTMLSelectElement[];
  assert.match(settings.textContent!, /List an agent that is not listening \(mail queued, no wait in flight\) once it has been so for/);
  assert.deepEqual([stalled!.value, disconnected!.value], ["10", "6"]);
  assert.deepEqual(Array.from(stalled!.options).map(option => option.textContent), ["2 minutes", "5 minutes", "10 minutes", "30 minutes", "60 minutes"]);
  await act(async () => {
    stalled!.value = "30";
    stalled!.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  await ui.until(() => f.hive.needsYou.settings().stalledAfterMs === 30 * 60_000, "the threshold is saved");
  assert.equal(f.hive.needsYou.settings().disconnectedAfterMs, 6 * HOUR, "the other one stays");
  await ui.until(() => !card(), "15 minutes is under the new threshold: the item leaves");
});

test("mounted app: one list oldest first or per project, filter chips, the running line opens Tasks, and a disconnected card says what its agent leaves", async t => {
  const f = seed();
  // The disconnected worker still has an open task, and its assignment waits in its inbox.
  f.hive.tasks.assign(f.brain, { requestId: randomUUID(), worker: f.idle.name, contract: { objective: "Write the docs",
    scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] } });
  updateRows(f.hive, "agents", { last_seen_at: Date.now() - 8 * HOUR, online: 0 }, { id: f.idle.id });
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const desk = () => ui.host.querySelector("main.desk")!;
  const card = (label: string) => desk().querySelector(`[aria-label^="${label}"]`);
  await ui.until(() => Boolean(card("Disconnected")), "the view loads");
  assert.match(card("Disconnected")!.textContent!, new RegExp(`Open tasks: Write the docs \\(assigned\\) · \\d+ messages? queued for ${f.idle.name}`));
  // Each project's header is one line: what runs, as a link to its Tasks view.
  assert.match(desk().querySelector(".needs-you-group-head p")!.textContent!, /^2 active tasks · 1 worker and 1 brain online/);
  const cards = () => Array.from(desk().querySelectorAll(".needs-you-stream > section article.needs-you-card"))
    .map(item => item.getAttribute("aria-label")!.split(":")[0]);
  // By project: the hosts come last, after what waits in the projects, in one card.
  assert.deepEqual(Array.from(desk().querySelectorAll(".needs-you-stream > :is(section, article)")).map(item => item.getAttribute("aria-label")),
    ["acme", "Hosts", "Needs you settings"]);

  // A draft answer outlives the card: changing the order or a filter mounts the cards again, by the same items.
  const hold = () => Array.from(card("Question")!.querySelectorAll("label")).find(item => item.querySelector("strong")?.textContent === "Hold")!
    .querySelector("input") as unknown as HTMLInputElement;
  await act(async () => hold().click());
  assert.equal(hold().checked, true);
  await ui.click("All, oldest first", desk().querySelector('[aria-label="Order"]')!);
  assert.equal(hold().checked, true, "the draft is kept across the order");
  assert.equal(localStorage.getItem("hivemind-needs-you-order"), "oldest");
  assert.deepEqual(cards(), ["Disconnected", "Blocked task", "Question from " + f.brain.name]);
  assert.equal(desk().querySelector(".needs-you-card .needs-you-project")!.textContent, "acme", "each card names its project");
  assert.ok(desk().querySelector('section[aria-label="Running"] .needs-you-group-head'), "what runs follows, per project");

  // A chip shows one kind; the hosts' card belongs to Hosts only.
  assert.deepEqual(Array.from(desk().querySelectorAll('[aria-label="Item type"] button')).map(item => item.textContent),
    ["All", "Questions", "Blocked", "Disconnected", "Hosts"]);
  await ui.click("Blocked", desk().querySelector('[aria-label="Item type"]')!);
  assert.deepEqual(cards(), ["Blocked task"]);
  assert.equal(card("Hosts"), null);
  await ui.click("Hosts", desk().querySelector('[aria-label="Item type"]')!);
  assert.deepEqual(cards(), []);
  assert.ok(card("Hosts"));
  await ui.click("All", desk().querySelector('[aria-label="Item type"]')!);
  assert.equal(hold().checked, true, "and across a filter that hid the card");
  await ui.click("By project", desk().querySelector('[aria-label="Order"]')!);

  // The disconnected agent's task opens its thread; Open agent opens its panel.
  await ui.click("Open agent", card("Disconnected")!);
  await ui.until(() => Boolean(ui.host.querySelector(`[role="dialog"][aria-label="Agent ${f.idle.name}"]`)), "the agent panel opens");
  await act(async () => (ui.host.querySelector('[role="dialog"] button[aria-label="Close dialog"]') as HTMLButtonElement | null)?.click());
  await ui.click("2 active tasks · 1 worker and 1 brain online");
  assert.equal(location.hash, "#/tasks/acme");
});

test("mounted app: a start with nothing open, and picking a project with something waiting, land on Needs you", async t => {
  const f = seed();
  const human = f.hive.identity.getAgent("human");
  const quiet = f.hive.projects.createProject(human, { name: "Quiet Place", slug: "quiet-place" });
  const ui = await mount(t, f.hive, "", f.dir);
  await ui.until(() => location.hash === "#/needs-you", "a bare start opens Needs you while something waits");
  // The title (Hivemind.app's window title) and the Dock badge count what waits in Needs you beside the unread alerts.
  // No For you message is unread: exactly what waits. Other unread messages only ask the Dock for a dot (#461), which the
  // number hides.
  assert.equal(document.title, "(4) hivemind · 4 need you");
  assert.deepEqual(ui.posted.filter(message => message.type === "badge").at(-1), { type: "badge", count: 4, unread: true });

  const rail = (name: RegExp) => Array.from(ui.host.querySelectorAll("nav.project-rail .rail-project"))
    .find(item => name.test(item.textContent ?? "")) as unknown as HTMLButtonElement;
  await act(async () => rail(/Quiet Place/).click());
  await ui.settle();
  assert.equal(location.hash, `#/inbox/${quiet.slug}`, "nothing waits there: its last view, or For you");
  await act(async () => rail(/acme/i).click());
  await ui.settle();
  assert.equal(location.hash, "#/needs-you", "something waits there: Needs you");
  assert.equal(ui.host.querySelector("aside.rail .project-head h2")?.textContent, "acme", "with that project in the sidebar");

  // Hivemind.app says when it started with a window, whatever route it restored.
  await act(async () => rail(/Quiet Place/).click());
  await ui.settle();
  await act(async () => window.dispatchEvent(new window.CustomEvent("hivemind:native", { detail: { command: "start" } })));
  await ui.settle();
  assert.equal(location.hash, "#/needs-you");
});

test("mounted app: an unread question in Human's DM counts once, and a start that lands on Needs you marks nothing read", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "needs-you-count-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 });
  const brain = hive.identity.join({ role: "brain" }).agent;
  markInboxRead(hive);
  // A brain asks Human in their DM: one unread message, and one question set waiting in Needs you.
  const asked = hive.questions.ask(brain, { questions: [{ question: "Ship the release today?", header: "Release",
    options: [{ label: "Ship", description: "Today" }, { label: "Hold", description: "Next week" }] }] });
  assert.equal(hive.reads.readSnapshot(hive.identity.getAgent("human")).questionUnread?.acme, 1, "the server counts the overlap");
  // Hivemind.app restored the window on that DM; the snapshot is slow, so the DM loads while the hive opens.
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const ui = await mount(t, hive, `#/c/${encodeURIComponent(asked.channelId)}`, dir,
    url => url.startsWith("/api/ui/snapshot") ? slow : null);
  await ui.settle();
  release();
  await ui.until(() => ui.posted.some(message => message.type === "badge"), "the page is ready");
  assert.equal(document.title, "(1) hivemind · 1 needs you", "one thing asks for Human, not two or three");
  assert.deepEqual(ui.posted.filter(message => message.type === "badge").at(-1), { type: "badge", count: 1, unread: true });
  await act(async () => window.dispatchEvent(new window.CustomEvent("hivemind:native", { detail: { command: "start" } })));
  await ui.until(() => location.hash === "#/needs-you", "the start lands on Needs you");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_100)); });
  assert.deepEqual(ui.requests.filter(request => request.startsWith("POST /api/ui/read")), [], "the DM it never showed is not marked read");
  assert.equal(hive.reads.readSnapshot(hive.identity.getAgent("human")).unread[asked.channelId], 1);
});

test("mounted app: with nothing waiting, a start stays where it is", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "needs-you-quiet-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 });
  const ui = await mount(t, hive, "", dir);
  await ui.until(() => Boolean(ui.host.querySelector("main.desk h1")), "the page shows");
  const before = location.hash;
  assert.notEqual(before, "#/needs-you", "as before");
  await act(async () => window.dispatchEvent(new window.CustomEvent("hivemind:native", { detail: { command: "start" } })));
  await ui.settle();
  assert.equal(location.hash, before);
  assert.equal(document.title, "hivemind");
});
