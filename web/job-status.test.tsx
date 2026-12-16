import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { JOB_FINISHED_LIMIT, jobBaseline, jobChanges, type JobStatus } from "../src/shared/job-status.ts";
import type { TaskSnapshot } from "../src/shared/tasks.ts";
import type { Agent } from "../src/shared/types.ts";
import { createApp } from "../src/server/app.ts";
import { Hive } from "../src/server/hive.ts";
import { markInboxRead } from "../src/server/test-fixtures.ts";
import { App } from "./App.tsx";
import { checkpointNote, jobProgress, jobsLine, keepAtBottom, phaseAge } from "./JobStatus.tsx";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, location: window.location,
  localStorage: window.localStorage, HTMLElement: window.HTMLElement, CustomEvent: window.CustomEvent,
  HTMLSelectElement: window.HTMLSelectElement, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
// The page's visibility, which a test hides and shows again (a background tab, a hidden window).
let visibility: "visible" | "hidden" = "visible";
Object.defineProperty(window.document, "visibilityState", { configurable: true, get: () => visibility });
const { createRoot } = await import("react-dom/client");
after(() => window.happyDOM.close());

const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] });
const result = { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] };

const job = (patch: Partial<JobStatus> = {}): JobStatus => ({ id: "j", projectId: "p", title: "Ship the settings page", state: "active",
  createdAt: 0, brain: { id: "b", name: "Atlas" }, counts: { accepted: 0, cancelled: 0, total: 0 }, tasks: [], finished: [], seq: 0,
  seenSeq: null, ...patch });
const task = (phase: JobStatus["tasks"][number]["phase"], seq = 1): JobStatus["tasks"][number] => ({ id: phase, channelId: "c",
  objective: phase, worker: { id: "w", name: "Forge" }, phase, since: 0, note: null, checkpoint: null, seq });

test("the one-line summary: the job or how many, accepted out of all, and the open tasks per phase, blocked first", () => {
  assert.equal(jobsLine([job({ counts: { accepted: 2, cancelled: 0, total: 5 }, tasks: [task("working"), task("blocked"), task("working")] })]),
    "Ship the settings page · 2 of 5 accepted · 1 blocked · 2 working");
  assert.equal(jobsLine([job({ counts: { accepted: 1, cancelled: 0, total: 1 } }), job({ counts: { accepted: 0, cancelled: 0, total: 2 },
    tasks: [task("launching"), task("review")] })]), "2 open jobs · 1 of 3 tasks accepted · 1 in review · 1 waiting for launch");
  assert.equal(jobProgress(job({ counts: { accepted: 1, cancelled: 2, total: 4 } })), "1 of 4 accepted · 2 cancelled");
  assert.deepEqual([phaseAge(1_000, 30_000), phaseAge(0, 12 * 60_000 + 5), phaseAge(0, 3 * 3_600_000), phaseAge(0, 50 * 3_600_000)],
    ["under a minute", "12m", "3h", "2d"]);
});

test("what changed is measured by each task's own change from the view's baseline; a new job from what it first showed", () => {
  const shown = job({ seq: 4, tasks: [task("working", 2)], finished: [{ seq: 3, outcome: "accepted" }] });
  const fresh = jobBaseline(shown);
  assert.deepEqual(fresh, { isNew: true, seq: 4 });
  const later = job({ seq: 9, seenSeq: 4, tasks: [task("working", 2), task("blocked", 7)],
    finished: [{ seq: 9, outcome: "cancelled" }, { seq: 8, outcome: "accepted" }, { seq: 3, outcome: "accepted" }] });
  const changes = jobChanges(later, fresh);
  assert.deepEqual([changes.isNew, [...changes.tasks], changes.accepted, changes.cancelled, changes.more, changes.any],
    [true, ["blocked"], 1, 1, false, true], "still new to this view, with what moved since it opened");
  assert.equal(jobChanges(later, jobBaseline(later)).any, true);
  assert.equal(jobChanges(later, jobBaseline(later, 9)).any, false, "what this window marked already is not new to the next view");
  const many = job({ seq: 200, seenSeq: 10, finished: Array.from({ length: JOB_FINISHED_LIMIT }, (_, i) => ({ seq: 200 - i, outcome: "accepted" as const })) });
  assert.equal(jobChanges(many, jobBaseline(many)).more, true, "more may have finished than are listed");
});

