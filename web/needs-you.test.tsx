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
import { findRow, listRows, markInboxRead, updateRows } from "../src/server/test-fixtures.ts";
import { App } from "./App.tsx";
import { appLinks, TERMINAL_EVENT, type NativeMessage } from "./native-bridge.ts";
import { api } from "./api.ts";
import { NeedsYou, needsYouGroups, needsYouHeadline, oldestFirst, presentKinds, queueEntries, queuedMail, runningBrief, runningLine,
  waitedFor, WAKE_PAUSE_MS, withLoaded } from "./NeedsYou.tsx";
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
  project: { id: slug, slug, name: slug.toUpperCase() }, items: [], moreQuestions: 0, moreAuthorizations: 0, jobs: [],
  rules: { revision: 0, count: 0 },
  running: { tasks: 0, brains: 0, workers: 0, checkpoint: null }, ...patch });

test("projects with something waiting get a group, the sidebar's first; those with only running work are named; quiet ones are left out", () => {
  const view = { projects: [group("quiet"), group("busy", { running: { tasks: 2, brains: 1, workers: 0, checkpoint: null } }),
    group("waiting", { moreQuestions: 3 }), group("current", { running: { tasks: 1, brains: 0, workers: 1, checkpoint: null } }),
    group("later", { moreQuestions: 1 })] } as NeedsYouView;
  const { shown, runningOnly } = needsYouGroups(view, "current");
  assert.deepEqual(shown.map(entry => entry.project.slug), ["waiting", "later"]);
  assert.deepEqual(runningOnly.map(entry => entry.project.slug), ["current", "busy"]);
  assert.equal(runningLine(runningOnly[1]!), "2 active tasks · 0 workers and 1 brain online");
  assert.equal(runningLine(runningOnly[0]!), "1 active task · 1 worker and 0 brains online");
  assert.equal(runningBrief(runningOnly[1]!), "2 active tasks, 1 agent online");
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
    settings: { disconnectedAfterMs: 6 * HOUR, stalledAfterMs: 10 * 60_000 }, sessionsKnown: true, at: now, finished: [] } as unknown as NeedsYouView;
  const original = api.needsYou;
  api.needsYou = async () => view;
  const root = createRoot(document.body.appendChild(document.createElement("div")) as unknown as Element);
  t.after(async () => { api.needsYou = original; await act(async () => root.unmount()); });
  const render = (current: string, revision: string) => act(async () => root.render(createElement(NeedsYou, { revision, current, agents: [],
    projects: [], onOpenThread() {}, onMessageBrain() {}, onResume() {}, onOpenAgent() {}, onOpenTasks() {}, onRules() {}, onProjectSettings() {}, onSupervision() {} })));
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

test("#533: a failing backup has its chip and counts toward the oldest wait, like a host", () => {
  const now = 10 * HOUR;
  const backup = { kind: "backup", id: `backup:${now - 3 * HOUR}`, since: now - 3 * HOUR, lastBackupAt: null,
    problem: { kind: "folder-in-use", folder: "~/.hivemind-backups", message: "holds other files" } } as NeedsYouView["backup"];
  const blocked = { kind: "blocked", id: "b1", since: now - 20 * 60_000 } as NeedsYouProject["items"][number];
  const view = { count: 2, hosts: [], backup, projects: [group("alpha", { items: [blocked] })] } as unknown as NeedsYouView;
  assert.deepEqual([...presentKinds(view, withLoaded(view, {}))].sort(), ["backup", "blocked"]);
  assert.equal(needsYouHeadline(view, now), "2 things need you · oldest 3 h");
  assert.equal(presentKinds({ ...view, backup: null }, withLoaded(view, {})).has("backup"), false);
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
  assert.equal(needsYouHeadline({ ...view, count: 0, projects: [] }, now), "Nothing needs you.");
  assert.equal(needsYouHeadline(null, now), "What waits for you, in every project.");
  assert.deepEqual([waitedFor(59_000), waitedFor(52 * 60_000), waitedFor(8 * HOUR + 1), waitedFor(73 * HOUR)],
    ["under a minute", "52 min", "8 h", "3 days"]);
});

class SocketFixture {
  static instances: SocketFixture[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  // Like serve.ts, the server greets every connection with `hello`, which loads the snapshot.
  constructor(readonly url: string) {
    SocketFixture.instances.push(this);
    queueMicrotask(() => { if (!this.closed) { this.onopen?.(); this.emit("hello", null); } });
  }
  close() { this.closed = true; this.onclose?.(); }
  emit(type: string, payload: unknown) { this.onmessage?.({ data: JSON.stringify({ type, payload }) }); }
}

/**
 * The whole Human UI on a real hive inside Hivemind.app, with the server's live events forwarded when the test says.
 * `hold` may delay a response that the server has already computed (an old snapshot still on its way).
 */
async function mount(t: TestContext, hive: Hive, hash: string, dir: string,
  hold: (url: string) => Promise<void> | null = () => null, stored: Record<string, string> = {}) {
  window.localStorage.clear(); SocketFixture.instances = [];
  for (const [key, value] of Object.entries(stored)) window.localStorage.setItem(key, value);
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
  const forward = (["message", "question", "needs-you", "agent", "project"] as const).map(type => [type, (payload: unknown) => { pending.push([type, payload]); }] as const);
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
    await act(async () => { for (const [type, payload] of pending.splice(0)) SocketFixture.instances.at(-1)!.emit(type, payload); });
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
  /** The connection drops: the page reconnects after its backoff, and the new socket's hello loads everything again. */
  const reconnect = async () => {
    const before = SocketFixture.instances.length;
    await act(async () => SocketFixture.instances.at(-1)!.close());
    for (let i = 0; i < 300 && SocketFixture.instances.length === before; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(SocketFixture.instances.length > before, "the page reconnects");
    await settle();
  };
  await act(async () => root.render(createElement(App)));
  await settle();
  return { host, posted, opened, requests, settle, until, deliver, fromApp, button, click, reconnect };
}

function seed() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "needs-you-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 }), human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" }).agent;
  const worker = hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  const idle = hive.identity.join({ role: "worker", seniority: "mid", terminalSession: "hm-acme-idle" }).agent;
  const task = hive.tasks.assign(brain, { requestId: randomUUID(), worker: worker.name, contract: { objective: "Ship the settings page",
    scope: [], nonGoals: [], acceptanceCriteria: ["Done"], evidenceSeqs: [] } }).task as TaskSnapshot;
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
  // Each card: a stripe in its kind's tone, its time beside the chip ("Blocked for 52m", not "since 52m ago"), and
  // at most one primary button.
  assert.match(card("Blocked task").querySelector(".needs-you-card-top")!.textContent!, /^Blockedfor (under a minute|\d+[mhd])$/);
  // Hosts share one card: its top names the kind, each host says how long ago its problem began.
  assert.match(card("Host Build Mac").querySelector(".needs-you-meta")!.textContent!, /^ · 10m ago$/);
  assert.deepEqual(["Blocked task", "Hosts", "Disconnected", "Question"].map(label => card(label).className),
    ["needs-you-card tone-warn", "needs-you-card needs-you-hosts tone-bad", "needs-you-card tone-muted", "needs-you-card tone-accent"]);
  assert.ok(Array.from(desk().querySelectorAll("article.needs-you-card")).every(item => item.querySelectorAll(".btn-primary").length <= 1));
  assert.equal(ui.button("Open thread", card("Blocked task"))!.classList.contains("btn-primary"), true);
  assert.equal(desk().textContent!.includes("since"), false);

  // Retry asks Hivemind Server, over the broker's connection, to retry this host only; the log only opens a file.
  assert.equal(ui.button("Retry", card("Host Build Mac"))!.disabled, true, "no broker, no retry");
  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  await ui.click("Retry", card("Host Build Mac"));
  const retry = ui.posted.find(message => message.type === "host-retry") as Extract<NativeMessage, { type: "host-retry" }> | undefined;
  assert.equal(retry?.host, HOST);
  await ui.fromApp({ type: "host-retried", id: retry!.id, host: HOST });
  assert.equal(ui.button("Retrying…", card("Host Build Mac"))!.disabled, true);
  await ui.click("Show host log", desk().querySelector('article[aria-label="Hosts"]')!);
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

test("#533 mounted app: a failing backup is listed after the hosts with its reason and what to do, until a backup succeeds", async t => {
  const f = seed();
  const since = Date.now() - 3 * HOUR;
  const folderInUse = { kind: "folder-in-use", folder: "~/.hivemind-backups", since,
    message: "/Users/example/.hivemind-backups holds other files and is not a Hivemind backups folder; choose a new or an empty folder" };
  f.hive.backupStatus.replace({ problem: folderInUse, lastBackupAt: null });
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const desk = () => ui.host.querySelector("main.desk")!;
  const card = () => desk().querySelector('article[aria-label="Backup"]');
  await ui.until(() => Boolean(card()), "the failing backup is listed");
  const entry = Array.from(ui.host.querySelectorAll("aside.rail button.nav")).find(item => item.textContent?.includes("Needs you"))!;
  assert.equal(entry.querySelector("em")?.textContent, "5", "counted with the rest");
  assert.equal(card()!.className, "needs-you-card tone-bad");
  assert.match(card()!.querySelector(".needs-you-card-top")!.textContent!, /^Backupfailing for 3h$/);
  assert.equal(card()!.querySelector("h3")!.textContent, "No backup: ~/.hivemind-backups holds other files");
  assert.match(card()!.textContent!, /Empty ~\/\.hivemind-backups \(move its files elsewhere\), then choose Try Backup Again in the Hivemind Server menu\./);
  assert.doesNotMatch(card()!.textContent!, /Users\/example/, "a folder in use is said in fixed words");
  assert.match(card()!.textContent!, /No backup has been made yet\./);
  // What belongs to no project comes after what waits in the projects: the hosts, then the backups.
  const labels = Array.from(desk().querySelectorAll("article.needs-you-card")).map(item => item.getAttribute("aria-label"));
  assert.equal(labels.indexOf("Backup"), labels.indexOf("Hosts") + 1);
  // Its chip shows it alone.
  const chip = Array.from(desk().querySelectorAll('[aria-label="Item type"] button')).find(item => item.textContent === "Backup")!;
  await act(async () => (chip as unknown as HTMLButtonElement).click());
  assert.deepEqual(Array.from(desk().querySelectorAll("article.needs-you-card")).map(item => item.getAttribute("aria-label")), ["Backup"]);
  // In Hivemind.app the folder opens in Finder, through Hivemind Server; no URL runs a backup.
  await ui.click("Show backups folder", card()!);
  assert.deepEqual(ui.opened, ["hivemind-server://backups"]);

  // Another reason is the command's own, with the last backup; then a backup succeeds and the card leaves.
  f.hive.backupStatus.replace({ problem: { ...folderInUse, kind: "failed", message: "ENOSPC: no space left on device, write" },
    lastBackupAt: Date.now() - 26 * HOUR });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => card()?.querySelector("h3")?.textContent === "The daily backup failed", "the new reason is shown");
  assert.match(card()!.textContent!, /ENOSPC: no space left on device, write/);
  assert.match(card()!.querySelector("p.needs-you-meta")!.textContent!, /^Last backup /);
  f.hive.backupStatus.replace({ problem: null, lastBackupAt: Date.now() });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => !card(), "a backup that succeeded takes the card away");
  assert.equal(entry.querySelector("em")?.textContent, "4");
});

