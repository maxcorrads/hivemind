import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { Hive } from "../src/server/hive.ts";
import { createApp } from "../src/server/app.ts";
import { completeSettings } from "../src/shared/recorded-launch.ts";
import type { WorkerTemplateSpec } from "../src/shared/worker-templates.ts";
import type { NativeMessage } from "./native-bridge.ts";

// Resume same agents and an agent's Resume… for a worker started from a template (#482,
// docs/worker-templates.md#resuming-a-template-worker): its card starts from the settings it was running with, says
// when its template changed since, offers the template's current settings, never launches with the sheet's in their
// place, and the server records what started. In-process only: no server, socket, transcript or CLI is reached.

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
/** The sheet's own settings: a brain's, with Claude and flags of its own. */
const SHEET = { software: "claude", model: "opus", effort: "max", extraFlags: "--verbose", resume: true };

type Options = {
  /** The template's CLI: Codex (its account pinned), or Claude. */
  claude?: boolean;
  /** An agent's Resume… of the worker, with the host its stopped session ran on. */
  fixed?: boolean;
  /** The server's answer to each read of the records: a Response to send, or undefined for the real one. */
  recorded?: () => Promise<Response | undefined> | Response | undefined;
  /** The worker's stored card. */
  card?: Record<string, unknown>;
  /** The worker's conversation, as the transcripts would answer. */
  conversation?: Record<string, unknown>;
  /** The worker's own session is running. */
  running?: boolean;
};

async function fixture(t: TestContext, options: Options = {}) {
  window.localStorage.clear();
  const dir = mkdtempSync(path.join(os.tmpdir(), "launch-sheet-template-resume-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  hive.hosts.replace({ hosts: [] });
  const app = createApp(hive);
  const human = hive.identity.getAgent("human");
  const project = { ...hive.projects.listProjects()[0]!, worktree: "/Users/me/acme" };
  const account = hive.accounts.create(human, { driver: "codex", label: "Codex work", homePath: "" });
  const spec = (patch: Partial<WorkerTemplateSpec> = {}): WorkerTemplateSpec => ({ label: "Codex", description: "Implement a task",
    software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "--search", seniority: "mid",
    focus: "", maxConcurrent: 4, enabled: true, permissionProfile: "development", accountId: account.id,
    ...(options.claude ? { label: "Claude", software: "claude", model: "sonnet", effort: "low", extraFlags: "", accountId: null } : {}), ...patch });
  const template = hive.workerTemplates.create(human, project.id, { slug: "worker", spec: spec() });
  // Human started it From a template… at revision 1; the template was edited since.
  const { ticket } = hive.identity.reserve(human, template, "Fix");
  const worker = hive.identity.join({ role: "worker", claim: ticket }).agent;
  hive.workerTemplates.update(human, template.id, { expectedRevision: 1,
    spec: spec({ model: "gpt-6-terra", extraFlags: "", permissionProfile: "full", accountId: null }) });
  window.localStorage.setItem("hivemind-launch", JSON.stringify({ ...SHEET, ...(options.card ? { tunes: { [worker.name]: options.card } } : {}) }));
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    if (url === "/api/ui/agents/conversations") {
      return Response.json({ conversations: options.conversation ? { [worker.id]: options.conversation } : {} });
    }
    if (url === "/api/ui/agents/recorded-launches") {
      reads.push(url);
      const answer = await options.recorded?.();
      if (answer) return answer;
    }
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
  const event = async (detail: Record<string, unknown>) => {
    await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail })); });
    await settle();
  };
  await act(async () => root.render(<LaunchSheet projects={[project]} agents={hive.identity.listAgents()} defaultProject={project.slug}
    onClose={() => undefined} {...(options.fixed ? { resumeAgentId: worker.id, resumeHost: null } : {})} />));
  await settle();
  await event({ type: "terminal-status", tmux: "available", broker: "connected" });
  await event({ type: "sessions", items: options.running
    ? [{ name: "hm-acme-worker", project: project.slug, agent: worker.name, alive: true, attached: 0, createdAt: 1 }] : [] });
  const card = () => Array.from(host.querySelectorAll("article.launch-card")).find(item => item.querySelector("strong")?.textContent === worker.name)!;
  const preview = () => card()?.querySelector("pre.launch-pre")?.textContent ?? "";
  const field = (scope: Element, label: string) => Array.from(scope.querySelectorAll("label"))
    .find(item => item.firstChild?.textContent?.trim() === label)?.querySelector("input, select") as HTMLInputElement | HTMLSelectElement | undefined;
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent?.trim() === label);
  const click = async (label: string) => {
    const target = button(label);
    assert.ok(target, label);
    await act(async () => target.click());
    await settle();
  };
  const stored = () => JSON.parse(window.localStorage.getItem("hivemind-launch")!) as Record<string, unknown> & { tunes?: Record<string, Record<string, unknown>> };
  return { hive, host, worker, account, card, preview, field, button, click, until, event, posted, reads, stored };
}

