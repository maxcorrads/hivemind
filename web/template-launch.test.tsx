import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { Hive } from "../src/server/hive.ts";
import { createApp } from "../src/server/app.ts";
import type { NativeMessage } from "./native-bridge.ts";
import type { WorkerTemplateSpec } from "../src/shared/worker-templates.ts";
import { autoCommandNote, type AccountSpec } from "../src/shared/accounts.ts";
import type { AccountSelection } from "../src/shared/account-selection.ts";
import { permissionProfileFlags } from "../src/shared/permission-profiles.ts";

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { TERMINAL_EVENT } = await import("./native-bridge.ts");
const { resetTerminalHub } = await import("./use-terminal.ts");
const { TemplateLaunchSheet, accountOutcome } = await import("./TemplateLaunch.tsx");
after(() => window.happyDOM.close());

const spec = (patch: Partial<WorkerTemplateSpec> = {}): WorkerTemplateSpec => ({
  label: "Frontend worker", description: "Frontend tasks.", software: "codex-hm", model: "", effort: "", extraFlags: "--auto",
  environment: { TOOL_DISABLE_CACHE: "1" }, secretNames: ["GITHUB_TOKEN"], seniority: "mid", focus: "frontend",
  maxConcurrent: 2, enabled: true, ...patch,
});

/** The flags of the Development profile a template saved without one gets (docs/worker-templates.md#permissions). */
const DEVELOPMENT = permissionProfileFlags("codex", "development").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The notify every Codex launch carries after its model flags, with the launch's own CLI (#463). */
const NOTIFY = String.raw`-c 'notify=\["\/bin\/sh", "-c", ".* codex-notify \\"\$@\\"", "hivemind"\]'`;

const account = (patch: Partial<AccountSpec> = {}): AccountSpec => ({ driver: "codex", label: "Work", homePath: "", shadowPath: "", ...patch });

type Options = {
  patch?: Partial<WorkerTemplateSpec>;
  /** Accounts Human has; `pin` makes the template pin the first of them. */
  accounts?: AccountSpec[];
  pin?: boolean;
  /** What the resolve endpoint answers instead of the server's own choice (the server has no usage yet). */
  resolution?: AccountSelection;
  /** Remote hosts Hivemind Server reports. */
  hosts?: { id: string; label: string; online: boolean }[];
  /** Workers of the template already reserved when the sheet opens. */
  reserved?: number;
  /** More templates of the project, after the first. */
  more?: Partial<WorkerTemplateSpec>[];
  /** Hivemind Server stops reporting the hosts once the templates are saved: their host is gone. */
  hostsGone?: boolean;
};

/** The sheet as the apps show it: only they open it (LaunchSheet), and only they launch. */
async function fixture(t: TestContext, options: Options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "template-launch-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  if (options.hosts) hive.hosts.replace({ hosts: options.hosts });
  const app = createApp(hive);
  const human = hive.identity.getAgent("human");
  const project = { ...hive.projects.listProjects()[0]!, worktree: "/Users/me/acme" };
  const accounts = (options.accounts ?? []).map(item => hive.accounts.create(human, item));
  const template = hive.workerTemplates.create(human, project.id, { slug: "frontend",
    spec: spec({ ...options.patch, ...(options.pin ? { accountId: accounts[0]!.id } : {}) }) });
  for (let i = 0; i < (options.reserved ?? 0); i++) hive.identity.reserve(human, template, `busy ${i + 1}`);
  for (const [i, patch] of (options.more ?? []).entries()) hive.workerTemplates.create(human, project.id, { slug: `more-${i + 1}`, spec: spec(patch) });
  if (options.hostsGone) hive.hosts.replace({ hosts: [] });
  // Every resolve request the sheet sends, as its body.
  const resolves: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    if (url === "/api/ui/accounts/resolve") {
      resolves.push(JSON.parse(String(init?.body)));
      if (options.resolution) return Response.json({ selection: options.resolution });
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
  // The agents whose panel Open agent asked for.
  const opened: string[] = [];
  await act(async () => root.render(<TemplateLaunchSheet projects={[project]} agents={hive.identity.listAgents()} defaultProject={project.slug}
    onBack={() => {}} onClose={() => {}} onOpenAgent={id => opened.push(id)} />));
  await settle();
  const type = async (label: string, value: string) => {
    const control = Array.from(host.querySelectorAll("label")).find(l => l.firstChild?.textContent?.trim() === label)!.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(control, value);
      control.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    });
  };
  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(b => b.textContent?.trim() === label);
    assert.ok(button, label);
    await act(async () => button.click());
    await settle();
  };
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent?.trim() === label);
  const select = (label: string) => Array.from(host.querySelectorAll("label")).find(l => l.firstChild?.textContent?.trim() === label)
    ?.querySelector("select") ?? null;
  const choose = async (label: string, value: string) => {
    const control = select(label);
    assert.ok(control, label);
    await act(async () => {
      control.value = value;
      control.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    });
    await settle();
  };
  return { hive, host, template, accounts, type, click, button, select, choose, settle, posted, opened, resolves: () => resolves };
}

