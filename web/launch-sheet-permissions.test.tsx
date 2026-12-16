import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { Hive } from "../src/server/hive.ts";
import { createApp } from "../src/server/app.ts";
import type { PermissionProfile } from "../src/shared/permission-profiles.ts";
import type { Agent, Project } from "../src/shared/types.ts";
import type { NativeMessage } from "./native-bridge.ts";
import { withoutListeningHooks } from "../src/test-support/listening-hooks.ts";

// Permission profiles in Launch agent (#468, docs/worker-templates.md#launch-agent): the template editor's profiles, all
// of them whatever the project's permission maximum (that limits brains only), remembered per project; the command comes
// from the same launch builder, and each employee's card records the profile its last launch started a session with, so
// Resume same employees reuses it. In-process only: no server, socket, broker or CLI is reached.

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { TERMINAL_EVENT } = await import("./native-bridge.ts");
const { resetTerminalHub } = await import("./use-terminal.ts");
const { LaunchSheet } = await import("./LaunchSheet.tsx");
const { adoptPlaces } = await import("./launch-memory.ts");
const { CURSOR_HIVEMIND_TOOLS } = await import("../src/shared/permission-profiles.ts");
after(() => window.happyDOM.close());

/** Hivemind's tools approved, and the profile its MCP process learns. */
const codexTools = (profile: string) =>
  `-a never -c mcp_servers.hivemind.default_tools_approval_mode=approve -c mcp_servers.hivemind.env.HIVEMIND_PERMISSION_PROFILE=${profile}`;
const READ_ONLY = `-s read-only ${codexTools("read-only")}`;
const DEVELOPMENT = "-s workspace-write -c sandbox_workspace_write.network_access=true " +
  `-c 'sandbox_workspace_write.writable_roots=[".git"]' ${codexTools("development")}`;
const FULL = `-s danger-full-access ${codexTools("full")}`;
const escaped = (text: string) => text.replace(/[[\]().*$]/g, "\\$&");

type Options = {
  /** Stored launch settings, as the sheet keeps them in this browser. */
  saved?: Record<string, unknown>;
  /** Each project's permission maximum, by slug; `beta` adds a second project. */
  maxima?: Record<string, PermissionProfile>;
  /** Workers of the first project, for Resume same employees. */
  workers?: string[];
  /** The broker's sessions, listed once it is connected. */
  sessions?: Record<string, unknown>[];
  /** The fixed-agent Resume (Needs you, the agent panel): exactly this agent. */
  resumeAgentId?: string;
  /** A task-bound worker of the first project, launched from a template with this profile (From a template…). */
  templateWorker?: PermissionProfile;
  /** What the server's Find last conversations answers, when it answers. */
  conversations?: Promise<Record<string, unknown>>;
};

