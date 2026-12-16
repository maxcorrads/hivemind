import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { Hive } from "../src/server/hive.ts";
import { createApp } from "../src/server/app.ts";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import type { Agent } from "../src/shared/types.ts";
import type { AgentWork } from "../src/shared/tasks.ts";
import type { NativeMessage, RecoveredSession } from "./native-bridge.ts";
import { withoutListeningHooks } from "../src/test-support/listening-hooks.ts";
import type { RecordedLaunchesView, TemplateLaunchSettings } from "../src/shared/recorded-launch.ts";

// Restart recovery (docs/terminal-broker.md#restart-recovery): Hivemind.app offers the agents whose sessions a restart
// took, brains and workers with an open task selected, and resumes the ones Human keeps where they ran, with their account
// and last conversation.
// In-process only: no server, socket, broker or host is reached.

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { TERMINAL_EVENT } = await import("./native-bridge.ts");
const { resetTerminalHub } = await import("./use-terminal.ts");
const { RestartRecovery } = await import("./RestartRecovery.tsx");
const { recoveredAgents, recordedHost, recoveryRow, resumeRecovered, resumedByDefault } = await import("./restart-recovery.ts");
const { emptyTune, launchDefaults } = await import("./launch-settings.ts");
after(() => window.happyDOM.close());

const buildMac: HostCatalogEntry = { id: "20000000-0000-4000-8000-000000000001", label: "Build Mac", online: true };
const sleepy: HostCatalogEntry = { id: "20000000-0000-4000-8000-000000000002", label: "Sleepy Mac", online: false };
const ATLAS_CONVERSATION = "d82369bf-ae2a-4505-9cf8-a007d0ede585";
const BEA_CONVERSATION = "01a16003-cd9d-7fa0-9b9e-652b67e9aa1b";

type Options = { native?: boolean; hosts?: HostCatalogEntry[]; saved?: Record<string, unknown>; accountsFail?: boolean;
  /** Open work by agent id; by default Atlas and Bea each hold a task and Eve is idle. */
  work?: Record<string, AgentWork>;
  /** Each agent's own fields (a template, say), and the server's answer to each read of the template workers' records. */
  patch?: Record<string, Partial<Agent>>; recorded?: () => Response | Promise<Response> };

const holding = (objective: string, patch: Partial<NonNullable<AgentWork["task"]>> = {}): AgentWork => ({ task: { id: `t-${objective}`,
  channelId: "c", state: "accepted", objective, needed: null, ...patch }, assigned: 1, delegated: 0, toReview: 0, updatedAt: Date.now() - 3_600_000 });

async function fixture(t: TestContext, options: Options = {}) {
  window.localStorage.clear();
  window.localStorage.setItem("hivemind-launch", JSON.stringify({ software: "codex", ...options.saved }));
  const dir = mkdtempSync(path.join(os.tmpdir(), "restart-recovery-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  hive.hosts.replace({ hosts: options.hosts ?? [buildMac] });
  const app = createApp(hive);
  const human = hive.identity.getAgent("human");
  const claudeWork = hive.accounts.create(human, { driver: "claude", label: "Claude work", homePath: "~/.claude-work" });
  const project = { ...hive.projects.listProjects()[0]!, worktree: "/Users/me/acme" };
  const agent = (name: string, patch: Partial<Agent> = {}): Agent => ({ ...human, id: name.toLowerCase(), name, role: "worker",
    seniority: "mid", focus: "frontend", project: project.slug, projectId: project.id, ...patch, ...options.patch?.[name] });
  const agents = [human, agent("Atlas"), agent("Bea"), agent("Cy", { role: "brain", seniority: null, focus: "coord" }),
    agent("Dee", { archivedAt: 1 }), agent("Eve", { terminalSession: "hm-acme-new-3" })];
  const requested: string[] = [];
  const resumed: { agent: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requested.push(url);
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    if (url === "/api/ui/accounts" && options.accountsFail) return Response.json({ error: "the catalog is busy" }, { status: 503 });
    if (url === "/api/ui/agents/recorded-launches" && options.recorded) return options.recorded();
    // What a template worker's resume started: kept here, never sent on.
    if (/^\/api\/ui\/agents\/[^/]+\/resumed-launch$/.test(url)) {
      resumed.push({ agent: url.split("/")[4]!, body: JSON.parse(String(init?.body)) });
      return Response.json({ recorded: null });
    }
    if (url.startsWith("/api/ui/agents/conversations")) return Response.json({ conversations: {
      atlas: { cli: "claude", software: "claude", id: ATLAS_CONVERSATION, cwd: "/Users/me/acme", at: 5, folder: "~/.claude-work",
        accounts: [claudeWork.id] },
      bea: { cli: "codex", software: "codex", id: "01a10000-cd9d-7fa0-9b9e-652b67e9aa1b", cwd: "/Users/me/acme", at: 9, folder: "~/.codex", accounts: [] },
    } });
    return app.request(url, init);
  });
  const posted: NativeMessage[] = [];
  const win = window as unknown as { webkit?: unknown };
  if (options.native !== false) {
    win.webkit = { messageHandlers: { hivemind: { postMessage: (message: NativeMessage) => { posted.push(structuredClone(message)); } } } };
  } else delete win.webkit;
  resetTerminalHub();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host as unknown as Element);
  t.after(async () => {
    await act(async () => root.unmount()); host.remove(); resetTerminalHub(); delete win.webkit;
    hive.db.close(); rmSync(dir, { recursive: true, force: true });
  });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  /** Waits (a few seconds at most) for `condition`. */
  const until = async (condition: () => unknown, what: string) => {
    for (let i = 0; i < 400 && !condition(); i++) await settle();
    assert.ok(condition(), what);
  };
  const work = options.work ?? { atlas: holding("Settings page"), bea: holding("Search index") };
  const opened: string[] = [];
  await act(async () => root.render(<RestartRecovery projects={[project]} agents={agents} agentWork={work}
    onOpenAgent={agent => opened.push(agent.name)} />));
  await settle();
  const event = async (detail: Record<string, unknown>) => {
    await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail })); });
    await settle();
  };
  const dialog = () => host.querySelector("[role=dialog][aria-labelledby=recovery-title]");
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent?.trim() === label);
  const click = async (label: string) => {
    const target = button(label);
    assert.ok(target, label);
    await act(async () => target.click());
    await settle();
  };
  const checkbox = (name: string) => Array.from(host.querySelectorAll(".recovery-list li"))
    .find(item => item.querySelector("strong")?.textContent === name)?.querySelector("input[type=checkbox]") as HTMLInputElement | undefined;
  const of = <T extends NativeMessage["type"]>(type: T) => posted.filter((message): message is Extract<NativeMessage, { type: T }> => message.type === type);
  return { hive, host, project, posted, requested, resumed, claudeWork, event, dialog, button, click, checkbox, of, until, settle, opened };
}

