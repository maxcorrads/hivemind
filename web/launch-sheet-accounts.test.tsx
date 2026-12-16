import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { Hive } from "../src/server/hive.ts";
import { createApp } from "../src/server/app.ts";
import type { Agent } from "../src/shared/types.ts";
import type { AccountSpec } from "../src/shared/accounts.ts";
import type { AccountSelection } from "../src/shared/account-selection.ts";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import type { NativeMessage } from "./native-bridge.ts";
import { withoutListeningHooks } from "../src/test-support/listening-hooks.ts";

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { TERMINAL_EVENT } = await import("./native-bridge.ts");
const { resetTerminalHub } = await import("./use-terminal.ts");
const { LaunchSheet } = await import("./LaunchSheet.tsx");
after(() => window.happyDOM.close());

const spec = (patch: Partial<AccountSpec> = {}): AccountSpec => ({ driver: "codex", label: "Work", homePath: "", shadowPath: "", ...patch });
/** A second Codex account: only one primary may use the default home. */
const personal = spec({ label: "Personal", homePath: "~/.codex-personal" });

type Options = {
  accounts?: AccountSpec[];
  /** What the resolve endpoint answers instead of the server's own choice (the server has no usage yet). */
  resolution?: AccountSelection;
  /** Stored launch settings, as the sheet keeps them in this browser. */
  saved?: Record<string, unknown>;
  /** Agents beyond the project's own, built from Human's record. */
  extraAgents?: (human: Agent) => Agent[];
  /** What the conversations endpoint answers, instead of reading this machine's transcripts; given the created accounts. */
  conversations?: Record<string, unknown> | ((accounts: { id: string }[]) => Record<string, unknown>);
  /** How the catalog request goes before the server answers it: never answered, or failing the first `fail` times. */
  catalog?: { pending: true } | { fail: number };
  /** The catalog cannot be read. */
  accountsFail?: boolean;
  /** The fixed-agent panel: resume exactly this agent. */
  resumeAgentId?: string;
  /** Hivemind Server.app's remote hosts (docs/remote-hosts.md#hosts). */
  hosts?: HostCatalogEntry[];
};

async function fixture(t: TestContext, native: boolean, options: Options = {}) {
  window.localStorage.clear();
  if (options.saved) window.localStorage.setItem("hivemind-launch", JSON.stringify(options.saved));
  const dir = mkdtempSync(path.join(os.tmpdir(), "launch-sheet-accounts-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const app = createApp(hive);
  const human = hive.identity.getAgent("human");
  const project = { ...hive.projects.listProjects()[0]!, worktree: "/Users/me/acme" };
  const accounts = (options.accounts ?? [spec()]).map(account => hive.accounts.create(human, account));
  if (options.hosts) hive.hosts.replace({ hosts: options.hosts });
  // Every resolve request the sheet sends, as its body.
  const resolves: unknown[] = [];
  let catalogFailures = options.catalog && "fail" in options.catalog ? options.catalog.fail : 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    if (url === "/api/ui/accounts" && (init?.method ?? "GET") === "GET") {
      if (options.catalog && "pending" in options.catalog) return new Promise<Response>(() => undefined);
      if (catalogFailures > 0) { catalogFailures--; return Response.json({ error: "database is locked" }, { status: 503 }); }
    }
    if (url === "/api/ui/agents/conversations") {
      const conversations = typeof options.conversations === "function" ? options.conversations(accounts) : options.conversations;
      return Response.json({ conversations: conversations ?? {} });
    }
    if (url === "/api/ui/accounts" && options.accountsFail) return Response.json({ error: "the catalog is busy" }, { status: 503 });
    if (url === "/api/ui/accounts/resolve") {
      resolves.push(JSON.parse(String(init?.body)));
      if (options.resolution) return Response.json({ selection: options.resolution });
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
  const agents = [...hive.identity.listAgents(), ...(options.extraAgents?.(human) ?? [])];
  await act(async () => root.render(<LaunchSheet projects={[project]} agents={agents} defaultProject={project.slug} onClose={() => undefined}
    resumeAgentId={options.resumeAgentId} />));
  await settle();
  if (native) {
    await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-status", tmux: "available", broker: "connected" } })); });
    await settle();
  }
  const labelled = (label: string) => Array.from(host.querySelectorAll("label")).find(item => item.firstChild?.textContent?.trim() === label);
  /** A field of the sheet itself, not of a Resume card. */
  const sheetLabelled = (label: string) => Array.from(host.querySelectorAll("label"))
    .find(item => !item.closest(".launch-card") && item.firstChild?.textContent?.trim() === label);
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent?.trim() === label);
  const setInput = async (label: string, value: string) => {
    const control = labelled(label)?.querySelector("input, textarea");
    assert.ok(control, label);
    await act(async () => {
      const prototype = control instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(control, value);
      control.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    });
    await settle();
  };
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
  /**
   * The one terminal-launch message the page posted, if any, its commands without what keeps each agent listening (#463):
   * `raw` has them, and launch-prompt.test.ts checks them word for word.
   */
  const raw = () => posted.find(message => message.type === "terminal-launch");
  const launched = (): NativeMessage | undefined => {
    const message = raw();
    return message && "launches" in message
      ? { ...message, launches: message.launches.map(item => ({ ...item, command: withoutListeningHooks(item.command) })) } : message;
  };
  /** The app's answer to a launch: one name per launch, and which of them it created. */
  const answer = async (id: string, names: string[], created: string[]) => {
    await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "terminal-launched", id, names,
      created, errors: [] } })); });
    await settle();
  };
  return { hive, host, accounts, labelled, sheetLabelled, button, setInput, choose, click, launched, raw, answer, settle, resolves: () => resolves, posted };
}