test("mounted app: a finished job is listed under Finished, not counted; it is seen once its thread is shown, by any route", async t => {
  const f = seed();
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  const request = f.hive.messages.postMessage(f.human, { channel: dm.id, body: "Please release 2.0" });
  const openJob = (title: string, originMessageId?: string) =>
    f.hive.jobs.resolve(f.brain, { title, ...(originMessageId ? { originMessageId } : {}) }, randomUUID());
  /** A task of the job; `finish` has it accepted with its result (`summary`), or cancelled by Human (no summary). */
  const task = (jobId: string, objective: string) => {
    const assigned = f.hive.tasks.assign(f.brain, { requestId: randomUUID(), worker: f.worker.name, contract: { objective,
      scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] } }).task as TaskSnapshot;
    f.hive.jobs.attach(f.brain, assigned.id, jobId);
    const step = (actor: typeof f.brain, action: unknown) => f.hive.tasks.event(actor, assigned.id, { requestId: randomUUID(),
      expectedRevision: f.hive.tasks.get(f.human, assigned.id).revision, action });
    const finish = (summary?: string) => {
      if (summary === undefined) {
        f.hive.tasks.control(f.human, assigned.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, assigned.id).revision,
          action: { type: "cancel", reason: "Not needed" } });
        return;
      }
      step(f.worker, { type: "accept" });
      step(f.worker, { type: "result", result: { summary, artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
      step(f.brain, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] });
    };
    return { assigned, finish };
  };
  const release = openJob("Release 2.0", request.id), docs = openJob("Refresh the docs"), tag = openJob("Tag the release");
  task(release.id, "Write the changelog").finish("Changelog merged");
  task(release.id, "Record the demo").finish();
  task(docs.id, "Rewrite the setup guide").finish();
  // Tag the release has no Human request: its thread is its one task's. It still runs.
  const tagging = task(tag.id, "Tag 2.0");
  markInboxRead(f.hive);

  // The request's thread is held on its way, as on a slow connection; the answer to the first mark is lost.
  let showRequest = () => {};
  const held = new Promise<void>(resolve => { showRequest = resolve; });
  let marks = 0;
  const ui = await mount(t, f.hive, "#/needs-you", f.dir, url => url.includes(`threadId=${request.id}`) ? held
    : /\/api\/ui\/jobs\/[^/]+\/seen$/.test(url) && marks++ === 0 ? Promise.reject(new TypeError("Load failed")) : null);
  const desk = () => ui.host.querySelector("main.desk")!;
  const finished = () => desk().querySelector('section[aria-label="Finished"]');
  const listed = () => f.hive.needsYou.view(f.human).finished.map(item => item.job.id);
  // A finished job's own mark (POST /api/ui/jobs/<id>/seen), not the open jobs' seen markers (POST /api/ui/jobs/seen, #462).
  const seen = () => ui.requests.filter(entry => /\/api\/ui\/jobs\/[^/]+\/seen$/.test(entry));
  await ui.until(() => Boolean(finished()), "the view loads");
  const entry = Array.from(ui.host.querySelectorAll("aside.rail button.nav")).find(item => item.textContent?.includes("Needs you"))!;
  assert.equal(entry.querySelector("em")?.textContent, "4", "a finished job waits for nothing: it is not counted");
  assert.match(desk().querySelector("h1 + p")!.textContent!, /^4 things need you/);
  const card = (title: string) => finished()?.querySelector(`article[aria-label="Finished job: ${title}"]`);
  assert.match(finished()!.querySelector(".needs-you-group-head p")!.textContent!, /2 jobs done or cancelled/);
  assert.match(card("Release 2.0")!.textContent!, /^Doneacme.*Job Release 2\.0 finished1 of 2 tasks accepted: Write the changelog · 1 cancelled/);
  assert.match(card("Refresh the docs")!.textContent!, /Cancelled.*Cancelled: its task was not accepted\./);
  const result = ui.button("Write the changelog", card("Release 2.0")!)!;
  assert.equal(result.getAttribute("title"), "Result: Changelog merged", "the link goes to the task's thread, where its result is");

  // Seen elsewhere (another window showed its thread), a finished job leaves the view.
  const docsFinish = f.hive.needsYou.view(f.human).finished.find(item => item.job.id === docs.id)!.job.finishedRevision;
  f.hive.jobs.seen(f.human, docs.id, docsFinish);
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => !card("Refresh the docs"), "the seen job leaves the view");

  // Open thread opens the thread of the Human request the job was opened for. Nothing is marked on the way: only once
  // the thread is shown is the finish seen.
  await ui.click("Open thread", card("Release 2.0")!);
  assert.equal(location.hash, `#/c/${encodeURIComponent(dm.id)}/t/${encodeURIComponent(request.id)}`);
  for (let i = 0; i < 5; i++) await ui.settle();
  assert.equal(ui.host.querySelector("aside.thread"), null, "the thread is still on its way");
  assert.deepEqual([seen(), listed()], [[], [release.id]]);
  showRequest();
  await ui.until(() => seen().length === 1, "the finish is marked once its thread is shown");
  const alert = () => ui.host.querySelector('.err[role="alert"]')?.textContent ?? "";
  await ui.until(() => alert().includes("A finished job could not be marked seen: Load failed"), "a lost answer is reported");
  // It is marked again on the next update of the open thread.
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => seen().length === 2, "marked again");
  assert.deepEqual(seen(), [`POST /api/ui/jobs/${release.id}/seen`, `POST /api/ui/jobs/${release.id}/seen`]);
  assert.deepEqual(listed(), []);

  // A finish that comes while its thread is open waits for the next time Human opens it: the app may stay on a thread
  // nobody is looking at. Opened by its address while the job still runs, then finished:
  const tagThread = `/c/${encodeURIComponent(tagging.assigned.channelId)}/t/${encodeURIComponent(tagging.assigned.id)}`;
  await act(async () => { window.location.hash = tagThread; });
  await ui.until(() => Boolean(ui.host.querySelector("aside.thread")?.textContent?.includes("Tag 2.0")), "the task's thread is shown");
  for (let i = 0; i < 5; i++) await ui.settle();
  tagging.finish("Tagged v2.0");
  f.hive.needsYou.refresh();
  await ui.deliver();
  for (let i = 0; i < 5; i++) await ui.settle();
  assert.deepEqual([seen().length, listed()], [2, [tag.id]], "finished while its thread was open: not seen yet");
  // Back in Needs you, the result link opens that same thread: now it is seen.
  await act(async () => { window.location.hash = "/needs-you"; });
  await ui.until(() => Boolean(card("Tag the release")), "the finished job is listed");
  await ui.click("Tag 2.0", card("Tag the release")!);
  assert.equal(location.hash, `#${tagThread}`);
  await ui.until(() => listed().length === 0, "opened from its result link, its thread is seen");
  assert.deepEqual(seen().slice(2), [`POST /api/ui/jobs/${tag.id}/seen`]);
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
  assert.equal(killOf(ui.posted).length, 0, "keeping it sends nothing");

  // Resume: confirmed, the stale session ends first, then Launch agent opens to resume the agent.
  await ui.click("Resume…", card());
  await ui.click("Stop and resume", card());
  await ui.until(() => killOf(ui.posted).length === 1, "the kill is sent");
  const [kill] = killOf(ui.posted);
  assert.deepEqual(kill!.sessions, [{ name: "hm-acme-idle", host: null, createdAt: 0 }], "only the exact session the card named");
  assert.equal(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]'), null, "Launch agent waits for the stop");
  await ui.fromApp(killed(kill!));
  await ui.until(() => Boolean(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]')), "Launch agent opens to resume");
  assert.ok(ui.requests.some(request => request.endsWith(`/api/ui/agents/${f.idle.id}/runtime-event`)), "the stop is in the lifecycle log");
});