/** The sessions a restart took, as the app relays them. */
const lost = (name: string, agent: string | null, patch: Partial<RecoveredSession> = {}): RecoveredSession =>
  ({ name, project: "acme", agent, createdAt: 1_700_000_000_000, lostAt: 1_700_000_100_000, ...patch });

/** The broker is connected and has listed `running`; it answers the page's recovery-list with `items`. */
async function offer(f: Awaited<ReturnType<typeof fixture>>, items: RecoveredSession[], running: string[] = []) {
  await f.event({ type: "terminal-status", tmux: "available", broker: "connected" });
  await f.event({ type: "sessions", items: running.map(name => ({ name, project: "acme", agent: name.slice("hm-acme-".length),
    alive: true, attached: 0, createdAt: 1 })) });
  const asked = f.of("recovery-list");
  assert.equal(asked.length, 1, "the page asks once the broker is connected");
  await f.event({ type: "recovery", id: asked[0]!.id, items });
}

test("after a restart the agents that ran are offered, those with open tasks selected, and the selected resume where they ran", async t => {
  const f = await fixture(t);
  const items = [
    lost("hm-acme-atlas", "Atlas", { account: f.claudeWork.id, driver: "claude" }),
    lost("hm-acme-bea", "Bea", { host: buildMac.id }),
    lost("hm-acme-cy", "Cy"),
    lost("hm-acme-dee", "Dee"),
    lost("hm-acme-new-3", null),
    lost("hm-other-zed", "Zed", { project: "other" }),
  ];
  assert.equal(f.dialog(), null, "nothing before the broker answers");
  await offer(f, items, ["hm-acme-cy"]);
  await f.until(() => f.dialog(), "the offer shows");
  // Cy runs again, Dee is archived and Zed is nobody's: Atlas, Bea and Eve (her session recorded no agent) are offered.
  assert.match(f.dialog()!.textContent!, /3 agents were running before Hivemind stopped/);
  assert.deepEqual(Array.from(f.host.querySelectorAll(".recovery-list strong")).map(item => item.textContent), ["Atlas", "Bea", "Eve"]);
  for (const name of ["Atlas", "Bea"]) assert.equal(f.checkbox(name)?.checked, true, `${name} holds a task, so is selected`);
  assert.equal(f.checkbox("Eve")?.checked, false, "an idle worker is offered unselected");
  await f.until(() => /Build Mac/.test(f.dialog()!.textContent!), "hosts are named");
  const rows = Array.from(f.host.querySelectorAll(".recovery-list li")).map(item => item.textContent);
  // Its open task and when that last changed; when Hivemind last heard from it and when its session was found gone.
  assert.match(rows[0]!, /Atlas.*This Mac · Claude work.*Task: Settings page · last changed 1h ago.*Last heard from .* · session found gone \d+d ago/);
  assert.match(rows[1]!, /Bea.*Build Mac.*Task: Search index/);
  assert.match(rows[2]!, /Eve.*No open task.*Last heard from /, "every row says when the agent was last heard from");
  assert.doesNotMatch(rows[2]!, /last changed/, "an idle agent has no task to have changed");
  // Each row has the agent actions that apply to a session that is gone: Resume that one, and Open agent (its panel).
  const row = Array.from(f.host.querySelectorAll(".recovery-list li")).find(item => item.querySelector("strong")?.textContent === "Bea")!;
  assert.deepEqual(Array.from(row.querySelectorAll(".recovery-actions button")).map(item => item.textContent), ["Resume", "Open agent"]);
  assert.match(f.dialog()!.textContent!, /Open terminal and Stop session are not offered here: these sessions ended when Hivemind stopped\./);
  const open = row.querySelector(".recovery-actions button:last-child") as HTMLButtonElement;
  await act(async () => open.click());
  assert.deepEqual(f.opened, ["Bea"]);

  // Human's choice wins over the default, both ways.
  await act(async () => f.checkbox("Eve")!.click());
  await f.settle();
  assert.equal(f.checkbox("Eve")?.checked, true);
  assert.ok(f.button("Resume 3 agents"));
  await act(async () => f.checkbox("Eve")!.click());
  await f.settle();
  assert.equal(f.checkbox("Eve")?.checked, false);
  assert.equal(f.button("Not now")?.disabled, false, "Not now is a button of its own");
  await f.click("Resume 2 agents");

  // Each one's last conversation is looked for where it ran: this Mac's on the server, Bea's on Build Mac.
  await f.until(() => f.of("conversations-find").length === 1, "Build Mac is asked for Bea's conversation");
  const find = f.of("conversations-find")[0]!;
  assert.equal(find.host, buildMac.id);
  assert.deepEqual(find.agents, [{ id: "bea", name: "Bea", worktree: "/Users/me/acme" }]);
  assert.deepEqual(find.accounts, [{ id: f.claudeWork.id, driver: "claude", homePath: "~/.claude-work" }]);
  // As far back as the oldest of their sessions ran, a day more: a session that ran for weeks is still found.
  assert.ok(f.requested.includes(`/api/ui/agents/conversations?since=${1_700_000_000_000 - 24 * 3_600_000}`));
  assert.equal(find.since, 1_700_000_000_000 - 24 * 3_600_000);
  await f.event({ type: "conversations-found", id: find.id, conversations: {
    bea: { cli: "codex", software: "codex", id: BEA_CONVERSATION, cwd: "/Users/me/acme", at: 1, host: buildMac.id, folder: "~/.codex", accounts: [] },
  } });

  await f.until(() => f.of("terminal-launch").length === 1, "the selected start");
  const launch = f.of("terminal-launch")[0]!;
  assert.equal(launch.openInTerminal, false, "in the background");
  const [atlas, bea] = launch.launches;
  assert.deepEqual(launch.launches.map(item => item.agent), ["Atlas", "Bea"]);
  assert.equal("host" in atlas!, false, "Atlas on this Mac");
  assert.equal(atlas!.account?.id, f.claudeWork.id, "the account it ran under, whose folder holds its conversation");
  assert.match(atlas!.command, new RegExp(`'worker' claude .*--resume ${ATLAS_CONVERSATION}`));
  assert.equal(bea!.host, buildMac.id, "Bea where she ran, though this Mac has a newer conversation of hers");
  // Build Mac's MCP overrides, then the notify that reports Bea's finished turns (#463), then the resume.
  assert.match(bea!.command, new RegExp(`codex (?:-c '[^']*' )+-c 'notify=\\[.*?, "hivemind"\\]' resume ${BEA_CONVERSATION}`));
  assert.match(bea!.command, /-c 'mcp_servers\.hivemind\.command="\/bin\/sh"'/, "Build Mac's MCP on Codex's command line");
  assert.ok(f.requested.some(url => url.includes(`host=${buildMac.id}`)), "Bea's launch takes Build Mac's Hivemind connection");
  assert.match(f.dialog()!.textContent!, /Starting 2 agents…/);
  await f.event({ type: "terminal-launched", id: launch.id, names: ["hm-acme-atlas", "hm-acme-bea"], created: ["hm-acme-atlas", "hm-acme-bea"],
    errors: [] });

  // Resumed and unchecked alike are no longer offered.
  await f.until(() => f.of("recovery-dismiss").length === 1, "the offer is dismissed");
  assert.deepEqual(f.of("recovery-dismiss")[0]!.sessions, items.map(item => item.name));
  const stored = JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes;
  assert.deepEqual({ host: stored.Atlas.host, account: stored.Atlas.account, conversation: stored.Atlas.conversation },
    { host: "", account: f.claudeWork.id, conversation: ATLAS_CONVERSATION });
  assert.equal(stored.Bea.host, buildMac.id, "the Resume cards remember where they run");
  await f.event({ type: "recovery", id: f.of("recovery-dismiss")[0]!.id, items: [] });
  assert.equal(f.dialog(), null);
});