test("in a browser the sheet offers no account and resolves none: launching needs the macOS app", async t => {
  const f = await fixture(t, false, { accounts: [spec(), personal] });
  assert.match(f.host.textContent!, /Launching needs the Hivemind macOS app\./);
  assert.equal(Array.from(f.host.querySelectorAll("label")).some(item => !item.closest("article.launch-card") &&
    item.firstChild?.textContent?.trim() === "Account"), false, "no single Account select above the cards");
  assert.equal(f.button("Start in background"), undefined);
  assert.deepEqual(f.resolves(), []);
  assert.deepEqual(f.posted, []);
});

test("the Account select lists the driver's accounts in order, and Launch starts under the chosen one", async t => {
  const f = await fixture(t, true, { accounts: [spec(), personal] });
  const select = f.labelled("Account")?.querySelector("select");
  assert.deepEqual(Array.from(select!.options).map(option => option.textContent), ["Auto (Sequential)", "Work", "Personal"]);
  await f.choose("Account", f.accounts[1]!.id);
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.deepEqual(launch.launches[0]!.account, { id: f.accounts[1]!.id, driver: "codex", label: "Personal", homePath: "~/.codex-personal", shadowPath: "" });
  assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: f.accounts[1]!.id, record: true }]);
  assert.match(f.host.textContent!, /Account: Personal · usage unknown/, "no usage yet, so the account reads as unknown");
  assert.equal(JSON.parse(window.localStorage.getItem("hivemind-launch")!).accountPins.codex, f.accounts[1]!.id);
  await f.answer(launch.id!, ["hm-acme-codex-1"], ["hm-acme-codex-1"]);
  assert.match(f.host.textContent!, /Started/);
});

/** The Launch sheet's command preview for a new agent, without what keeps the agent listening (#463). */
const preview = (host: Element) => withoutListeningHooks(host.querySelector('[aria-label="Command preview"] pre')!.textContent!);
const wrapped = spec({ label: "Work", command: "codex-work" });

test("on Auto the account the server picks decides the command: the launch runs it, and the sheet says which accounts would", async t => {
  const f = await fixture(t, true, { accounts: [wrapped, personal] });
  const select = f.labelled("Account")?.querySelector("select");
  assert.deepEqual(Array.from(select!.options).map(option => option.textContent), ["Auto (Sequential)", "Work (codex-work)", "Personal"]);
  // The pick is the server's, at Launch: until then the preview shows Software's own command and names the others.
  const shown = preview(f.host);
  assert.ok(shown.startsWith("cd -- '/Users/me/acme' && HIVEMIND_ROLE='brain' codex '"), shown.slice(0, 80));
  assert.match(f.host.textContent!, /The account chosen at launch decides the command: Work runs codex-work\./);
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  const [item] = launch.launches;
  assert.ok(item!.command.startsWith("HIVEMIND_ROLE='brain' codex-work '"), item!.command.slice(0, 80));
  assert.deepEqual(item!.account, { id: f.accounts[0]!.id, driver: "codex", label: "Work", homePath: "", shadowPath: "", command: "codex-work" });
  // Everything but the word that runs is what the preview showed.
  assert.equal(item!.command, shown.trimEnd().replace("cd -- '/Users/me/acme' && HIVEMIND_ROLE='brain' codex ", "HIVEMIND_ROLE='brain' codex-work "));
  assert.equal(item!.cwd, "/Users/me/acme");
  assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: null, record: true }]);
  assert.match(f.host.textContent!, /Account: Work · runs codex-work · usage unknown/);
});