/** The exact kills the page asked of the app (never a kill by name). */
const killOf = (posted: NativeMessage[]) => {
  assert.ok(!posted.some(message => (message.type as string) === "terminal-kill"), "nothing is killed by name");
  return posted.filter((message): message is Extract<NativeMessage, { type: "terminal-kill-exact" }> => message.type === "terminal-kill-exact");
};
/** The app's answer that every session of `kill` ended. */
const killed = (kill: Extract<NativeMessage, { type: "terminal-kill-exact" }>) =>
  ({ type: "terminal-killed", id: kill.id, sessions: kill.sessions.map(item => item.name), errors: [] });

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
  assert.deepEqual(kill!.sessions, [{ name: "hm-acme-idle", host: null, createdAt: 0 }]);
  await ui.fromApp({ type: "terminal-killed", id: kill!.id, sessions: [], errors: [{ session: "hm-acme-idle", code: "no-such-session",
    message: "hm-acme-idle is no longer the session you confirmed; nothing was stopped" }] });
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
  assert.deepEqual(kill!.sessions, [{ name: "hm-acme-new-1", host: null, createdAt: 0 }]);
  await ui.fromApp(killed(kill!));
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
  assert.deepEqual(kill!.sessions, [{ name: "hm-acme-idle", host: HOST, createdAt: 0 }]);
  await ui.fromApp(killed(kill!));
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
    scope: [], nonGoals: [], acceptanceCriteria: ["Done"], evidenceSeqs: [] } }).task as TaskSnapshot;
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
  await ui.reconnect();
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
    scope: [], nonGoals: [], acceptanceCriteria: ["Done"], evidenceSeqs: [] } }).task as TaskSnapshot;
  const asked = hive.questions.ask(worker, { authorization: { action: "push_branch", request: "Push the importer branch" },
    channel: task.channelId, threadId: task.id });
  markInboxRead(hive);
  const ui = await mount(t, hive, "#/needs-you", dir);
  const desk = () => ui.host.querySelector("main.desk")!;
  await ui.until(() => Boolean(desk().querySelector(".needs-you-card")), "the view loads");
  const card = desk().querySelector(`article[aria-label="Authorization from ${worker.name}"]`)!;
  assert.ok(card, "the request is listed as an authorization");
  assert.equal(card.querySelector(".needs-you-card-top .tone-chip")!.textContent, "Authorization");
  // Embedded: no frame or chip of its own, the action as a caption over the request, and one primary button.
  const embedded = card.querySelector("section.question-card.embedded")!;
  assert.equal(embedded.querySelector(".tone-chip"), null);
  assert.equal(embedded.querySelector(".question-caption")!.textContent, "Push to a branch other than the default branch");
  assert.equal(embedded.querySelector(".question-request")!.textContent, "Push the importer branch");
  assert.deepEqual(Array.from(card.querySelectorAll(".card-actions button")).filter(button => button.classList.contains("btn-primary"))
    .map(button => button.textContent), ["Approve"]);
  assert.ok(Array.from(card.querySelectorAll(".card-actions button")).some(button => button.textContent === "Open thread"));
  // What it is about: the task it was asked in, which opens the thread, and the brain the task is from.
  assert.equal(card.querySelector(".needs-you-task")!.textContent, `Task Ship the importer · task from ${brain.name}`);
  assert.match(card.querySelector(".authorization-why")!.textContent!, /^No rule for pushes in acme$/);
  await ui.click("Approve", card);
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
  const clicked = Date.now();
  await ui.click("Wake up", card());
  await ui.until(() => wakesOf(ui.posted).length === 3, "the third wake is sent");
  assert.notEqual(wakesOf(ui.posted)[2]!.token, wakesOf(ui.posted)[1]!.token, "each click is a request of its own");
  await new Promise(resolve => setTimeout(resolve, 20));
  const answered = Date.now();
  await ui.fromApp({ type: "terminal-woken", id: wakesOf(ui.posted)[2]!.id, session: "hm-acme-atlas", outcome: "sent" });
  await ui.until(() => /Typed the wake-up line into hm-acme-atlas and pressed Return/.test(card().textContent!), "the card says it was sent");
  assert.equal(ui.button("Woken", card())!.disabled, true, `paused for ${WAKE_PAUSE_MS} ms`);
  // The pause is the session's, not the card's: the card mounted again by another order still holds it.
  await ui.click("All, oldest first", ui.host.querySelector('main.desk [aria-label="Order"]')!);
  assert.equal(ui.button("Woken", card())!.disabled, true, "still paused in the other order");
  await ui.click("By project", ui.host.querySelector('main.desk [aria-label="Order"]')!);
  // Each click and what it came to, for supervision statistics: two refused with nothing typed, then one sent.
  await ui.until(() => listRows(f.hive, "needs_you_wake_ups").length === 3, "the wake-ups are recorded");
  assert.deepEqual(listRows(f.hive, "needs_you_wake_ups", { orderBy: "seq" }).map(row => row.outcome), ["refused", "refused", "sent"]);
  assert.ok(listRows(f.hive, "needs_you_wake_ups").every(row => String(row.episode_id).startsWith(`stalled:${f.atlas.id}:`)));
  const sent = Number(listRows(f.hive, "needs_you_wake_ups", { orderBy: "seq" })[2]!.at);
  assert.ok(sent >= clicked && sent < answered, "recorded at the click, not when the broker answered");

  // Listening again, the agent leaves the view.
  f.hive.activity.waitStarted(f.atlas.id, "session-1");
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => !card(), "the agent that listens again leaves Needs you");
  assert.equal(ui.host.querySelector("main.desk h1 + p")!.textContent, "Nothing needs you.");
  assert.equal(/Nothing (waits|needs)/.test(ui.host.querySelector(".needs-you-stream")!.textContent!), false, "said once, in the header");

  // Statistics opens the supervision view: the episode ended within minutes of the line that was sent.
  await ui.click("Statistics");
  const row = (label: string) => Array.from(ui.host.querySelectorAll('main.desk section[aria-label="Not listening"] tbody tr'))
    .find(entry => entry.querySelector("th")?.textContent === label);
  await ui.until(() => Boolean(row("Ended after a wake-up")), "the supervision view loads");
  assert.equal(location.hash, "#/supervision");
  assert.equal(row("Ended after a wake-up")!.querySelector("td")!.textContent, "1 (100%)");
  assert.equal(row("Wake-ups")!.querySelector("td")!.textContent, "3");
});