test("a checkpoint says who saved it when that was another worker, and how it stands", () => {
  const checkpoint = (patch: Partial<NonNullable<JobStatus["tasks"][number]["checkpoint"]>>) => ({ ...task("working"),
    checkpoint: { nextAction: "Validate", lastStep: null, savedAt: 0, worker: { id: "w", name: "Forge" }, objective: "working",
      freshness: "current" as const, ...patch } });
  assert.equal(checkpointNote(checkpoint({})), null);
  assert.deepEqual(checkpointNote(checkpoint({ freshness: "task_changed" })), { text: "saved before the task's latest update", stale: false });
  assert.deepEqual(checkpointNote(checkpoint({ freshness: "contract_changed", worker: { id: "q", name: "Quill" }, objective: "Wire the form" })),
    { text: "saved by Quill for “Wire the form” before the task was revised or reassigned", stale: true });
  assert.deepEqual(checkpointNote(checkpoint({ worker: { id: "q", name: "Quill" } })), { text: "saved by Quill", stale: false });
});

test("a stream at its newest message stays there when the summary above it takes height; one reading history does not move", () => {
  const stream = (scrollTop: number) => ({ scrollHeight: 2_000, clientHeight: 500, scrollTop });
  const live = stream(1_500 - 300);
  assert.equal(keepAtBottom(live, 300), true, "opened by 300 px: it was at the bottom before");
  assert.equal(live.scrollTop, 2_000);
  const near = stream(1_480 - 120);
  assert.equal(keepAtBottom(near, 120), true, "within the live margin");
  const reading = stream(600);
  assert.equal(keepAtBottom(reading, 300), false);
  assert.equal(reading.scrollTop, 600);
  assert.equal(keepAtBottom(stream(1_500), 0), false, "no change, no move");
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

/** The whole Human UI on a real hive, with the server's needs-you events forwarded when the test says. */
async function mount(t: TestContext, hive: Hive, hash: string, dir: string) {
  window.localStorage.clear(); SocketFixture.instances = [];
  visibility = "visible";
  window.happyDOM.setURL(`http://localhost/${hash}`);
  const app = createApp(hive);
  const requests: string[] = [];
  /** Requests answered with a server error while they match (`METHOD /path`), as a failing network would. */
  const failing = new Set<string>();
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const request = `${init?.method ?? "GET"} ${url}`;
    requests.push(request);
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    if ([...failing].some(prefix => request.startsWith(prefix))) return Response.json({ error: "The server is unreachable" }, { status: 503 });
    return app.request(url, init);
  });
  const nativeSocket = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: SocketFixture });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  // Like serve.ts, an event goes to the connection open when the server emitted it: a newer one loads it with its hello.
  const pending: { socket: SocketFixture | undefined; payload: unknown }[] = [];
  const listener = (payload: unknown) => { pending.push({ socket: SocketFixture.instances.at(-1), payload }); };
  hive.bus.on("needs-you", listener);
  t.after(async () => {
    hive.bus.off("needs-you", listener);
    visibility = "visible";
    try { await act(async () => root.unmount()); }
    finally { host.remove(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); Object.assign(globalThis, { WebSocket: nativeSocket }); }
  });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const until = async (ready: () => boolean, what: string, tries = 100) => {
    for (let i = 0; i < tries && !ready(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(ready(), what);
  };
  /** The live connection drops and comes back: a new socket, whose hello loads everything again. */
  const reconnect = async () => {
    const sockets = SocketFixture.instances.length;
    await act(async () => SocketFixture.instances.at(-1)!.close());
    await until(() => SocketFixture.instances.length > sockets, "the app connects again", 400);
    await settle();
  };
  /** Sends the needs-you events still queued to the connection that was open when each came; returns those it sent. */
  const deliver = async () => {
    const live = pending.splice(0).filter(({ socket }) => socket && !socket.closed);
    await act(async () => { for (const { socket, payload } of live) socket!.emit("needs-you", payload); });
    await settle();
    return live.map(({ payload }) => payload);
  };
  const show = async (state: "visible" | "hidden") => {
    visibility = state;
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange") as unknown as Event); });
    await settle();
  };
  const seenPosts = () => requests.filter(request => request === "POST /api/ui/jobs/seen").length;
  await act(async () => root.render(createElement(App)));
  await settle();
  return { host, requests, failing, settle, until, deliver, show, seenPosts, reconnect };
}

/** A brain with one open job of two tasks: Forge's, accepted and checkpointed and seen by Human; then Quill's, new since. */
function seed() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "job-status-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 }), human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" }).agent;
  const forge = hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  const quill = hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  const opened = hive.jobs.resolve(brain, { title: "Ship the settings page" }, randomUUID());
  const assign = (worker: Agent, objective: string) => {
    const created = hive.tasks.assign(brain, { requestId: randomUUID(), worker: worker.name, contract: contract(objective) }).task as TaskSnapshot;
    return hive.jobs.attach(brain, created.id, opened.id);
  };
  const event = (worker: Agent, target: TaskSnapshot, action: unknown) => hive.tasks.event(worker, target.id, { requestId: randomUUID(),
    expectedRevision: hive.tasks.get(human, target.id).revision, action });
  const status = () => hive.jobStatus.view(human, brain.id)[0]!;
  const seen = () => hive.needsYou.markJobsSeen(human, { jobs: [{ id: opened.id, seq: status().seq }] });
  return { dir, hive, human, brain, forge, quill, job: opened, assign, event, status, seen };
}