test("a pinned account's command shows in the preview, and an account without one runs Software's own", async t => {
  const f = await fixture(t, true, { accounts: [wrapped, personal] });
  await f.choose("Account", f.accounts[0]!.id);
  assert.match(preview(f.host), /HIVEMIND_ROLE='brain' codex-work '/, "the preview is what the session runs");
  assert.doesNotMatch(f.host.textContent!, /The account chosen at launch decides the command/, "a pin leaves nothing to choose");
  await f.setInput("Software", "claude");
  assert.match(preview(f.host), /HIVEMIND_ROLE='brain' claude /, "a Codex pin is not Claude's");
  await f.setInput("Software", "codex");

  await f.choose("Account", f.accounts[1]!.id);
  assert.match(preview(f.host), /HIVEMIND_ROLE='brain' codex '/);
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.ok(launch.launches[0]!.command.startsWith("HIVEMIND_ROLE='brain' codex '"));
  assert.deepEqual(launch.launches[0]!.account, { id: f.accounts[1]!.id, driver: "codex", label: "Personal", homePath: "~/.codex-personal", shadowPath: "" },
    "no command of its own: the launch is as before the field");
  assert.match(f.host.textContent!, /Account: Personal · usage unknown/);
  assert.doesNotMatch(f.host.textContent!, /· runs /);
});

test("a Codex launch on a host gets the Hivemind MCP on its command line, under an account's command too; this Mac's does not", async t => {
  // docs/remote-hosts.md#remote-runtime: a host's config.toml may name a removed runtime, or be one Hivemind never wrote.
  const buildMac = "20000000-0000-4000-8000-000000000001";
  const f = await fixture(t, true, { accounts: [wrapped], hosts: [{ id: buildMac, label: "Build Mac", online: true }],
    saved: { software: "codex", host: buildMac } });
  const envHint = () => f.host.querySelector(".launch-codex-env");
  const overrides = /^HIVEMIND_ROLE='brain' codex-work -c 'mcp_servers\.hivemind\.command="\/bin\/sh"' -c 'mcp_servers\.hivemind\.args=\["-c", /;
  await f.choose("Account", f.accounts[0]!.id);
  assert.equal(envHint(), null, "the command passes env_vars, so the sheet asks for nothing in config.toml");
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  const [item] = launch.launches;
  assert.equal(item!.host, buildMac);
  assert.match(item!.command, overrides);
  assert.match(item!.command, / -c 'mcp_servers\.hivemind\.env_vars=\["HIVEMIND_TMUX_SESSION", "HIVEMIND_ROLE"\]' /);
  assert.match(item!.command, / -c 'mcp_servers\.hivemind\.cwd="\/Users\/me\/acme"' '/, "the server starts in the launch's folder");

  await f.choose("Host", "");
  assert.ok(envHint(), "this Mac's Codex reads its home's config.toml");
  assert.doesNotMatch(preview(f.host), /mcp_servers\.hivemind/);
});

test("Resume gives the Codex overrides to each card that resumes on a host, whatever the sheet's Host", async t => {
  // docs/remote-hosts.md#launch: Atlas last ran on this Mac; Bea has no known place, so it takes the sheet's Host.
  const buildMac = "20000000-0000-4000-8000-000000000001";
  const f = await fixture(t, true, { accounts: [spec()], extraAgents: workers, hosts: [{ id: buildMac, label: "Build Mac", online: true }],
    saved: { resume: true, software: "codex", host: buildMac, tunes: { Atlas: { software: "", model: "", effort: "", conversation: "", host: "" } } } });
  assert.match(cardText(f.host, "Bea"), /HIVEMIND_ROLE='worker' codex -c 'mcp_servers\.hivemind\.command="\/bin\/sh"' /);
  assert.doesNotMatch(cardText(f.host, "Atlas"), /mcp_servers\.hivemind/);
  assert.ok(f.host.querySelector(".launch-codex-env"), "Atlas resumes on this Mac, whose config.toml must list env_vars");
  await f.click("Start 2 in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  const atlas = launch.launches.find(item => item.agent === "Atlas")!, bea = launch.launches.find(item => item.agent === "Bea")!;
  assert.equal(bea.host, buildMac);
  assert.match(bea.command, / -c 'mcp_servers\.hivemind\.enabled=true' /);
  assert.equal(atlas.host, undefined);
  assert.doesNotMatch(atlas.command, /mcp_servers\.hivemind/);
});

test("a command that is not one plain word never launches: the sheet shows why", async t => {
  // The catalog refuses such a command; this stands for a stored one that slipped through.
  const account = { id: "a1", driver: "codex" as const, label: "Work", homePath: "", shadowPath: "", command: "codex; touch /tmp/never", order: 0,
    revision: 1, lastSelectedAt: null, createdAt: 1, updatedAt: 1 };
  const f = await fixture(t, true, { resolution: { kind: "account", account, reason: "sequential", stale: false, warning: null } });
  await f.click("Start in background");
  assert.equal(f.launched(), undefined, "nothing reaches the app");
  assert.match(f.host.querySelector('[role="alert"]')!.textContent!, /The account's command must be one command \(letters, digits, \. _ \+ - \/\)/);
});

test("an exhausted account launches nothing and says when the first one resets", async t => {
  const f = await fixture(t, true, {
    accounts: [spec(), personal],
    resolution: { kind: "exhausted", earliestReset: Date.now() + 2 * 3_600_000 + 60_000 },
  });
  await f.click("Start in background");
  assert.equal(f.launched(), undefined);
  assert.match(f.host.textContent!, /Every Codex account is used up\. The first resets at .+ \(in 2h\)\./);
});

test("a saved pin on a removed account is shown as removed and refuses the launch", async t => {
  const f = await fixture(t, true, { saved: { accountPins: { codex: "gone" } } });
  const options = Array.from(f.labelled("Account")!.querySelectorAll("option")).map(option => option.textContent);
  assert.ok(options.includes("Removed account"));
  await f.click("Start in background");
  assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: "gone", record: true }]);
  assert.equal(f.launched(), undefined);
  assert.match(f.host.textContent!, /That account was removed; pick another\./);
});

test("a variable the account controls disables Launch and names the account", async t => {
  const f = await fixture(t, true);
  await f.setInput("Environment variables", "CODEX_HOME=/tmp/elsewhere");
  assert.match(f.host.textContent!, /CODEX_HOME is managed by the account Work; remove it\./);
  assert.equal(f.button("Start in background")!.disabled, true);
  assert.equal(f.button("Open in Terminal")!.disabled, true);
});

test("software without accounts launches as before, with no account attached", async t => {
  const f = await fixture(t, true);
  await f.setInput("Software", "claude");
  assert.equal(Array.from(f.host.querySelectorAll("label")).some(item => !item.closest("article.launch-card") &&
    item.firstChild?.textContent?.trim() === "Account"), false, "no single Account select above the cards");
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.deepEqual(f.resolves(), [], "a driver with no accounts asks nothing");
  assert.equal("account" in launch.launches[0]!, false);
});

test("an agent whose session still runs keeps its account, and nothing is resolved", async t => {
  const f = await fixture(t, true, { extraAgents: human => [{ ...human, id: "atlas", name: "Atlas", role: "worker", seniority: "mid",
    focus: "frontend", project: "acme", terminalSession: "hm-acme-atlas" }] });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "sessions", items: [{
    name: "hm-acme-atlas", project: "acme", agent: "Atlas", alive: true, attached: 0, createdAt: 1 }] } })); });
  await act(async () => { Array.from(f.host.querySelectorAll("label")).find(item => item.textContent?.trim() === "Resume same agents")!
    .querySelector("input")!.click(); });
  await f.settle();
  assert.match(f.host.textContent!, /This session keeps the account it started with\. Terminate it and launch again to switch\./);
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.equal(launch.launches[0]!.session, "hm-acme-atlas");
  assert.equal("account" in launch.launches[0]!, false);
  assert.deepEqual(f.resolves(), []);
});

test("with one agent running, only the new sessions take the chosen account", async t => {
  const f = await fixture(t, true, { accounts: [spec(), personal], extraAgents: human => [
    { ...human, id: "atlas", name: "Atlas", role: "worker", seniority: "mid", focus: "frontend", project: "acme", terminalSession: "hm-acme-atlas" },
    { ...human, id: "bea", name: "Bea", role: "worker", seniority: "mid", focus: "frontend", project: "acme" }] });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "sessions", items: [{
    name: "hm-acme-atlas", project: "acme", agent: "Atlas", alive: true, attached: 0, createdAt: 1 }] } })); });
  await act(async () => { Array.from(f.host.querySelectorAll("label")).find(item => item.textContent?.trim() === "Resume same agents")!
    .querySelector("input")!.click(); });
  await f.settle();
  await f.choose("Account", f.accounts[1]!.id);
  await f.click("Start 2 in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  const [atlas, bea] = launch.launches;
  assert.equal("account" in atlas!, false, "Atlas keeps the account it started with");
  assert.equal(bea!.account?.label, "Personal");
  assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: f.accounts[1]!.id, record: true }]);
});