test("mounted app: Resume stops a stalled agent's session before Launch agent, and Open terminal shows that session", async t => {
  const f = stalledSeed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector(`main.desk article[aria-label="Not listening: ${f.atlas.name}"]`)!;
  await ui.until(() => Boolean(card()), "the view loads");
  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  const own = { name: "hm-acme-atlas", project: "acme", agent: f.atlas.name, alive: true, attached: 0, createdAt: 0 };
  await ui.fromApp({ type: "sessions", items: [own] });

  await ui.click("Open terminal", card());
  const sheet = () => ui.host.querySelector('[role="dialog"][aria-label="Terminals"]');
  await ui.until(() => Boolean(sheet()), "the Terminals sheet opens");
  assert.match(sheet()!.querySelector(".sheet-head h2")!.textContent!, new RegExp(f.atlas.name), "on the agent's own session");
  // A live session of the same name on a host: the sheet attaches by name, so it closes rather than reach either.
  await ui.fromApp({ type: "sessions", items: [own, { ...own, host: HOST, createdAt: 5_000 }] });
  await ui.until(() => !sheet(), "the sheet closes with a namesake");
  assert.equal(ui.button("Open terminal", card())!.disabled, true, "and Open terminal is off");
  await ui.fromApp({ type: "sessions", items: [own] });
  await ui.click("Open terminal", card());
  await ui.until(() => Boolean(sheet()), "the sheet opens again once the session is the only one of its name");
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
  assert.deepEqual(kill!.sessions, [{ name: "hm-acme-atlas", host: null, createdAt: 0 }], "only the exact session");
  assert.equal(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]'), null, "Launch agent waits for the stop");
  await ui.fromApp(killed(kill!));
  await ui.until(() => Boolean(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]')), "Launch agent opens to resume it");
  // It looks up the agent's last conversation and the account that holds it at once, as Find last conversations does.
  await ui.until(() => ui.requests.some(request => request === "GET /api/ui/agents/conversations"), "the conversation is looked up");
  await ui.until(() => /Found the last conversation of 0 of 1 agents/.test(
    ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]')!.textContent!), "and the sheet says what it found");
});

test("mounted app: Wake up withdraws an open Stop confirmation, and nothing stops the session while the line goes", async t => {
  const f = stalledSeed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector(`main.desk article[aria-label="Not listening: ${f.atlas.name}"]`)!;
  await ui.until(() => Boolean(card()), "the view loads");
  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  await ui.fromApp({ type: "sessions", items: [{ name: "hm-acme-atlas", project: "acme", agent: f.atlas.name, alive: true, attached: 0,
    createdAt: 0 }] });
  await ui.click("Stop session…", card());
  const confirm = ui.button("Confirm stop", card())!;
  assert.equal(confirm.disabled, false);
  await ui.click("Wake up", card());
  await ui.until(() => wakesOf(ui.posted).length === 1, "the wake is sent");
  assert.equal(card().querySelector('[aria-label="Confirm session stop"]'), null, "the confirmation is withdrawn");
  await act(async () => confirm.click());
  await ui.settle();
  for (const label of ["Resume…", "Stop session…"]) assert.equal(ui.button(label, card())!.disabled, true, `${label} waits for the wake`);
  assert.deepEqual(killOf(ui.posted), [], "nothing was stopped");
  await ui.fromApp({ type: "terminal-error", id: wakesOf(ui.posted)[0]!.id, code: "not-ready", stream: null,
    message: `${f.atlas.name} is showing a prompt in its terminal: open it to answer` });
  await ui.until(() => ui.button("Wake up", card())?.disabled === false, "the wake is done");
  assert.equal(ui.button("Stop session…", card())!.disabled, false, "Stop session is back");
});

test("mounted app: Resume waits for the broker's list, and never opens Launch agent beside a stalled agent's session it cannot stop", async t => {
  const f = stalledSeed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector(`main.desk article[aria-label="Not listening: ${f.atlas.name}"]`)!;
  const launch = () => ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]');
  const resume = () => ui.button("Resume…", card())!;
  await ui.until(() => Boolean(card()), "the view loads");
  // Connected, but the broker has not listed its sessions yet: whether the session runs is unknown.
  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  assert.equal(resume().disabled, true);
  assert.match(resume().title, /Hivemind Server has not reported its terminal sessions yet/);
  // The list leaves the session out: the agent still runs somewhere, so Launch agent beside it would start it twice.
  await ui.fromApp({ type: "sessions", items: [] });
  assert.equal(resume().disabled, true);
  assert.match(resume().title, /the broker does not list hm-acme-atlas running/);
  await act(async () => resume().click());
  await ui.settle();
  assert.equal(launch(), null, "nothing opens");
  // Listed as its own, Resume asks to stop it first.
  await ui.fromApp({ type: "sessions", items: [{ name: "hm-acme-atlas", project: "acme", agent: f.atlas.name, alive: true, attached: 0,
    createdAt: 0 }] });
  await ui.click("Resume…", card());
  assert.ok(card().querySelector('[aria-label="Confirm resume"]'), "it asks first");
  assert.equal(launch(), null);
});

test("mounted app: a disconnected agent's Resume waits for the broker's list, and opens Launch agent at once once its session ended", async t => {
  const f = seed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector('main.desk article[aria-label^="Disconnected"]')!;
  const launch = () => ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]');
  await ui.until(() => Boolean(card()), "the view loads");
  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  assert.equal(ui.button("Resume…", card())!.disabled, true, "the list is not known yet");
  await act(async () => ui.button("Resume…", card())!.click());
  await ui.settle();
  assert.equal(launch(), null);
  await ui.fromApp({ type: "sessions", items: [] });
  await ui.click("Resume…", card());
  await ui.until(() => Boolean(launch()), "the session ended: Launch agent opens without a stop");
  assert.deepEqual(killOf(ui.posted), []);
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
  assert.match(settings.textContent!, /Show an agent that is not listening \(mail queued, no wait in flight\) here after/);
  assert.match(settings.textContent!, /Show a disconnected agent's session here after/);
  assert.deepEqual([stalled!.value, disconnected!.value], ["10", "6"]);
  assert.deepEqual(Array.from(stalled!.options).map(option => option.textContent), ["2 minutes", "5 minutes", "10 minutes", "30 minutes", "60 minutes"]);
  await act(async () => {
    stalled!.value = "30";
    stalled!.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  await ui.until(() => f.hive.needsYou.settings().stalledAfterMs === 30 * 60_000, "the threshold is saved");
  await ui.until(() => settings.querySelector('[role="status"]')?.textContent === "Saved.", "and says so beside it");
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

test("mounted app: a bare start that lands on Needs you keeps the project's remembered view", async t => {
  const f = seed();
  const room = f.hive.channels.createChannel(f.brain, { name: "release", type: "public" });
  const views = JSON.stringify({ acme: `/tasks/acme/c/${room.id}` });
  const ui = await mount(t, f.hive, "", f.dir, () => null, { "hivemind-project": "acme", "hivemind-project-views": views,
    "hivemind-task-channels": JSON.stringify({ acme: room.id }) });
  await ui.until(() => location.hash === "#/needs-you", "the bare start lands on Needs you");
  // Past the native start's grace, when the start has settled.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_100)); });
  assert.equal(window.localStorage.getItem("hivemind-project-views"), views,
    "the #general the start passed through on its way is not the project's last view: its filtered Tasks view is");
  assert.equal(window.localStorage.getItem("hivemind-task-channels"), JSON.stringify({ acme: room.id }));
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

const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] });

/**
 * A project whose queue has two merge requests from one worker's task, a task blocked on a permission and one blocked on
 * an authorization, each from its own worker, and no authorization rules.
 */
function queueSeed() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "needs-you-queue-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 }), human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" }).agent;
  const [forge, quill, nova] = [0, 1, 2].map(() => hive.identity.join({ role: "worker", seniority: "mid" }).agent);
  const start = (worker: typeof forge, objective: string) => {
    const task = hive.tasks.assign(brain, { requestId: randomUUID(), worker: worker!.name, contract: contract(objective) }).task as TaskSnapshot;
    hive.tasks.event(worker!, task.id, { requestId: randomUUID(), expectedRevision: hive.tasks.get(human, task.id).revision, action: { type: "accept" } });
    return task;
  };
  const block = (worker: typeof forge, task: TaskSnapshot, action: unknown) => hive.tasks.event(worker!, task.id, { requestId: randomUUID(),
    expectedRevision: hive.tasks.get(human, task.id).revision, action });
  const importer = start(forge, "Ship the importer");
  const merge = (request: string) => hive.questions.ask(forge!, { authorization: { action: "merge_pull_request", request },
    channel: importer.channelId, threadId: importer.id });
  const first = merge("Merge pull request 12 into main"), second = merge("Merge pull request 13 into main");
  const docs = start(quill, "Write the docs");
  block(quill, docs, { type: "block", needed: "Codex refused to run npm install", reason: "permission" });
  const deploy = start(nova, "Deploy the preview");
  block(nova, deploy, { type: "block", needed: "Allow a deploy to staging", reason: "authorization" });
  markInboxRead(hive);
  return { dir, hive, human, brain, forge: forge!, quill: quill!, nova: nova!, importer, docs, deploy, first, second };
}

test("Needs you's queue lists open requests about one action together, under one Approve all", () => {
  const request = (id: string, action: "merge_pull_request" | "push_branch", status: "open" | "answered" = "open") => ({ kind: "question" as const,
    id, since: 1, message: { id, questionSet: { status, authorization: { action, request: id } } } as never });
  const blocked = { kind: "blocked", id: "b" } as never;
  const entries = queueEntries([request("m1", "merge_pull_request"), blocked, request("p1", "push_branch"), request("m2", "merge_pull_request")]);
  assert.deepEqual(entries.map(entry => entry.kind === "batch" ? `batch:${entry.action}:${entry.items.length}` : entry.item.id),
    ["batch:merge_pull_request:2", "m1", "m2", "b", "p1"], "the merges move up to the first one, a lone push stays alone");
  assert.deepEqual(queueEntries([request("m1", "merge_pull_request"), request("m2", "merge_pull_request", "answered")])
    .map(entry => entry.kind), ["item", "item"], "only open requests count");
});

test("mounted app: the keyboard queue moves between cards, approves and denies the focused request, and hands the focus on", async t => {
  const f = queueSeed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const desk = () => ui.host.querySelector("main.desk")!;
  await ui.until(() => desk().querySelectorAll("[data-card]").length === 4, "the view loads");
  assert.match(desk().querySelector(".needs-you-keys")!.textContent!, /j k move between cards · a approve · d deny · o open its thread/);
  const cards = () => Array.from(desk().querySelectorAll<HTMLElement>("[data-card]"));
  const key = async (name: string) => {
    await act(async () => { (document.activeElement ?? document.body).dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true,
      cancelable: true }) as unknown as Event); });
    await ui.settle();
  };
  await key("j");
  assert.equal(document.activeElement, cards()[0], "j starts at the first card");
  await key("j");
  assert.equal(document.activeElement, cards()[1]);
  await key("k");
  assert.equal(document.activeElement, cards()[0]);
  await key("k");
  assert.equal(document.activeElement, cards()[0], "k stops at the first card");

  // a approves the focused request, and the focus goes to the next card instead of the page.
  const merges = cards().filter(card => card.getAttribute("aria-label") === `Authorization from ${f.forge.name}`);
  assert.equal(merges.length, 2);
  const answers = (id: string) => f.hive.messageQueries.getMessageById(id).questionSet!.answers;
  // The two were asked in the same moment, so either may come first: each card is known by its request.
  const [upper, lower] = merges.map(card => card.dataset.card!.slice("question:".length));
  await act(async () => merges[0]!.focus());
  await key("a");
  await ui.until(() => answers(upper!) !== undefined, "a approves");
  assert.deepEqual(answers(upper!), [{ selected: ["Approve"] }]);
  assert.equal(document.activeElement, merges[1], "the next card takes the focus");
  await key("d");
  await ui.until(() => answers(lower!) !== undefined, "d denies");
  assert.deepEqual(answers(lower!), [{ selected: ["Deny"] }]);
  assert.equal(document.activeElement, cards()[cards().indexOf(merges[1]!) + 1]);

  // Typing in a field is typing, not the queue.
  const reply = desk().querySelector(".needs-you-reply input") as unknown as HTMLInputElement;
  await act(async () => reply.focus());
  await key("j");
  assert.equal(document.activeElement, reply);

  // The answered cards leave with the next revision; the focus that was on one of them does not drop to the page.
  await act(async () => merges[1]!.focus());
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => cards().length === 2, "the decided requests leave");
  assert.equal(document.activeElement, cards()[1], "the card now in its place has the focus");

  // o opens the focused card's thread.
  const blocked = cards().find(card => card.getAttribute("aria-label") === "Blocked task: Write the docs")!;
  await act(async () => blocked.focus());
  await key("o");
  assert.equal(location.hash, `#/c/${encodeURIComponent(f.docs.channelId)}/t/${encodeURIComponent(f.docs.id)}`);
});

test("mounted app: two merge requests of a project are approved together, each as its own decision", async t => {
  const f = queueSeed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const desk = () => ui.host.querySelector("main.desk")!;
  await ui.until(() => Boolean(desk().querySelector(".needs-you-batch")), "the view loads");
  const batch = desk().querySelector(".needs-you-batch")!;
  assert.equal(batch.getAttribute("aria-label"), "2 merge requests");
  assert.match(batch.textContent!, /^2 merge requests · Approve all/);
  // The two requests follow the bar.
  const next = [batch.nextElementSibling, batch.nextElementSibling?.nextElementSibling].map(item => item?.getAttribute("aria-label"));
  assert.deepEqual(next, [`Authorization from ${f.forge.name}`, `Authorization from ${f.forge.name}`]);
  await ui.click("Approve all", batch);
  const notice = () => desk().querySelector(".needs-you-notice");
  await ui.until(() => (notice()?.textContent ?? "").startsWith("Approved 2 merge requests in acme."), "both are approved, and it says so at the top");
  await ui.until(() => !desk().querySelector(".needs-you-batch"), "the requests and their bar leave the view");
  for (const id of [f.first.id, f.second.id]) {
    const set = f.hive.messageQueries.getMessageById(id).questionSet!;
    assert.deepEqual(set.answers, [{ selected: ["Approve"] }]);
    assert.equal(f.hive.messageQueries.getMessageById(set.answerMessageId!).questionAnswer!.authorization!.decision, "approved");
  }
  assert.equal(new Set([f.first.id, f.second.id].map(id => f.hive.messageQueries.getMessageById(id).questionSet!.answerMessageId)).size, 2,
    "two decisions, one per request");
});