test("the preview stands in for the name and the ticket, and only launching is offered", async t => {
  const f = await fixture(t);
  const preview = f.host.querySelector(".launch-pre")!.textContent!;
  assert.match(preview, new RegExp(`^cd -- '/Users/me/acme' && TOOL_DISABLE_CACHE='1' HIVEMIND_ROLE='worker' codex-hm ${DEVELOPMENT} ${NOTIFY} --auto '`));
  assert.match(preview, /claim=hmc_0{48}/, "the preview stands in for the ticket");
  assert.match(f.host.textContent!, /running\. Development permissions\./, "the template's profile is named");
  assert.deepEqual(Array.from(f.host.querySelectorAll(".launch-footer button")).map(button => button.textContent?.trim()),
    ["Close", "Start in background", "Open in Terminal"]);
  assert.deepEqual(f.hive.identity.listAgents().filter(agent => agent.templateId === f.template.id), [], "nothing is reserved until Start");
});

test("Start launches the reserved worker, named after the task, in tmux with its template, so the broker adds the secrets", async t => {
  const f = await fixture(t);
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  await f.type("Task (optional)", "Settings page");
  await f.click("Start in background");
  const launch = f.posted.find(message => message.type === "terminal-launch");
  assert.ok(launch && "launches" in launch);
  const [worker] = f.hive.identity.listAgents().filter(agent => agent.templateId === f.template.id);
  assert.ok(worker?.pending);
  assert.match(worker.name, /-settings-page$/);
  const item = launch.launches[0]!;
  assert.equal(item.agent, worker!.name);
  assert.equal(item.template, f.template.id);
  assert.deepEqual(item.environment, { TOOL_DISABLE_CACHE: "1" });
  assert.equal(item.cwd, "/Users/me/acme");
  assert.match(item.command, new RegExp(`^HIVEMIND_ROLE='worker' codex-hm ${DEVELOPMENT} ${NOTIFY} --auto '`), "the template's permission profile");
  assert.match(item.command, new RegExp(`the Hivemind worker ${worker.name}, reserved for one task`));
  assert.match(item.command, /claim=hmc_[0-9a-f]{48}/);
  assert.doesNotMatch(item.command, /claim=hmc_0{48}/);
  assert.equal(launch.openInTerminal, false);
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-launched", id: launch.id,
    names: [`hm-acme-${worker!.name.toLowerCase()}`], created: [`hm-acme-${worker!.name.toLowerCase()}`], errors: [] } })); });
  await f.settle();
  // The sheet says what started and where, and offers its panel or another launch.
  assert.match(f.host.textContent!, new RegExp(`Started ${worker!.name} on This Mac\\.`));
  assert.deepEqual(Array.from(f.host.querySelectorAll(".launch-footer button")).map(button => button.textContent?.trim()),
    ["Close", "Open agent", "Launch another"]);
  await f.click("Open agent");
  assert.deepEqual(f.opened, [worker!.id]);
  await f.click("Launch another");
  assert.ok(f.host.querySelector("select"), "the form is back");
  const task = Array.from(f.host.querySelectorAll("label")).find(l => l.firstChild?.textContent?.trim() === "Task (optional)")!.querySelector("input")!;
  assert.equal(task.value, "", "for another task");
});

test("one status line says the first reason Start is off, and the preview stays folded while it builds", async t => {
  const f = await fixture(t, { patch: { maxConcurrent: 1 } });
  const status = () => f.host.querySelector(".launch-status")?.textContent ?? null;
  // Terminals first come up: without the broker, its own notice says why.
  assert.equal(status(), null);
  assert.ok(f.host.querySelector(".term-notice"), "the terminal notice, with its own action");
  assert.equal(f.button("Start in background")!.disabled, true);
  const preview = f.host.querySelector(".launch-pre")!;
  assert.equal(preview.closest("details")?.open, false, "the command preview is folded");
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  await f.settle();
  assert.equal(status(), null, "nothing holds Start");
  assert.equal(f.button("Start in background")!.disabled, false);
});