test("an alias of a driver with accounts shows a hint, and Launch still starts without an account", async t => {
  const f = await fixture(t, true, { accounts: [spec(), personal] });
  await f.setInput("Software", "codex2");
  assert.match(f.host.textContent!, /codex2 launches without a Codex account: accounts apply only when Software is exactly codex\. To run codex2 under an account, set Software to codex and put codex2 in an account's Command \(Settings → Accounts\)\./);
  assert.equal(f.labelled("Account"), undefined, "an alias has no Account select");
  assert.equal(f.button("Start in background")!.disabled, false, "the hint does not disable Launch");
  await f.setInput("Software", "codex");
  assert.doesNotMatch(f.host.textContent!, /launches without/, "the exact command has no hint");
  assert.ok(f.labelled("Account"), "the exact command has its Account select");
  await f.setInput("Software", "codex2");
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.equal("account" in launch.launches[0]!, false);
  assert.deepEqual(f.resolves(), [], "an alias asks nothing");
});

test("the alias hint is shown only for a driver with accounts", async t => {
  const f = await fixture(t, true, { accounts: [spec({ driver: "claude", label: "Claude work", homePath: "~/.claude-work" })] });
  await f.setInput("Software", "claude");
  assert.ok(f.labelled("Account"), "the accounts are loaded");
  assert.doesNotMatch(f.host.textContent!, /launches without/, "the exact command has no hint");
  await f.setInput("Software", "codex2");
  assert.doesNotMatch(f.host.textContent!, /launches without/, "Codex has no accounts");
});

const workers = (human: Agent): Agent[] => ["Atlas", "Bea"].map(name => ({ ...human, id: name.toLowerCase(), name, role: "worker",
  seniority: "mid", focus: "frontend", project: "acme" }));
const claudeWork = spec({ driver: "claude", label: "Claude work", homePath: "~/.claude-work" });
/** The Resume card of `name`. */
const card = (host: Element, name: string) => Array.from(host.querySelectorAll("article.launch-card"))
  .find(item => item.querySelector("strong")?.textContent === name)!;
/** The text of `name`'s Resume card, its command without what keeps the agent listening (#463). */
const cardText = (host: Element, name: string) => withoutListeningHooks(card(host, name).textContent!);

test("a Resume card can choose its own software, which brings its own account, model and environment", async t => {
  const f = await fixture(t, true, { accounts: [spec(), claudeWork], extraAgents: workers, saved: {
    resume: true, software: "codex", model: "gpt-6-astra", effort: "xhigh", extraFlags: "--search",
    tunes: { Bea: { software: "claude", model: "", effort: "" } },
    environments: { claude: "CLAUDE_CODE_MAX_OUTPUT_TOKENS=64000" } } });
  const atlas = cardText(f.host, "Atlas"), bea = cardText(f.host, "Bea");
  assert.match(atlas, /codex -m gpt-6-astra -c model_reasoning_effort=xhigh --search/);
  assert.match(bea, /CLAUDE_CODE_MAX_OUTPUT_TOKENS='64000' HIVEMIND_ROLE='worker' claude /, "the variables kept for claude");
  assert.doesNotMatch(bea, /gpt-6-astra|--search/, "another CLI takes neither the model nor the extra flags above");
  assert.match(bea, /The extra flags above are for codex: claude launches without them\./);
  assert.ok(Array.from(card(f.host, "Bea").querySelectorAll("option")).some(option => option.value.includes("claude-haiku-5-5")),
    "Bea's Model lists Claude's models");
  // One Account select per driver the launches run, the Software field's first.
  assert.ok(f.labelled("Account (Codex)") && f.labelled("Account (Claude)"));
  assert.equal(f.sheetLabelled("Account") === undefined, true);
  await f.click("Start 2 in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  const [first, second] = launch.launches;
  assert.equal(first!.account?.label, "Work");
  assert.equal(second!.account?.label, "Claude work");
  assert.equal("environment" in first!, false);
  assert.deepEqual(second!.environment, { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "64000" });
  assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: null, record: true }, { driver: "claude", accountId: null, record: true }]);
});