async function fixture(t: TestContext, options: Options = {}) {
  window.localStorage.clear();
  window.localStorage.setItem("hivemind-launch", JSON.stringify({ software: "codex", ...options.saved }));
  const dir = mkdtempSync(path.join(os.tmpdir(), "launch-sheet-permissions-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const app = createApp(hive);
  const human = hive.identity.getAgent("human");
  if (options.maxima?.beta) hive.projects.createProject(human, { name: "Beta", slug: "beta" });
  for (const [slug, maximum] of Object.entries(options.maxima ?? {})) hive.projects.updateProject(human, slug, { maxPermissionProfile: maximum });
  const projects: Project[] = hive.projects.listProjects().map(project => ({ ...project, worktree: `/Users/me/${project.slug}` }));
  const acme = projects.find(project => project.slug === "acme")!;
  if (options.templateWorker) {
    const template = hive.workerTemplates.create(human, acme.id, { slug: "codex-task", spec: { label: "Codex task", description: "A task",
      software: "codex", model: "", effort: "", extraFlags: "", environment: {}, secretNames: [], seniority: "mid", focus: "",
      maxConcurrent: 2, enabled: true, permissionProfile: options.templateWorker } });
    hive.identity.join({ role: "worker", claim: hive.identity.reserve(human, template, "Tess").ticket });
  }
  const templateWorker = hive.identity.listAgents().find(agent => agent.templateId)?.name ?? "";
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    if (url === "/api/ui/agents/conversations") return Response.json({ conversations: await options.conversations ?? {} });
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
  const workers: Agent[] = (options.workers ?? []).map(name => ({ ...human, id: name.toLowerCase(), name, role: "worker", seniority: "mid",
    focus: "frontend", project: acme.slug, projectId: acme.id }));
  /** The sheet with the roster as the server has it now (an agent that joined since, say). */
  const render = async () => {
    await act(async () => root.render(<LaunchSheet projects={projects} agents={[...hive.identity.listAgents(), ...workers]}
      defaultProject={acme.slug} onClose={() => undefined} resumeAgentId={options.resumeAgentId} />));
    await settle();
  };
  await render();
  const event = async (detail: Record<string, unknown>) => {
    await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail })); });
    await settle();
  };
  await event({ type: "terminal-status", tmux: "available", broker: "connected" });
  if (options.sessions) await event({ type: "sessions", items: options.sessions });
  /** A field of the sheet itself, not of a Resume card. */
  const sheetLabelled = (label: string) => Array.from(host.querySelectorAll("label"))
    .find(item => !item.closest(".launch-card") && item.firstChild?.textContent?.trim() === label);
  const select = (label: string, scope: Element = host) => Array.from(scope.querySelectorAll("label"))
    .find(item => (scope !== host || !item.closest(".launch-card")) && item.firstChild?.textContent?.trim() === label)?.querySelector("select");
  const choose = async (label: string, value: string, scope: Element = host) => {
    const target = select(label, scope);
    assert.ok(target, label);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(target, value);
      target.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    });
    await settle();
  };
  const setInput = async (label: string, value: string) => {
    const control = sheetLabelled(label)?.querySelector("input");
    assert.ok(control, label);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(control, value);
      control.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    });
    await settle();
  };
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent?.trim() === label);
  const click = async (label: string) => {
    const target = button(label);
    assert.ok(target, label);
    await act(async () => target.click());
    await settle();
  };
  // The launches, the preview and the cards' text without what keeps each agent listening (#463): `raw` and `rawPreview`
  // have it, and src/shared/launch-prompt.test.ts checks it word for word.
  const raw = () => posted.filter((message): message is Extract<NativeMessage, { type: "terminal-launch" }> => message.type === "terminal-launch");
  const launched = () => raw().map(message => ({ ...message,
    launches: message.launches.map(item => ({ ...item, command: withoutListeningHooks(item.command) })) }));
  const rawPreview = () => host.querySelector('[aria-label="Command preview"] pre')?.textContent ?? "";
  const preview = () => withoutListeningHooks(rawPreview());
  const card = (name: string) => Array.from(host.querySelectorAll("article.launch-card"))
    .find(item => item.querySelector("strong")?.textContent === name)!;
  const cardText = (name: string) => withoutListeningHooks(card(name).textContent!);
  const stored = () => JSON.parse(window.localStorage.getItem("hivemind-launch")!);
  return { hive, human, host, projects, select, choose, setInput, button, click, raw, launched, rawPreview, preview, card, cardText, stored,
    event, settle, render, templateWorker };
}

const options = (target: HTMLSelectElement | null | undefined) => Array.from(target!.options).map(option => option.textContent);

test("the Permissions select offers every profile whatever the project's maximum, and Unmanaged by default changes no command", async t => {
  const f = await fixture(t);
  assert.deepEqual(options(f.select("Permissions")), ["Read-only", "Development", "Full", "Unmanaged"],
    "a new project's maximum is Read-only, which limits brains only");
  assert.equal(f.select("Permissions")!.value, "unmanaged", "nothing is passed until Human picks a profile");
  assert.ok(f.preview().startsWith("cd -- '/Users/me/acme' && HIVEMIND_ROLE='brain' codex '"), f.preview().slice(0, 80));
  assert.match(f.host.querySelector("#launch-permission-help")!.textContent!, /^Hivemind passes nothing: /);
  assert.doesNotMatch(f.host.querySelector("#launch-permission-help")!.textContent!, /maximum/);

  await f.choose("Permissions", "read-only");
  assert.ok(f.preview().startsWith(`cd -- '/Users/me/acme' && HIVEMIND_ROLE='brain' codex ${READ_ONLY} '`), f.preview().slice(0, 200));
  assert.match(f.host.querySelector("#launch-permission-help")!.textContent!, /Codex runs in its read-only sandbox and never asks\./);
  assert.deepEqual(f.stored().profiles, { acme: "read-only" });
  await f.click("Start in background");
  const [launch] = f.launched();
  assert.ok(launch!.launches[0]!.command.startsWith(`HIVEMIND_ROLE='brain' codex ${READ_ONLY} '`), "the launch runs what the preview showed");
  assert.equal(launch!.launches[0]!.profile, "read-only", "and tells the broker which profile, for it to record with the session");
});