test("a template at its limit says so in the status line, ahead of the terminal", async t => {
  const f = await fixture(t, { patch: { maxConcurrent: 1 }, reserved: 1 });
  assert.equal(f.host.querySelector(".launch-status")?.textContent,
    "1 of at most 1 running: wait for one to finish, or raise the limit in the template.");
  assert.equal(f.host.textContent!.match(/of at most 1 running/g)?.length, 1, "the count is said once, in the status line");
  assert.equal(f.host.querySelector(".term-notice"), null, "one reason at a time");
  assert.equal(f.button("Start in background")!.disabled, true);
});

test("a template edited after the sheet read it is not launched from the old copy: Start reserves nothing and says so", async t => {
  const f = await fixture(t);
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  // Another window narrows the template's permissions after this sheet loaded it.
  f.hive.workerTemplates.update(f.hive.identity.getAgent("human"), f.template.id, { expectedRevision: f.template.revision,
    spec: { ...f.template.spec, permissionProfile: "read-only" } });
  await f.click("Start in background");
  assert.match(f.host.textContent!, /The template changed since this sheet loaded it, so nothing was started\./);
  assert.equal(f.posted.find(message => message.type === "terminal-launch"), undefined, "nothing is launched");
  assert.deepEqual(f.hive.identity.listAgents().filter(agent => agent.templateId === f.template.id), [], "and nothing is reserved");
});

test("a profile the template's CLI does not get is named as not applied", async t => {
  const f = await fixture(t, { patch: { software: "agent", permissionProfile: "read-only" } });
  assert.match(f.host.textContent!, /Read-only permissions \(not applied to agent\)\./);
});

test("Start under the template's pinned account attaches it, and the notice says which", async t => {
  const f = await fixture(t, { accounts: [account()], pin: true, patch: { software: "codex", environment: {}, secretNames: [] } });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  await f.type("Task (optional)", "api");
  await f.click("Start in background");
  const launch = f.posted.find(message => message.type === "terminal-launch");
  assert.ok(launch && "launches" in launch);
  assert.deepEqual(launch.launches[0]!.account, { id: f.accounts[0]!.id, driver: "codex", label: "Work", homePath: "", shadowPath: "" });
  assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: f.accounts[0]!.id, record: true }]);
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-launched", id: launch.id,
    names: ["hm-acme-api"], created: ["hm-acme-api"], errors: [] } })); });
  await f.settle();
  assert.match(f.host.textContent!, /Account: Work · usage unknown/);
});

test("a pinned account's command shows in the preview and is what Start runs, with the template's flags", async t => {
  const f = await fixture(t, { accounts: [account({ command: "codex-work" })], pin: true,
    patch: { software: "codex", model: "gpt-6-sol", effort: "high", environment: {}, secretNames: [] } });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  const preview = f.host.querySelector(".launch-pre")!.textContent!;
  assert.match(preview, new RegExp(`^cd -- '/Users/me/acme' && HIVEMIND_ROLE='worker' codex-work ${DEVELOPMENT} -m gpt-6-sol -c model_reasoning_effort=high ${NOTIFY} --auto '`));
  assert.doesNotMatch(f.host.textContent!, /The account chosen at launch decides the command/, "a pin leaves nothing to choose");
  await f.type("Task (optional)", "api");
  await f.click("Start in background");
  const launch = f.posted.find(message => message.type === "terminal-launch");
  assert.ok(launch && "launches" in launch);
  const item = launch.launches[0]!;
  assert.match(item.command, new RegExp(`^HIVEMIND_ROLE='worker' codex-work ${DEVELOPMENT} -m gpt-6-sol -c model_reasoning_effort=high ${NOTIFY} --auto '`));
  assert.match(item.command, /claim=hmc_[0-9a-f]{48}/);
  assert.deepEqual(item.account, { id: f.accounts[0]!.id, driver: "codex", label: "Work", homePath: "", shadowPath: "", command: "codex-work" });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-launched", id: launch.id,
    names: ["hm-acme-api"], created: ["hm-acme-api"], errors: [] } })); });
  await f.settle();
  assert.match(f.host.textContent!, /Account: Work · runs codex-work · usage unknown/);
});