test("Resume gives each new session its own driver's account and command, and leaves a running agent's launch alone", async t => {
  const claudeWrapped = spec({ driver: "claude", label: "Claude work", homePath: "~/.claude-work", command: "claude-work" });
  const f = await fixture(t, true, { accounts: [wrapped, claudeWrapped], extraAgents: human => [
    { ...human, id: "atlas", name: "Atlas", role: "worker", seniority: "mid", focus: "frontend", project: "acme" },
    { ...human, id: "bea", name: "Bea", role: "worker", seniority: "mid", focus: "frontend", project: "acme" },
    { ...human, id: "cy", name: "Cy", role: "worker", seniority: "mid", focus: "frontend", project: "acme", terminalSession: "hm-acme-cy" }],
    saved: { resume: true, software: "codex", model: "gpt-6-astra", effort: "xhigh",
      tunes: { Bea: { software: "claude", model: "", effort: "", conversation: "d82369bf-ae2a-4505-9cf8-a007d0ede585" } },
      accountPins: { claude: "" } } });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "sessions", items: [{
    name: "hm-acme-cy", project: "acme", agent: "Cy", alive: true, attached: 0, createdAt: 1 }] } })); });
  await f.settle();
  // Pinned for Claude, Auto for Codex: Bea's card already shows the command, Atlas's the note.
  await f.choose("Account (Claude)", f.accounts[1]!.id);
  assert.match(cardText(f.host, "Bea"), /HIVEMIND_ROLE='worker' claude-work /);
  assert.match(cardText(f.host, "Atlas"), /HIVEMIND_ROLE='worker' codex -m gpt-6-astra/);
  assert.match(f.host.textContent!, /The account chosen at launch decides the command: Work runs codex-work\./);
  assert.doesNotMatch(f.host.textContent!, /Claude work runs claude-work\./, "the pinned driver has nothing left to choose");

  await f.click("Start 3 in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  const [atlas, bea, cy] = launch.launches;
  assert.ok(atlas!.command.startsWith("HIVEMIND_ROLE='worker' codex-work -m gpt-6-astra -c model_reasoning_effort=xhigh '"), atlas!.command.slice(0, 100));
  assert.equal(atlas!.account?.command, "codex-work");
  // Claude's flags stay Claude's: the settings file (Hivemind's Stop hook and the tap), the resume and the MCP binding go
  // to the wrapper; Codex's notify goes to Codex's.
  assert.ok(bea!.command.startsWith("HIVEMIND_ROLE='worker' claude-work --resume "), bea!.command.slice(0, 100));
  const [rawAtlas, rawBea] = (f.raw() as Extract<NativeMessage, { type: "terminal-launch" }>).launches;
  assert.match(rawBea!.command, /^hivemind_claude_settings="\$\(.* claude-settings\)" && HIVEMIND_ROLE='worker' claude-work --settings "\$hivemind_claude_settings" --resume /);
  assert.match(rawAtlas!.command, /^HIVEMIND_ROLE='worker' codex-work -m gpt-6-astra -c model_reasoning_effort=xhigh -c 'notify=\[.* codex-notify .*\]' '/);
  assert.match(bea!.command, / --resume d82369bf-ae2a-4505-9cf8-a007d0ede585 --mcp-config '/);
  assert.equal(bea!.account?.command, "claude-work");
  // Cy's session is reused: nothing runs, so its launch carries no account and stays as the card built it.
  assert.equal(cy!.session, "hm-acme-cy");
  assert.equal("account" in cy!, false);
  assert.match(cy!.command, /^HIVEMIND_ROLE='worker' codex -m /);
  assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: null, record: true }, { driver: "claude", accountId: f.accounts[1]!.id, record: true }]);
});

test("a card that changes to another kind of CLI starts its model again from the default, and is remembered", async t => {
  const f = await fixture(t, true, { accounts: [spec()], extraAgents: workers, saved: {
    resume: true, software: "codex", tunes: { Bea: { software: "", model: "gpt-6-sol", effort: "high" } } } });
  assert.match(cardText(f.host, "Bea"), /codex -m gpt-6-sol -c model_reasoning_effort=high/);
  const input = Array.from(card(f.host, "Bea").querySelectorAll("label")).find(item => item.firstChild?.textContent?.trim() === "Software")!
    .querySelector("input")!;
  assert.equal(input.placeholder, "same as above (codex)");
  await act(async () => {
    input.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true }) as unknown as Event);
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "claude");
    input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  });
  await act(async () => { input.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true }) as unknown as Event); });
  await f.settle();
  const bea = cardText(f.host, "Bea");
  assert.match(bea, /HIVEMIND_ROLE='worker' claude /);
  assert.doesNotMatch(bea, /gpt-6-sol/, "Codex's model is dropped for Claude");
  assert.deepEqual(JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes.Bea, { software: "claude", model: "", effort: "", conversation: "" });
  assert.match(cardText(f.host, "Atlas"), /HIVEMIND_ROLE='worker' codex /, "the other cards keep the Software field's");
});

