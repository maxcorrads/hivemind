import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { Hive } from "../src/server/hive.ts";
import { createApp } from "../src/server/app.ts";
import type { WorkerTemplateSpec } from "../src/shared/worker-templates.ts";
import type { NativeMessage } from "./native-bridge.ts";

// Resume same employees and an agent's Resume… for a worker started from a template (#482,
// docs/worker-templates.md#resuming-a-template-worker): its card starts from the settings it was running with, says
// when its template changed since, and offers the template's current settings. In-process only: no server, socket or
// CLI is reached.

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { TERMINAL_EVENT } = await import("./native-bridge.ts");
const { resetTerminalHub } = await import("./use-terminal.ts");
const { LaunchSheet } = await import("./LaunchSheet.tsx");
after(() => window.happyDOM.close());

const CODEX_DEVELOPMENT = "-s workspace-write";
const CODEX_FULL = "-s danger-full-access";

async function fixture(t: TestContext, options: { fixed?: boolean; recordedFails?: boolean } = {}) {
  window.localStorage.clear();
  // The sheet's own settings are a brain's: Claude, with flags of its own.
  window.localStorage.setItem("hivemind-launch", JSON.stringify({ software: "claude", model: "opus", extraFlags: "--verbose", resume: true }));
  const dir = mkdtempSync(path.join(os.tmpdir(), "launch-sheet-template-resume-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  hive.hosts.replace({ hosts: [] });
  const app = createApp(hive);
  const human = hive.identity.getAgent("human");
  const project = { ...hive.projects.listProjects()[0]!, worktree: "/Users/me/acme" };
  const account = hive.accounts.create(human, { driver: "codex", label: "Codex work", homePath: "", shadowPath: "" });
  const spec = (patch: Partial<WorkerTemplateSpec> = {}): WorkerTemplateSpec => ({ label: "Codex", description: "Implement a task",
    software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "--search", environment: {}, secretNames: [], seniority: "mid",
    focus: "", maxConcurrent: 4, enabled: true, permissionProfile: "development", accountId: account.id, ...patch });
  const template = hive.workerTemplates.create(human, project.id, { slug: "codex", spec: spec() });
  // Human started it From a template… at revision 1; the template was edited since.
  const { ticket } = hive.identity.reserve(human, template, "Fix");
  const worker = hive.identity.join({ role: "worker", claim: ticket }).agent;
  hive.workerTemplates.update(human, template.id, { expectedRevision: 1,
    spec: spec({ model: "gpt-6-terra", extraFlags: "", permissionProfile: "full", accountId: null }) });
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    if (url === "/api/ui/agents/recorded-launches" && options.recordedFails) return Response.json({ error: "busy" }, { status: 503 });
    return app.request(url, init);
  });
  const posted: NativeMessage[] = [];
  const win = window as unknown as { webkit?: unknown };
  win.webkit = { messageHandlers: { hivemind: { postMessage: (message: NativeMessage) => { posted.push(structuredClone(message)); } } } };
  resetTerminalHub();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host as unknown as Element);
  t.after(async () => {
    await act(async () => root.unmount()); host.remove(); resetTerminalHub(); delete win.webkit;
    hive.db.close(); rmSync(dir, { recursive: true, force: true });
  });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  const until = async (condition: () => unknown, what: string) => {
    for (let i = 0; i < 400 && !condition(); i++) await settle();
    assert.ok(condition(), what);
  };
  await act(async () => root.render(<LaunchSheet projects={[project]} agents={hive.identity.listAgents()} defaultProject={project.slug}
    onClose={() => undefined} resumeAgentId={options.fixed ? worker.id : undefined} />));
  await settle();
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available",
    broker: "connected" } })); });
  await settle();
  const card = () => Array.from(host.querySelectorAll("article.launch-card")).find(item => item.querySelector("strong")?.textContent === worker.name)!;
  const preview = () => card().querySelector("pre.launch-pre")?.textContent ?? "";
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent?.trim() === label);
  const click = async (label: string) => {
    const target = button(label);
    assert.ok(target, label);
    await act(async () => target.click());
    await settle();
  };
  return { host, worker, account, card, preview, button, click, until, posted };
}