test("a brain's Development launch is built by the same builder, approves Hivemind's own tools, and is remembered per project", async t => {
  const f = await fixture(t, { maxima: { beta: "read-only" }, saved: { software: "claude" } });
  assert.deepEqual(options(f.select("Permissions")), ["Read-only", "Development", "Full", "Unmanaged"]);
  await f.choose("Permissions", "development");
  const shown = f.rawPreview();
  assert.match(shown, /hivemind_claude_settings="\$\(.* claude-settings development\)" && HIVEMIND_ROLE='brain' claude --settings "\$hivemind_claude_settings" /);
  assert.doesNotMatch(shown, /HIVEMIND_CLAUDE_SETTINGS/, "the profile's file carries the status-line tap, so Claude gets one settings file");
  // Hivemind's own tools are allowed, so a brain never waits on an approval for send, wait or assign_task.
  const rules = JSON.parse(f.host.querySelector('[aria-label="Claude\'s permission rules"] pre')!.textContent!);
  assert.equal(rules.permissions.defaultMode, "dontAsk");
  assert.ok(rules.permissions.allow.includes("mcp__hivemind"));
  await f.setInput("Software", "codex");
  assert.ok(f.preview().includes(`HIVEMIND_ROLE='brain' codex ${DEVELOPMENT} '`), f.preview().slice(0, 300));
  await f.setInput("Software", "claude");

  // Each project keeps its own pick.
  await f.choose("Project", "beta");
  assert.deepEqual(options(f.select("Permissions")), ["Read-only", "Development", "Full", "Unmanaged"]);
  assert.equal(f.select("Permissions")!.value, "unmanaged");
  await f.choose("Permissions", "read-only");
  await f.choose("Project", "acme");
  assert.equal(f.select("Permissions")!.value, "development");
  assert.deepEqual(f.stored().profiles, { acme: "development", beta: "read-only" });

  await f.click("Start in background");
  const [launch] = f.raw();
  const item = launch!.launches[0]!;
  assert.equal(item.agent, null);
  assert.match(item.command, /claude-settings development\)" && HIVEMIND_ROLE='brain' claude --settings "\$hivemind_claude_settings" /);
  // A new employee has no name yet: the profile it started with waits under its session's name until it joins.
  await f.event({ type: "terminal-launched", id: launch!.id, names: ["hm-acme-new-1"], created: ["hm-acme-new-1"], errors: [] });
  const waiting = JSON.parse(window.localStorage.getItem("hivemind-launch-sessions")!)["hm-acme-new-1"];
  assert.deepEqual([waiting.profile, waiting.project], ["development", "acme"], "for an employee of its project only");
});

