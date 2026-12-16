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

// Permission profiles in Launch agent (#468, docs/worker-templates.md#launch-agent): the template editor's profiles,
// offered up to the project's permission maximum and remembered per project; the command comes from the same launch
// builder, and each employee's card keeps the profile its last launch had, so Resume same employees reuses it.
// In-process only: no server, socket, broker or CLI is reached.

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { TERMINAL_EVENT } = await import("./native-bridge.ts");
const { resetTerminalHub } = await import("./use-terminal.ts");
const { LaunchSheet } = await import("./LaunchSheet.tsx");
after(() => window.happyDOM.close());

const CODEX_TOOLS = "-a never -c mcp_servers.hivemind.default_tools_approval_mode=approve";
const READ_ONLY = `-s read-only ${CODEX_TOOLS}`;
const DEVELOPMENT = "-s workspace-write -c sandbox_workspace_write.network_access=true " +
  `-c 'sandbox_workspace_write.writable_roots=[".git"]' ${CODEX_TOOLS}`;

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
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    if (url === "/api/ui/agents/conversations") return Response.json({ conversations: {} });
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
  await act(async () => root.render(<LaunchSheet projects={projects} agents={[...hive.identity.listAgents(), ...workers]}
    defaultProject={acme.slug} onClose={() => undefined} resumeAgentId={options.resumeAgentId} />));
  await settle();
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
  const launched = () => posted.filter((message): message is Extract<NativeMessage, { type: "terminal-launch" }> => message.type === "terminal-launch");
  const preview = () => host.querySelector('[aria-label="Command preview"] pre')?.textContent ?? "";
  const card = (name: string) => Array.from(host.querySelectorAll("article.launch-card"))
    .find(item => item.querySelector("strong")?.textContent === name)!;
  const stored = () => JSON.parse(window.localStorage.getItem("hivemind-launch")!);
  return { hive, host, projects, select, choose, setInput, button, click, launched, preview, card, stored, event, settle };
}

const options = (target: HTMLSelectElement | null | undefined) => Array.from(target!.options).map(option => option.textContent);