function seedTwoTasks() {
  const f = seed();
  const form = f.assign(f.forge, "Wire the form");
  f.event(f.forge, form, { type: "accept" });
  f.event(f.forge, form, { type: "checkpoint", checkpoint: { completedSteps: ["Read the code", "Built the inputs"], unresolvedQuestions: [],
    nextAction: "Validate the inputs", artifacts: [], checks: [], evidenceSeqs: [] } });
  f.seen();
  const docs = f.assign(f.quill, "Write the docs");
  markInboxRead(f.hive);
  return { ...f, form, docs };
}

test("mounted app: Needs you lists each open job with its tasks, marks what changed since Human last looked, and keeps it marked", async t => {
  const f = seedTwoTasks();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector('main.desk li[aria-label="Job: Ship the settings page"]')!;
  await ui.until(() => Boolean(card()), "the job is listed");
  const lines = () => Array.from(card().querySelectorAll("li.job-status-task"));
  assert.match(card().querySelector(".job-status-meta")!.textContent!, new RegExp(`^0 of 2 accepted · ${f.brain.name}`));
  assert.equal(card().querySelector(".job-status-head .tone-chip")?.textContent, "Updated");
  assert.equal(lines().length, 2);
  const [form, docs] = lines();
  assert.match(form!.textContent!, new RegExp(`working${f.forge.name} · for under a minute`));
  assert.match(form!.textContent!, /Wire the form.*Next: Validate the inputs.*Last: Built the inputs/);
  assert.equal(form!.classList.contains("changed"), false, "seen before this view opened");
  assert.match(docs!.textContent!, new RegExp(`not accepted yet${f.quill.name}`));
  assert.equal(docs!.classList.contains("changed"), true);
  assert.match(docs!.textContent!, /Changed since you last looked/);
  assert.equal(ui.host.querySelector("main.desk .needs-you-checkpoint"), null, "the job shows its task's next action itself");

  // Shown, the job is seen: its marker moves to what the view shows.
  await ui.until(() => ui.seenPosts() === 1, "the view marks the job seen");
  await ui.settle();
  assert.equal(f.status().seenSeq, f.status().seq);

  // A live change is marked too, and what was marked stays marked while the view is open.
  f.event(f.forge, f.form, { type: "block", needed: "Which validation library?" });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => /Needs: Which validation library\?/.test(lines()[0]?.textContent ?? ""), "the view follows the block");
  assert.match(lines()[0]!.textContent!, /^blocked/);
  assert.match(lines()[0]!.textContent!, /Next: Validate the inputs · saved before the task's latest update/);
  assert.deepEqual(lines().map(line => line.classList.contains("changed")), [true, true]);
  await ui.until(() => ui.seenPosts() === 2 && f.status().seenSeq === f.status().seq, "the live change is seen too");

  // A hidden page sees nothing: a change while it is hidden is not marked seen, and shows as changed once it is back.
  await ui.show("hidden");
  f.event(f.quill, f.docs, { type: "accept" });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => (lines()[1]?.textContent ?? "").startsWith("working"), "the hidden view still follows the job");
  await ui.settle();
  assert.equal(ui.seenPosts(), 2, "nothing is marked seen while hidden");
  assert.ok(f.status().seenSeq! < f.status().seq);
  await ui.show("visible");
  assert.deepEqual(lines().map(line => line.classList.contains("changed")), [false, true],
    "shown again, the view starts from the marker: only the change made while hidden is marked");
  await ui.until(() => f.status().seenSeq === f.status().seq, "then it is seen");

  // Open the task's thread from its objective.
  const objective = Array.from(card().querySelectorAll("button")).find(button => button.textContent === "Wire the form")!;
  await act(async () => (objective as unknown as HTMLButtonElement).click());
  assert.equal(location.hash, `#/c/${encodeURIComponent(f.form.channelId)}/t/${encodeURIComponent(f.form.id)}`);
});