test("mounted app: a blocked card says why, with the matching fix, a reply to its worker, and Ask <brain>", async t => {
  const f = queueSeed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const desk = () => ui.host.querySelector("main.desk")!;
  const card = (objective: string) => desk().querySelector(`article[aria-label="Blocked task: ${objective}"]`)!;
  await ui.until(() => Boolean(card("Write the docs")), "the view loads");
  assert.equal(desk().querySelector(".needs-you-rules-hint")!.textContent, "acme asks you for every merge, push and PR · Set up rules");

  assert.equal(card("Write the docs").querySelector(".tone-chip")!.textContent, "Blocked · Permissions");
  assert.equal(card("Write the docs").querySelector(".needs-you-fix")!.textContent, "Permission maximum in acme: Read-only · Change…");
  assert.equal(card("Deploy the preview").querySelector(".tone-chip")!.textContent, "Blocked · Human authorization");
  assert.equal(card("Deploy the preview").querySelector(".needs-you-fix")!.textContent, "No authorization rules in acme · Authorization rules");
  assert.ok(ui.button(`Ask ${f.brain.name}`, card("Write the docs")), "Message brain is Ask <brain>");

  // Change… opens the project's settings at its permission maximum; Authorization rules opens the rules.
  await ui.click("Change…", card("Write the docs"));
  await ui.until(() => Boolean(ui.host.querySelector(".modal form.sheet")), "Project settings opens");
  assert.match(ui.host.querySelector(".modal form.sheet")!.textContent!, /Permission maximum/);
  await ui.click("Cancel", ui.host.querySelector(".modal")!);
  await ui.click("Authorization rules", card("Deploy the preview"));
  await ui.until(() => Boolean(ui.host.querySelector('[role="dialog"][aria-label="Authorization rules for acme"]')), "the rules open");
  await ui.click("Close", ui.host.querySelector('[role="dialog"]')!);

  // A reply goes into the task thread, addressed to the worker; the brain reads it there.
  const reply = card("Write the docs").querySelector(".needs-you-reply input") as unknown as HTMLInputElement;
  assert.equal(reply.getAttribute("placeholder"), `Reply to ${f.quill.name}…`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(reply, "Use npm ci instead, it is allowed");
    reply.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  });
  await ui.click("Send", card("Write the docs"));
  await ui.until(() => /Sent to .* in the task thread/.test(card("Write the docs").textContent!), "the reply is sent");
  const sent = f.hive.messageQueries.loadMessagesByIds([String(findRow(f.hive, "messages", { body: "Use npm ci instead, it is allowed" }, "id")!.id)])[0]!;
  assert.deepEqual([sent.channelId, sent.threadId, sent.recipientIds], [f.docs.channelId, f.docs.id, [f.quill.id]]);
  assert.equal(f.hive.delivery.isFor(f.quill, sent), true, "it wakes the worker");
});

test("mounted app: a block without a word says so, and Approve and always allow from Needs you keeps its notice after the card leaves", async t => {
  const f = queueSeed();
  // A block recorded without its words, as older task history has.
  const block = listRows(f.hive, "task_events", { where: { task_id: f.docs.id } })
    .find(row => (JSON.parse(String(row.envelope)) as { action: { type: string } }).action.type === "block")!;
  const envelope = JSON.parse(String(block.envelope)) as { action: Record<string, unknown> };
  updateRows(f.hive, "task_events", { envelope: JSON.stringify({ ...envelope, action: { type: "block", needed: "" } }) },
    { message_id: String(block.message_id) });
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const desk = () => ui.host.querySelector("main.desk")!;
  await ui.until(() => Boolean(desk().querySelector('article[aria-label="Blocked task: Write the docs"]')), "the view loads");
  assert.equal(desk().querySelector('article[aria-label="Blocked task: Write the docs"] .needs-you-needed')!.textContent,
    `${f.quill.name} blocked without saying why. Open the thread to see what it was doing.`);

  const request = () => desk().querySelector(`article[aria-label="Authorization from ${f.forge.name}"]`)!;
  await ui.click("Approve and always allow in acme", request());
  await ui.until(() => Boolean(desk().querySelector(".needs-you-notice")), "the notice is shown");
  const project = f.hive.projects.listProjects()[0]!;
  assert.deepEqual(f.hive.authorization.get(project.id).rules, [{ action: "merge_pull_request", decision: "allow", requireCiGreen: true,
    requireBrainAccepted: true }]);
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => !desk().querySelector(".needs-you-rules-hint"), "the project has a rule now");
  assert.match(desk().querySelector(".needs-you-notice")!.textContent!, /^Rule added in acme: merges allowed when CI is green/,
    "the notice stays at the top after its card left");
  await act(async () => (desk().querySelector('.needs-you-notice button[aria-label="Dismiss"]') as HTMLButtonElement).click());
  assert.equal(desk().querySelector(".needs-you-notice"), null);
});

test("mounted app: Approve and always allow whose card leaves while the rule saves leaves its notice, and Undo works", async t => {
  const f = queueSeed();
  let release = () => {}, holding = false;
  const held = new Promise<void>(resolve => { release = resolve; });
  const ui = await mount(t, f.hive, "#/needs-you", f.dir, url => holding && url.endsWith("/authorization-rules") ? held : null);
  const desk = () => ui.host.querySelector("main.desk")!;
  const card = (id: string) => desk().querySelector(`[data-card="question:${id}"]`);
  await ui.until(() => Boolean(card(f.first.id)), "the view loads");
  const project = f.hive.projects.listProjects()[0]!;
  holding = true;
  await ui.click("Approve and always allow in acme", card(f.first.id)!);
  await ui.until(() => f.hive.messageQueries.getMessageById(f.first.id).questionSet!.status === "answered", "the approval goes through");
  // The next revision takes the decided card away while the rule is still being saved.
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => !card(f.first.id), "the card leaves");
  assert.equal(desk().querySelector(".needs-you-notice"), null, "no notice before the save answers");
  holding = false;
  release();
  await ui.until(() => (desk().querySelector(".needs-you-notice")?.textContent ?? "").startsWith("Rule added in acme: merges allowed"),
    "the notice comes once the save answers, at the top of the view");
  assert.equal(f.hive.authorization.get(project.id).rules.length, 1);
  await ui.click("Undo", desk().querySelector(".needs-you-notice")!);
  await ui.until(() => f.hive.authorization.get(project.id).rules.length === 0, "Undo puts the rules back");
});

/** The keyboard and the cards of a mounted Needs you. */
function queueKeys(ui: Awaited<ReturnType<typeof mount>>) {
  const desk = () => ui.host.querySelector("main.desk")!;
  const cards = () => Array.from(desk().querySelectorAll<HTMLElement>("[data-card]"));
  const key = async (name: string, repeat = false) => {
    await act(async () => { (document.activeElement ?? document.body).dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true,
      cancelable: true, repeat }) as unknown as Event); });
    await ui.settle();
  };
  return { desk, cards, key };
}

test("mounted app: a key held down decides one request, never the next card's; only j and k repeat", async t => {
  const f = queueSeed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const { cards, key } = queueKeys(ui);
  await ui.until(() => cards().length === 4, "the view loads");
  const answers = (id: string) => f.hive.messageQueries.getMessageById(id).questionSet!.answers;
  const merges = cards().filter(card => card.getAttribute("aria-label") === `Authorization from ${f.forge.name}`);
  const [upper, lower] = merges.map(card => card.dataset.card!.slice("question:".length));
  await act(async () => merges[0]!.focus());
  await key("a");
  await ui.until(() => answers(upper!) !== undefined, "a approves");
  assert.equal(document.activeElement, merges[1], "the focus moved on to the next request");
  // The key is still down: its repeats reach the next card, which they must not decide.
  await key("a", true);
  await key("d", true);
  await key("o", true);
  assert.equal(answers(lower!), undefined, "a repeat decides nothing");
  assert.equal(location.hash, "#/needs-you", "nor opens anything");
  await key("j", true);
  assert.equal(document.activeElement, cards()[cards().indexOf(merges[1]!) + 1], "j repeats");
});