test("without a pin the policy's account decides the command at Start, and the preview says which accounts would", async t => {
  const f = await fixture(t, { accounts: [account({ label: "Plain", homePath: "~/.codex-plain" }), account({ command: "/opt/tools/codex-work" })],
    patch: { software: "codex", environment: {}, secretNames: [] } });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  assert.match(f.host.querySelector(".launch-pre")!.textContent!, new RegExp(`HIVEMIND_ROLE='worker' codex ${DEVELOPMENT} ${NOTIFY} --auto '`), "Software's own until the pick is known");
  assert.match(f.host.textContent!, /The account chosen at launch decides the command: Work runs \/opt\/tools\/codex-work\./);
  // Sequential takes the first account, which names no command: the launch is Software's, as before the field.
  await f.type("Task (optional)", "api");
  await f.click("Start in background");
  const first = f.posted.find(message => message.type === "terminal-launch");
  assert.ok(first && "launches" in first);
  assert.match(first.launches[0]!.command, new RegExp(`^HIVEMIND_ROLE='worker' codex ${DEVELOPMENT} ${NOTIFY} --auto '`));
  assert.deepEqual(first.launches[0]!.account, { id: f.accounts[0]!.id, driver: "codex", label: "Plain", homePath: "~/.codex-plain", shadowPath: "" });
});

test("a template whose Software is an alias takes no account and runs the alias itself", async t => {
  const f = await fixture(t, { accounts: [account({ command: "codex-work" })] });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  assert.doesNotMatch(f.host.textContent!, /The account chosen at launch decides the command/);
  await f.type("Task (optional)", "api");
  await f.click("Start in background");
  const launch = f.posted.find(message => message.type === "terminal-launch");
  assert.ok(launch && "launches" in launch);
  assert.match(launch.launches[0]!.command, new RegExp(`^HIVEMIND_ROLE='worker' codex-hm ${DEVELOPMENT} ${NOTIFY} --auto '`));
  assert.equal("account" in launch.launches[0]!, false);
  assert.deepEqual(f.resolves(), []);
});

test("an exhausted account reserves no worker and says when the first one resets", async t => {
  const f = await fixture(t, { accounts: [account()], pin: true, patch: { software: "codex", environment: {}, secretNames: [] },
    resolution: { kind: "exhausted", earliestReset: Date.now() + 2 * 3_600_000 + 60_000 } });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  await f.type("Task (optional)", "api");
  await f.click("Start in background");
  assert.deepEqual(f.hive.identity.listAgents().filter(agent => agent.templateId === f.template.id), []);
  assert.equal(f.posted.some(message => message.type === "terminal-launch"), false);
  assert.match(f.host.textContent!, /Every Codex account is used up\. The first resets at .+ \(in 2h\)\./);
  assert.doesNotMatch(f.host.textContent!, /gives up after 30 minutes/, "nothing was reserved, so nothing gives up");
});

test("a template edited after the sheet loaded it reserves nothing; the sheet reloads it, and Start then launches what it shows", async t => {
  const f = await fixture(t);
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  f.hive.workerTemplates.update(f.hive.identity.getAgent("human"), f.template.id, { expectedRevision: 1, spec: spec({ extraFlags: "--fast" }) });
  await f.type("Task (optional)", "Settings page");
  await f.click("Start in background");
  await f.settle();
  const workers = () => f.hive.identity.listAgents().filter(agent => agent.templateId === f.template.id);
  assert.deepEqual(workers(), [], "the stale launch reserved nothing");
  assert.equal(f.posted.some(message => message.type === "terminal-launch"), false);
  assert.match(f.host.textContent!, /The template changed since this sheet loaded it, so nothing was started\./);
  assert.match(f.host.querySelector(".launch-pre")!.textContent!, new RegExp(`codex-hm ${DEVELOPMENT} ${NOTIFY} --fast '`), "the preview shows the current settings");
  await f.click("Start in background");
  const launch = f.posted.find(message => message.type === "terminal-launch");
  assert.ok(launch && "launches" in launch);
  assert.match(launch.launches[0]!.command, new RegExp(`codex-hm ${DEVELOPMENT} ${NOTIFY} --fast '`));
  assert.equal(workers().length, 1);
});