test("Find last conversations fills each card with its conversation and CLI, and the launch continues them", async t => {
  const f = await fixture(t, true, { accounts: [spec()], extraAgents: workers, saved: { resume: true, software: "codex",
    model: "gpt-6-astra", effort: "xhigh", tunes: { Bea: { software: "", model: "gpt-6-sol", effort: "high", conversation: "" } } },
    conversations: {
      atlas: { cli: "codex", software: "codex", id: "01a13757-5872-7e90-8bde-22d6bdb43926", cwd: "/Users/me/acme", at: 1 },
      bea: { cli: "claude", software: "claude2", id: "d82369bf-ae2a-4505-9cf8-a007d0ede585", cwd: "/Users/me/acme", at: 2 },
    } });
  await f.click("Find last conversations");
  assert.match(f.host.textContent!, /Found the last conversation of 2 of 2 agents\./);
  assert.match(cardText(f.host, "Atlas"), /codex -m gpt-6-astra -c model_reasoning_effort=xhigh resume 01a13757-5872-7e90-8bde-22d6bdb43926 '/);
  // The card keeps its conversation's CLI: the Software field changing later never sends it to another CLI.
  await f.setInput("Software", "claude");
  assert.match(cardText(f.host, "Atlas"), /HIVEMIND_ROLE='worker' codex .*resume 01a13757-5872-7e90-8bde-22d6bdb43926 '/);
  await f.setInput("Software", "codex");
  const bea = cardText(f.host, "Bea");
  assert.match(bea, /HIVEMIND_ROLE='worker' claude2 --resume d82369bf-ae2a-4505-9cf8-a007d0ede585 /, "Claude 2's home holds it");
  assert.doesNotMatch(bea, /gpt-6-sol/, "a Codex model does not follow the card to Claude");
  await f.click("Start 2 in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.match(launch.launches[0]!.command, /resume 01a13757-5872-7e90-8bde-22d6bdb43926/);
  assert.match(launch.launches[1]!.command, /claude2 --resume d82369bf-ae2a-4505-9cf8-a007d0ede585/);
});

test("Find last conversations pins the account whose folder holds each conversation; another account is refused", async t => {
  // docs/accounts.md#resuming-a-conversation
  const f = await fixture(t, true, { accounts: [spec(), personal], extraAgents: workers, saved: { resume: true, software: "codex" },
    conversations: ([work, own]) => ({
      atlas: { cli: "codex", software: "codex-personal", id: "01a13757-5872-7e90-8bde-22d6bdb43926", cwd: "/Users/me/acme",
        at: Date.now() - 2 * 3_600_000, size: 12_345_678, folder: "~/.codex-personal", accounts: [own!.id] },
      bea: { cli: "codex", software: "codex", id: "01a16003-cd9d-7fa0-9b9e-652b67e9aa1b", cwd: "/Users/me/acme", at: 1,
        folder: "~/.codex", accounts: [work!.id] },
    }) });
  const [work, own] = f.accounts;
  const cardAccount = (name: string) => Array.from(card(f.host, name).querySelectorAll("label"))
    .find(item => item.firstChild?.textContent?.trim() === "Account")!.querySelector("select")!;
  await f.click("Find last conversations");
  assert.equal(cardAccount("Atlas").value, own!.id, "Atlas's conversation is in Personal's folder");
  assert.equal(cardAccount("Bea").value, work!.id);
  assert.match(cardText(f.host, "Atlas"), /Last conversation on This Mac, in ~\/\.codex-personal \(Personal\)\. 11\.8 MB · last written 2h ago/,
    "its size and age, as the agent panel shows them");
  assert.match(cardText(f.host, "Atlas"), /HIVEMIND_ROLE='worker' codex .*resume 01a13757-5872-7e90-8bde-22d6bdb43926/,
    "reached with the account, so with codex itself, not the folder's alias");
  assert.equal(card(f.host, "Atlas").querySelector("pre")!.closest("details")?.open, false, "the command and prompt are folded");
  await f.click("Start 2 in background");
  const launch = f.launched();
  assert.ok(launch && launch.type === "terminal-launch");
  assert.deepEqual(launch.launches.map(item => item.account?.label), ["Personal", "Work"]);
  assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: own!.id, record: true }, { driver: "codex", accountId: work!.id, record: true }]);
  assert.equal(JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes.Atlas.account, own!.id, "the pin is remembered");
  await f.answer(launch.id!, ["hm-acme-atlas", "hm-acme-bea"], ["hm-acme-atlas", "hm-acme-bea"]);

  // Another account cannot continue it: the card says so and nothing launches.
  const pick = async (value: string) => {
    const select = cardAccount("Atlas");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(select, value);
      select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    });
    await f.settle();
  };
  await pick(work!.id);
  assert.match(cardText(f.host, "Atlas"),
    /This conversation is in `~\/\.codex-personal`, which Work does not use: pick Personal, or clear Conversation to start a new one\./);
  // The background launch button (it reads "Started" for a moment after a launch).
  const start = () => Array.from(f.host.querySelectorAll("button")).find(item => /in background|^Started$/.test(item.textContent ?? ""))!;
  assert.equal(start().disabled, true);
  await pick("");
  assert.match(cardText(f.host, "Atlas"), /pick the account that holds it \(Personal\) instead of Auto\./);
  assert.equal(start().disabled, true);
  await pick(own!.id);
  assert.equal(start().disabled, false);
});

test("a conversation in a folder no account uses names that folder and launches nothing", async t => {
  const f = await fixture(t, true, { accounts: [personal], extraAgents: human => workers(human).slice(0, 1), saved: { resume: true, software: "codex" },
    conversations: { atlas: { cli: "codex", software: "codex", id: "01a13757-5872-7e90-8bde-22d6bdb43926", cwd: "/Users/me/acme", at: 2,
      folder: "~/.codex", accounts: [] } } });
  await f.click("Find last conversations");
  assert.match(cardText(f.host, "Atlas"),
    /This conversation is in `~\/\.codex`, which no Codex account uses: add an account for that folder, or clear Conversation to start a new one\./);
  assert.equal(Array.from(f.host.querySelectorAll("button")).find(item => item.textContent?.includes("in background"))!.disabled, true);
});

test("Resume same agents leaves out agents archived since the last snapshot", async t => {
  const f = await fixture(t, true, { accounts: [spec()], extraAgents: human => [
    { ...human, id: "atlas", name: "Atlas", role: "worker", seniority: "mid", focus: "frontend", project: "acme" },
    { ...human, id: "bea", name: "Bea", role: "worker", seniority: "mid", focus: "frontend", project: "acme", archivedAt: 1 }],
    saved: { resume: true, software: "codex" } });
  assert.ok(card(f.host, "Atlas"));
  assert.equal(card(f.host, "Bea"), undefined, "an archived worker gets no card");
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.deepEqual(launch.launches.map(item => item.agent), ["Atlas"]);
});

const claudeDefault = spec({ driver: "claude", label: "Claude default" });
const claudeOwn = spec({ driver: "claude", label: "Claude work", homePath: "~/.claude-work", command: "/opt/work" });
const beaConversation = "d82369bf-ae2a-4505-9cf8-a007d0ede585";
/** The account select of `name`'s Resume card. */
const cardAccount = (host: Element, name: string) => Array.from(card(host, name).querySelectorAll("label"))
  .find(item => item.firstChild?.textContent?.trim() === "Account")?.querySelector("select");