test("the Permissions select offers the profiles up to the project's maximum, and Unmanaged by default changes no command", async t => {
  const f = await fixture(t);
  assert.deepEqual(options(f.select("Permissions")), ["Read-only", "Unmanaged"], "a new project's maximum is Read-only");
  assert.equal(f.select("Permissions")!.value, "unmanaged", "nothing is passed until Human picks a profile");
  assert.ok(f.preview().startsWith("cd -- '/Users/me/acme' && HIVEMIND_ROLE='brain' codex '"), f.preview().slice(0, 80));
  assert.match(f.host.querySelector("#launch-permission-help")!.textContent!,
    /^Hivemind passes nothing: .* Offered up to this project's permission maximum, Read-only \(Project settings\)\.$/);

  await f.choose("Permissions", "read-only");
  assert.ok(f.preview().startsWith(`cd -- '/Users/me/acme' && HIVEMIND_ROLE='brain' codex ${READ_ONLY} '`), f.preview().slice(0, 200));
  assert.match(f.host.querySelector("#launch-permission-help")!.textContent!, /Codex runs in its read-only sandbox and never asks\./);
  assert.deepEqual(f.stored().profiles, { acme: "read-only" });
  await f.click("Start in background");
  const [launch] = f.launched();
  assert.ok(launch!.launches[0]!.command.startsWith(`HIVEMIND_ROLE='brain' codex ${READ_ONLY} '`), "the launch runs what the preview showed");
});

test("a brain's Development launch is built by the same builder, approves Hivemind's own tools, and is remembered per project", async t => {
  const f = await fixture(t, { maxima: { acme: "full", beta: "development" }, saved: { software: "claude" } });
  assert.deepEqual(options(f.select("Permissions")), ["Read-only", "Development", "Full", "Unmanaged"]);
  await f.choose("Permissions", "development");
  const shown = f.preview();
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
  assert.deepEqual(options(f.select("Permissions")), ["Read-only", "Development", "Unmanaged"]);
  assert.equal(f.select("Permissions")!.value, "unmanaged");
  await f.choose("Permissions", "read-only");
  await f.choose("Project", "acme");
  assert.equal(f.select("Permissions")!.value, "development");
  assert.deepEqual(f.stored().profiles, { acme: "development", beta: "read-only" });

  await f.click("Start in background");
  const [launch] = f.launched();
  const item = launch!.launches[0]!;
  assert.equal(item.agent, null);
  assert.match(item.command, /claude-settings development\)" && HIVEMIND_ROLE='brain' claude --settings "\$hivemind_claude_settings" /);
  // A new employee has no name yet: the profile it started with waits under its session's name until it joins.
  await f.event({ type: "terminal-launched", id: launch!.id, names: ["hm-acme-new-1"], created: ["hm-acme-new-1"], errors: [] });
  assert.equal(JSON.parse(window.localStorage.getItem("hivemind-launch-sessions")!)["hm-acme-new-1"].profile, "development");
});

test("a pick above a maximum lowered since is capped at it, and the sheet says so", async t => {
  const f = await fixture(t, { maxima: { acme: "development" }, saved: { profiles: { acme: "full", gone: "bogus" } } });
  assert.equal(f.select("Permissions")!.value, "development");
  assert.match(f.host.querySelector("#launch-permission-help")!.textContent!,
    /Offered up to this project's permission maximum, Development \(Project settings\)\. Your last pick here, Full, is above it\.$/);
  assert.ok(f.preview().includes(`codex ${DEVELOPMENT} '`));
  assert.equal(f.stored().profiles.acme, "full", "the pick stays: raising the maximum again gives it back");
});

test("CLI flags that set permissions themselves conflict with a profile, and nothing launches", async t => {
  const f = await fixture(t, { saved: { extraFlags: "--full-auto" } });
  assert.match(f.preview(), /codex --full-auto '/, "Unmanaged passes the flags as before");
  await f.choose("Permissions", "read-only");
  assert.match(f.host.textContent!, /CLI flags set permissions themselves \(--full-auto\): remove it, or choose the Unmanaged permission profile/);
  assert.equal(f.button("Start in background")!.disabled, true);
});

test("Resume same employees reuses each card's profile, capped at the maximum, and each launch records what it ran with", async t => {
  const f = await fixture(t, { maxima: { acme: "development" }, workers: ["Atlas", "Bea", "Cy"],
    sessions: [{ name: "hm-acme-cy", project: "acme", agent: "Cy", alive: true, attached: 0, createdAt: 1 }],
    saved: { resume: true, profiles: { acme: "read-only" }, tunes: {
      Atlas: { software: "", model: "", effort: "", conversation: "", profile: "full" },
      Cy: { software: "", model: "", effort: "", conversation: "", profile: "development" },
    } } });
  assert.match(f.host.querySelector("#launch-permission-help")!.textContent!,
    /Each employee resumes with the permissions its last launch had, as its card says; these are for employees whose permissions are not known\.$/);
  // Atlas's last launch had Full, above the maximum now; Bea's is not known, so she follows the sheet's pick.
  assert.equal(f.select("Permissions", f.card("Atlas"))!.value, "development");
  assert.match(f.card("Atlas").textContent!, /Full is above .*'s permission maximum now: it launches with Development\./);
  assert.match(f.card("Atlas").textContent!, new RegExp(`HIVEMIND_ROLE='worker' codex ${DEVELOPMENT.replace(/[[\]().*]/g, "\\$&")} `));
  assert.equal(f.select("Permissions", f.card("Bea"))!.value, "");
  assert.deepEqual(options(f.select("Permissions", f.card("Bea"))), ["Same as above (Read-only)", "Read-only", "Development", "Unmanaged"]);
  assert.match(f.card("Bea").textContent!, /HIVEMIND_ROLE='worker' codex -s read-only /);
  // Cy still runs: its session is reused, with the permissions it started with.
  assert.equal(f.select("Permissions", f.card("Cy"))!.disabled, true);
  assert.match(f.card("Cy").textContent!, /it keeps its session, host, account and permissions\./);

  // A card's own pick is kept on it.
  await f.choose("Permissions", "unmanaged", f.card("Bea"));
  assert.equal(f.stored().tunes.Bea.profile, "unmanaged");
  assert.match(f.card("Bea").textContent!, /HIVEMIND_ROLE='worker' codex '/);
  await f.choose("Permissions", "", f.card("Bea"));
  assert.equal("profile" in f.stored().tunes.Bea, false, "back to the sheet's pick");

  await f.click("Start 3 in background");
  const [launch] = f.launched();
  const [atlas, bea] = launch!.launches;
  assert.ok(atlas!.command.includes(`codex ${DEVELOPMENT} `));
  assert.ok(bea!.command.includes(`codex ${READ_ONLY} `));
  await f.event({ type: "terminal-launched", id: launch!.id, names: ["hm-acme-atlas", "hm-acme-bea", "hm-acme-cy"],
    created: ["hm-acme-atlas", "hm-acme-bea"], errors: [] });
  const tunes = f.stored().tunes;
  assert.deepEqual([tunes.Atlas.profile, tunes.Bea.profile, tunes.Cy.profile], ["development", "read-only", "development"],
    "each card records what its launch ran with; a running one keeps its own");
});

test("a fixed agent's Resume keeps the profile its last launch had, and records the one it starts with", async t => {
  const f = await fixture(t, { maxima: { acme: "full" }, workers: ["Atlas"], resumeAgentId: "atlas",
    saved: { tunes: { Atlas: { software: "claude", model: "opus", effort: "", conversation: "", profile: "development" } } } });
  assert.equal(f.select("Permissions", f.card("Atlas"))!.value, "development", "its settings are chosen afresh, but not its permissions");
  await f.setInput("Software", "codex");
  assert.ok(f.card("Atlas").textContent!.includes(`HIVEMIND_ROLE='worker' codex ${DEVELOPMENT} `));
  await f.choose("Permissions", "full", f.card("Atlas"));
  await f.click("Start in background");
  const [launch] = f.launched();
  assert.ok(launch!.launches[0]!.command.startsWith(`HIVEMIND_ROLE='worker' codex -s danger-full-access ${CODEX_TOOLS} `));
  await f.event({ type: "terminal-launched", id: launch!.id, names: ["hm-acme-atlas"], created: ["hm-acme-atlas"], errors: [] });
  const atlas = f.stored().tunes.Atlas;
  assert.equal(atlas.profile, "full");
  assert.deepEqual([atlas.software, atlas.model], ["claude", "opus"], "the rest of its card stays as stored");
});