test("a row's Resume starts that agent alone where it ran, and the others stay offered", async t => {
  const f = await fixture(t);
  const items = [lost("hm-acme-atlas", "Atlas", { account: f.claudeWork.id, driver: "claude" }), lost("hm-acme-bea", "Bea", { host: buildMac.id })];
  await offer(f, items);
  await f.until(() => f.dialog(), "the offer shows");
  const row = (name: string) => Array.from(f.host.querySelectorAll(".recovery-list li")).find(item => item.querySelector("strong")?.textContent === name)!;
  await act(async () => (row("Atlas").querySelector(".recovery-actions button") as HTMLButtonElement).click());
  await f.until(() => f.of("terminal-launch").length === 1, "Atlas starts");
  const launch = f.of("terminal-launch")[0]!;
  assert.deepEqual(launch.launches.map(item => item.agent), ["Atlas"], "Atlas alone");
  assert.match(launch.launches[0]!.command, new RegExp(`--resume ${ATLAS_CONVERSATION}`), "on its last conversation");
  await f.event({ type: "terminal-launched", id: launch.id, names: ["hm-acme-atlas"], created: ["hm-acme-atlas"], errors: [] });
  await f.until(() => f.of("recovery-dismiss").length === 1, "Atlas is no longer offered");
  assert.deepEqual(f.of("recovery-dismiss")[0]!.sessions, ["hm-acme-atlas"], "Bea still is");
});

test("Resume 1 agent resumes the one checked and stops offering those left unchecked", async t => {
  const f = await fixture(t, { work: { atlas: holding("Settings page") } });
  const items = [lost("hm-acme-atlas", "Atlas", { account: f.claudeWork.id, driver: "claude" }), lost("hm-acme-eve", "Eve")];
  await offer(f, items);
  await f.until(() => f.dialog(), "the offer shows");
  assert.equal(f.checkbox("Atlas")?.checked, true);
  assert.equal(f.checkbox("Eve")?.checked, false, "an idle worker is left unchecked");
  await f.click("Resume 1 agent");
  await f.until(() => f.of("terminal-launch").length === 1, "Atlas starts");
  const launch = f.of("terminal-launch")[0]!;
  assert.deepEqual(launch.launches.map(item => item.agent), ["Atlas"]);
  await f.event({ type: "terminal-launched", id: launch.id, names: ["hm-acme-atlas"], created: ["hm-acme-atlas"], errors: [] });
  await f.until(() => f.of("recovery-dismiss").length === 1, "the offer is dismissed");
  assert.deepEqual(f.of("recovery-dismiss")[0]!.sessions, ["hm-acme-atlas", "hm-acme-eve"], "Eve, left unchecked, too");
});