test("Find last conversations resumes a conversation in an account's folder under that account, running its command", async t => {
  // docs/accounts.md#command and #resuming-a-conversation: the scan names the account whose folder holds it.
  const f = await fixture(t, true, { accounts: [claudeDefault, claudeOwn], extraAgents: workers, saved: { resume: true, software: "claude" },
    conversations: ([, own]) => ({ bea: { cli: "claude", software: "claude-work", id: beaConversation, cwd: "/Users/me/acme", at: 2,
      folder: "~/.claude-work", accounts: [own!.id] } }) });
  await f.click("Find last conversations");
  assert.match(f.host.textContent!, /Found the last conversation of 1 of 2 agents\./);
  // Not the home's own name as Software: Claude itself, under the account that keeps ~/.claude-work.
  const software = Array.from(card(f.host, "Bea").querySelectorAll("label")).find(item => item.firstChild?.textContent?.trim() === "Software")!
    .querySelector("input")!;
  assert.equal(software.value, "claude");
  assert.equal(cardAccount(f.host, "Bea")!.value, f.accounts[1]!.id);
  assert.equal(cardAccount(f.host, "Atlas")!.value, "", "Atlas follows the sheet's Account");
  assert.match(cardText(f.host, "Bea"), new RegExp(`HIVEMIND_ROLE='worker' /opt/work --resume ${beaConversation} `));
  assert.doesNotMatch(cardText(f.host, "Bea"), /launches without a Claude account/);
  assert.equal(JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes.Bea.account, f.accounts[1]!.id);

  await f.click("Start 2 in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  const [atlas, bea] = launch.launches;
  assert.ok(bea!.command.startsWith("HIVEMIND_ROLE='worker' /opt/work --resume "), bea!.command.slice(0, 80));
  assert.match(bea!.command, new RegExp(`--resume ${beaConversation} `));
  assert.deepEqual(bea!.account, { id: f.accounts[1]!.id, driver: "claude", label: "Claude work", homePath: "~/.claude-work", shadowPath: "",
    command: "/opt/work" });
  // Atlas has no conversation of its own: the sheet's Auto picks, Sequential takes the first account.
  assert.ok(atlas!.command.startsWith("HIVEMIND_ROLE='worker' claude "), atlas!.command.slice(0, 80));
  assert.equal(atlas!.account?.label, "Claude default");
  assert.deepEqual(f.resolves(), [{ driver: "claude", accountId: null, record: true }, { driver: "claude", accountId: f.accounts[1]!.id, record: true }]);
});

test("in the fixed-agent panel Find last conversations sets the Software field and the account the conversation needs", async t => {
  const f = await fixture(t, true, { accounts: [claudeDefault, claudeOwn], extraAgents: workers, resumeAgentId: "bea",
    conversations: ([, own]) => ({ bea: { cli: "claude", software: "claude-work", id: beaConversation, cwd: "/Users/me/acme", at: 2,
      folder: "~/.claude-work", accounts: [own!.id] } }) });
  assert.match(f.host.textContent!, /Choose software to build this launch\./);
  await f.click("Find last conversations");
  // The card's own Software is hidden here: the one Software field shown is what runs.
  assert.equal(f.labelled("Software")!.querySelector("input")!.value, "claude");
  assert.equal(card(f.host, "Bea").querySelector('input[list="launch-software"]'), null);
  assert.equal(cardAccount(f.host, "Bea")!.value, f.accounts[1]!.id);
  assert.match(cardText(f.host, "Bea"), new RegExp(`HIVEMIND_ROLE='worker' /opt/work --resume ${beaConversation} `));
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.ok(launch.launches[0]!.command.startsWith("HIVEMIND_ROLE='worker' /opt/work "));
  assert.equal(launch.launches[0]!.account?.command, "/opt/work");
  assert.deepEqual(f.resolves(), [{ driver: "claude", accountId: f.accounts[1]!.id, record: true }]);
});

test("in the fixed-agent panel a Codex conversation found fills the empty Software field, and Start is enabled", async t => {
  const id = "01a16003-cd9d-7fa0-9b9e-652b67e9aa1b";
  const f = await fixture(t, true, { extraAgents: workers, resumeAgentId: "bea",
    conversations: ([work]) => ({ bea: { cli: "codex", software: "codex", id, cwd: "/Users/me/acme", at: 2, folder: "~/.codex",
      accounts: [work!.id] } }) });
  assert.equal(f.labelled("Software")!.querySelector("input")!.value, "");
  await f.click("Find last conversations");
  // "codex" is also the fallback the scan compares with: the field still shows it, so the launch can start.
  assert.equal(f.labelled("Software")!.querySelector("input")!.value, "codex");
  assert.equal(f.button("Start in background")?.disabled, false);
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.match(launch.launches[0]!.command, new RegExp(`codex (?:-c '[^']*' )*resume ${id}`));
});

test("a card's own account wins over the sheet's for its driver, and follows the sheet again on Same as above", async t => {
  const f = await fixture(t, true, { accounts: [claudeDefault, claudeOwn], extraAgents: workers, saved: { resume: true, software: "claude" } });
  const select = cardAccount(f.host, "Bea")!;
  assert.deepEqual(Array.from(select.options).map(option => option.textContent), ["Same as above", "Claude default", "Claude work (/opt/work)"]);
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(select, f.accounts[1]!.id);
    select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  await f.settle();
  assert.match(cardText(f.host, "Bea"), /HIVEMIND_ROLE='worker' \/opt\/work /);
  assert.match(cardText(f.host, "Atlas"), /HIVEMIND_ROLE='worker' claude /);
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(cardAccount(f.host, "Bea")!, "");
    cardAccount(f.host, "Bea")!.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  await f.settle();
  assert.equal("account" in JSON.parse(window.localStorage.getItem("hivemind-launch")!).tunes.Bea, false, "no account of its own is stored as none");
  await f.choose("Account", f.accounts[1]!.id);
  assert.match(cardText(f.host, "Bea"), /HIVEMIND_ROLE='worker' \/opt\/work /, "Same as above: the sheet's pin");
});

test("while the catalog loads, a launch resolves its account on the server and runs that account's command", async t => {
  const f = await fixture(t, true, { accounts: [spec({ command: "codex-work" })], catalog: { pending: true } });
  assert.equal(f.labelled("Account") === undefined, true, "no select before the catalog");
  await f.click("Start in background");
  assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: null, record: true }]);
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.match(launch.launches[0]!.command, /^HIVEMIND_ROLE='\w+' codex-work /, "the server's pick decides the command");
  assert.equal(launch.launches[0]!.account?.command, "codex-work");
});

