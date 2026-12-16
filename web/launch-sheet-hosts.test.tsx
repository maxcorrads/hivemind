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
import type { CliConversation } from "../src/shared/cli-conversations.ts";
import type { Agent } from "../src/shared/types.ts";
import type { NativeMessage } from "./native-bridge.ts";

// The Launch sheet's Host field (docs/remote-hosts.md#launch): hidden with no host, in the apps only. A new launch goes to
// the chosen host with that host's MCP; each Resume card goes where its employee last ran, and a project folder missing
// on a host is cloned only once Human agrees. In-process only: no server, socket or host is reached.

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { TERMINAL_EVENT } = await import("./native-bridge.ts");
const { resetTerminalHub } = await import("./use-terminal.ts");
const { LaunchSheet } = await import("./LaunchSheet.tsx");
after(() => window.happyDOM.close());

const buildMac: HostCatalogEntry = { id: "20000000-0000-4000-8000-000000000001", label: "Build Mac", online: true };
const sleepy: HostCatalogEntry = { id: "20000000-0000-4000-8000-000000000002", label: "Sleepy Mac", online: false };

/** What the server's Find last conversations answers: this Mac's transcripts are never read in these tests. */
type Extra = {
  workers?: string[]; conversations?: Record<string, CliConversation>; resumeAgentId?: string;
  /** The hosts request waits for this; `hostsFail` answers it with an error. */
  hostsGate?: Promise<void>; hostsFail?: boolean;
  /** Each worker's own fields (its reported session, say). */
  patch?: Record<string, Partial<Agent>>;
  /** The broker's sessions, listed once it is connected. */
  sessions?: Record<string, unknown>[];
};

async function fixture(t: TestContext, native: boolean, hosts: HostCatalogEntry[], saved: Record<string, unknown> = {}, extra: Extra = {}) {
  window.localStorage.clear();
  window.localStorage.setItem("hivemind-launch", JSON.stringify({ software: "claude", ...saved }));
  const dir = mkdtempSync(path.join(os.tmpdir(), "launch-sheet-hosts-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  hive.hosts.replace({ hosts });
  const app = createApp(hive);
  const project = { ...hive.projects.listProjects()[0]!, worktree: "/Users/me/acme" };
  const requested: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requested.push(url);
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    if (url === "/api/ui/agents/conversations") return Response.json({ conversations: extra.conversations ?? {} });
    if (url === "/api/ui/hosts") {
      await extra.hostsGate;
      if (extra.hostsFail) return Response.json({ error: "Hivemind Server is not answering" }, { status: 503 });
    }
    return app.request(url, init);
  });
  const posted: NativeMessage[] = [];
  const win = window as unknown as { webkit?: unknown };
  if (native) win.webkit = { messageHandlers: { hivemind: { postMessage: (message: NativeMessage) => { posted.push(structuredClone(message)); } } } };
  else delete win.webkit;
  resetTerminalHub();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host as unknown as Element);
  t.after(async () => {
    await act(async () => root.unmount()); host.remove(); resetTerminalHub(); delete win.webkit;
hive.db.close(); rmSync(dir, { recursive: true, force: true });
  });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  const human = hive.identity.listAgents()[0]!;
  const workers: Agent[] = (extra.workers ?? []).map(name => ({ ...human, id: name.toLowerCase(), name, role: "worker", seniority: "mid",
    focus: "frontend", project: project.slug, ...extra.patch?.[name] }));
  await act(async () => root.render(<LaunchSheet projects={[project]} agents={[...hive.identity.listAgents(), ...workers]}
    defaultProject={project.slug} onClose={() => undefined} resumeAgentId={extra.resumeAgentId} />));
  await settle();
  if (native) {
    await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available",
      broker: "connected" } })); });
    await settle();
    if (extra.sessions) {
      await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "sessions", items: extra.sessions } })); });
      await settle();
    }
  }
  const labelled = (label: string) => Array.from(host.querySelectorAll("label")).find(item => item.firstChild?.textContent?.trim() === label);
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent?.trim() === label);
  const choose = async (label: string, value: string) => {
    const select = labelled(label)?.querySelector("select");
    assert.ok(select, label);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(select, value);
      select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    });
    await settle();
  };
  const click = async (label: string) => {
    const target = button(label);
    assert.ok(target, label);
    await act(async () => target.click());
    await settle();
  };
  const launched = () => posted.find(message => message.type === "terminal-launch");
  const answer = async (detail: Record<string, unknown>) => {
    await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail })); });
    await settle();
  };
  /** Closes the sheet. */
  const close = () => act(async () => root.render(<></>));
  return { host, labelled, button, choose, click, launched, answer, posted, project, requested: () => requested, close };
}