test("a template worker's card waits for its settings, starts from them, switches on request, and the server records what started", async t => {
  let release = () => undefined as void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let fail = true;
  // The first read fails, the next one is answered late.
  const f = await fixture(t, { card: { software: "claude", model: "opus", effort: "", conversation: "" },
    recorded: async () => {
      if (fail) { fail = false; return Response.json({ error: "busy" }, { status: 503 }); }
      await gate;
      return undefined;
    } });
  await f.until(() => /Cannot read the settings it was running with \(busy\): Retry\./.test(f.card()?.textContent ?? ""), "the card says why");
  assert.equal(f.button("Start in background")?.disabled, true, "never with the sheet's settings in their place");
  await f.click("Retry");
  await f.until(() => /Reading the settings it was running with…/.test(f.card().textContent!), "it reads again");
  assert.equal(f.button("Start in background")?.disabled, true);
  release();
  await f.until(() => /Resumes with the settings it was running with/.test(f.card().textContent!), "the card reads what it ran");
  assert.match(f.card().textContent!, /Resumes with the settings it was running with: Codex, revision 1, codex, Development permissions\./);
  assert.match(f.card().textContent!, /Codex changed since it started \(revision 1, now 2\)\./);
  // Its stored Claude override is of another CLI than the settings it resumes with: it is cleared.
  assert.equal((f.field(f.card(), "Software") as HTMLInputElement).value, "");
  assert.equal((f.field(f.card(), "Software") as HTMLInputElement).placeholder, "as it ran (codex)");
  // The template's Software, model, flags and profile at revision 1, not the sheet's.
  assert.ok(f.preview().includes(CODEX_DEVELOPMENT), f.preview());
  assert.match(f.preview(), /gpt-6-sol/);
  assert.match(f.preview(), /--search/);
  assert.doesNotMatch(f.preview(), /--verbose|opus/);
  const account = f.field(f.card(), "Account") as HTMLSelectElement;
  assert.deepEqual(Array.from(account.options).map(option => option.textContent), ["As it ran (Codex work)", "Auto", "Codex work"],
    "its template's account then, which Auto can set aside");

  assert.match(f.card().textContent!, /Permissions: Development, as its worker template's launch decided\./);

  await f.click("Use the template's current settings");
  assert.match(f.card().textContent!, /Resumes with Codex's current settings \(revision 2\): codex, Full permissions\./);
  assert.match(f.card().textContent!, /Permissions: Full, as its worker template's current settings set them\./,
    "the template's current profile, not its last launch's");
  assert.doesNotMatch(f.card().textContent!, /as its worker template's launch decided/);
  assert.ok(f.preview().includes(CODEX_FULL), f.preview());
  assert.match(f.preview(), /gpt-6-terra/);
  assert.doesNotMatch(f.preview(), /--search/);
  assert.equal(account.options[0]!.textContent, "Template's current (Auto)");
  // A card's own CLI of another kind than these settings is refused, not launched.
  const software = f.field(f.card(), "Software") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(software, "claude");
    software.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  });
  await f.until(() => /It resumes with its template settings' CLI, codex: clear this card's Software\./.test(f.card().textContent!), "refused");
  assert.equal(f.button("Start in background")?.disabled, true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(software, "");
    software.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  });
  await f.until(() => f.button("Start in background")?.disabled === false, "it can start");

  await f.click("Start in background");
  await f.until(() => f.posted.some(message => message.type === "terminal-launch"), "it launches");
  const launch = f.posted.find(message => message.type === "terminal-launch");
  assert.ok(launch && launch.type === "terminal-launch");
  assert.ok(launch.launches[0]!.command.includes(CODEX_FULL));
  await f.event({ type: "terminal-launched", id: launch.id, names: ["hm-acme-worker"], created: ["hm-acme-worker"], errors: [] });
  await f.until(() => f.hive.workerOrchestration.recordedLaunches().workers[f.worker.id]!.recorded?.source === "resume", "recorded");
  const entry = f.hive.workerOrchestration.recordedLaunches().workers[f.worker.id]!;
  assert.deepEqual(completeSettings(entry.recorded), { revision: 2, software: "codex", model: "gpt-6-terra", effort: "high", extraFlags: "",
    permissionProfile: "full", accountId: null }, "what started: its next resume starts there");
  assert.equal(f.hive.workerOrchestration.sessionProfile(f.worker), "full", "and whoami tells it so");
  await f.until(() => !/changed since it started/.test(f.card().textContent!), "the card reads the record again");
});

