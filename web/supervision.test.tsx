import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createApp } from "../src/server/app.ts";
import { Hive } from "../src/server/hive.ts";
import { markInboxRead, updateRows } from "../src/server/test-fixtures.ts";
import { countWithShare, resolutionCell, Supervision } from "./Supervision.tsx";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
  HTMLSelectElement: window.HTMLSelectElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
after(() => window.happyDOM.close());

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] });
const question = { question: "Which database should the service use?", header: "Database", options: [
  { label: "PostgreSQL", description: "Relational" }, { label: "SQLite", description: "Embedded" }] };

test("a cell gives the median and p90 of its group, then what became of all that appeared", () => {
  const none = { count: 0, medianMs: null, p90Ms: null };
  assert.deepEqual(resolutionCell({ appeared: 0, waiting: 0, byYou: none, otherwise: none, untimed: 0 }, "byYou"), { main: "–", detail: "none" });
  assert.deepEqual(resolutionCell({ appeared: 3, waiting: 3, byYou: none, otherwise: none, untimed: 0 }, "byYou"),
    { main: "–", detail: "0 of 3 by you, 3 waiting" });
  const mixed = { appeared: 7, waiting: 1, byYou: { count: 4, medianMs: 12 * MINUTE, p90Ms: 2 * HOUR },
    otherwise: { count: 1, medianMs: 3 * MINUTE, p90Ms: 3 * MINUTE }, untimed: 1 };
  assert.deepEqual(resolutionCell(mixed, "byYou"), { main: "12 min · p90 2 h", detail: "4 of 7 by you, 1 otherwise, 1 unresolved, 1 waiting" });
  assert.deepEqual(resolutionCell(mixed, "otherwise"), { main: "3 min · p90 3 min", detail: "1 of 7 otherwise, 4 by you, 1 unresolved, 1 waiting" });
  assert.equal(countWithShare(3, 0), "3");
  assert.equal(countWithShare(1, 4), "1 (25%)");
});

