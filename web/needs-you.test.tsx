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
import { createApp } from "../src/server/app.ts";
import { Hive } from "../src/server/hive.ts";
import { markInboxRead, updateRows } from "../src/server/test-fixtures.ts";
import { App } from "./App.tsx";
import { appLinks, TERMINAL_EVENT, type NativeMessage } from "./native-bridge.ts";
import { needsYouGroups, runningLine, WAKE_PAUSE_MS } from "./NeedsYou.tsx";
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
  project: { id: slug, slug, name: slug.toUpperCase() }, items: [], moreQuestions: 0, jobs: [],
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
  assert.match(desk().querySelector("h1 + p")!.textContent!, /4 items wait for you/);

  const card = (label: string) => desk().querySelector(`article[aria-label^="${label}"]`)!;
  assert.match(card("Blocked task").textContent!, new RegExp(`${f.worker.name} needs: Which settings backend should I use\\?`));
  assert.match(card("Host Build Mac").textContent!, /Build Mac cannot be reached.*The SSH connection timed out\./);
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
  await ui.click("Show Hosts Log", card("Host Build Mac"));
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

test("mounted app: a finished job is listed under Finished, not counted; Close job closes it; it is seen once its thread is shown, by any route", async t => {
  const f = seed();
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  const request = f.hive.messages.postMessage(f.human, { channel: dm.id, body: "Please release 2.0" });
  const openJob = (title: string, originMessageId?: string) =>
    f.hive.jobs.event(f.brain, { requestId: randomUUID(), type: "open", title, ...(originMessageId ? { originMessageId } : {}) });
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
  assert.match(desk().querySelector("h1 + p")!.textContent!, /4 items wait for you/);
  const card = (title: string) => finished()?.querySelector(`article[aria-label="Finished job: ${title}"]`);
  assert.match(finished()!.querySelector(".needs-you-group-head p")!.textContent!, /2 jobs done or cancelled/);
  assert.match(card("Release 2.0")!.textContent!, /^Done.*Job Release 2\.0 finished · acme1 of 2 tasks accepted: Write the changelog · 1 cancelled/);
  assert.match(card("Refresh the docs")!.textContent!, /Cancelled.*Cancelled: its task was not accepted\./);
  const result = ui.button("Write the changelog", card("Release 2.0")!)!;
  assert.equal(result.getAttribute("title"), "Result: Changelog merged", "the link goes to the task's thread, where its result is");

  // Close job closes it at the card's revision, and it leaves.
  await ui.click("Close job", card("Refresh the docs")!);
  await ui.until(() => !card("Refresh the docs"), "the closed job leaves the view");
  assert.ok(f.hive.jobs.get(f.human, docs.id).closedAt);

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
  assert.equal(f.hive.jobs.get(f.human, release.id).closedAt, null, "seen, not closed");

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
  await ui.click("Stop…", card());
  assert.ok(card().querySelector('[aria-label="Confirm session stop"]'));
  // Another session took the name meanwhile: the question no longer stands, and Stop no longer applies.
  await listed(5_000);
  await ui.settle();
  assert.equal(card().querySelector('[aria-label="Confirm session stop"]'), null);
  assert.match(card().textContent!, /The session changed while you were asked/);
  assert.equal(ui.button("Stop…", card())!.disabled, true);
  assert.deepEqual(killOf(ui.posted), [], "nothing was sent");

  // Confirmed against the right session, the broker still checks: a refusal is reported and nothing else happens.
  await listed(0);
  await ui.click("Stop…", card());
  await ui.click("Confirm Stop", card());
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
  assert.equal(ui.button("Stop…", card())!.disabled, false);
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
  await ui.until(() => Boolean(ui.host.querySelector('main.desk article[aria-label="Host Build Mac"]')), "the host is listed");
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
  // No broker yet: nothing vouches for the session, so nothing can be typed into it, stopped or shown.
  for (const label of ["Wake up", "Resume…", "Open terminal"]) assert.equal(ui.button(label, card())!.disabled, true, label);
  assert.equal(ui.button("Wake up", card())!.title, "Wake up needs Hivemind Server's terminal broker");

  await ui.fromApp({ type: "terminal-status", tmux: "available", broker: "connected" });
  const listed = (createdAt: number, more: object[] = []) => ui.fromApp({ type: "sessions",
    items: [{ name: "hm-acme-atlas", project: "acme", agent: f.atlas.name, alive: true, attached: 0, createdAt }, ...more] });
  await listed(0);
  for (const label of ["Wake up", "Resume…", "Open terminal"]) assert.equal(ui.button(label, card())!.disabled, false, label);
  assert.match(ui.button("Wake up", card())!.title, /only while it waits at its prompt/);

  // A session made again under the name is not the card's: nothing to wake, stop or show.
  await listed(5_000);
  for (const label of ["Wake up", "Resume…", "Open terminal"]) assert.equal(ui.button(label, card())!.disabled, true, label);
  await listed(0);
  // Another session of that name on a host: the Terminals sheet, which opens by name, could show either.
  await listed(0, [{ name: "hm-acme-atlas", project: "acme", agent: f.atlas.name, alive: true, attached: 0, createdAt: 9, host: HOST }]);
  assert.equal(ui.button("Open terminal", card())!.disabled, true);
  assert.equal(ui.button("Open terminal", card())!.title, "Another session named hm-acme-atlas is listed too: open it from Terminals instead");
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
  for (const label of ["Wake up", "Resume…", "Open terminal"]) {
    assert.equal(ui.button(label, card())!.disabled, true, label);
    assert.match(ui.button(label, card())!.title, new RegExp(`Hivemind knows no terminal session of ${f.atlas.name}`));
  }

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
    new RegExp(`Resuming stops hm-acme-forge first, with the prompt still open, then opens Launch agent for ${forge.name}`));
  await ui.click("Stop and resume", card());
  await ui.until(() => killOf(ui.posted).length === 1, "the kill is sent");
  assert.deepEqual([killOf(ui.posted)[0]!.session, killOf(ui.posted)[0]!.expect], ["hm-acme-forge", { host: null, createdAt: 0 }]);
  await ui.fromApp({ type: "terminal-killed", id: killOf(ui.posted)[0]!.id, session: "hm-acme-forge" });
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