test("Don't resume stops offering every lost session, and launches nothing", async t => {
  const f = await fixture(t);
  const items = [lost("hm-acme-atlas", "Atlas"), lost("hm-acme-bea", "Bea", { host: buildMac.id }), lost("hm-other-zed", "Zed", { project: "other" })];
  await offer(f, items);
  await f.until(() => f.dialog(), "the offer shows");
  assert.match(f.dialog()!.textContent!, /2 agents were running before Hivemind stopped/);
  assert.match(f.dialog()!.textContent!, /Don't resume stops offering them, as resuming does for those left unchecked; Launch agent → Resume same\s+agents can still start them\./);
  await f.click("Don't resume");
  assert.deepEqual(f.of("recovery-dismiss")[0]?.sessions, items.map(item => item.name));
  assert.equal(f.of("terminal-launch").length, 0);
  assert.equal(f.of("conversations-find").length, 0);
  // A push of what is left closes it in every window.
  await f.event({ type: "recovery", id: null, items: [] });
  assert.equal(f.dialog(), null);
});

test("one that cannot start says why and stays offered; Not now hides the offer until it changes", async t => {
  const f = await fixture(t, { hosts: [buildMac, sleepy] });
  await offer(f, [lost("hm-acme-atlas", "Atlas"), lost("hm-acme-bea", "Bea", { host: sleepy.id })]);
  await f.until(() => f.dialog(), "the offer shows");
  await f.click("Resume 2 agents");
  await f.until(() => f.of("terminal-launch").length === 1, "Atlas starts");
  const launch = f.of("terminal-launch")[0]!;
  assert.deepEqual(launch.launches.map(item => item.agent), ["Atlas"], "Bea's host is offline");
  await f.event({ type: "terminal-launched", id: launch.id, names: ["hm-acme-atlas"], created: ["hm-acme-atlas"], errors: [] });
  await f.until(() => f.of("recovery-dismiss").length === 1, "Atlas is dismissed");
  assert.deepEqual(f.of("recovery-dismiss")[0]!.sessions, ["hm-acme-atlas"], "Bea stays offered");
  assert.match(f.dialog()!.textContent!, /Bea: Sleepy Mac is offline\. Resume it when Hivemind Server is connected to it again\./);
  await f.event({ type: "recovery", id: f.of("recovery-dismiss")[0]!.id, items: [lost("hm-acme-bea", "Bea", { host: sleepy.id })] });
  assert.match(f.dialog()!.textContent!, /1 agent was running before Hivemind stopped/);

  await f.click("Not now");
  assert.equal(f.dialog(), null, "hidden without dismissing");
  assert.equal(f.of("recovery-dismiss").length, 1);
  await f.event({ type: "recovery", id: null, items: [lost("hm-acme-bea", "Bea", { host: sleepy.id }), lost("hm-acme-atlas", "Atlas")] });
  assert.ok(f.dialog(), "a new loss shows the offer again");
});

test("in a browser nothing is asked or offered: only the apps have the broker", async t => {
  const f = await fixture(t, { native: false });
  assert.equal(f.posted.length, 0);
  assert.equal(f.dialog(), null);
});

test("lost sessions map to their agents: by the session they reported, else by project and name", () => {
  const human = { id: "human", name: "Human", role: "human", seniority: null, focus: null, online: true, lastSeenAt: 0, createdAt: 0,
    projectId: null, project: null } as Agent;
  const worker = (name: string, patch: Partial<Agent> = {}): Agent => ({ ...human, id: name.toLowerCase(), name, role: "worker", project: "acme", ...patch });
  const agents = [human, worker("Atlas"), worker("Bea", { terminalSession: "hm-acme-new-1" }), worker("Cy", { removedAt: 1 })];
  const items = [lost("hm-acme-new-1", null, { host: buildMac.id }), lost("hm-acme-atlas", "ATLAS"), lost("hm-acme-atlas-2", "Atlas"),
    lost("hm-acme-cy", "Cy"), lost("hm-acme-human", "Human")];
  assert.deepEqual(recoveredAgents(items, agents, { sessions: [] }).map(entry => [entry.agent.name, entry.session.name]),
    [["Bea", "hm-acme-new-1"], ["Atlas", "hm-acme-atlas"]], "once each, never a removed agent or Human");
  assert.deepEqual(recoveredAgents(items, agents, { sessions: null }), [], "nothing until the broker has listed its sessions");
  assert.deepEqual(recoveredAgents(items, agents, { sessions: [{ name: "hm-acme-atlas-3", project: "acme", agent: "Atlas", alive: true,
    attached: 0, createdAt: 1 }] }).map(entry => entry.agent.name), ["Bea"], "Atlas runs again");
  assert.equal(recordedHost(agents[2]!, items), buildMac.id);
  assert.equal(recordedHost(agents[1]!, items), "");
  assert.equal(recordedHost(worker("Dee"), items), undefined);
});

test("a session the broker recorded for one agent is never another's, whatever that one reported", () => {
  const human = { id: "human", name: "Human", role: "human", seniority: null, focus: null, online: true, lastSeenAt: 0, createdAt: 0,
    projectId: null, project: null } as Agent;
  const worker = (name: string, patch: Partial<Agent> = {}): Agent => ({ ...human, id: name.toLowerCase(), name, role: "worker", project: "acme", ...patch });
  // Bea reported Atlas's session as hers (a label any agent can set); Fay is a reserved worker that never joined.
  const atlas = worker("Atlas"), bea = worker("Bea", { terminalSession: "hm-acme-atlas" });
  const fay = worker("Fay", { pending: { until: 1 } });
  const items = [lost("hm-acme-atlas", "Atlas", { host: buildMac.id }), lost("hm-acme-fay", "Fay")];
  assert.deepEqual(recoveredAgents(items, [human, atlas, bea, fay], { sessions: [] }).map(entry => [entry.agent.name, entry.session.name]),
    [["Atlas", "hm-acme-atlas"]], "Atlas's own, and never a worker only its launch ticket can join");
  assert.equal(recordedHost(bea, items), undefined);
  assert.equal(recordedHost(atlas, items), buildMac.id);
  // Bea's live session is not Atlas's, whatever Atlas reported: Atlas is still offered.
  const reporting = worker("Atlas", { terminalSession: "hm-acme-bea" });
  assert.deepEqual(recoveredAgents(items, [human, reporting], { sessions: [{ name: "hm-acme-bea", project: "acme", agent: "Bea", alive: true,
    attached: 0, createdAt: 1 }] }).map(entry => entry.agent.name), ["Atlas"]);
});

test("one whose conversation is not found, or whose account cannot be checked, is not started fresh: it stays offered", async t => {
  const f = await fixture(t, { accountsFail: true });
  // Cy's conversation is nowhere; Atlas's is in Claude work's folder, but the accounts cannot be read.
  await offer(f, [lost("hm-acme-atlas", "Atlas"), lost("hm-acme-cy", "Cy")]);
  await f.until(() => f.dialog(), "the offer shows");
  await f.click("Resume 2 agents");
  await f.until(() => /Cy: /.test(f.dialog()!.textContent!) && /Atlas: /.test(f.dialog()!.textContent!), "both say why");
  assert.match(f.dialog()!.textContent!, /Cy: Its last conversation was not found on This Mac\. Choose one, or a new conversation, in Launch agent → Resume same agents\./);
  assert.match(f.dialog()!.textContent!, /Atlas: The accounts could not be read, so its account cannot be checked\. Try again\./);
  assert.equal(f.of("terminal-launch").length, 0, "nothing starts fresh, nor without its account");
  assert.equal(f.of("recovery-dismiss").length, 0, "both stay offered");
  const stored = JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes ?? {};
  assert.equal(stored.Atlas, undefined, "no pin is remembered for one that did not start");
});

test("more agents than the app takes at once start in batches, each one's outcome its own", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "restart-recovery-batches-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const app = createApp(hive);
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const project = { ...hive.projects.listProjects()[0]!, worktree: "/Users/me/acme" };
  const names = Array.from({ length: 64 }, (_, index) => `Worker${index + 1}`);
  const agents = names.map((name): Agent => ({ ...human, id: name.toLowerCase(), name, role: "worker", seniority: "mid", focus: null,
    project: project.slug, projectId: project.id }));
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/ui/agents/conversations")) {
      return Response.json({ conversations: Object.fromEntries(agents.map((agent, index) => [agent.id, { cli: "codex", software: "codex",
        id: `01a10000-cd9d-7fa0-9b9e-${String(index).padStart(12, "0")}`, cwd: "/Users/me/acme", at: 1, folder: "~/.codex", accounts: [] }])) });
    }
    return app.request(url, init);
  });
  for (const count of [24, 25, 64]) {
    const batches: number[] = [];
    const waits: number[] = [];
    const hub = {
      launch: async (launches: { agent: string | null }[]) => {
        batches.push(launches.length);
        // The 25th of each run is refused by the broker: only it fails.
        const names = launches.map(item => item.agent === "Worker25" ? null : `hm-acme-${item.agent!.toLowerCase()}`);
        return { names, created: names.filter(Boolean), errors: names.flatMap((name, index) => name ? [] : [{ index, code: "tmux-failed", message: "no" }]) };
      },
      clone: () => { throw new Error("no clone"); },
      findConversations: async () => ({}),
    };
    const picked = agents.slice(0, count).map(agent => ({ agent, session: lost(`hm-acme-${agent.name.toLowerCase()}`, agent.name) }));
    const result = await resumeRecovered({ picked, projects: [project], hub: hub as never, hosts: [], accounts: { accounts: [] } as never,
      settings: launchDefaults, clone: { begin: () => ({ cancelled: () => false }), ask: async () => false, cloning: () => undefined,
        progress: () => undefined, done: () => undefined }, sleep: async ms => { waits.push(ms); } });
    assert.deepEqual(batches, count === 24 ? [24] : count === 25 ? [24, 1] : [24, 24, 16], `${count} in batches of at most 24`);
    assert.equal(waits.length, batches.length - 1, "each batch after the first waits out the app's throttle");
    assert.ok(waits.every(ms => ms > 0 && ms <= 1_100));
    assert.equal(result.started.length, count === 24 ? 24 : count - 1);
    assert.deepEqual(Object.keys(result.failed), count === 24 ? [] : ["worker25"], "only the refused one failed");
  }
});