test("a variable the account controls disables Start and names the account", async t => {
  const f = await fixture(t, { accounts: [account()], patch: { software: "codex", environment: { CODEX_HOME: "/tmp/elsewhere" }, secretNames: [] } });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  assert.match(f.host.textContent!, /CODEX_HOME is managed by the account Work; remove it\./);
  assert.equal(f.button("Start in background")!.disabled, true);
  assert.equal(f.button("Open in Terminal")!.disabled, true);
});

test("each resolved account reads as the launch's line or as the reason it cannot start", () => {
  const now = Date.UTC(2026, 0, 1, 9);
  const work = { id: "acct_1", driver: "codex" as const, label: "Work", homePath: "", shadowPath: "", command: "codex" as const,
    order: 0, revision: 1, lastSelectedAt: null, createdAt: 1, updatedAt: 1 };
  assert.deepEqual(accountOutcome({ kind: "none" }, "codex", now), { ok: true, account: null, text: null });
  const warning = "Work is used up until 2026-01-01T10:00:00.000Z";
  assert.deepEqual(accountOutcome({ kind: "account", account: work, reason: "pin", stale: false, warning }, "codex", now),
    { ok: true, account: { id: "acct_1", driver: "codex", label: "Work", homePath: "", shadowPath: "" }, text: `Account: Work · ${warning}` });
  // An account that names its command carries it and says so; the driver's own is not carried.
  const wrapped = { ...work, command: "codex-work" };
  assert.deepEqual(accountOutcome({ kind: "account", account: wrapped, reason: "sequential", stale: true, warning: null }, "codex", now),
    { ok: true, account: { id: "acct_1", driver: "codex", label: "Work", homePath: "", shadowPath: "", command: "codex-work" },
      text: "Account: Work · runs codex-work · usage unknown" });
  assert.equal(autoCommandNote([work], "codex"), null);
  assert.equal(autoCommandNote([wrapped, { ...work, id: "acct_2", label: "Plain" }, { ...wrapped, id: "acct_3", label: "Other", command: "codex2" }], "codex"),
    "The account chosen at launch decides the command: Work runs codex-work, Other runs codex2.");
  assert.equal(autoCommandNote([wrapped], "claude"), null, "another driver's accounts do not count");
  assert.deepEqual(accountOutcome({ kind: "exhausted", earliestReset: null }, "claude", now),
    { ok: false, text: "Every Claude account is used up." });
  assert.deepEqual(accountOutcome({ kind: "unknown-pin", pin: "gone" }, "codex", now),
    { ok: false, text: "That account was removed; pick another." });
});

test("a project folder missing on the template's host: the reservation is given back while Human decides, and made again to launch", async t => {
  const buildMac = { id: "20000000-0000-4000-8000-000000000001", label: "Build Mac", online: true };
  const event = (detail: Record<string, unknown>) => act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail })); });
  const offer = (index: number) => ({ index, code: "clone-required", message: "missing", clone: { host: buildMac.id, cwd: "/Users/me/acme", bytes: 1000 } });
  for (const answer of ["Clone and launch", "Don't clone"] as const) {
    const f = await fixture(t, { hosts: [buildMac], patch: { hostId: buildMac.id, secretNames: [] } });
    await event({ type: "terminal-status", tmux: "available", broker: "connected" });
    await f.settle();
    await f.click("Start in background");
    const first = f.posted.find(message => message.type === "terminal-launch");
    assert.ok(first && first.type === "terminal-launch");
    const reserved = () => f.hive.identity.listAgents().filter(agent => agent.templateId === f.template.id);
    const [worker] = reserved();
    await event({ type: "terminal-launched", id: first.id, names: [null], created: [], errors: [offer(0)] });
    await f.settle();
    assert.ok(f.host.querySelector("[aria-label='Clone the project']"), "Human is asked");
    assert.equal(f.hive.identity.getAgent(worker!.id).removedAt !== undefined, true, "the reservation is given back meanwhile");
    await f.click(answer);
    if (answer === "Don't clone") {
      assert.match(f.host.textContent!, /Not launched: \/Users\/me\/acme is missing there and was not cloned\./);
      assert.doesNotMatch(f.host.textContent!, /gives up after 30 minutes/, "no reservation is left behind");
      assert.equal(reserved().filter(agent => agent.removedAt === undefined).length, 0);
      continue;
    }
    const clone = f.posted.find(message => message.type === "project-clone");
    assert.ok(clone && clone.type === "project-clone");
    await event({ type: "project-cloned", id: clone.id, host: buildMac.id, cwd: "/Users/me/acme" });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_200)); });
    const launches = f.posted.filter(message => message.type === "terminal-launch");
    assert.equal(launches.length, 2, "launched again once cloned");
    const second = launches[1]!;
    assert.ok(second.type === "terminal-launch");
    const live = reserved().filter(agent => agent.removedAt === undefined);
    assert.equal(live.length, 1, "one worker reserved, made right before the launch again");
    assert.notEqual(live[0]!.id, worker!.id);
    assert.equal(second.launches[0]!.agent, live[0]!.name);
    const ticket = (command: string) => /claim=(hmc_[0-9a-f]{48})/.exec(command)?.[1];
    assert.notEqual(ticket(second.launches[0]!.command), ticket(first.launches[0]!.command), "with a ticket of its own");
    await event({ type: "terminal-launched", id: second.id, names: [`hm-acme-${live[0]!.name.toLowerCase()}`],
      created: [`hm-acme-${live[0]!.name.toLowerCase()}`], errors: [] });
    await f.settle();
    assert.match(f.host.textContent!, new RegExp(`Started ${live[0]!.name} on Build Mac\\.`));
    const stored = JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes;
    assert.equal(stored[live[0]!.name].host, buildMac.id, "its card remembers where it runs");
  }
});