async function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "supervision-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 }), human = hive.identity.getAgent("human");
  const alpha = hive.projects.createProject(human, { name: "Alpha", slug: "alpha", worktree: dir });
  const brain = hive.identity.join({ role: "brain", project: alpha.slug }).agent;
  const worker = hive.identity.join({ role: "worker", seniority: "mid", project: alpha.slug }).agent;
  markInboxRead(hive);
  const now = Date.now();
  // A question answered in an hour, one still waiting, a status check and a plain instruction from Human.
  const answered = hive.questions.ask(brain, { questions: [question] });
  hive.questions.answer(human, answered.id, { answers: [{ selected: ["SQLite"] }] });
  updateRows(hive, "question_sets", { created_at: now - 2 * HOUR, answered_at: now - HOUR }, { message_id: answered.id });
  hive.questions.ask(brain, { questions: [{ ...question, header: "Cache" }] });
  const dm = hive.channels.openDm(human, brain.name);
  hive.messages.postMessage(human, { channel: dm.id, body: "any update?" });
  const old = hive.messages.postMessage(human, { channel: dm.id, body: "Please add the migration test" });
  updateRows(hive, "messages", { created_at: now - 20 * DAY }, { id: old.id });
  // A task blocked for half an hour, then reworked once.
  const task = hive.tasks.assign(brain, { requestId: randomUUID(), worker: worker.name, contract: contract("Ship the importer") }).task;
  const event = (actor: typeof brain, action: unknown) => hive.tasks.event(actor, task.id, { requestId: randomUUID(),
    expectedRevision: hive.tasks.get(human, task.id).revision, action });
  event(worker, { type: "accept" });
  // An authorization request the rules leave to the brain, which approves it.
  hive.authorization.update(human, alpha.id, { expectedRevision: 0, rules: [{ action: "push_branch", decision: "brain" }] });
  const push = hive.questions.ask(worker, { authorization: { action: "push_branch", request: "Push the importer branch" },
    channel: task.channelId, threadId: task.id });
  hive.questions.decide(hive.identity.getAgent(brain.id), push.id, { decision: "approve" });
  const blocked = event(worker, { type: "block", needed: "Permission to push", reason: "permission" });
  const resumed = event(worker, { type: "accept" });
  updateRows(hive, "messages", { created_at: now - HOUR }, { id: blocked.message.id });
  updateRows(hive, "messages", { created_at: now - 30 * MINUTE }, { id: resumed.message.id });
  event(worker, { type: "result", result: { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
  event(brain, { type: "review", decision: "changes_requested", summary: "Fix the edge case", evidenceSeqs: [] });

  const app = createApp(hive);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    requests.push(`${init?.method ?? "GET"} ${url}`);
    return app.request(url, init);
  });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const opened: string[] = [];
  let needsYou = 0;
  t.after(async () => { await act(async () => root.unmount()); host.remove(); hive.close(); rmSync(dir, { recursive: true, force: true }); });
  await act(async () => root.render(<Supervision onOpenTemplates={id => { opened.push(id); }} onNeedsYou={() => { needsYou++; }} />));
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const until = async (ready: () => boolean, what: string) => {
    for (let i = 0; i < 100 && !ready(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(ready(), what);
  };
  await until(() => Boolean(host.querySelector('section[aria-label="Questions"]')), "the statistics load");
  /** The cells of a row of a section, by its label: one per window. */
  const cells = (section: string, label: string) => {
    const row = Array.from(host.querySelectorAll(`section[aria-label="${section}"] tbody tr`))
      .find(entry => entry.querySelector("th")?.textContent === label);
    assert.ok(row, `${section}: ${label}`);
    return Array.from(row.querySelectorAll("td")).map(cell => cell.textContent);
  };
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(entry => entry.textContent?.trim() === label) as
    unknown as HTMLButtonElement | undefined;
  return { hive, alpha, host, requests, opened, needsYou: () => needsYou, settle, cells, button };
}

test("the view shows each window side by side, over all projects or one, and opens the template statistics", async t => {
  const f = await fixture(t);
  assert.equal(f.host.querySelector("h1")?.textContent, "Supervision");
  assert.deepEqual(Array.from(f.host.querySelectorAll('section[aria-label="Questions"] thead th')).slice(1).map(cell => cell.textContent),
    ["Last 7 days", "Last 30 days", "Last 90 days"]);
  assert.deepEqual(f.cells("Questions", "Asked"), ["2", "2", "2"]);
  assert.deepEqual(f.cells("Questions", "Answered by you"), ["1", "1", "1"]);
  assert.deepEqual(f.cells("Questions", "Still waiting"), ["1", "1", "1"]);
  assert.deepEqual(f.cells("Resolved by you", "Questions"), Array(3).fill("1 h · p90 1 h1 of 2 by you, 1 waiting"));
  assert.deepEqual(f.cells("Resolved by you", "Blocked tasks"), Array(3).fill("–0 of 1 by you, 1 otherwise"));
  assert.deepEqual(f.cells("Left Needs you otherwise", "Blocked tasks"), Array(3).fill("30 min · p90 30 min1 of 1 otherwise"),
    "the worker took it up again");
  assert.deepEqual(f.cells("Resolved by you", "Not listening"), Array(3).fill("–none"));
  assert.equal(Array.from(f.host.querySelectorAll('section[aria-label="Left Needs you otherwise"] tbody th'))
    .some(cell => cell.textContent === "Questions"), false, "only Human answers questions");
  assert.deepEqual(f.cells("Status checks", "Your messages to agents"), ["1", "2", "2"]);
  assert.deepEqual(f.cells("Status checks", "Status checks"), ["1 (100%)", "1 (50%)", "1 (50%)"]);
  assert.deepEqual(f.cells("Tasks", "Reworked"), Array(3).fill("1 (100%)"));
  assert.deepEqual(f.cells("Tasks", "Permissions"), ["1", "1", "1"], "a row per reason that occurred");
  assert.deepEqual(f.cells("Authorization requests", "Allowed by a rule"), ["Not recorded"]);
  assert.deepEqual(f.cells("Authorization requests", "Decided by a brain"), Array(3).fill("1 (1 approved, 0 denied)"),
    "the brain's decision is the brain's");
  assert.deepEqual(f.cells("Authorization requests", "Answered by you"), Array(3).fill("0 (0 approved, 0 denied)"));
  assert.deepEqual(f.cells("Authorization requests", "Left to a brain"), ["1", "1", "1"]);
  assert.deepEqual(f.cells("Authorization requests", "Escalated to you"), Array(3).fill("0 (0%)"));
  assert.deepEqual(f.cells("Resolved by you", "Authorization requests"), Array(3).fill("–none"), "it never reached Needs you");
  assert.ok(f.cells("Left Needs you otherwise", "Host problems"), "hosts count over all projects");
  assert.match(f.host.querySelector(".supervision-foot")!.textContent!, /No not-listening, disconnected or host episode recorded yet/);
  assert.match(f.host.textContent!, /Choose a project to open its statistics per worker template/);
  assert.match(f.host.querySelector('section[aria-label="Resolved by you"]')!.textContent!,
    /reaches you when it escalates, and is timed from then; one you decided before it escalated, from when it was asked;/,
    "Human's decision before the escalation is timed too");

  // One project: hosts belong to none, and its worker template statistics are one click away.
  const select = f.host.querySelector(".supervision-tools select") as unknown as HTMLSelectElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(select, f.alpha.id);
    select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  assert.equal(Array.from(f.host.querySelectorAll('section[aria-label="Left Needs you otherwise"] tbody th'))
    .some(cell => cell.textContent === "Host problems"), false);
  assert.deepEqual(f.cells("Questions", "Asked"), ["2", "2", "2"]);
  const templates = f.button("Statistics per worker template in Alpha");
  assert.ok(templates);
  await act(async () => templates.click());
  assert.deepEqual(f.opened, [f.alpha.id], "by its id, as the templates sheet expects");

  // Refresh asks the server again; Needs you is one click back.
  f.hive.messages.postMessage(f.hive.identity.getAgent("human"), { channel: f.hive.channels.openDm(f.hive.identity.getAgent("human"),
    f.hive.identity.listAgents().find(agent => agent.role === "brain" && agent.project === "alpha")!.name).id, body: "status?" });
  await act(async () => f.button("Refresh")!.click());
  await f.settle();
  assert.deepEqual(f.cells("Status checks", "Status checks"), ["2 (100%)", "2 (67%)", "2 (67%)"], "the chosen project stays");
  assert.equal(f.requests.filter(request => request === "GET /api/ui/supervision").length, 2);
  await act(async () => f.button("Needs you")!.click());
  assert.equal(f.needsYou(), 1);
});