test("with no host the sheet has no Host field and launches on this Mac exactly as before hosts", async t => {
  const f = await fixture(t, true, []);
  assert.equal(f.labelled("Host"), undefined);
  assert.ok(f.requested().every(url => !url.includes("host=")), "the launch context is this Mac's");
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.equal("host" in launch.launches[0]!, false);
  assert.ok(!launch.launches[0]!.command.includes("Hivemind/remote"), "this Mac's MCP");
});

test("in a browser there is no Host field even with hosts: only the apps launch", async t => {
  const f = await fixture(t, false, [buildMac]);
  assert.equal(f.labelled("Host"), undefined);
  assert.match(f.host.textContent!, /Launching needs the Hivemind macOS app\./);
});

test("the Host field offers this Mac and each host, and a launch on a host carries it with that host's MCP", async t => {
  const f = await fixture(t, true, [buildMac, sleepy]);
  const select = f.labelled("Host")?.querySelector("select");
  assert.ok(select);
  assert.deepEqual(Array.from(select.options).map(option => option.textContent), ["This Mac", "Build Mac", "Sleepy Mac (offline)"]);
  assert.equal(select.value, "", "this Mac by default");
  await f.choose("Host", buildMac.id);
  assert.ok(f.requested().some(url => url.includes(`host=${buildMac.id}`)), "the context follows the host");
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.equal(launch.launches[0]!.host, buildMac.id);
  assert.match(launch.launches[0]!.command, /"command":"\/bin\/sh"/, "Claude's MCP is the host's runtime");
  assert.match(launch.launches[0]!.command, /http:\/\/127\.0\.0\.1:7422/);
  assert.equal(JSON.parse(window.localStorage.getItem("hivemind-launch")!).host, buildMac.id, "the pick is remembered");
});

test("an offline host refuses the launch and says why; a remembered host that is gone falls back to this Mac", async t => {
  const offline = await fixture(t, true, [buildMac, sleepy], { host: sleepy.id });
  assert.equal(offline.labelled("Host")?.querySelector("select")?.value, sleepy.id);
  assert.match(offline.host.textContent!, /Sleepy Mac is offline/);
  assert.equal(offline.button("Start in background")?.disabled, true);

  const gone = await fixture(t, true, [buildMac], { host: sleepy.id });
  assert.equal(gone.labelled("Host")?.querySelector("select")?.value, "");
  await gone.click("Start in background");
  const launch = gone.launched();
  assert.ok(launch && "launches" in launch);
  assert.equal("host" in launch.launches[0]!, false);
});

/** The Resume card of `name`. */
const card = (host: Element, name: string) => Array.from(host.querySelectorAll("article.launch-card"))
  .find(item => item.querySelector("strong")?.textContent === name)!;

/** The `label` select of a Resume card. */
const cardSelect = (host: Element, name: string, label: string) => Array.from(card(host, name).querySelectorAll("label"))
  .find(item => item.firstChild?.textContent?.trim() === label)?.querySelector("select") ?? null;