/** A hive whose project holds `names`, each with a conversation this Mac's scan finds, for resumeRecovered alone. */
function recoveryHive(t: TestContext, names: string[]) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "restart-recovery-profiles-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const app = createApp(hive);
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const project = { ...hive.projects.listProjects()[0]!, worktree: "/Users/me/acme" };
  const agents = names.map((name): Agent => ({ ...human, id: name.toLowerCase(), name, role: "worker", seniority: "mid",
    focus: null, project: project.slug, projectId: project.id }));
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/ui/agents/conversations")) {
      return Response.json({ conversations: Object.fromEntries(agents.map((agent, index) => [agent.id, { cli: "codex", software: "codex",
        id: `01a10000-cd9d-7fa0-9b9e-${String(index).padStart(12, "0")}`, cwd: "/Users/me/acme", at: 1, folder: "~/.codex", accounts: [] }])) });
    }
    return app.request(url, init);
  });
  /** Its maximum as the server has it, which limits brains only. */
  const maximum = (profile: "read-only" | "development" | "full") => hive.projects.updateProject(human, project.slug, { maxPermissionProfile: profile });
  return { hive, human, project, agents, maximum };
}

const noClone = { begin: () => ({ cancelled: () => false }), ask: async () => false, cloning: () => undefined, progress: () => undefined,
  done: () => undefined };

test("each one resumes with the permission profile its lost session started with, whatever its project's maximum", async t => {
  // #468 (docs/worker-templates.md#launch-agent): the maximum limits brains only, so what Human chose is never capped.
  const r = recoveryHive(t, ["Atlas", "Bea", "Cy", "Dee"]);
  r.maximum("development");
  const project = r.project;
  const launched: { agent: string | null; command: string; profile?: string }[] = [];
  const hub = {
    launch: async (launches: { agent: string | null; command: string }[]) => {
      launched.push(...launches);
      // Dee was resumed by another window meanwhile: the broker finds her session running and creates nothing.
      const names = launches.map(item => `hm-acme-${item.agent!.toLowerCase()}`);
      return { names, created: names.filter(name => name !== "hm-acme-dee"), errors: [] };
    },
    clone: () => { throw new Error("no clone"); },
    findConversations: async () => ({}),
  };
  // Atlas's session started with Full, as the broker recorded it, though his card says Read-only since; Bea's record has
  // none and her card's last launch had Development; Cy's nothing is known of; Dee's card picks Unmanaged.
  const settings = { ...launchDefaults, profiles: { acme: "read-only" as const }, tunes: {
    Atlas: { ...emptyTune(), profile: "read-only" as const, lastProfile: "read-only" as const },
    Bea: { ...emptyTune(), lastProfile: "development" as const }, Dee: { ...emptyTune(), profile: "unmanaged" as const } } };
  const sessions: Record<string, Partial<RecoveredSession>> = { Atlas: { profile: "full" } };
  const result = await resumeRecovered({ picked: r.agents.map(agent => ({ agent, session: lost(`hm-acme-${agent.name.toLowerCase()}`, agent.name,
    sessions[agent.name]) })), projects: [project], hub: hub as never, hosts: [], accounts: { accounts: [] } as never, settings,
    clone: noClone, sleep: async () => undefined });
  assert.deepEqual(result.failed, {});
  // Without what keeps each agent listening (#463), which src/shared/launch-prompt.test.ts checks word for word.
  const command = (name: string) => withoutListeningHooks(launched.find(item => item.agent === name)!.command);
  assert.match(command("Atlas"), /^HIVEMIND_ROLE='worker' codex -s danger-full-access /, "its session's Full, above the Development maximum");
  assert.match(command("Bea"), /^HIVEMIND_ROLE='worker' codex -s workspace-write /, "else what its card recorded");
  assert.match(command("Cy"), /^HIVEMIND_ROLE='worker' codex -s read-only /, "not known: the sheet's pick for its project");
  assert.match(command("Dee"), /^HIVEMIND_ROLE='worker' codex resume /, "Unmanaged: as before profiles");
  assert.deepEqual(launched.map(item => item.profile), ["full", "development", "read-only", "unmanaged"], "the broker records each");
  assert.deepEqual(["Atlas", "Bea", "Cy"].map(name => result.tunes[name]!.lastProfile), ["full", "development", "read-only"],
    "each card records what its session started with");
  assert.equal(result.tunes.Atlas!.profile, "read-only", "Atlas's own pick stays as it was");
  assert.deepEqual(result.started.sort(), ["atlas", "bea", "cy", "dee"], "Dee runs, so she is no longer offered");
  assert.equal(result.tunes.Dee, undefined, "a session found running ran nothing of this launch: her card is left");
});