test("mounted app: a reconnect's hello loads what changed, and the dropped connection's undelivered events are not replayed", async t => {
  const f = seedTwoTasks();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector('main.desk li[aria-label="Job: Ship the settings page"]');
  await ui.until(() => Boolean(card()), "the job is listed");
  await ui.until(() => ui.seenPosts() === 1, "the view marks the job seen");
  await ui.deliver();
  // The server sends a change to the connection, which drops before the page gets it.
  let sent: unknown;
  f.hive.bus.once("needs-you", (payload: unknown) => { sent = payload; });
  f.event(f.forge, f.form, { type: "block", needed: "Which validation library?" });
  f.hive.needsYou.refresh();
  assert.ok(sent, "the change was sent");
  await ui.reconnect();
  await ui.until(() => /Needs: Which validation library\?/.test(card()?.textContent ?? ""), "the new connection's hello loads the change");
  assert.equal((await ui.deliver()).includes(sent), false, "the dropped connection's event does not reach the new one");
});

test("mounted app: a new job is new for the whole visit, and what happens to it while it shows is marked", async t => {
  const f = seed();
  const ui = await mount(t, f.hive, "#/needs-you", f.dir);
  const card = () => ui.host.querySelector('main.desk li[aria-label="Job: Ship the settings page"]');
  await ui.until(() => Boolean(card()), "a job is listed before its first task");
  assert.equal(card()!.querySelector(".job-status-head .tone-chip")?.textContent, "New");
  assert.match(card()!.textContent!, /No open task yet\./);
  await ui.until(() => f.status().seenSeq === 0, "shown, it is seen as it was");

  const form = f.assign(f.forge, "Wire the form");
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => Boolean(card()?.querySelector("li.job-status-task.changed")), "its first task is marked as it comes");
  f.assign(f.quill, "Write the docs");
  f.event(f.forge, form, { type: "accept" });
  f.event(f.forge, form, { type: "result", result });
  f.event(f.brain, form, { type: "review", decision: "accepted", summary: "Checked", evidenceSeqs: [] });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => /1 accepted since you opened it/.test(card()?.textContent ?? ""), "its completion is counted");
  assert.equal(card()!.querySelector(".job-status-head .tone-chip")?.textContent, "New", "still new to this visit");
  assert.match(card()!.querySelector(".job-status-meta")!.textContent!, /^1 of 2 accepted/);
  assert.deepEqual(Array.from(card()!.querySelectorAll("li.job-status-task")).map(line => line.classList.contains("changed")), [true],
    "the task that came since is marked");
});