test("a template whose host is gone says so once, and choosing a local template leaves nothing of it behind", async t => {
  const buildMac = { id: "20000000-0000-4000-8000-000000000001", label: "Build Mac", online: true };
  const f = await fixture(t, { hosts: [buildMac], patch: { hostId: buildMac.id }, hostsGone: true,
    more: [{ label: "Local worker", description: "Runs here." }] });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  await f.settle();
  assert.equal(f.host.querySelector(".launch-status")?.textContent, "This template's host is not connected to Hivemind Server.");
  assert.equal(f.host.querySelector('[role="alert"]'), null, "not again as the connection that could not be read for it");
  assert.doesNotMatch(f.host.textContent!, /Host not found/);
  const local = f.hive.workerTemplates.list(f.hive.projects.listProjects()[0]!.id).find(item => item.slug === "more-1")!;
  await f.choose("Template", local.id);
  assert.equal(f.host.querySelector(".launch-status"), null, "nothing holds Start");
  assert.doesNotMatch(f.host.textContent!, /Host not found|host is not connected/);
  assert.equal(f.button("Start in background")!.disabled, false);
});

test("the project and template stay as they are while a launch runs", async t => {
  const f = await fixture(t);
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  await f.click("Start in background");
  assert.ok(f.posted.some(message => message.type === "terminal-launch"), "launching");
  assert.equal(f.select("Project")!.disabled, true, "the launch is built for this project");
  assert.equal(f.select("Template")!.disabled, true, "and this template");
});

test("Launch another waits out the app's launch interval before it reserves, and a launch the app refused gives its worker back", async t => {
  const { THROTTLED_MESSAGE } = await import("./use-terminal.ts");
  const f = await fixture(t);
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
  const launches = () => f.posted.filter(message => message.type === "terminal-launch");
  const live = () => f.hive.identity.listAgents().filter(agent => agent.templateId === f.template.id && agent.removedAt === undefined);
  await f.click("Start in background");
  const first = launches()[0]!;
  assert.ok(first.type === "terminal-launch");
  const name = first.launches[0]!.agent!.toLowerCase();
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-launched", id: first.id,
    names: [`hm-acme-${name}`], created: [`hm-acme-${name}`], errors: [] } })); });
  await f.settle();
  await f.click("Launch another");
  await f.click("Start in background");
  assert.equal(launches().length, 1, "the app takes one launch a second: the second waits");
  assert.equal(live().length, 1, "and reserves nothing while it waits");
  for (let i = 0; i < 40 && launches().length < 2; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  assert.equal(launches().length, 2, "launched once the interval passed");
  assert.equal(live().length, 2);
  // Another launch of this window got there first: the app refuses this one before anything runs.
  const second = launches()[1]!;
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-error", id: second.id,
    code: "internal", message: THROTTLED_MESSAGE, stream: null } })); });
  await f.settle();
  assert.equal(live().length, 1, "its worker is given back at once, not held for 30 minutes");
  assert.match(f.host.querySelector('[role="alert"]')!.textContent!, /Hivemind is still handling the last request\./);
  assert.doesNotMatch(f.host.textContent!, /gives up after 30 minutes/);
});