test("Find last conversations asks each online host too; each card resumes where its conversation is", async t => {
  const f = await fixture(t, true, [buildMac, sleepy], { resume: true, software: "codex" }, { workers: ["Atlas", "Bea"],
    conversations: {
      atlas: { cli: "codex", software: "codex", id: "01a13757-5872-7e90-8bde-22d6bdb43926", cwd: "/Users/me/acme", at: 5 },
      bea: { cli: "codex", software: "codex", id: "01a16003-cd9d-7fa0-9b9e-652b67e9aa1b", cwd: "/Users/me/acme", at: 5 },
    } });
  await f.click("Find last conversations");
  const asked = f.posted.filter(message => message.type === "conversations-find");
  assert.equal(asked.length, 1, "only the online host is asked");
  const find = asked[0]!;
  assert.ok(find.type === "conversations-find");
  assert.equal(find.host, buildMac.id);
  assert.deepEqual(find.agents, [{ id: "atlas", name: "Atlas", worktree: "/Users/me/acme" }, { id: "bea", name: "Bea", worktree: "/Users/me/acme" }]);
  // Atlas talked later on Build Mac; Bea's newest is this Mac's.
  await f.answer({ type: "conversations-found", id: find.id, conversations: {
    atlas: { cli: "claude", software: "claude2", id: "d82369bf-ae2a-4505-9cf8-a007d0ede585", cwd: "/Users/me/acme", at: 9, host: buildMac.id },
    bea: { cli: "codex", software: "codex", id: "01a1aaaa-cd9d-7fa0-9b9e-652b67e9aa1b", cwd: "/Users/me/acme", at: 1, host: buildMac.id },
  } });
  assert.match(f.host.textContent!, /Found the last conversation of 2 of 2 employees\./);
  assert.doesNotMatch(f.host.textContent!, /last talked on/, "no note to pick a Host: each card follows its conversation");
  // Hivemind's settings file comes first, written on the host by its own CLI.
  assert.match(card(f.host, "Atlas").textContent!,
    /claude2 \$\{hivemind_claude_settings:\+--settings\} \$\{hivemind_claude_settings:\+"\$hivemind_claude_settings"\} --resume d82369bf-ae2a-4505-9cf8-a007d0ede585/);
  assert.match(card(f.host, "Atlas").textContent!, /Last conversation on Build Mac\./);
  assert.match(card(f.host, "Bea").textContent!, /resume 01a16003-cd9d-7fa0-9b9e-652b67e9aa1b/);
  assert.match(card(f.host, "Bea").textContent!, /Last conversation on This Mac\./);
  assert.equal(cardSelect(f.host, "Atlas", "Host")?.value, buildMac.id, "Atlas's card defaults to Build Mac");
  assert.equal(cardSelect(f.host, "Bea", "Host")?.value, "", "Bea's to this Mac, whatever the sheet's Host says");
  assert.equal(f.labelled("Host")?.querySelector("select")?.value, "", "the sheet's Host is untouched");
  assert.ok(f.requested().some(url => url.includes(`host=${buildMac.id}`)), "Atlas's launch takes Build Mac's MCP");

  await f.click("Start 2 in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.equal(launch.launches[0]!.host, buildMac.id);
  assert.match(launch.launches[0]!.command, /http:\/\/127\.0\.0\.1:7422/, "the host's MCP");
  assert.equal("host" in launch.launches[1]!, false, "Bea on this Mac");

  // A card moved to a host where its conversation is not refuses the launch and says why.
  const select = cardSelect(f.host, "Atlas", "Host")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(select, "");
    select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  assert.match(card(f.host, "Atlas").textContent!,
    /This conversation is on Build Mac: pick that Host, or clear Conversation to start a new one\./);
  const start = Array.from(f.host.querySelectorAll("button")).find(item => item.textContent?.includes("in background"));
  assert.equal(start?.disabled, true);
  assert.match(start?.title ?? "", /^Atlas: This conversation is on Build Mac/);

  // A host it could not ask is named.
  await f.click("Find last conversations");
  const again = f.posted.filter(message => message.type === "conversations-find")[1]!;
  assert.ok(again.type === "conversations-find");
  await f.answer({ type: "terminal-error", id: again.id, code: "internal", message: "Build Mac is offline", stream: null });
  assert.match(f.host.textContent!, /Found the last conversation of 2 of 2 employees\. Could not look on Build Mac \(Build Mac is offline\)\./);
});

test("the sheet's Host is for employees whose host is not known, and a launch remembers where each one started", async t => {
  const f = await fixture(t, true, [buildMac], { resume: true, software: "codex",
    tunes: { Atlas: { software: "", model: "", effort: "", conversation: "", host: buildMac.id } } }, { workers: ["Atlas", "Bea"] });
  assert.equal(cardSelect(f.host, "Atlas", "Host")?.value, buildMac.id);
  assert.equal(cardSelect(f.host, "Bea", "Host")?.value, "");
  assert.match(f.host.textContent!, /Each employee resumes where it last ran, as its card says; this Host is for employees whose last host is not known\./);
  await f.choose("Host", buildMac.id);
  assert.equal(cardSelect(f.host, "Bea", "Host")?.value, buildMac.id, "Bea has no known host: the sheet's");
  await f.choose("Host", "");
  assert.equal(cardSelect(f.host, "Atlas", "Host")?.value, buildMac.id, "Atlas keeps where it last ran");
  await f.click("Start 2 in background");
  const launch = f.launched();
  assert.ok(launch && launch.type === "terminal-launch");
  assert.deepEqual(launch.launches.map(item => item.host ?? null), [buildMac.id, null]);
  await f.answer({ type: "terminal-launched", id: launch.id, names: ["hm-acme-atlas", "hm-acme-bea"], created: ["hm-acme-atlas", "hm-acme-bea"], errors: [] });
  const stored = JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes;
  assert.equal(stored.Atlas.host, buildMac.id);
  assert.equal(stored.Bea.host, "", "Bea started on this Mac, so she resumes there next time");
});

test("a fixed agent's Resume still resumes where it last ran, and keeps every other card as stored", async t => {
  const bea = { software: "claude", model: "opus", effort: "", conversation: "c2" };
  const f = await fixture(t, true, [buildMac], { resume: true, tunes: {
    Atlas: { software: "codex", model: "", effort: "", conversation: "c1", host: buildMac.id }, Bea: bea } },
  { workers: ["Atlas", "Bea"], resumeAgentId: "atlas" });
  assert.equal(cardSelect(f.host, "Atlas", "Host")?.value, buildMac.id, "where Atlas last ran, not the sheet's Host");
  const select = cardSelect(f.host, "Atlas", "Host")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(select, "");
    select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  const stored = JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes;
  assert.deepEqual(stored.Bea, bea, "Bea's card is untouched");
  assert.deepEqual(stored.Atlas, { software: "codex", model: "", effort: "", conversation: "c1", host: "" },
    "of Atlas's card only where it resumes changes");
});

test("a project folder missing on a host is cloned only after Human agrees, with its size, path and git's progress", async t => {
  const f = await fixture(t, true, [buildMac], { host: buildMac.id });
  await f.click("Start in background");
  const first = f.launched();
  assert.ok(first && first.type === "terminal-launch");
  await f.answer({ type: "terminal-launched", id: first.id, names: [null], created: [], errors: [{ index: 0, code: "clone-required",
    message: "launches[0].cwd: `/Users/me/acme` is missing on Build Mac; clone the project there first",
    clone: { host: buildMac.id, cwd: "/Users/me/acme", bytes: 4_200_000 } }] });
  const dialog = () => f.host.querySelector("[aria-label='Clone the project']");
  assert.ok(dialog(), "Human is asked first");
  assert.match(dialog()!.textContent!, /Clone the project on Build Mac\?/);
  assert.match(dialog()!.textContent!, /into \/Users\/me\/acme on Build Mac \(about 4\.2 MB, from this Mac's checkout\)/);
  assert.equal(f.posted.some(message => message.type === "project-clone"), false, "nothing is cloned before the answer");
  await f.click("Clone and launch");
  const clone = f.posted.find(message => message.type === "project-clone");
  assert.ok(clone && clone.type === "project-clone");
  assert.deepEqual({ host: clone.host, cwd: clone.cwd }, { host: buildMac.id, cwd: "/Users/me/acme" });
  await f.answer({ type: "clone-progress", id: clone.id, text: "Receiving objects:  45% (556/1234)" });
  assert.match(dialog()!.textContent!, /Cloning on Build Mac…/);
  assert.match(dialog()!.textContent!, /Receiving objects: {2}45% \(556\/1234\)/);
  await f.answer({ type: "project-cloned", id: clone.id, host: buildMac.id, cwd: "/Users/me/acme" });
  assert.equal(dialog(), null);
  // The app takes one launch a second: the launch again waits that out.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_200)); });
  const launches = f.posted.filter(message => message.type === "terminal-launch");
  assert.equal(launches.length, 2, "launched again once cloned");
  const second = launches[1]!;
  assert.ok(second.type === "terminal-launch");
  assert.deepEqual(second.launches, first.launches);
  await f.answer({ type: "terminal-launched", id: second.id, names: ["hm-acme-new-1"], created: ["hm-acme-new-1"], errors: [] });
  assert.equal(f.host.querySelector(".launch-note.err, .err[role=alert]"), null, "no error left");
});

test("a clone Human cancels is stopped on the host; one Human declines launches nothing", async t => {
  const offer = { index: 0, code: "clone-required", message: "missing", clone: { host: buildMac.id, cwd: "/Users/me/acme", bytes: null } };
  const f = await fixture(t, true, [buildMac], { host: buildMac.id });
  await f.click("Start in background");
  const first = f.launched();
  assert.ok(first && first.type === "terminal-launch");
  await f.answer({ type: "terminal-launched", id: first.id, names: [null], created: [], errors: [offer] });
  assert.match(f.host.querySelector("[aria-label='Clone the project']")!.textContent!, /of unknown size/);
  await f.click("Clone and launch");
  const clone = f.posted.find(message => message.type === "project-clone");
  assert.ok(clone && clone.type === "project-clone");
  await f.click("Cancel clone");
  assert.ok(f.posted.some(message => message.type === "project-clone-cancel" && message.id === clone.id), "the host is told to stop");
  assert.match(f.host.textContent!, /Stopping the clone…/);
  await f.answer({ type: "terminal-error", id: clone.id, code: "internal",
    message: "The clone was cancelled; Build Mac removed what it had cloned", stream: null });
  assert.equal(f.host.querySelector("[aria-label='Clone the project']"), null);
  assert.match(f.host.textContent!, /The clone was cancelled; Build Mac removed what it had cloned/);
  assert.equal(f.posted.filter(message => message.type === "terminal-launch").length, 1, "not launched again");

  const declined = await fixture(t, true, [buildMac], { host: buildMac.id });
  await declined.click("Start in background");
  const launch = declined.launched();
  assert.ok(launch && launch.type === "terminal-launch");
  await declined.answer({ type: "terminal-launched", id: launch.id, names: [null], created: [], errors: [offer] });
  await declined.click("Don't clone");
  assert.match(declined.host.textContent!, /Not launched: \/Users\/me\/acme is missing there and was not cloned\./);
  assert.equal(declined.posted.some(message => message.type === "project-clone"), false);

  // Closing the sheet cancels its launch, and with it the clone.
  const closed = await fixture(t, true, [buildMac], { host: buildMac.id });
  await closed.click("Start in background");
  const third = closed.launched();
  assert.ok(third && third.type === "terminal-launch");
  await closed.answer({ type: "terminal-launched", id: third.id, names: [null], created: [], errors: [offer] });
  await closed.click("Clone and launch");
  const running = closed.posted.find(message => message.type === "project-clone");
  assert.ok(running && running.type === "project-clone");
  await closed.close();
  assert.ok(closed.posted.some(message => message.type === "project-clone-cancel" && message.id === running.id));
});

test("with no host, Find last conversations reads this Mac's transcripts only, as before hosts", async t => {
  const f = await fixture(t, true, [], { resume: true, software: "codex" }, { workers: ["Atlas"], conversations: {
    atlas: { cli: "codex", software: "codex", id: "01a13757-5872-7e90-8bde-22d6bdb43926", cwd: "/Users/me/acme", at: 5 } } });
  await f.click("Find last conversations");
  assert.equal(f.posted.some(message => message.type === "conversations-find"), false);
  assert.equal(Array.from(f.host.querySelectorAll("[role=status]")).find(item => item.textContent?.startsWith("Found"))?.textContent,
    "Found the last conversation of 1 of 1 employees.", "the note says nothing of hosts")
  assert.doesNotMatch(f.host.textContent!, /last talked on/);
});

test("a card that last ran on a host waits for the hosts, never launching on this Mac meanwhile", async t => {
  let open = () => undefined as void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const saved = { resume: true, software: "codex", tunes: { Atlas: { software: "", model: "", effort: "", conversation: "", host: buildMac.id } } };
  const f = await fixture(t, true, [buildMac], saved, { workers: ["Atlas"], hostsGate: gate });
  assert.equal(cardSelect(f.host, "Atlas", "Host")?.value, buildMac.id, "its host stays while the hosts are read");
  assert.match(card(f.host, "Atlas").textContent!, /Reading the hosts…/);
  assert.equal(f.button("Start in background")?.disabled, true);
  open();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.doesNotMatch(card(f.host, "Atlas").textContent!, /Reading the hosts/);
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && launch.type === "terminal-launch");
  assert.equal(launch.launches[0]!.host, buildMac.id, "on Build Mac, where it ran");

  // The hosts cannot be read: the card says so and launches nothing, until Human picks This Mac.
  const failing = await fixture(t, true, [buildMac], saved, { workers: ["Atlas"], hostsFail: true });
  assert.match(card(failing.host, "Atlas").textContent!, /Cannot read the hosts \(Hivemind Server is not answering\)/);
  assert.equal(failing.button("Start in background")?.disabled, true);
  const select = cardSelect(failing.host, "Atlas", "Host")!;
  assert.deepEqual(Array.from(select.options).map(option => option.textContent), ["This Mac", "Its last host"]);
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(select, "");
    select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  assert.equal(failing.button("Start in background")?.disabled, false, "This Mac, chosen by Human");

  // Its host is no longer configured: only Human picks where it goes now.
  const gone = await fixture(t, true, [sleepy], saved, { workers: ["Atlas"] });
  assert.equal(cardSelect(gone.host, "Atlas", "Host")?.value, buildMac.id);
  assert.match(card(gone.host, "Atlas").textContent!, /It last ran on a host that is no longer configured in Hivemind Server: pick a Host\./);
  assert.equal(gone.button("Start in background")?.disabled, true);

  // A new launch on a remembered host waits for the hosts too.
  const newLaunch = await fixture(t, true, [buildMac], { host: buildMac.id }, { hostsGate: new Promise(() => undefined) });
  assert.match(newLaunch.host.textContent!, /Reading the hosts…/);
  assert.equal(newLaunch.button("Start in background")?.disabled, true);
});

test("a session the broker recorded for another employee is not this one's, whatever it reported", async t => {
  // Atlas reported Bea's session, which runs on Build Mac.
  const f = await fixture(t, true, [buildMac], { resume: true, software: "codex" }, { workers: ["Atlas", "Bea"],
    patch: { Atlas: { terminalSession: "hm-acme-bea" } },
    sessions: [{ name: "hm-acme-bea", project: "acme", agent: "Bea", alive: true, attached: 0, createdAt: 1, host: buildMac.id }] });
  assert.match(card(f.host, "Bea").textContent!, /Running on Build Mac: it keeps its session, host and account\./);
  assert.doesNotMatch(card(f.host, "Atlas").textContent!, /Running/, "Atlas does not run");
  assert.equal(cardSelect(f.host, "Atlas", "Host")?.value, "", "Atlas resumes where it last ran, not on Bea's host");
  await f.click("Start 2 in background");
  const launch = f.launched();
  assert.ok(launch && launch.type === "terminal-launch");
  assert.equal("host" in launch.launches[0]!, false, "Atlas on this Mac");
});

test("a new employee's launch is remembered where it started until it joins", async t => {
  const f = await fixture(t, true, [buildMac], { host: buildMac.id });
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && launch.type === "terminal-launch");
  await f.answer({ type: "terminal-launched", id: launch.id, names: ["hm-acme-new-1"], created: ["hm-acme-new-1"], errors: [] });
  const places = JSON.parse(window.localStorage.getItem("hivemind-launch-sessions")!);
  assert.equal(places["hm-acme-new-1"].host, buildMac.id);
});

test("a clone that ends after Human cancelled it, or after the sheet closed, launches nobody", async t => {
  const offer = { index: 0, code: "clone-required", message: "missing", clone: { host: buildMac.id, cwd: "/Users/me/acme", bytes: null } };
  for (const how of ["cancel", "close"] as const) {
    const f = await fixture(t, true, [buildMac], { host: buildMac.id });
    await f.click("Start in background");
    const first = f.launched();
    assert.ok(first && first.type === "terminal-launch");
    await f.answer({ type: "terminal-launched", id: first.id, names: [null], created: [], errors: [offer] });
    await f.click("Clone and launch");
    const clone = f.posted.find(message => message.type === "project-clone");
    assert.ok(clone && clone.type === "project-clone");
    if (how === "cancel") await f.click("Cancel clone");
    else await f.close();
    // git had already finished: the host's answer is a success.
    await f.answer({ type: "project-cloned", id: clone.id, host: buildMac.id, cwd: "/Users/me/acme" });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_200)); });
    assert.equal(f.posted.filter(message => message.type === "terminal-launch").length, 1, `${how}: not launched again`);
    if (how === "cancel") assert.match(f.host.textContent!, /Not launched: the clone was cancelled\./);
  }
});

test("an employee whose session on a host stops while the sheet is open still resumes there", async t => {
  const f = await fixture(t, true, [buildMac], { resume: true, software: "codex" }, { workers: ["Atlas"],
    sessions: [{ name: "hm-acme-atlas", project: "acme", agent: "Atlas", alive: true, attached: 0, createdAt: 1, host: buildMac.id }] });
  assert.match(card(f.host, "Atlas").textContent!, /Running on Build Mac/);
  await f.answer({ type: "sessions", items: [] });
  assert.doesNotMatch(card(f.host, "Atlas").textContent!, /Running/);
  assert.equal(cardSelect(f.host, "Atlas", "Host")?.value, buildMac.id, "where it ran, not the sheet's Host");
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && launch.type === "terminal-launch");
  assert.equal(launch.launches[0]!.host, buildMac.id);
});
