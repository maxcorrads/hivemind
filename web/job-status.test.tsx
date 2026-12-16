import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import type { JobStatus } from "../src/shared/job-status.ts";
import type { TaskSnapshot } from "../src/shared/tasks.ts";
import type { Agent } from "../src/shared/types.ts";
import { createApp } from "../src/server/app.ts";
import { Hive } from "../src/server/hive.ts";
import { markInboxRead } from "../src/server/test-fixtures.ts";
import { App } from "./App.tsx";
import { jobProgress, jobsLine, phaseAge } from "./JobStatus.tsx";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, location: window.location,
  localStorage: window.localStorage, HTMLElement: window.HTMLElement, CustomEvent: window.CustomEvent,
  HTMLSelectElement: window.HTMLSelectElement, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
const { createRoot } = await import("react-dom/client");
after(() => window.happyDOM.close());

const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] });

const job = (patch: Partial<JobStatus> = {}): JobStatus => ({ id: "j", projectId: "p", title: "Ship the settings page", state: "active",
  createdAt: 0, brain: { id: "b", name: "Atlas" }, counts: { accepted: 0, cancelled: 0, total: 0 }, tasks: [], seq: 0, seenSeq: null,
  finishedSinceSeen: { accepted: 0, cancelled: 0 }, ...patch });
const task = (phase: JobStatus["tasks"][number]["phase"]): JobStatus["tasks"][number] => ({ id: phase, channelId: "c", objective: phase,
  worker: { id: "w", name: "Forge" }, phase, since: 0, note: null, checkpoint: null, seq: 1 });

test("the one-line summary: the job or how many, accepted out of all, and the open tasks per phase, blocked first", () => {
  assert.equal(jobsLine([job({ counts: { accepted: 2, cancelled: 0, total: 5 }, tasks: [task("working"), task("blocked"), task("working")] })]),
    "Ship the settings page · 2 of 5 accepted · 1 blocked · 2 working");
  assert.equal(jobsLine([job({ counts: { accepted: 1, cancelled: 0, total: 1 } }), job({ counts: { accepted: 0, cancelled: 0, total: 2 },
    tasks: [task("launching"), task("review")] })]), "2 open jobs · 1 of 3 tasks accepted · 1 in review · 1 waiting for launch");
  assert.equal(jobProgress(job({ counts: { accepted: 1, cancelled: 2, total: 4 } })), "1 of 4 accepted · 2 cancelled");
  assert.deepEqual([phaseAge(1_000, 30_000), phaseAge(0, 12 * 60_000 + 5), phaseAge(0, 3 * 3_600_000), phaseAge(0, 50 * 3_600_000)],
    ["under a minute", "12m", "3h", "2d"]);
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

/** The whole Human UI on a real hive, with the server's needs-you events forwarded when the test says. */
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
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const pending: unknown[] = [];
  const listener = (payload: unknown) => { pending.push(payload); };
  hive.bus.on("needs-you", listener);
  t.after(async () => {
    hive.bus.off("needs-you", listener);
    try { await act(async () => root.unmount()); }
    finally { host.remove(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); Object.assign(globalThis, { WebSocket: nativeSocket }); }
  });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const until = async (ready: () => boolean, what: string) => {
    for (let i = 0; i < 100 && !ready(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(ready(), what);
  };
  const deliver = async () => {
    await act(async () => { for (const payload of pending.splice(0)) SocketFixture.instances[0]!.emit("needs-you", payload); });
    await settle();
  };
  await act(async () => root.render(createElement(App)));
  await settle();
  return { host, requests, settle, until, deliver };
}

/** A brain with one open job of two tasks: Forge's, accepted and checkpointed and seen by Human; then Quill's, new since. */
function seed() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "job-status-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 }), human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" }).agent;
  const forge = hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  const quill = hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  const opened = hive.jobs.event(brain, { requestId: randomUUID(), type: "open", title: "Ship the settings page" });
  const assign = (worker: Agent, objective: string) => {
    const created = hive.tasks.assign(brain, { requestId: randomUUID(), worker: worker.name, contract: contract(objective) }).task as TaskSnapshot;
    return hive.jobs.attach(brain, created.id, opened.id);
  };
  const event = (worker: Agent, target: TaskSnapshot, action: unknown) => hive.tasks.event(worker, target.id, { requestId: randomUUID(),
    expectedRevision: hive.tasks.get(human, target.id).revision, action });
  const form = assign(forge, "Wire the form");
  event(forge, form, { type: "accept" });
  event(forge, form, { type: "checkpoint", checkpoint: { completedSteps: ["Read the code", "Built the inputs"], unresolvedQuestions: [],
    nextAction: "Validate the inputs", artifacts: [], checks: [], evidenceSeqs: [] } });
  const status = () => hive.jobStatus.view(human, brain.id)[0]!;
  hive.needsYou.markJobsSeen(human, { jobs: [{ id: opened.id, seq: status().seq }] });
  const docs = assign(quill, "Write the docs");
  markInboxRead(hive);
  return { dir, hive, human, brain, forge, quill, job: opened, form, docs, event, status };
}