test("a catalog that cannot load says so with Retry, and once loaded the pin is honoured", async t => {
  const f = await fixture(t, true, { accounts: [spec(), personal], catalog: { fail: 1 } });
  assert.match(f.host.querySelector('[role="alert"]')!.textContent!,
    /Cannot load the accounts \(database is locked\): each launch of codex or claude takes the account the server picks\./);
  await f.click("Retry");
  assert.doesNotMatch(f.host.textContent!, /Cannot load the accounts/);
  await f.choose("Account", f.accounts[1]!.id);
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.equal(launch.launches[0]!.account?.label, "Personal");
  assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: f.accounts[1]!.id, record: true }]);
});

test("a pin whose driver has no account left still shows as removed and refuses the launch until it is cleared", async t => {
  const f = await fixture(t, true, { accounts: [], saved: { accountPins: { codex: "gone" } } });
  const options = Array.from(f.labelled("Account")!.querySelectorAll("option")).map(option => option.textContent);
  assert.deepEqual(options, ["Auto (Sequential)", "Removed account"]);
  await f.click("Start in background");
  assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: "gone", record: true }]);
  assert.equal(f.launched(), undefined);
  assert.match(f.host.textContent!, /That account was removed; pick another\./);
  await f.choose("Account", "");
  assert.equal(f.labelled("Account") === undefined, true, "no pin and no account: nothing to choose");
  await f.click("Start in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  assert.equal("account" in launch.launches[0]!, false);
  assert.deepEqual(f.resolves().length, 1, "nothing more to resolve");
});

test("a running agent's launch never names a pinned account's command, so a session that ended meanwhile starts without it", async t => {
  const f = await fixture(t, true, { accounts: [claudeOwn], saved: { resume: true, software: "claude" }, extraAgents: human => [
    { ...human, id: "atlas", name: "Atlas", role: "worker", seniority: "mid", focus: "frontend", project: "acme", terminalSession: "hm-acme-atlas" },
    { ...human, id: "bea", name: "Bea", role: "worker", seniority: "mid", focus: "frontend", project: "acme" }] });
  await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: { type: "sessions", items: [{
    name: "hm-acme-atlas", project: "acme", agent: "Atlas", alive: true, attached: 0, createdAt: 1 }] } })); });
  await f.settle();
  await f.choose("Account", f.accounts[0]!.id);
  assert.match(cardText(f.host, "Atlas"), /HIVEMIND_ROLE='worker' claude /, "Atlas keeps its session: no account, so not its command");
  assert.equal(cardAccount(f.host, "Atlas"), undefined, "a running agent keeps its account");
  assert.match(cardText(f.host, "Bea"), /HIVEMIND_ROLE='worker' \/opt\/work /);
  await f.click("Start 2 in background");
  const launch = f.launched();
  assert.ok(launch && "launches" in launch);
  const [atlas, bea] = launch.launches;
  assert.equal(atlas!.session, "hm-acme-atlas");
  assert.ok(atlas!.command.startsWith("HIVEMIND_ROLE='worker' claude "), atlas!.command.slice(0, 60));
  assert.equal("account" in atlas!, false);
  assert.ok(bea!.command.startsWith("HIVEMIND_ROLE='worker' /opt/work "));
  assert.equal(bea!.account?.command, "/opt/work");
});

test("an explicit pin is always resolved: without the catalog, or after the last account of its driver was removed", async t => {
  for (const options of [{ accountsFail: true }, { accounts: [] }]) {
    const f = await fixture(t, true, { ...options, extraAgents: human => workers(human).slice(0, 1), saved: { resume: true, software: "codex",
      tunes: { Atlas: { software: "", model: "", effort: "", conversation: "", account: "acc-removed" } } } });
    await f.click("Start in background");
    assert.deepEqual(f.resolves(), [{ driver: "codex", accountId: "acc-removed", record: true }], "the pin is never skipped");
    assert.match(f.host.textContent!, /That account was removed; pick another\./);
    assert.equal(f.launched(), undefined, "nothing launches without the account it was pinned to");
    if (!options.accountsFail) {
      const select = Array.from(card(f.host, "Atlas").querySelectorAll("label"))
        .find(item => item.firstChild?.textContent?.trim() === "Account")?.querySelector("select");
      assert.deepEqual(Array.from(select?.options ?? []).map(option => option.textContent), ["Same as above", "Removed account"],
        "the card can still clear its pin");
    }
  }
});

test("a conversation whose account cannot be checked launches nothing: no catalog, or its account's folder changed", async t => {
  const conversations = (accounts: { id: string }[]) => ({ atlas: { cli: "codex", software: "codex-personal",
    id: "01a13757-5872-7e90-8bde-22d6bdb43926", cwd: "/Users/me/acme", at: 2, folder: "~/.codex-personal", accounts: [accounts[0]?.id ?? "acc-1"] } });
  const unread = await fixture(t, true, { accounts: [personal], accountsFail: true, extraAgents: human => workers(human).slice(0, 1),
    saved: { resume: true, software: "codex" }, conversations });
  await unread.click("Find last conversations");
  assert.match(card(unread.host, "Atlas").textContent!,
    /Cannot read the accounts \(.*\), so the account that reaches this conversation cannot be checked\./);
  assert.equal(Array.from(unread.host.querySelectorAll("button")).find(item => item.textContent?.includes("in background"))!.disabled, true);

  // Found in Personal's folder; Personal's folder then changes: checked again when Launch resolves the account.
  const f = await fixture(t, true, { accounts: [personal], extraAgents: human => workers(human).slice(0, 1),
    saved: { resume: true, software: "codex" }, conversations });
  await f.click("Find last conversations");
  const [own] = f.accounts;
  f.hive.accounts.update(f.hive.identity.getAgent("human"), own!.id, { expectedRevision: own!.revision, homePath: "~/.different" });
  await f.click("Start in background");
  assert.match(f.host.textContent!, /Atlas: The config folder of Personal changed since this conversation was found: Find last conversations again/);
  assert.equal(f.launched(), undefined);
});