test("Cursor gets no approval of Hivemind's own tools from a profile, and the sheet says so", async t => {
  const f = await fixture(t, { saved: { software: "agent" } });
  await f.choose("Permissions", "development");
  assert.ok(f.preview().includes("HIVEMIND_ROLE='brain' agent --sandbox enabled '"));
  assert.ok(f.host.querySelector("#launch-permission-help")!.textContent!.includes(CURSOR_HIVEMIND_TOOLS));
  await f.choose("Permissions", "read-only");
  assert.ok(!f.host.querySelector("#launch-permission-help")!.textContent!.includes(CURSOR_HIVEMIND_TOOLS), "Not applied says enough");
  assert.match(f.host.querySelector("#launch-permission-help")!.textContent!, /^Not applied: Cursor's CLI has no read-only sandbox/);
});

test("a pick above the project's maximum launches as picked, even with a maximum lowered after the sheet opened", async t => {
  const f = await fixture(t, { maxima: { acme: "full", beta: "read-only" }, saved: { passProject: false, profiles: { acme: "full", gone: "bogus" } } });
  assert.equal(f.select("Permissions")!.value, "full");
  assert.ok(f.preview().includes(`codex ${FULL} '`));
  // Project settings in another window: the maximum limits brains only, so the launch goes as Human picked it.
  f.hive.projects.updateProject(f.human, "acme", { maxPermissionProfile: "read-only" });
  // Another project's worktree, without the project passed on join: no maximum to follow there either.
  await f.setInput("Workspace path", "/Users/me/beta");
  assert.ok(f.preview().includes(`cd -- '/Users/me/beta' && HIVEMIND_ROLE='brain' codex ${FULL} '`), f.preview().slice(0, 200));
  assert.doesNotMatch(f.host.textContent!, /maximum/);
  await f.click("Start in background");
  const [launch] = f.launched();
  assert.ok(launch!.launches[0]!.command.startsWith(`HIVEMIND_ROLE='brain' codex ${FULL} '`), launch!.launches[0]!.command.slice(0, 200));
  assert.equal(launch!.launches[0]!.profile, "full");
  assert.deepEqual(options(f.select("Permissions")), ["Read-only", "Development", "Full", "Unmanaged"]);
  await f.event({ type: "terminal-launched", id: launch!.id, names: ["hm-acme-new-1"], created: ["hm-acme-new-1"], errors: [] });
  assert.doesNotMatch(f.host.textContent!, /lowered/);
  assert.equal(JSON.parse(window.localStorage.getItem("hivemind-launch-sessions")!)["hm-acme-new-1"].profile, "full");
});

test("CLI flags that set permissions themselves conflict with a profile, and nothing launches", async t => {
  const f = await fixture(t, { saved: { extraFlags: "--full-auto" } });
  assert.match(f.preview(), /codex --full-auto '/, "Unmanaged passes the flags as before");
  await f.choose("Permissions", "read-only");
  assert.match(f.host.textContent!, /CLI flags set permissions themselves \(--full-auto\): remove it, or choose the Unmanaged permission profile/);
  assert.equal(f.button("Start in background")!.disabled, true);
});

test("Resume same employees reuses each card's profile, whatever the maximum, and only a session created records what it ran with", async t => {
  const f = await fixture(t, { maxima: { acme: "development" }, workers: ["Atlas", "Bea", "Cy", "Dee"],
    sessions: [{ name: "hm-acme-cy", project: "acme", agent: "Cy", alive: true, attached: 0, createdAt: 1 }],
    saved: { resume: true, profiles: { acme: "read-only" }, tunes: {
      Atlas: { software: "", model: "", effort: "", conversation: "", profile: "full" },
      Cy: { software: "", model: "", effort: "", conversation: "", lastProfile: "full" },
      Dee: { software: "", model: "", effort: "", conversation: "", lastProfile: "development" },
    } } });
  assert.match(f.host.querySelector("#launch-permission-help")!.textContent!,
    /Each employee resumes with the permissions its last launch had, as its card says; these are for employees whose permissions are not known\. A task-bound worker keeps its template's\.$/);
  // Atlas's own pick is Full, above the Development maximum, which limits brains only; Dee's last launch had Development;
  // Bea's is not known, so she follows the sheet's pick.
  assert.equal(f.select("Permissions", f.card("Atlas"))!.value, "full");
  assert.doesNotMatch(f.cardText("Atlas"), /maximum/);
  assert.match(f.cardText("Atlas"), new RegExp(`HIVEMIND_ROLE='worker' codex ${escaped(FULL)} `));
  assert.equal(f.select("Permissions", f.card("Bea"))!.value, "");
  assert.deepEqual(options(f.select("Permissions", f.card("Bea"))), ["Same as above (Read-only)", "Read-only", "Development", "Full", "Unmanaged"]);
  assert.match(f.cardText("Bea"), /HIVEMIND_ROLE='worker' codex -s read-only /);
  assert.equal(f.select("Permissions", f.card("Dee"))!.value, "");
  assert.equal(options(f.select("Permissions", f.card("Dee")))[0], "As its last launch (Development)");
  assert.match(f.cardText("Dee"), new RegExp(`HIVEMIND_ROLE='worker' codex ${escaped(DEVELOPMENT)} `));
  // Cy still runs, with the Full its launch had: its session is reused, and nothing to pick.
  assert.ok(!f.select("Permissions", f.card("Cy")), "nothing to pick for a running employee");
  assert.match(f.cardText("Cy"), /it keeps its session, host, account and permissions \(Full\)\./);

  // A card's own pick is kept on it, never as what its last launch had.
  await f.choose("Permissions", "unmanaged", f.card("Bea"));
  assert.deepEqual([f.stored().tunes.Bea.profile, f.stored().tunes.Bea.lastProfile], ["unmanaged", undefined]);
  assert.match(f.cardText("Bea"), /HIVEMIND_ROLE='worker' codex '/);
  await f.choose("Permissions", "", f.card("Bea"));
  assert.equal("profile" in f.stored().tunes.Bea, false, "back to the sheet's pick");

  await f.click("Start 4 in background");
  const [launch] = f.launched();
  const [atlas, bea, cy, dee] = launch!.launches;
  assert.ok(atlas!.command.includes(`codex ${FULL} `));
  assert.ok(bea!.command.includes(`codex ${READ_ONLY} `));
  assert.deepEqual([atlas, bea, cy, dee].map(item => item!.profile), ["full", "read-only", "full", "development"]);
  // Dee was started by another window meanwhile: the broker reused her session, which ran nothing of this launch. Cy's
  // session ended before the launch reached the app: the broker created it, with the command it stood by with.
  await f.event({ type: "terminal-launched", id: launch!.id, names: ["hm-acme-atlas", "hm-acme-bea", "hm-acme-cy", "hm-acme-dee"],
    created: ["hm-acme-atlas", "hm-acme-bea", "hm-acme-cy"], errors: [] });
  const tunes = f.stored().tunes;
  assert.deepEqual(["Atlas", "Bea", "Cy", "Dee"].map(name => tunes[name].lastProfile), ["full", "read-only", "full", "development"]);
  assert.equal(tunes.Atlas.profile, "full", "Atlas's own pick stays");
  assert.equal(tunes.Bea.profile, undefined);
  assert.equal(tunes.Dee.lastAccount, undefined, "a reused session records nothing of this launch");
});

test("a running employee never holds up the others, and shows the permissions it runs with", async t => {
  // Atlas runs with the Full its launch had, and the sheet's flags set permissions themselves, so a command to start Atlas
  // again could not be built. Bea resumes Unmanaged, which takes those flags.
  const f = await fixture(t, { workers: ["Atlas", "Bea"], saved: { resume: true, extraFlags: "--full-auto", tunes: {
      Atlas: { software: "", model: "", effort: "", conversation: "", lastProfile: "full" },
      Bea: { software: "", model: "", effort: "", conversation: "", profile: "unmanaged" } } },
    sessions: [{ name: "hm-acme-atlas", project: "acme", agent: "Atlas", alive: true, attached: 0, createdAt: 1 }] });
  assert.match(f.cardText("Atlas"), /it keeps its session, host, account and permissions \(Full\)\. It is left out of this launch: if its session ended, its command could not be built \(CLI flags set permissions themselves \(--full-auto\)/);
  assert.match(f.cardText("Bea"), /HIVEMIND_ROLE='worker' codex --full-auto /);
  await f.click("Start in background");
  const [launch] = f.launched();
  assert.deepEqual(launch!.launches.map(item => item.agent), ["Bea"], "Atlas keeps its session, and nothing starts in its place");
});

test("a task-bound worker resumes with its template's profile as the server keeps it, never the project's pick", async t => {
  // Its template is Full; the project's maximum is Read-only, and the sheet's pick Unmanaged.
  const f = await fixture(t, { templateWorker: "full", saved: { resume: true } });
  const tess = f.card(f.templateWorker);
  assert.ok(tess, f.templateWorker);
  assert.ok(!f.select("Permissions", tess), "nothing to pick: its template decided");
  assert.match(tess.textContent!, /Permissions: Full, as its worker template's launch decided\./);
  assert.match(tess.textContent!, new RegExp(`HIVEMIND_ROLE='worker' codex ${escaped(FULL)} `));
  await f.click("Start in background");
  const [launch] = f.launched();
  assert.equal(launch!.launches[0]!.profile, "full");
  assert.ok(launch!.launches[0]!.command.startsWith(`HIVEMIND_ROLE='worker' codex ${FULL} `));
});

test("a fixed agent's Resume keeps the profile its last launch had, and records the one it starts with", async t => {
  const f = await fixture(t, { workers: ["Atlas"], resumeAgentId: "atlas",
    saved: { tunes: { Atlas: { software: "claude", model: "opus", effort: "", conversation: "", lastProfile: "development" } } } });
  assert.equal(f.select("Permissions", f.card("Atlas"))!.value, "", "its settings are chosen afresh, but not its permissions");
  assert.equal(options(f.select("Permissions", f.card("Atlas")))[0], "As its last launch (Development)");
  await f.setInput("Software", "codex");
  assert.ok(f.cardText("Atlas").includes(`HIVEMIND_ROLE='worker' codex ${DEVELOPMENT} `));
  await f.choose("Permissions", "full", f.card("Atlas"));
  await f.click("Start in background");
  const [launch] = f.launched();
  assert.ok(launch!.launches[0]!.command.startsWith(`HIVEMIND_ROLE='worker' codex ${FULL} `));
  await f.event({ type: "terminal-launched", id: launch!.id, names: ["hm-acme-atlas"], created: ["hm-acme-atlas"], errors: [] });
  const atlas = f.stored().tunes.Atlas;
  assert.deepEqual([atlas.profile, atlas.lastProfile], ["full", "full"]);
  assert.deepEqual([atlas.software, atlas.model], ["claude", "opus"], "the rest of its card stays as stored");
});

test("with the sheet left open, a new employee that joins keeps the profile it started with through later changes", async t => {
  const f = await fixture(t);
  await f.choose("Permissions", "development");
  await f.click("Start in background");
  const [launch] = f.launched();
  await f.event({ type: "terminal-launched", id: launch!.id, names: ["hm-acme-new-1"], created: ["hm-acme-new-1"], errors: [] });
  // The new brain joins from that session; the sheet sees it run there first (a card with only its host), then the app
  // moves the launch's place onto its stored card while the sheet stays open.
  const joined = f.hive.identity.join({ role: "brain", project: "acme", terminalSession: "hm-acme-new-1" }).agent;
  await f.render();
  await f.event({ type: "sessions", items: [{ name: "hm-acme-new-1", project: "acme", agent: null, alive: true, attached: 0, createdAt: 1 }] });
  await act(async () => adoptPlaces(f.hive.identity.listAgents(), null));
  await f.settle();
  assert.equal(f.stored().tunes[joined.name].lastProfile, "development");
  // Human picks Read-only for the next launch: the new employee's card keeps what it started with.
  await f.choose("Permissions", "read-only");
  assert.equal(f.stored().tunes[joined.name].lastProfile, "development");
  assert.equal(f.stored().profiles.acme, "read-only");
  // And the sheet shows it, without being opened again.
  const resume = Array.from(f.host.querySelectorAll("label.check")).find(item => item.textContent?.trim() === "Resume same employees")
    ?.querySelector("input");
  assert.ok(resume);
  await act(async () => resume.click());
  await f.settle();
  assert.match(f.cardText(joined.name), /Running: it keeps its session, host, account and permissions \(Development\)\./);
});

test("an answer of Find last conversations that arrives after a Permissions change keeps the change", async t => {
  let answer!: (conversations: Record<string, unknown>) => void;
  const conversations = new Promise<Record<string, unknown>>(resolve => { answer = resolve; });
  const f = await fixture(t, { workers: ["Atlas"], conversations,
    saved: { resume: true, tunes: { Atlas: { software: "", model: "", effort: "", conversation: "", profile: "full" } } } });
  await f.click("Find last conversations");
  // While it looks, Human narrows Atlas, and the sheet's pick for the project.
  await f.choose("Permissions", "read-only", f.card("Atlas"));
  await f.choose("Permissions", "development");
  await act(async () => answer({ atlas: { cli: "codex", software: "codex", id: "01a10000-cd9d-7fa0-9b9e-000000000001", cwd: "/Users/me/acme", at: 1 } }));
  await f.settle();
  assert.match(f.host.textContent!, /Found the last conversation of 1 of 1 employees\./);
  assert.equal(f.select("Permissions", f.card("Atlas"))!.value, "read-only");
  assert.equal(f.stored().tunes.Atlas.profile, "read-only", "never the Full it read before");
  assert.equal(f.stored().tunes.Atlas.conversation, "01a10000-cd9d-7fa0-9b9e-000000000001");
  assert.equal(f.stored().profiles.acme, "development");
  assert.match(f.cardText("Atlas"), new RegExp(`codex ${escaped(READ_ONLY)} resume 01a10000-cd9d-7fa0-9b9e-000000000001 `));
});