test("mounted app: a request decided out of its group hands the focus to the card that was next to it, not to another action", async t => {
  const f = queueSeed();
  for (const { id } of [f.first, f.second]) f.hive.questions.answer(f.human, id, { answers: [{ selected: ["Approve"] }] });
  const pause = () => new Promise(resolve => setTimeout(resolve, 5));
  const ask = async (action: "merge_pull_request" | "push_branch", request: string) => {
    await pause();
    return f.hive.questions.ask(f.forge, { authorization: { action, request }, channel: f.importer.channelId, threadId: f.importer.id });
  };
  // Asked in this order: a merge, a push, another merge. Shown grouped: both merges under one bar, then the push.
  const merge1 = await ask("merge_pull_request", "Merge pull request 21 into main");
  const push = await ask("push_branch", "Push the importer branch");
  const merge2 = await ask("merge_pull_request", "Merge pull request 22 into main");
  let release = () => {}, holding = true;
  const held = new Promise<void>(resolve => { release = resolve; });
  const ui = await mount(t, f.hive, "#/needs-you", f.dir, url => holding && url.endsWith("/answer") ? held : null);
  const { desk, cards, key } = queueKeys(ui);
  const card = (id: string) => desk().querySelector<HTMLElement>(`[data-card="question:${id}"]`)!;
  await ui.until(() => Boolean(desk().querySelector(".needs-you-batch")), "the view loads");
  const order = () => cards().map(entry => entry.dataset.card);
  const shown = order();
  assert.equal(shown.indexOf(`question:${merge2.id}`), shown.indexOf(`question:${merge1.id}`) + 1, "the merges are together");
  await act(async () => card(merge1.id).focus());
  await key("a");
  // Decided on its card, the first merge leaves the group: the list is back in the order asked while the answer is on its way.
  assert.equal(order().indexOf(`question:${push.id}`), order().indexOf(`question:${merge1.id}`) + 1);
  holding = false;
  release();
  const answers = (id: string) => f.hive.messageQueries.getMessageById(id).questionSet!.answers;
  await ui.until(() => card(merge1.id).querySelector(".question-decision strong")?.textContent === "Approved", "the approval lands");
  assert.equal(document.activeElement, card(merge2.id), "the focus goes to the merge that was next, not to the push");
  await key("a");
  await ui.until(() => answers(merge2.id) !== undefined, "a approves that merge");
  assert.equal(answers(push.id), undefined, "the push is not approved");
});

test("mounted app: a decision that lands while Human types elsewhere leaves the focus there, and a field that leaves the view takes no key with it", async t => {
  const f = queueSeed();
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const ui = await mount(t, f.hive, "#/needs-you", f.dir, url => url.startsWith("/api/ui/questions/") && url.endsWith("/answer") ? held : null);
  const { desk, cards, key } = queueKeys(ui);
  await ui.until(() => cards().length === 4, "the view loads");
  const card = (label: string) => desk().querySelector<HTMLElement>(`article[aria-label="${label}"]`)!;
  const merges = cards().filter(entry => entry.getAttribute("aria-label") === `Authorization from ${f.forge.name}`);
  // The two were asked in the same moment, so either may come first: each card is known by its request.
  const lower = merges[1]!.dataset.card!.slice("question:".length);
  await act(async () => merges[0]!.focus());
  await key("a");
  // While the approval is on its way, Human starts a reply to a blocked worker.
  const reply = card("Blocked task: Deploy the preview").querySelector(".needs-you-reply input") as unknown as HTMLInputElement;
  await act(async () => reply.focus());
  release();
  // Embedded in its Needs you card, the decision reads as text with its mark.
  await ui.until(() => merges[0]!.querySelector("section.question-card .question-decision strong")?.textContent === "Approved", "the approval lands");
  assert.equal(document.activeElement, reply, "the focus stays in the field Human is typing in");
  await key("a");
  assert.equal(f.hive.messageQueries.getMessageById(lower).questionSet!.answers, undefined, "typing a is typing");

  // The blocked card leaves while Human types in it (its worker went on): the focus goes to the view, not to a card.
  f.hive.tasks.event(f.nova, f.deploy.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, f.deploy.id).revision,
    action: { type: "accept" } });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => !card("Blocked task: Deploy the preview"), "the block is resolved");
  assert.equal(document.activeElement, desk().querySelector(".needs-you-stream"), "no card has the focus");
  await key("a");
  await key("d");
  assert.equal(f.hive.messageQueries.getMessageById(lower).questionSet!.answers, undefined, "the next a decides nothing");
  await key("j");
  assert.equal(document.activeElement, cards()[0], "j starts the queue again");
});

test("mounted app: Approve all approves exactly the requests it shows: a change of them makes it a new bar, for a new click", async t => {
  const f = queueSeed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const { desk } = queueKeys(ui);
  await ui.until(() => Boolean(desk().querySelector(".needs-you-batch")), "the view loads");
  const bar = () => desk().querySelector(".needs-you-batch")!;
  const old = ui.button("Approve all", bar())!;
  await act(async () => old.focus());
  // The first request is answered elsewhere, and a third one comes: still two, but not the same two.
  f.hive.questions.answer(f.human, f.first.id, { answers: [{ selected: ["Deny"] }] });
  const third = f.hive.questions.ask(f.forge, { authorization: { action: "merge_pull_request", request: "Merge pull request 14 into main" },
    channel: f.importer.channelId, threadId: f.importer.id });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => !desk().querySelector(`[data-card="question:${f.first.id}"]`), "the answered request leaves");
  assert.match(bar().textContent!, /^2 merge requests · Approve all/);
  assert.equal(old.isConnected, false, "the bar Human focused is gone");
  assert.notEqual(document.activeElement, ui.button("Approve all", bar()), "the new bar waits for its own click");
  await ui.click("Approve all", bar());
  await ui.until(() => (desk().querySelector(".needs-you-notice")?.textContent ?? "").startsWith("Approved 2 merge requests in acme."), "both are approved");
  const decision = (id: string) => f.hive.messageQueries.getMessageById(id).questionSet!.answers;
  assert.deepEqual([decision(f.first.id), decision(f.second.id), decision(third.id)],
    [[{ selected: ["Deny"] }], [{ selected: ["Approve"] }], [{ selected: ["Approve"] }]], "the denial elsewhere stands");
});

test("mounted app: Approve all and a card never decide one request twice", async t => {
  const f = queueSeed();
  const third = f.hive.questions.ask(f.forge, { authorization: { action: "merge_pull_request", request: "Merge pull request 14 into main" },
    channel: f.importer.channelId, threadId: f.importer.id });
  let release = () => {}, holding = false;
  const held = new Promise<void>(resolve => { release = resolve; });
  const ui = await mount(t, f.hive, "#/needs-you", f.dir, url => holding && url.endsWith("/answer") ? held : null);
  const { desk, key } = queueKeys(ui);
  await ui.until(() => Boolean(desk().querySelector(".needs-you-batch")), "the view loads");
  const card = (id: string) => desk().querySelector<HTMLElement>(`[data-card="question:${id}"]`)!;
  const bar = () => desk().querySelector(".needs-you-batch")!;
  assert.match(bar().textContent!, /^3 merge requests/);
  // Approved on its card, a request leaves the bar at once, before the next revision.
  await ui.click("Approve", card(f.first.id));
  assert.match(bar().textContent!, /^2 merge requests · Approve all/);
  // While Approve all decides the other two (the first of them on its way), their cards decide nothing, by click or by key.
  holding = true;
  await act(async () => ui.button("Approve all", bar())!.click());
  await ui.settle();
  for (const id of [f.second.id, third.id]) assert.equal(ui.button("Deny", card(id))!.disabled, true, id);
  for (const id of [f.second.id, third.id]) {
    await act(async () => card(id).focus());
    await key("d");
  }
  release();
  await ui.until(() => (desk().querySelector(".needs-you-notice")?.textContent ?? "").startsWith("Approved 2 merge requests in acme."),
    "Approve all is done");
  assert.equal(desk().querySelector(".needs-you-notice .inline-err"), null, "nothing was refused");
  for (const id of [f.first.id, f.second.id, third.id])
    assert.deepEqual(f.hive.messageQueries.getMessageById(id).questionSet!.answers, [{ selected: ["Approve"] }], id);
});