test("mounted app: a brain's DM starts with its open jobs on one line, which opens the same summary and marks the jobs seen", async t => {
  const f = seedTwoTasks();
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  const ui = await mount(t, f.hive, `#/c/${encodeURIComponent(dm.id)}`, f.dir);
  const summary = () => ui.host.querySelector('section[aria-label="Open jobs of this brain"]');
  const line = () => summary()?.querySelector("button.brain-jobs-line") as unknown as HTMLButtonElement | undefined;
  await ui.until(() => Boolean(line()), "the summary is at the top of the DM");
  assert.equal(line()!.getAttribute("aria-expanded"), "false");
  assert.equal(summary()!.querySelector(".brain-jobs-text")!.textContent, "Ship the settings page · 0 of 2 accepted · 1 working · 1 not accepted yet");
  assert.equal(line()!.querySelector(".tone-chip")?.textContent, "Updated", "Quill's task came since Human last looked");
  assert.equal(summary()!.querySelector(".job-status"), null, "one line until opened");
  await ui.settle();
  assert.equal(ui.seenPosts(), 0, "closed, nothing is seen");

  await act(async () => line()!.click());
  await ui.settle();
  assert.equal(line()!.getAttribute("aria-expanded"), "true");
  const tasks = () => Array.from(summary()!.querySelectorAll("li.job-status-task"));
  assert.deepEqual(tasks().map(item => item.classList.contains("changed")), [false, true]);
  assert.equal(summary()!.querySelector(".job-status-meta")!.textContent, "0 of 2 accepted", "its own DM does not name the brain");
  await ui.until(() => ui.seenPosts() === 1, "opened, the jobs are seen");
  await ui.settle();
  assert.equal(f.status().seenSeq, f.status().seq);
  await ui.deliver();
  assert.deepEqual(tasks().map(item => item.classList.contains("changed")), [false, true], "still marked while open");

  // A change while the summary shows is seen as it comes. (#459 took the DM's Tasks tab away, the other tab this test used
  // to hide the summary; a DM has another tab only while its agent's terminal session runs.)
  f.event(f.forge, f.form, { type: "block", needed: "Which validation library?" });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => /1 blocked/.test(summary()?.querySelector(".brain-jobs-text")?.textContent ?? ""), "the summary follows the job");
  await ui.until(() => f.status().seenSeq === f.status().seq, "seen while it shows");

  // Closed again, nothing waits to be looked at; a new change marks the line again.
  await act(async () => line()!.click());
  assert.equal(line()!.querySelector(".tone-chip"), null);
  f.event(f.quill, f.docs, { type: "accept" });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => line()?.querySelector(".tone-chip")?.textContent === "Updated", "the change since is marked");
  assert.match(summary()!.querySelector(".brain-jobs-text")!.textContent!, /1 blocked · 1 working$/);
});

test("mounted app: a DM summary that fails to load says so with Retry; a seen marker that fails is sent again after the next load", async t => {
  const f = seedTwoTasks();
  const dm = f.hive.channels.openDm(f.human, f.brain.name);
  const ui = await mount(t, f.hive, `#/c/${encodeURIComponent(dm.id)}`, f.dir);
  const summary = () => ui.host.querySelector('section[aria-label="Open jobs of this brain"]');
  await ui.until(() => Boolean(summary()?.querySelector("button.brain-jobs-line")), "the summary shows");
  // A reconnect reloads it: this load fails, and says so in place of the line it showed.
  ui.failing.add("GET /api/ui/jobs/status");
  ui.failing.add("POST /api/ui/jobs/seen");
  await ui.reconnect();
  await ui.until(() => /Couldn’t load this brain’s open jobs: The server is unreachable/.test(summary()?.textContent ?? ""), "the failure is said");
  assert.equal(summary()!.querySelector("button.brain-jobs-line"), null, "no stale line is left showing");
  ui.failing.delete("GET /api/ui/jobs/status");
  const retry = Array.from(summary()!.querySelectorAll("button")).find(button => button.textContent === "Retry") as unknown as HTMLButtonElement;
  await act(async () => retry.click());
  await ui.until(() => Boolean(summary()?.querySelector("button.brain-jobs-line")), "Retry loads it again");

  // Opened, the jobs are marked seen, but the post fails: nothing changes in the job, and the next load sends it again.
  await act(async () => (summary()!.querySelector("button.brain-jobs-line") as unknown as HTMLButtonElement).click());
  await ui.until(() => ui.seenPosts() === 1, "the marker is sent");
  await ui.settle();
  assert.notEqual(f.status().seenSeq, f.status().seq, "the server did not get it");
  ui.failing.delete("POST /api/ui/jobs/seen");
  const loads = ui.requests.filter(request => request.startsWith("GET /api/ui/jobs/status")).length;
  await ui.reconnect();
  await ui.until(() => ui.requests.filter(request => request.startsWith("GET /api/ui/jobs/status")).length > loads, "a reconnect reloads the summary");
  await ui.until(() => f.status().seenSeq === f.status().seq, "and the marker that failed goes with it");
  assert.equal(ui.seenPosts(), 2);
});