test("mounted app: Needs you lists each open job with its tasks, marks what changed since Human last looked, and keeps it marked", async t => {
  const f = seed();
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
  await ui.until(() => ui.requests.includes("POST /api/ui/jobs/seen"), "the view marks the job seen");
  await ui.settle();
  assert.equal(f.status().seenSeq, f.status().seq);

  // A live change is marked too, and what was marked stays marked while the view is open.
  f.event(f.forge, f.form, { type: "block", needed: "Which validation library?" });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => /Needs: Which validation library\?/.test(lines()[0]?.textContent ?? ""), "the view follows the block");
  assert.match(lines()[0]!.textContent!, /^blocked/);
  assert.deepEqual(lines().map(line => line.classList.contains("changed")), [true, true]);

  // Open the task's thread from its objective.
  const objective = Array.from(card().querySelectorAll("button")).find(button => button.textContent === "Wire the form")!;
  await act(async () => (objective as unknown as HTMLButtonElement).click());
  assert.equal(location.hash, `#/c/${encodeURIComponent(f.form.channelId)}/t/${encodeURIComponent(f.form.id)}`);
});

test("mounted app: a brain's DM starts with its open jobs on one line, which opens the same summary and marks the jobs seen", async t => {
  const f = seed();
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
  assert.equal(ui.requests.includes("POST /api/ui/jobs/seen"), false, "closed, nothing is seen");

  await act(async () => line()!.click());
  await ui.settle();
  assert.equal(line()!.getAttribute("aria-expanded"), "true");
  const tasks = () => Array.from(summary()!.querySelectorAll("li.job-status-task"));
  assert.deepEqual(tasks().map(item => item.classList.contains("changed")), [false, true]);
  assert.equal(summary()!.querySelector(".job-status-meta")!.textContent, "0 of 2 accepted", "its own DM does not name the brain");
  await ui.until(() => ui.requests.includes("POST /api/ui/jobs/seen"), "opened, the jobs are seen");
  await ui.settle();
  assert.equal(f.status().seenSeq, f.status().seq);
  await ui.deliver();
  assert.deepEqual(tasks().map(item => item.classList.contains("changed")), [false, true], "still marked while open");

  // Closed again, nothing waits to be looked at; a new change marks the line again.
  await act(async () => line()!.click());
  assert.equal(line()!.querySelector(".tone-chip"), null);
  f.event(f.quill, f.docs, { type: "accept" });
  f.hive.needsYou.refresh();
  await ui.deliver();
  await ui.until(() => line()?.querySelector(".tone-chip")?.textContent === "Updated", "the change since is marked");
  assert.match(summary()!.querySelector(".brain-jobs-text")!.textContent!, /2 working$/);
});