test("mounted app: an answer sent from Needs you carries Human's files, in order, to the agent that asked", async t => {
  const f = seed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector('main.desk article[aria-label^="Question"]')!;
  await ui.until(() => Boolean(card()?.querySelector("section.question-card")), "the view loads");
  const picker = card().querySelector(".card-actions input[type=file]") as unknown as HTMLInputElement;
  await act(async () => {
    Object.defineProperty(picker, "files", { configurable: true, value: ["plan.txt", "screen.png"].map(name =>
      new File([`bytes of ${name}`], name, { type: name.endsWith(".png") ? "image/png" : "text/plain" })) });
    picker.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  const option = Array.from(card().querySelectorAll("label")).find(item => item.querySelector("strong")?.textContent === "Hold")!
    .querySelector("input") as unknown as HTMLInputElement;
  await act(async () => option.click());
  await act(async () => card().querySelector("form")!.dispatchEvent(
    new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event));
  await ui.until(() => f.hive.messageQueries.getMessageById(f.asked.id).questionSet?.status === "answered", "the answer is sent");
  const uploads = ui.requests.filter(request => request === "POST /api/ui/files").length;
  assert.equal(uploads, 2, "each file uploaded once");
  const set = f.hive.messageQueries.getMessageById(f.asked.id).questionSet!;
  assert.deepEqual(set.answerAttachments!.map(file => file.name), ["plan.txt", "screen.png"]);
  // The reply the brain receives carries them, in the order Human attached them.
  const answer = f.hive.messageQueries.loadMessagesByIds([set.answerMessageId!])[0]!;
  assert.deepEqual(answer.attachments!.map(file => file.name), ["plan.txt", "screen.png"]);
  assert.deepEqual(answer.attachments!.map(file => file.id), set.answerAttachments!.map(file => file.id));
});

test("mounted app: a card or Approve all loaded before its thread moved decides nothing in the new conversation", async t => {
  const f = queueSeed();
  // The brain that assigned the task asks in its thread: it stays a member wherever the thread goes, so its requests stay open.
  const push = (request: string) => f.hive.questions.ask(f.brain, { authorization: { action: "push_branch", request },
    channel: f.importer.channelId, threadId: f.importer.id });
  const pushes = [push("Push the importer branch"), push("Push the importer fixes")];
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const { desk } = queueKeys(ui);
  const bar = () => Array.from(desk().querySelectorAll(".needs-you-batch")).find(item => /push requests/.test(item.textContent!))!;
  const card = (id: string) => desk().querySelector<HTMLElement>(`[data-card="question:${id}"]`)!;
  await ui.until(() => Boolean(bar()) && Boolean(card(pushes[0]!.id)), "the view loads");
  // The thread moves to a replacement worker's private channel; the view has not heard of it yet.
  const replacement = f.hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  const moved = f.hive.channels.createChannel(f.brain, { name: "replacement", type: "private", memberNames: [replacement.name] });
  f.hive.messages.moveTaskThread(f.importer.id, f.importer.channelId, moved.id);
  assert.equal(f.hive.messageQueries.loadMessagesByIds([pushes[0]!.id])[0]!.questionSet!.status, "open");
  const decisions = () => listRows(f.hive, "messages", { where: { event_type: "decision" } }).length;

  await ui.click("Approve", card(pushes[0]!.id));
  await ui.until(() => /moved to another conversation/.test(card(pushes[0]!.id).textContent!), "the card's decision is refused");
  await ui.click("Approve all", bar());
  await ui.until(() => (desk().querySelector(".needs-you-notice")?.textContent ?? "")
    .startsWith("Approved 0 push requests in acme; 2 could not be approved."), "Approve all's are refused");
  for (const { id } of pushes) assert.equal(f.hive.messageQueries.getMessageById(id).questionSet!.answers, undefined, id);
  assert.equal(decisions(), 0, "no decision in the new conversation");
});

test("mounted app: requests loaded with Show more join the inline ones, under one bar and the keys, also while the list moves", async t => {
  const f = queueSeed();
  // 22 open push requests, more than the 20 listed inline: the merges go first, so the pushes are the newest sets.
  f.hive.questions.answer(f.human, f.first.id, { answers: [{ selected: ["Approve"] }] });
  f.hive.questions.answer(f.human, f.second.id, { answers: [{ selected: ["Approve"] }] });
  const push = (agent: typeof f.forge, n: number) => f.hive.questions.ask(agent, { authorization: { action: "push_branch", request: `Push branch ${n}` },
    ...(agent === f.forge ? { channel: f.importer.channelId, threadId: f.importer.id } : {}) });
  const pushes = Array.from({ length: 22 }, (_, n) => push(n < 11 ? f.forge : f.brain, n + 1));
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const { desk, key } = queueKeys(ui);
  const requests = () => desk().querySelectorAll('article[aria-label^="Authorization from"]').length;
  await ui.until(() => requests() === 20, "the view lists 20 inline");
  const bar = () => desk().querySelector(".needs-you-batch")!;
  assert.match(bar().textContent!, /^20 push requests/);
  await ui.click("Show more");
  await ui.until(() => requests() === 22, "Show more loads the rest");
  assert.match(bar().textContent!, /^22 push requests/, "one bar over every loaded request");
  assert.equal(new Set(Array.from(desk().querySelectorAll("[data-card]")).map(card => card.getAttribute("data-card"))).size,
    desk().querySelectorAll("[data-card]").length, "each card once");

  // The first is answered elsewhere: the 21st moves into the inline list while the loaded page still holds it.
  f.hive.questions.answer(f.human, pushes[0]!.id, { answers: [{ selected: ["Deny"] }] });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => requests() === 21 && bar().textContent!.startsWith("21 push requests"), "the answered one leaves, the rest stay once");
  const moved = desk().querySelector<HTMLElement>(`[data-card="question:${pushes[20]!.id}"]`)!;
  await act(async () => moved.focus());
  await key("a");
  await ui.until(() => f.hive.messageQueries.getMessageById(pushes[20]!.id).questionSet!.answers !== undefined, "a approves the moved card");
  assert.deepEqual(f.hive.messageQueries.getMessageById(pushes[20]!.id).questionSet!.answers, [{ selected: ["Approve"] }]);
});

test("mounted app: a failed reload of the sets loaded with Show more says so, keeps what is new findable, and loads them again", async t => {
  const f = queueSeed();
  f.hive.questions.answer(f.human, f.first.id, { answers: [{ selected: ["Approve"] }] });
  f.hive.questions.answer(f.human, f.second.id, { answers: [{ selected: ["Approve"] }] });
  // 21 open push requests: 20 inline, one loaded with Show more, which is then the last.
  const push = (agent: typeof f.forge, n: number) => f.hive.questions.ask(agent, { authorization: { action: "push_branch", request: `Push branch ${n}` },
    ...(agent === f.forge ? { channel: f.importer.channelId, threadId: f.importer.id } : {}) });
  for (let n = 0; n < 21; n++) push(n < 11 ? f.forge : f.brain, n + 1);
  let failing = false;
  const ui = await mount(t, f.hive, "#/needs-you", f.dir, url =>
    failing && url.startsWith("/api/ui/questions?") ? Promise.reject(new TypeError("Load failed")) : null);
  const { desk } = queueKeys(ui);
  const requests = () => desk().querySelectorAll('article[aria-label^="Authorization from"]').length;
  const questions = () => desk().querySelectorAll('article[aria-label^="Question from"]').length;
  const more = () => desk().querySelector(".needs-you-more")?.textContent ?? null;
  const alert = () => desk().querySelector('.needs-you-group [role="alert"]')?.textContent ?? null;
  await ui.until(() => requests() === 20, "the view lists 20 inline");
  await ui.click("Show more");
  await ui.until(() => requests() === 21 && more() === null, "Show more loads the last one");

  // A new question set comes, and the reload of the loaded page fails: the view says so, and the new set stays findable.
  failing = true;
  f.hive.questions.ask(f.quill, { questions: [{ question: "Which docs site?", header: "Docs", options: [
    { label: "Astro", description: "Static" }, { label: "Docusaurus", description: "React" }] }], channel: f.docs.channelId, threadId: f.docs.id });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => /Could not load more question sets: Load failed/.test(alert() ?? ""), "the failed reload is shown");
  assert.match(more() ?? "", /^1 more question set waiting\. Show more$/, "what is left is offered again");
  assert.ok(Array.from(desk().querySelectorAll('[aria-label="Item type"] button')).some(item => item.textContent === "Questions"),
    "the new kind has its chip");
  failing = false;
  await ui.click("Show more");
  await ui.until(() => questions() === 1 && requests() === 21 && more() === null && alert() === null, "loaded again from the inline ones");

  // The loaded request is answered elsewhere and the reload fails again: nothing counts as left, yet Retry loads them again.
  const last = Array.from(desk().querySelectorAll<HTMLElement>('article[aria-label^="Authorization from"]')).at(-1)!.dataset.card!;
  f.hive.questions.answer(f.human, last.slice("question:".length), { answers: [{ selected: ["Deny"] }] });
  failing = true;
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => /Could not load more question sets/.test(alert() ?? ""), "the failed reload is shown");
  failing = false;
  await ui.click("Retry", desk().querySelector(".needs-you-group")!);
  await ui.until(() => requests() === 20 && alert() === null, "the answered request leaves");
});

test("mounted app: a rule drafted for a project that is then deleted never shows in another project's rules", async t => {
  const f = queueSeed();
  const gamma = f.hive.projects.createProject(f.human, { name: "Gamma", slug: "gamma" });
  const asker = f.hive.identity.join({ role: "brain", project: "gamma" }).agent;
  f.hive.questions.ask(asker, { authorization: { action: "other", request: "Rotate the Gamma deploy key" } });
  markInboxRead(f.hive);
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const desk = () => ui.host.querySelector("main.desk")!;
  const group = () => desk().querySelector('section[aria-label="Gamma"]');
  const sheet = (name: string) => ui.host.querySelector(`[role="dialog"][aria-label="Authorization rules for ${name}"]`);
  const drafted = (scope: Element | null) => Array.from(scope?.querySelectorAll("input") ?? [])
    .some(input => (input as unknown as HTMLInputElement).value === "Rotate the Gamma deploy key");
  await ui.until(() => Boolean(group()?.querySelector("section.question-card")), "the view loads");
  await ui.click("Approve and add a rule…", group()!);
  await ui.until(() => drafted(sheet("Gamma")), "Gamma's rules open with the request drafted");

  // Gamma is deleted in another window while its sheet is open: the sheet goes, and its draft with it.
  updateRows(f.hive, "agents", { online: 0 }, { id: asker.id });
  f.hive.projects.deleteProject(f.human, gamma.slug);
  await ui.deliver();
  await ui.until(() => !sheet("Gamma"), "the sheet goes with its project");

  // acme's rules, opened from its settings, hold nothing of Gamma's.
  await ui.click("Change…", desk().querySelector('article[aria-label="Blocked task: Write the docs"]')!);
  await ui.until(() => Boolean(ui.host.querySelector(".modal form.sheet")), "Project settings opens");
  // The summary row ("Authorization rules · No rules…") opens them, once it has read them.
  const rulesRow = () => Array.from(ui.host.querySelectorAll("button.settings-summary"))
    .find(item => item.textContent?.startsWith("Authorization rules")) as unknown as HTMLButtonElement | undefined;
  await ui.until(() => Boolean(rulesRow()), "the rules row shows");
  await act(async () => rulesRow()!.click());
  await ui.settle();
  await ui.until(() => Boolean(sheet("acme")?.querySelector('[role="status"], .help-p')) && !sheet("acme")!.textContent!.includes("Loading"),
    "acme's rules open");
  assert.equal(drafted(sheet("acme")), false, "no draft from Gamma");
  assert.equal(sheet("acme")!.querySelectorAll(".authorization-rule").length, 0);
});

test("mounted app: a reply sent again after its answer was lost is posted once", async t => {
  const f = queueSeed();
  let lose = true;
  const ui = await mount(t, f.hive, "#/needs-you", f.dir, url => {
    if (!lose || url !== `/api/ui/channels/${encodeURIComponent(f.docs.channelId)}/messages`) return null;
    lose = false;
    return Promise.reject(new TypeError("Load failed"));
  });
  const card = () => ui.host.querySelector('main.desk article[aria-label="Blocked task: Write the docs"]')!;
  await ui.until(() => Boolean(card()), "the view loads");
  const reply = card().querySelector(".needs-you-reply input") as unknown as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(reply, "Use npm ci instead");
    reply.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  });
  await ui.click("Send", card());
  await ui.until(() => /Not sent: Load failed/.test(card().textContent!), "the answer is lost, though the reply was posted");
  await ui.click("Send", card());
  await ui.until(() => /Sent to .* in the task thread/.test(card().textContent!), "sent again");
  assert.equal(listRows(f.hive, "messages", { where: { body: "Use npm ci instead" } }).length, 1, "posted once");
});