test("a maximum lowered while recovery runs changes no profile Human chose, nor the one a template worker's launch recorded", async t => {
  const r = recoveryHive(t, Array.from({ length: 25 }, (_, index) => `Worker${index + 1}`));
  // Full until the first batch starts, which lowers it.
  r.maximum("full");
  // A task-bound worker launched from its template (From a template…): it resumes with what its launch recorded (#482).
  const template = r.hive.workerTemplates.create(r.human, r.project.id, { slug: "codex-task", spec: { label: "Codex task",
    description: "A task", software: "codex", model: "", effort: "", extraFlags: "", seniority: "mid",
    focus: "", maxConcurrent: 2, enabled: true, permissionProfile: "read-only" } });
  const tess = r.hive.identity.join({ role: "worker", claim: r.hive.identity.reserve(r.human, template, "Tess").ticket }).agent;
  r.agents.push(tess);
  const settings = { ...launchDefaults, profiles: { acme: "full" as const } };
  const batches: { agent: string | null; command: string; profile?: string }[][] = [];
  const hub = {
    launch: async (launches: { agent: string | null; command: string }[]) => {
      batches.push(launches);
      // Another window lowers the maximum, and its template is widened, while the first batch starts.
      if (batches.length === 1) {
        assert.equal(r.maximum("read-only").maxPermissionProfile, "read-only");
        r.hive.workerTemplates.update(r.human, template.id, { expectedRevision: template.revision,
          spec: { ...template.spec, permissionProfile: "full" } });
      }
      const names = launches.map(item => `hm-acme-${item.agent!.toLowerCase()}`);
      return { names, created: names, errors: [] };
    },
    clone: () => { throw new Error("no clone"); },
    findConversations: async () => ({}),
  };
  const result = await resumeRecovered({ picked: r.agents.map(agent => ({ agent, session: lost(`hm-acme-${agent.name.toLowerCase()}`, agent.name) })),
    projects: [r.project], hub: hub as never, hosts: [], accounts: { accounts: [] } as never, settings,
    clone: noClone, sleep: async () => undefined, plans: { [tess.id]: { label: "Codex task", settings: { revision: template.revision,
      software: "codex", model: "", effort: "", extraFlags: "", permissionProfile: "read-only", accountId: null }, partial: false,
      changed: null, current: false, currentRevision: template.revision, recordedProfile: "read-only" } } });
  assert.deepEqual(result.failed, {});
  assert.deepEqual(batches.map(batch => batch.length), [24, 2]);
  assert.ok(batches[0]!.every(item => item.profile === "full" && item.command.includes(" -s danger-full-access ")));
  assert.equal(batches[1]![0]!.profile, "full", "the maximum lowered meanwhile does not limit Human's pick");
  assert.equal(result.tunes.Worker25!.lastProfile, "full");
  assert.equal(batches[1]![1]!.agent, tess.name);
  assert.equal(batches[1]![1]!.profile, "read-only", "the task-bound worker runs the profile its launch recorded, its template widened or not");
  assert.match(batches[1]![1]!.command, / -s read-only /);

  // On a host whose project folder is missing: the clone takes a while, and the maximum is lowered meanwhile.
  const host = r.hive.hosts;
  host.replace({ hosts: [buildMac] });
  r.maximum("full");
  const tries: { command: string; profile?: string }[] = [];
  const cloning = {
    launch: async (launches: { agent: string | null; command: string }[]) => {
      tries.push(...launches);
      if (tries.length === 1) {
        return { names: [null], created: [], errors: [{ index: 0, code: "clone-required", message: "missing",
          clone: { host: buildMac.id, cwd: "/Users/me/acme", bytes: 1 } }] };
      }
      return { names: ["hm-acme-worker1"], created: ["hm-acme-worker1"], errors: [] };
    },
    clone: () => ({ done: Promise.resolve().then(() => { r.maximum("read-only"); }), cancel: () => undefined }),
    findConversations: async (_host: string, scanned: { id: string }[]) => Object.fromEntries(scanned.map(agent => [agent.id,
      { cli: "codex", software: "codex", id: "01a10000-cd9d-7fa0-9b9e-000000000099", cwd: "/Users/me/acme", at: 1, host: buildMac.id }])),
  };
  const worker = r.agents[0]!;
  const again = await resumeRecovered({ picked: [{ agent: worker, session: lost("hm-acme-worker1", worker.name, { host: buildMac.id }) }],
    projects: [r.project], hub: cloning as never, hosts: [buildMac], accounts: { accounts: [] } as never,
    settings, clone: { ...noClone, ask: async () => true }, sleep: async () => undefined });
  assert.deepEqual(again.failed, {});
  assert.deepEqual(tries.map(item => item.profile), ["full", "full"], "launched again after the clone with the same profile");
  assert.match(tries[1]!.command, / -s danger-full-access /);
  assert.equal(again.tunes[worker.name]!.lastProfile, "full");
});