test("settings another window changed while the sheet was open are not launched: the card shows the new ones to check first", async t => {
  const f = await fixture(t);
  await f.until(() => /Permissions: Development, as its worker template's launch decided\./.test(f.card()?.textContent ?? ""), "its recorded launch's");
  await f.until(() => f.button("Start in background")?.disabled === false, "it can start");
  // Another window resumes it with the template made Read-only meanwhile, and that session ends.
  const human = f.hive.identity.getAgent("human");
  const template = f.hive.workerTemplates.get(f.worker.templateId!);
  f.hive.workerTemplates.update(human, template.id, { expectedRevision: template.revision, spec: { ...template.spec, permissionProfile: "read-only" } });
  f.hive.workerOrchestration.recordResume(human, f.worker.id, { revision: template.revision + 1, software: "codex", model: "gpt-6-terra",
    effort: "high", extraFlags: "", permissionProfile: "read-only", accountId: null });

  await f.click("Start in background");
  await f.until(() => /was resumed elsewhere or its template changed since this sheet read its settings: check them, then launch again\./
    .test(f.host.textContent!), "it says why");
  assert.equal(f.posted.some(message => message.type === "terminal-launch"), false, "never the Development it showed before");
  await f.until(() => /Permissions: Read-only, as its worker template's launch decided\./.test(f.card().textContent!), "the card shows the newer record");
  assert.ok(f.preview().includes("-s read-only"), f.preview());

  await f.click("Start in background");
  await f.until(() => f.posted.some(message => message.type === "terminal-launch"), "Human launches what the card shows");
  const launch = f.posted.find(message => message.type === "terminal-launch");
  assert.ok(launch && launch.type === "terminal-launch");
  assert.equal(launch.launches[0]!.profile, "read-only");
  assert.ok(launch.launches[0]!.command.includes("-s read-only"));
});

test("a running template worker's card needs its settings too: its launch starts it again if its session ended", async t => {
  const f = await fixture(t, { running: true, recorded: () => Response.json({ error: "busy" }, { status: 503 }) });
  await f.until(() => /Cannot read the settings it was running with \(busy\)/.test(f.card()?.textContent ?? ""), "the card says why");
  assert.equal(f.button("Start in background")?.disabled, true);
});

test("an agent's Resume… fills the fields above with what it ran, looks for its conversation only then, and keeps the sheet's own", async t => {
  // Claude settings, and a Claude conversation the lookup answers: the recorded model stays.
  const f = await fixture(t, { fixed: true, claude: true, conversation: { cli: "claude", software: "claude",
    id: "d82369bf-ae2a-4505-9cf8-a007d0ede585", cwd: "/Users/me/acme", at: 5, folder: "~/.claude", accounts: [] } });
  const top = () => (f.field(f.host, "Software") as HTMLInputElement | undefined)?.value;
  await f.until(() => top() === "claude", "Software is the template's at revision 1");
  await f.until(() => /Found the last conversation of 1 of 1 agents/.test(f.host.textContent!), "then its conversation is looked for");
  assert.match(f.host.textContent!, /Software, model, effort and the extra flags above start from the settings it resumes with\./);
  assert.match(f.preview(), /--model sonnet/, "the recorded model, not wiped by the lookup");
  assert.match(f.preview(), /--resume d82369bf-ae2a-4505-9cf8-a007d0ede585/);
  assert.match(f.preview(), /claude-settings development/);
  assert.doesNotMatch(f.preview(), /--verbose/, "never the sheet's flags");

  await f.click("Start in background");
  await f.until(() => f.posted.some(message => message.type === "terminal-launch"), "it launches");
  const launch = f.posted.find(message => message.type === "terminal-launch");
  assert.ok(launch && launch.type === "terminal-launch");
  await f.event({ type: "terminal-launched", id: launch.id, names: ["hm-acme-worker"], created: ["hm-acme-worker"], errors: [] });
  await f.until(() => f.hive.workerOrchestration.recordedLaunches().workers[f.worker.id]!.recorded?.source === "resume", "recorded");
  // The sheet's own settings are as they were: the worker's are the server's record.
  const stored = f.stored();
  assert.deepEqual([stored.software, stored.model, stored.effort, stored.extraFlags], [SHEET.software, SHEET.model, SHEET.effort, SHEET.extraFlags]);
});