test("mounted app: a threshold shows the value saved beside Saved., though the view cannot reload, and a failed save puts it back", async t => {
  const f = stalledSeed(false);
  let refreshes = true, saves = true;
  const offline = () => Promise.reject(new Error("Hivemind Server is restarting"));
  const ui = await mount(t, f.hive, "#/needs-you", f.dir, url =>
    !refreshes && url === "/api/ui/needs-you" ? offline() : !saves && url === "/api/ui/needs-you/settings" ? offline() : null);
  const settings = () => ui.host.querySelector('section[aria-label="Needs you settings"]');
  await ui.until(() => Boolean(settings()), "the view loads");
  const disconnected = () => settings()!.querySelectorAll("select")[1] as unknown as HTMLSelectElement;
  const choose = (value: string) => act(async () => {
    disconnected().value = value;
    disconnected().dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  const saved = () => settings()!.querySelector('[role="status"]')?.textContent ?? null;

  // The save answers; the view's reload after it does not.
  refreshes = false;
  await choose("12");
  await ui.until(() => saved() === "Saved.", "the save says so");
  assert.equal(f.hive.needsYou.settings().disconnectedAfterMs, 12 * HOUR);
  await ui.settle();
  assert.equal(disconnected().value, "12", "Saved. stands beside the value saved, not the view's older one");
  assert.equal(disconnected().disabled, false, "the next save may start");

  // The save's answer is lost: the select shows the value last saved again, and says what to do.
  refreshes = true; saves = false;
  await choose("24");
  await ui.until(() => /Could not save the setting: Hivemind Server is restarting\. Choose the value again to retry\./
    .test(settings()!.textContent!), "the failure is shown");
  assert.equal(disconnected().value, "12");
  assert.equal(saved(), null, "no Saved. beside a value that did not save");
});

test("mounted app: an agent waiting at a prompt in its terminal is listed with the prompt's words, Open terminal shows it, and Resume stops it first", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "needs-you-prompt-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 });
  const forge = hive.identity.join({ role: "worker", seniority: "mid", terminalSession: "hm-acme-forge" }).agent;
  markInboxRead(hive);
  hive.activity.action(forge.id, Date.now() - 60_000);
  hive.terminalSessions.replace({ sessions: [{ name: "hm-acme-forge", project: "acme", agent: forge.name, createdAt: 0 }] });
  hive.activity.promptReported(forge.id, "Claude needs your permission to use Bash");
  const ui = await mount(t, hive, "#/needs-you", dir);
  const card = () => ui.host.querySelector(`main.desk article[aria-label="Waiting at its terminal: ${forge.name}"]`)!;
  await ui.until(() => Boolean(card()), "the view loads");
  assert.equal(card().querySelector(".needs-you-prompt")!.textContent, "Claude needs your permission to use Bash");
  assert.match(card().textContent!, /Reported by its session, not read on its screen yet · Session hm-acme-forge/,
    "the hook's word is the session's own until the broker reads it");
  assert.equal(ui.button("Wake up", card()), undefined, "nothing is typed into a prompt: its answer is Human's");
  for (const label of ["Open terminal", "Resume…"]) assert.equal(ui.button(label, card())!.disabled, true, `${label}: no broker yet`);

  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  await ui.fromApp({ type: "sessions", items: [{ name: "hm-acme-forge", project: "acme", agent: forge.name, alive: true, attached: 0, createdAt: 0 }] });
  for (const label of ["Open terminal", "Resume…"]) assert.equal(ui.button(label, card())!.disabled, false, label);
  await ui.click("Open terminal", card());
  const sheet = () => ui.host.querySelector('[role="dialog"][aria-label="Terminals"]');
  await ui.until(() => Boolean(sheet()), "the Terminals sheet opens");
  assert.match(sheet()!.querySelector(".sheet-head h2")!.textContent!, new RegExp(forge.name), "on the agent's own session");
  await act(async () => (sheet()!.querySelector('button[aria-label="Close dialog"]') as HTMLButtonElement | null)?.click());
  await ui.settle();

  // The broker read the screen meanwhile: its words are shown in place of the hook's.
  hive.needsYou.recordPromptChecks({ results: [{ agentId: forge.id, session: { name: "hm-acme-forge", createdAt: 0 }, state: "prompt",
    rule: "prompt.do-you-want", text: "Bash command\nnpm publish\nDo you want to proceed?\n❯ 1. Yes", at: Date.now() }] });
  await ui.deliver();
  await ui.until(() => /Read on its screen/.test(card().textContent!), "the screen's words");
  assert.equal(card().querySelector(".needs-you-prompt")!.textContent, "Bash command\nnpm publish\nDo you want to proceed?\n❯ 1. Yes");

  // Answered at the terminal while Human was asked, and the agent works on in the same session: the server no longer
  // lists the wait, though the page has not heard yet. Nothing is stopped.
  await ui.click("Resume…", card());
  hive.activity.action(forge.id);
  await ui.click("Stop and resume", card());
  await ui.until(() => /no longer waiting at that prompt; nothing was stopped/.test(card()?.textContent ?? ""), "the stop is refused");
  assert.equal(killOf(ui.posted).length, 0);

  // Another prompt: Resume stops the session first, once the server still lists this very wait on it.
  hive.activity.promptReported(forge.id, "Claude needs your permission to use Write");
  hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => card()?.querySelector(".needs-you-prompt")?.textContent === "Claude needs your permission to use Write", "the new prompt");
  await ui.click("Resume…", card());
  assert.match(card().querySelector('[aria-label="Confirm resume"]')!.textContent!,
    new RegExp(`Resuming stops hm-acme-forge first, then opens Launch agent for ${forge.name}`));
  await ui.click("Stop and resume", card());
  await ui.until(() => killOf(ui.posted).length === 1, "the kill is sent");
  assert.deepEqual(killOf(ui.posted)[0]!.sessions, [{ name: "hm-acme-forge", host: null, createdAt: 0 }]);
  await ui.fromApp(killed(killOf(ui.posted)[0]!));
  await ui.until(() => Boolean(ui.host.querySelector('[role="dialog"][aria-label="Launch agent"]')), "Launch agent opens to resume it");

  // The agent acts again (Human answered the prompt): the server publishes the agent though its activity may not change,
  // so its coalesced refresh (serve.ts) moves Needs you on, and the card leaves.
  const published: string[] = [];
  const heard = (agent: { id: string }) => { published.push(agent.id); };
  hive.bus.on("agent", heard);
  hive.activity.action(forge.id);
  hive.bus.off("agent", heard);
  assert.deepEqual(published, [forge.id]);
  hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => !card(), "the item leaves");
});

test("mounted app: a launch no agent joined from is listed with why, Open terminal shows that very session, and a join takes it away", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "needs-you-unjoined-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 });
  const started = Math.floor((Date.now() - 10 * 60_000) / 1000) * 1000;
  const session = { name: "hm-acme-new-1", createdAt: started };
  hive.terminalSessions.replace({ sessions: [{ ...session, project: "acme", agent: null }] });
  hive.needsYou.recordPromptChecks({ results: [], unjoined: [{ session, state: "login", rule: "login.not-logged-in",
    text: "⎿ Not logged in · Please run /login", at: Date.now() }] });
  const ui = await mount(t, hive, "#/needs-you", dir);
  const card = () => ui.host.querySelector('main.desk article[aria-label="Not joined: A new agent"]');
  await ui.until(() => Boolean(card()), "the view loads");
  assert.equal(card()!.querySelector("h3")!.textContent, "A new agent has not joined");
  assert.match(card()!.textContent!, /Its terminal shows a login problem:/);
  assert.equal(card()!.querySelector(".needs-you-prompt")!.textContent, "⎿ Not logged in · Please run /login");
  assert.match(card()!.textContent!, /Read on its screen · Session hm-acme-new-1/);
  assert.ok(ui.button("Not joined"), "a filter chip of its own");
  assert.equal(ui.button("Open agent", card()!), undefined, "a new agent's launch has no agent to open");
  assert.equal(ui.button("Wake up", card()!), undefined, "nothing is typed from here");
  assert.equal(ui.button("Open terminal", card()!)!.disabled, true, "no broker yet");
  assert.match(card()!.textContent!, /Open terminal: Hivemind Server's terminal broker is not connected/);

  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  await ui.fromApp({ type: "sessions", items: [{ ...session, project: "acme", agent: null, alive: true, attached: 0 }] });
  assert.equal(ui.button("Open terminal", card()!)!.disabled, false);
  assert.ok(ui.button("Open terminal", card()!)!.classList.contains("btn-primary"), "its one primary action");
  await ui.click("Open terminal", card()!);
  const sheet = () => ui.host.querySelector('[role="dialog"][aria-label="Terminals"]');
  await ui.until(() => Boolean(sheet()), "the Terminals sheet opens");
  assert.equal(sheet()!.querySelector(".sheet-head code")!.textContent, "hm-acme-new-1", "on that session");
  await act(async () => (sheet()!.querySelector('button[aria-label="Close dialog"]') as HTMLButtonElement | null)?.click());
  await ui.settle();
  // A session made again under the name is another one: Open terminal never shows it in this one's place.
  await ui.fromApp({ type: "sessions", items: [{ ...session, createdAt: started + 1_000, project: "acme", agent: null, alive: true, attached: 0 }] });
  assert.equal(ui.button("Open terminal", card()!)!.disabled, true);

  // An agent joins from it at last: the card leaves.
  hive.identity.join({ role: "worker", seniority: "mid", terminalSession: "hm-acme-new-1" });
  hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => !card(), "the item leaves");
});