test("a template worker's card starts from the settings it ran with, and switches to its template's current ones on request", async t => {
  const f = await fixture(t);
  await f.until(() => /Resumes with the settings it was running with/.test(f.card()?.textContent ?? ""), "the card reads what it ran");
  assert.match(f.card().textContent!, /Resumes with the settings it was running with: Codex, revision 1, Development permissions\./);
  assert.match(f.card().textContent!, /Codex changed since it started \(revision 1, now 2\)\./);
  assert.match(f.host.textContent!, /A worker started from a template resumes instead with the settings it was running with/);
  // The template's Software, model, flags and profile at revision 1, not the sheet's.
  assert.match(f.preview(), /codex /);
  assert.ok(f.preview().includes(CODEX_DEVELOPMENT), f.preview());
  assert.match(f.preview(), /gpt-6-sol/);
  assert.match(f.preview(), /--search/);
  assert.doesNotMatch(f.preview(), /--verbose|opus/);
  const software = Array.from(f.card().querySelectorAll("label")).find(item => item.firstChild?.textContent?.trim() === "Software")!
    .querySelector("input")!;
  assert.equal(software.placeholder, "as it ran (codex)");
  const account = Array.from(f.card().querySelectorAll("label")).find(item => item.firstChild?.textContent?.trim() === "Account")!
    .querySelector("select")!;
  assert.equal(account.options[0]!.textContent, "As it ran (Codex work)", "its template's account at that revision");

  await f.click("Use the template's current settings");
  assert.match(f.card().textContent!, /Resumes with Codex's current settings \(revision 2\), Full permissions\./);
  assert.ok(f.preview().includes(CODEX_FULL), f.preview());
  assert.match(f.preview(), /gpt-6-terra/);
  assert.doesNotMatch(f.preview(), /--search/);
  assert.equal(account.options[0]!.textContent, "Template's current (Auto)");
  assert.ok(f.button("Use the recorded settings"), "Human can switch back");

  await f.click("Start in background");
  await f.until(() => f.posted.some(message => message.type === "terminal-launch"), "it launches");
  const launch = f.posted.find(message => message.type === "terminal-launch");
  assert.ok(launch && launch.type === "terminal-launch");
  assert.equal(launch.launches[0]!.agent, f.worker.name);
  assert.ok(launch.launches[0]!.command.includes(CODEX_FULL));
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-launched", id: launch.id,
    names: ["hm-acme-worker"], created: ["hm-acme-worker"], errors: [] } })); });
  await f.until(() => JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes?.[f.worker.name]?.ran, "the card remembers it");
  const ran = JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes[f.worker.name].ran;
  assert.deepEqual({ revision: ran.revision, model: ran.model, permissionProfile: ran.permissionProfile }, { revision: 2, model: "gpt-6-terra",
    permissionProfile: "full" }, "it now runs revision 2: its next resume starts from there");
});

test("until its settings are read the card waits, and a failed read never falls back to the sheet's", async t => {
  const f = await fixture(t, { recordedFails: true });
  await f.until(() => /Cannot read the settings it was running with/.test(f.card()?.textContent ?? ""), "the card says why");
  assert.equal(f.button("Start in background")?.disabled, true);
  assert.ok(f.button("Retry"));
});

test("an agent's Resume… of a template worker fills Software, model and effort with what it ran", async t => {
  const f = await fixture(t, { fixed: true });
  const software = () => Array.from(f.host.querySelectorAll("label")).find(item => item.firstChild?.textContent?.trim() === "Software")
    ?.querySelector("input")?.value;
  await f.until(() => software() === "codex", "Software is the template's at revision 1");
  assert.match(f.host.textContent!, /Software, model and effort above start from the settings it resumes with\./);
  assert.match(f.preview(), /gpt-6-sol/);
  assert.ok(f.preview().includes(CODEX_DEVELOPMENT), f.preview());
  assert.match(f.preview(), /--search/, "its template's flags go with its template's CLI");
});