test("the lost sessions reach the page whichever answer comes first, and it asks again on every connection", async t => {
  const f = await fixture(t);
  await f.event({ type: "terminal-status", tmux: "available", broker: "connected" });
  await f.event({ type: "sessions", items: [] });
  const asked = f.of("recovery-list");
  assert.equal(asked.length, 1);
  // The answer came before the first list found them; the push that completes the subscription brings them.
  await f.event({ type: "recovery", id: asked[0]!.id, items: [] });
  assert.equal(f.dialog(), null);
  await f.event({ type: "recovery", id: null, items: [lost("hm-acme-atlas", "Atlas")] });
  await f.until(() => f.dialog(), "the offer shows after the push");
  // Reconnected: asked again, and an answer that comes after a push still shows the current ones.
  await f.event({ type: "terminal-status", tmux: "available", broker: "unavailable" });
  await f.event({ type: "terminal-status", tmux: "available", broker: "connected" });
  assert.equal(f.of("recovery-list").length, 2, "asked again on the new connection");
  await f.event({ type: "sessions", items: [] });
  await f.event({ type: "recovery", id: null, items: [lost("hm-acme-bea", "Bea")] });
  await f.event({ type: "recovery", id: f.of("recovery-list")[1]!.id, items: [lost("hm-acme-bea", "Bea")] });
  await f.until(() => /Bea/.test(f.dialog()?.textContent ?? ""), "Bea is offered");
});

test("each row says what the agent had open and when it was last heard from; brains and busy workers are selected, idle workers not", () => {
  const base: Agent = { id: "a", name: "Atlas", role: "worker", seniority: "mid", focus: null, online: false, lastSeenAt: 1_700_000_050_000,
    createdAt: 1, projectId: "p", project: "acme" };
  const session = lost("hm-acme-atlas", "Atlas");
  const blocked = holding("Settings page", { state: "blocked", blockReason: "permission" });
  assert.deepEqual(recoveryRow(base, session, { ...blocked, assigned: 3, updatedAt: 42 }),
    { task: "Task: Settings page · blocked (permission) · +2 more", taskChangedAt: 42, heardAt: 1_700_000_050_000,
      heardBeforeSession: false, lostAt: 1_700_000_100_000 },
    "it stopped between its last contact and when the broker found its session gone; its task's change is apart");
  assert.equal(recoveryRow(base, session, holding("Review notes", { state: "result_submitted" })).task, "Task: Review notes · in review");
  assert.deepEqual(recoveryRow({ ...base, role: "brain", lastSeenAt: 0 }, session,
    { task: null, assigned: 0, delegated: 3, toReview: 1 }), { task: "Coordinating 3 tasks · 1 result to review", taskChangedAt: null,
    heardAt: null, heardBeforeSession: false, lostAt: 1_700_000_100_000 }, "never heard from; an older server sends no task time");
  assert.deepEqual(recoveryRow(base, { ...session, lostAt: undefined }, undefined),
    { task: null, taskChangedAt: null, heardAt: 1_700_000_050_000, heardBeforeSession: false, lostAt: null });
  assert.equal(recoveryRow({ ...base, lastSeenAt: 1_600_000_000_000 }, session, undefined).heardBeforeSession, true,
    "last heard from before this session started: not in it");
  assert.equal(resumedByDefault({ ...base, role: "brain" }, undefined), true, "a brain, even idle");
  assert.equal(resumedByDefault(base, holding("Settings page")), true);
  assert.equal(resumedByDefault(base, { task: null, assigned: 0, delegated: 0, toReview: 0 }), false, "an idle worker");
  assert.equal(resumedByDefault(base, undefined), false);
});

test("a choice is about one lost session: the same name lost again later is offered afresh, and Not now does not hide it", async t => {
  const f = await fixture(t);
  await offer(f, [lost("hm-acme-atlas", "Atlas"), lost("hm-acme-new-3", "Eve")]);
  await f.until(() => f.dialog(), "the offer shows");
  assert.equal(f.checkbox("Eve")?.checked, false, "idle: offered unselected");
  await act(async () => f.checkbox("Eve")!.click());
  await f.settle();
  assert.equal(f.checkbox("Eve")?.checked, true, "Human picks her");
  await f.click("Not now");
  assert.equal(f.dialog(), null);
  // The same names come back for later sessions, lost after another restart: another offer, with its own defaults.
  const later = { createdAt: 1_700_000_500_000, lostAt: 1_700_000_900_000 };
  await f.event({ type: "recovery", id: null, items: [lost("hm-acme-atlas", "Atlas", later), lost("hm-acme-new-3", "Eve", later)] });
  assert.ok(f.dialog(), "Not now hid the earlier sessions, not these");
  assert.equal(f.checkbox("Eve")?.checked, false, "the earlier choice was about the earlier session");
  assert.equal(f.checkbox("Atlas")?.checked, true);
});

/** A template worker's settings at `revision`. */
const settings = (revision: number, patch: Partial<TemplateLaunchSettings> = {}): TemplateLaunchSettings => ({ revision, software: "claude",
  model: "opus", effort: "high", extraFlags: "--verbose", permissionProfile: "development", accountId: null, ...patch });
/** The server's record of Atlas, started from a template: a relaunch widened it to Full; its template changed since. */
const atlasRecord = (current = settings(3, { model: "sonnet", extraFlags: "" })): RecordedLaunchesView => ({ workers: {
  atlas: { templateId: "tpl", label: "Claude worker", recorded: { ...settings(2, { permissionProfile: "full" }), at: 1, source: "launch" }, current },
} });

test("a template worker resumes with exactly the settings the offer shows, and the server records what started", async t => {
  let answer = () => undefined as void;
  let gate = new Promise<void>(resolve => { answer = resolve; });
  let view = atlasRecord();
  const f = await fixture(t, { patch: { Atlas: { templateId: "tpl" } }, recorded: async () => { await gate; return Response.json(view); } });
  const atlas = () => lost("hm-acme-atlas", "Atlas", { account: f.claudeWork.id, driver: "claude" });
  await offer(f, [atlas()]);
  await f.until(() => f.dialog(), "the offer shows");
  // Until its settings are read it cannot be resumed.
  await f.until(() => /Reading the settings it was running with…/.test(f.dialog()!.textContent!), "it says it is reading");
  assert.equal(f.button("Resume 1 agent")?.disabled, true);
  answer();
  await f.until(() => /Resumes with the settings it was running with/.test(f.dialog()!.textContent!), "the offer says what it runs");
  const text = f.dialog()!.textContent!;
  assert.match(text, /Resumes with the settings it was running with: Claude worker, revision 2, claude, Full permissions\./);
  assert.match(text, /Claude worker changed since it started \(revision 2, now 3\)\./);
  assert.doesNotMatch(text, /maximum/, "Human's resume is not capped by the project's maximum");

  // The server's record changes meanwhile: what launches is what was shown, read once.
  view = atlasRecord(settings(4, { model: "haiku" }));
  const reads = f.requested.filter(url => url === "/api/ui/agents/recorded-launches").length;
  await f.click("Resume 1 agent");
  await f.until(() => f.of("terminal-launch").length === 1, "Atlas starts");
  assert.equal(f.requested.filter(url => url === "/api/ui/agents/recorded-launches").length, reads, "no second read");
  const command = f.of("terminal-launch")[0]!.launches[0]!.command;
  assert.match(command, /claude-settings full/, "the profile its session ran with");
  assert.match(command, /--model opus/);
  assert.match(command, /--verbose/, "its template's CLI flags as they were");
  assert.match(command, new RegExp(`--resume ${ATLAS_CONVERSATION}`));
  // A session found running (another window resumed it) was not started by this: nothing is recorded.
  await f.event({ type: "terminal-launched", id: f.of("terminal-launch")[0]!.id, names: ["hm-acme-atlas"], created: [], errors: [] });
  await f.until(() => f.of("recovery-dismiss").length === 1, "the offer is dismissed");
  assert.deepEqual(f.resumed, []);
  assert.equal(JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes?.Atlas, undefined, "nor its card");

  // Lost again, with a new offer: it starts from the recorded settings, and Human switches to the template's current ones.
  gate = Promise.resolve();
  await f.event({ type: "recovery", id: f.of("recovery-dismiss")[0]!.id, items: [atlas()] });
  await f.until(() => f.button("Use the template's current settings"), "the switch is offered");
  assert.match(f.dialog()!.textContent!, /revision 2, claude, Full permissions/, "the switch does not carry over between offers");
  await f.click("Use the template's current settings");
  assert.match(f.dialog()!.textContent!, /Resumes with Claude worker's current settings \(revision 4\): claude, Development permissions\./);
  await f.click("Resume 1 agent");
  await f.until(() => f.of("terminal-launch").length === 2, "Atlas starts again");
  const current = f.of("terminal-launch")[1]!.launches[0]!.command;
  assert.match(current, /--model haiku/);
  assert.match(current, /claude-settings development/);
  await f.event({ type: "terminal-launched", id: f.of("terminal-launch")[1]!.id, names: ["hm-acme-atlas"], created: ["hm-acme-atlas"], errors: [] });
  await f.until(() => f.resumed.length === 1, "the server records what started");
  assert.deepEqual(f.resumed[0], { agent: "atlas", body: { ...settings(4, { model: "haiku" }), accountId: f.claudeWork.id } },
    "with the account its conversation needs, as it launched");
});

test("a template worker whose settings cannot be read, or whose conversation is another CLI's, does not start; Retry reads them again", async t => {
  let fail = true;
  const f = await fixture(t, { patch: { Atlas: { templateId: "tpl" }, Bea: { templateId: "tpl" } }, recorded: () => fail
    ? Response.json({ error: "busy" }, { status: 503 })
    : Response.json({ workers: { ...atlasRecord().workers,
      bea: { templateId: "tpl", label: "Claude worker", recorded: { ...settings(2), at: 1, source: "launch" }, current: settings(2) } } }) });
  // Atlas's conversation is found and launchable: only its settings keep it from starting.
  await offer(f, [lost("hm-acme-atlas", "Atlas", { account: f.claudeWork.id, driver: "claude" })]);
  await f.until(() => /Cannot read the settings it was running with \(busy\)/.test(f.dialog()?.textContent ?? ""), "it says why");
  await f.click("Resume 1 agent");
  await f.until(() => /Atlas: The settings it was running with could not be read\. Try again\./.test(f.dialog()!.textContent!), "Atlas fails");
  assert.equal(f.of("terminal-launch").length, 0, "nothing starts with the sheet's settings in their place");
  assert.equal(f.of("recovery-dismiss").length, 0, "it stays offered");
  fail = false;
  await f.click("Retry");
  await f.until(() => /Resumes with the settings it was running with/.test(f.dialog()!.textContent!), "read again");
  await f.click("Resume 1 agent");
  await f.until(() => f.of("terminal-launch").length === 1, "Atlas starts");

  // Bea's template runs Claude, but her last conversation is a Codex one: it is not continued with Claude.
  const result = await resumeRecovered({ picked: [{ agent: { ...f.hive.identity.getAgent("human"), id: "bea", name: "Bea", role: "worker",
    seniority: "mid", focus: null, project: f.project.slug, templateId: "tpl" }, session: lost("hm-acme-bea", "Bea") }],
    projects: [f.project], hub: { findConversations: async () => ({}) } as never, hosts: [], accounts: { accounts: [] } as never,
    settings: launchDefaults, clone: {} as never, plans: { bea: { label: "Claude worker", settings: settings(2), partial: false, changed: null,
      current: false, currentRevision: 2, recordedProfile: "development" } } });
  assert.match(result.failed.bea ?? "", /Its last conversation is a Codex one, and it resumes with claude\./);
  // A partial record waits for Human's choice.
  const partial = await resumeRecovered({ picked: [{ agent: { ...f.hive.identity.getAgent("human"), id: "bea", name: "Bea", role: "worker",
    seniority: "mid", focus: null, project: f.project.slug, templateId: "tpl" }, session: lost("hm-acme-bea", "Bea") }],
    projects: [f.project], hub: { findConversations: async () => ({}) } as never, hosts: [], accounts: { accounts: [] } as never,
    settings: launchDefaults, clone: {} as never, plans: { bea: { label: "Claude worker", settings: null, partial: true, changed: null,
      current: false, currentRevision: 2, recordedProfile: null } } });
  assert.match(partial.failed.bea ?? "", /Its launch did not record every setting it ran with: choose Use the template's current settings/);
});
