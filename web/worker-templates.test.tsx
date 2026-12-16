import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { Hive } from "../src/server/hive.ts";
import { createApp } from "../src/server/app.ts";
import { insertRow } from "../src/server/test-fixtures.ts";
import { parseLaunchEnvironment } from "../src/shared/launch-environment.ts";
import { emptyTemplateSpec, environmentText, secretNamesFrom, templateCommandPreview, WorkerTemplatesSheet } from "./WorkerTemplates.tsx";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
after(() => window.happyDOM.close());

test("environment text round-trips through the field's parser, quotes included", () => {
  const environment = { PLAIN: "1", JSON: '{"snapshot":false}', DOUBLE: '"quoted"', SINGLE: "'quoted'", EMPTY: "", SPACES: "  a b  " };
  assert.deepEqual(parseLaunchEnvironment(environmentText(environment)).environment, environment);
  assert.deepEqual(secretNamesFrom(" GITHUB_TOKEN \n\nOTHER_KEY\n"), ["GITHUB_TOKEN", "OTHER_KEY"]);
});

test("the command preview uses the launch builder and reports what it refuses", () => {
  const project = { slug: "acme", worktree: "/work/acme" };
  const ok = templateCommandPreview({ ...emptyTemplateSpec(), software: "codex2", model: "gpt-6-sol", effort: "high",
    environment: { TOOL_DISABLE_CACHE: "1" } }, project);
  assert.ok(ok.ok);
  assert.match(ok.text, /^TOOL_DISABLE_CACHE='1' HIVEMIND_ROLE=/);
  assert.match(ok.text, /codex2/);
  assert.match(ok.text, /gpt-6-sol/);
  // The command on its own; the prompt, its last argument, apart.
  assert.match(ok.prompt ?? "", /You are a Hivemind worker\. Call the hivemind MCP tool join with role=worker/);
  assert.equal(ok.text.includes("You are a Hivemind worker"), false);
  assert.match(ok.text, /model_reasoning_effort=high$/);
  const refused = templateCommandPreview({ ...emptyTemplateSpec(), extraFlags: "--x $(whoami)" }, project);
  assert.equal(refused.ok, false);
});

test("the command preview runs the pinned account's command with Software's flags", () => {
  const project = { slug: "acme", worktree: "/work/acme" };
  // Unmanaged keeps the status-line tap's own flag; a profile's settings file carries the tap instead (below).
  const spec = { ...emptyTemplateSpec(), software: "claude", model: "opus", effort: "high" as const, permissionProfile: "unmanaged" as const };
  const plain = templateCommandPreview(spec, project);
  const pinned = templateCommandPreview(spec, project, { driver: "claude", command: "claude-work" });
  assert.ok(plain.ok && pinned.ok);
  assert.match(plain.text, /^HIVEMIND_ROLE='worker' claude \$\{HIVEMIND_CLAUDE_SETTINGS:\+--settings\} .* --model opus --effort high$/);
  assert.equal(pinned.text, plain.text.replace("HIVEMIND_ROLE='worker' claude ", "HIVEMIND_ROLE='worker' claude-work "));
  // An account on its driver's own command changes nothing.
  assert.deepEqual(templateCommandPreview(spec, project, { driver: "claude", command: "claude" }), plain);
  assert.deepEqual(templateCommandPreview(spec, project, null), plain);
});

async function fixture(t: TestContext, seed?: (hive: Hive, projectId: string) => void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "worker-templates-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const app = createApp(hive);
  const project = hive.projects.listProjects()[0]!;
  seed?.(hive, project.id);
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    return app.request(url, init);
  });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let closed = 0;
  t.after(async () => { await act(async () => root.unmount()); host.remove(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  await act(async () => root.render(<WorkerTemplatesSheet project={project} onClose={() => { closed++; }} />));
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  await settle();
  // Inside an open confirmation, only its buttons: the row behind it has a "Delete" button too.
  const button = (label: string) => Array.from((document.querySelector('[role="alertdialog"]') ?? document).querySelectorAll("button"))
    .find(b => b.textContent?.trim() === label || b.getAttribute("aria-label") === label);
  const click = async (label: string) => { const b = button(label); assert.ok(b, label); await act(async () => b.click()); await settle(); };
  const field = (label: string) => {
    const found = Array.from(host.querySelectorAll("label")).find(l => l.firstChild?.textContent?.trim() === label);
    const control = found?.querySelector("input, textarea");
    assert.ok(control, label);
    return control as unknown as HTMLInputElement;
  };
  const type = async (label: string, value: string) => {
    const control = field(label);
    const proto = control.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(control, value);
      control.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    });
  };
  const submit = async () => {
    const form = host.querySelector("form")!;
    await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
    await settle();
  };
  return { hive, project, host, click, type, field, submit, button, closed: () => closed };
}

test("Human creates, edits, duplicates and deletes a template from the sheet", async t => {
  const f = await fixture(t);
  assert.match(f.host.textContent!, /No templates yet/);
  await f.click("New template");
  await f.type("Name", "Codex senior");
  await f.type("Slug", "codex-senior");
  await f.type("When to use it", "Backend work that needs care.");
  await f.type("Software", "codex2");
  await f.type("Environment variables", "TOOL_DISABLE_CACHE=1");
  await f.type("Secret names", "GITHUB_TOKEN");
  const command = f.host.querySelector('[aria-label="Command preview"] pre')!;
  assert.match(command.textContent!, /^TOOL_DISABLE_CACHE='1' .*codex2 .* '<prompt>'$/);
  assert.equal(command.getAttribute("tabindex"), "0", "a long command scrolls from the keyboard");
  const prompt = f.host.querySelector(".template-prompt")!;
  assert.equal(prompt.hasAttribute("open"), false, "the prompt starts folded");
  assert.match(prompt.querySelector("pre")!.textContent!, /^Hivemind mail from Human/);
  await f.submit();

  const [saved] = f.hive.workerTemplates.list(f.project.id);
  assert.ok(saved);
  assert.equal(saved.slug, "codex-senior");
  assert.deepEqual(saved.spec.environment, { TOOL_DISABLE_CACHE: "1" });
  assert.deepEqual(saved.spec.secretNames, ["GITHUB_TOKEN"]);
  assert.match(f.host.textContent!, /Codex senior/);
  assert.match(f.host.textContent!, /Secrets: GITHUB_TOKEN/);

  await f.click("Edit Codex senior");
  assert.match(f.host.textContent!, /Secret values are entered in Hivemind\.app on the Mac, and kept/,
    "a browser has no bridge to Hivemind Server's Keychain");
  await f.type("At most at once", "4");
  await f.submit();
  assert.equal(f.hive.workerTemplates.get(saved.id).spec.maxConcurrent, 4);
  assert.equal(f.hive.workerTemplates.get(saved.id).revision, 2);

  await f.click("Duplicate Codex senior");
  assert.equal(f.field("Slug").value, "codex-senior-copy");
  await f.submit();
  assert.equal(f.hive.workerTemplates.list(f.project.id).length, 2);

  await f.click("Delete Codex senior (copy)");
  await f.click("Cancel");
  assert.equal(f.hive.workerTemplates.list(f.project.id).length, 2);
  await f.click("Delete Codex senior (copy)");
  await f.click("Delete");
  assert.deepEqual(f.hive.workerTemplates.list(f.project.id).map(item => item.slug), ["codex-senior"]);
});

test("a template left with OpenCode says why it is off, and saves again with another Software", async t => {
  // As the upgrade leaves a template that ran OpenCode: every setting kept, turned off.
  const f = await fixture(t, (hive, projectId) => insertRow(hive, "worker_templates", { id: "t-opencode", project_id: projectId,
    slug: "opencode-senior", revision: 2, created_at: 1, updated_at: 1, spec: JSON.stringify({ ...emptyTemplateSpec(),
      label: "OpenCode senior", description: "Backend work.", software: "opencode", enabled: false }) }));
  assert.equal(f.host.querySelector(".template-card-title .tone-chip")!.textContent, "Disabled");
  assert.match(f.host.querySelector(".template-card-meta")!.textContent!, /^opencode · /);
  assert.match(f.host.textContent!, /OpenCode is no longer supported: choose another Software\. Brains cannot use this template until it is edited\./);

  await f.click("Edit OpenCode senior");
  assert.match(f.host.querySelector(".launch-preview .err")!.textContent!, /OpenCode is no longer supported/);
  assert.equal(f.button("Save template")!.disabled, true);
  await f.type("Software", "codex");
  const enabled = f.host.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement;
  await act(async () => enabled.click());
  assert.equal(f.button("Save template")!.disabled, false);
  await f.submit();
  const saved = f.hive.workerTemplates.get("t-opencode");
  assert.deepEqual({ software: saved.spec.software, enabled: saved.spec.enabled, revision: saved.revision },
    { software: "codex", enabled: true, revision: 3 });
  assert.doesNotMatch(f.host.textContent!, /no longer supported/);
});

test("the server's reason is shown and nothing is saved", async t => {
  const f = await fixture(t);
  await f.click("New template");
  await f.type("Name", "Bad");
  await f.type("Slug", "bad");
  await f.type("When to use it", "Never.");
  await f.type("Secret names", "HIVEMIND_TOKEN");
  await f.submit();
  assert.match(f.host.querySelector('[role="alert"]')!.textContent!, /secretNames: HIVEMIND_TOKEN/);
  assert.deepEqual(f.hive.workerTemplates.list(f.project.id), []);
});

test("the Account select follows Software: a pin saves, clears, and moves off when the driver changes", async t => {
  const f = await fixture(t);
  const human = f.hive.identity.getAgent("human");
  const codex = f.hive.accounts.create(human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  f.hive.accounts.create(human, { driver: "codex", label: "Codex personal", homePath: "", shadowPath: "~/.codex-personal" });
  f.hive.accounts.create(human, { driver: "claude", label: "Claude work", homePath: "~/.claude-work", shadowPath: "" });
  const accountSelect = () => Array.from(f.host.querySelectorAll("label"))
    .find(label => label.firstChild?.textContent?.trim() === "Account")?.querySelector("select") ?? null;
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(check());
  };
  const choose = async (value: string) => {
    const select = accountSelect();
    assert.ok(select, "the Account select");
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    });
  };

  await f.click("New template");
  await until(() => accountSelect() !== null);
  assert.deepEqual(Array.from(accountSelect()!.options).map(option => option.textContent),
    ["Follow the Sequential policy", "Codex work", "Codex personal"]);
  await choose(codex.id);
  await f.type("Name", "Codex pinned");
  await f.type("Slug", "codex-pinned");
  await f.type("When to use it", "Pinned to the work login.");
  await f.submit();
  const [saved] = f.hive.workerTemplates.list(f.project.id);
  assert.equal(saved!.spec.accountId, codex.id);

  await f.click("Edit Codex pinned");
  await until(() => accountSelect() !== null);
  assert.equal(accountSelect()!.value, codex.id, "the saved pin is shown");
  await choose("");
  await f.submit();
  assert.equal(f.hive.workerTemplates.get(saved!.id).spec.accountId, null, "clearing the pin follows the policy");

  await f.click("Edit Codex pinned");
  await until(() => accountSelect() !== null);
  await choose(codex.id);
  await f.type("Software", "claude");
  assert.equal(accountSelect()!.value, "", "the pin moves off when the driver changes");
  assert.deepEqual(Array.from(accountSelect()!.options).map(option => option.textContent), ["Follow the Sequential policy", "Claude work"]);
  await f.type("Software", "codex2");
  assert.equal(accountSelect(), null, "an alias of a driver has no account select");
});

test("the Account select names the driver's policy and stays hidden for a driver without accounts", async t => {
  const f = await fixture(t);
  const human = f.hive.identity.getAgent("human");
  f.hive.accounts.create(human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  f.hive.accounts.setPolicy(human, "codex", "balanced");
  const accountSelect = () => Array.from(f.host.querySelectorAll("label"))
    .find(label => label.firstChild?.textContent?.trim() === "Account")?.querySelector("select") ?? null;
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(check());
  };

  await f.click("New template");
  await until(() => accountSelect() !== null);
  assert.deepEqual(Array.from(accountSelect()!.options).map(option => option.textContent), ["Follow the Balanced policy", "Codex work"]);
  await f.type("Software", "claude");
  assert.equal(accountSelect(), null, "Claude has no accounts");
  await f.type("Software", "codex");
  assert.ok(accountSelect(), "the select comes back with Codex");
});

test("an alias of a driver with accounts shows a hint that never blocks Save", async t => {
  const f = await fixture(t);
  const human = f.hive.identity.getAgent("human");
  f.hive.accounts.create(human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  const hint = "codex2 launches without a Codex account: accounts apply only when Software is exactly codex. " +
    "To run codex2 under an account, set Software to codex and put codex2 in an account's Command (Settings → Accounts).";
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(check());
  };

  await f.click("New template");
  await f.type("Name", "Codex alias");
  await f.type("Slug", "codex-alias");
  await f.type("When to use it", "Alias check.");
  await f.type("Software", "codex2");
  await until(() => f.host.textContent!.includes(hint));
  assert.equal(f.button("Save template")!.disabled, false, "the hint does not disable Save");
  await f.submit();
  const [saved] = f.hive.workerTemplates.list(f.project.id);
  assert.equal(saved?.spec.software, "codex2", "the template saves with the alias");

  await f.click("Edit Codex alias");
  await until(() => f.host.textContent!.includes(hint));
  await f.type("Software", "codex");
  assert.equal(f.host.textContent!.includes("launches without a Codex account"), false, "the exact command has no hint");
});

test("an alias hint names its own driver, and an alias of a driver without accounts shows none", async t => {
  const f = await fixture(t);
  const human = f.hive.identity.getAgent("human");
  f.hive.accounts.create(human, { driver: "claude", label: "Claude work", homePath: "~/.claude-work", shadowPath: "" });
  const accountSelect = () => Array.from(f.host.querySelectorAll("label"))
    .find(label => label.firstChild?.textContent?.trim() === "Account")?.querySelector("select") ?? null;
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(check());
  };

  await f.click("New template");
  await f.type("Software", "claude");
  await until(() => accountSelect() !== null);
  await f.type("Software", "codex2");
  assert.equal(f.host.textContent!.includes("launches without"), false, "Codex has no accounts");
  await f.type("Software", "claude-work");
  assert.match(f.host.textContent!, /claude-work launches without a Claude account: accounts apply only when Software is exactly claude\. To run claude-work under an account, set Software to claude and put claude-work in an account's Command \(Settings → Accounts\)\./);
});

test("a template pinned to an account that names its command previews that command; without a pin it says which accounts would run theirs", async t => {
  const f = await fixture(t);
  const human = f.hive.identity.getAgent("human");
  const wrapped = f.hive.accounts.create(human, { driver: "claude", label: "Claude work", homePath: "~/.claude-work", shadowPath: "", command: "claude-work" });
  f.hive.accounts.create(human, { driver: "claude", label: "Claude plain", homePath: "", shadowPath: "" });
  const accountSelect = () => Array.from(f.host.querySelectorAll("label"))
    .find(label => label.firstChild?.textContent?.trim() === "Account")?.querySelector("select") ?? null;
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(check());
  };
  const preview = () => f.host.querySelector('[aria-label="Command preview"] pre')!.textContent!;
  const note = "The account chosen at launch decides the command: Claude work runs claude-work.";

  await f.click("New template");
  await f.type("Software", "claude");
  await until(() => accountSelect() !== null);
  assert.deepEqual(Array.from(accountSelect()!.options).map(option => option.textContent),
    ["Follow the Sequential policy", "Claude work (claude-work)", "Claude plain"]);
  assert.match(preview(), /HIVEMIND_ROLE='worker' claude --settings "\$hivemind_claude_settings"/);
  assert.ok(f.host.textContent!.includes(note), "the policy picks at launch");

  await act(async () => {
    accountSelect()!.value = wrapped.id;
    accountSelect()!.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  assert.match(preview(), /HIVEMIND_ROLE='worker' claude-work --settings "\$hivemind_claude_settings"/,
    "Software stays claude: its profile's settings file, which carries the tap, is still there");
  assert.equal(f.host.textContent!.includes(note), false, "a pin leaves nothing to choose");
  await f.type("Name", "Claude pinned");
  await f.type("Slug", "claude-pinned");
  await f.type("When to use it", "Pinned to the work wrapper.");
  await f.submit();
  const [saved] = f.hive.workerTemplates.list(f.project.id);
  assert.deepEqual([saved!.spec.software, saved!.spec.accountId], ["claude", wrapped.id], "the template keeps Software claude; the account names the command");
});

test("the Host select shows only with hosts, saves the host, and This Mac leaves a new template without the field", async t => {
  const f = await fixture(t);
  const hostSelect = () => Array.from(f.host.querySelectorAll("label"))
    .find(label => label.firstChild?.textContent?.trim() === "Host")?.querySelector("select") ?? null;
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  const fill = async (name: string) => {
    await f.type("Name", name);
    await f.type("Slug", name.toLowerCase().replace(/ /g, "-"));
    await f.type("When to use it", "Work on a host.");
  };

  await f.click("New template");
  await settle();
  assert.equal(hostSelect(), null, "no host, no field");
  await fill("Local worker");
  await f.submit();
  assert.equal("hostId" in f.hive.workerTemplates.list(f.project.id)[0]!.spec, false, "saved as before hosts");

  const buildMac = { id: "20000000-0000-4000-8000-000000000001", label: "Build Mac", online: true };
  f.hive.hosts.replace({ hosts: [buildMac] });
  await f.click("New template");
  await settle();
  const select = hostSelect();
  assert.ok(select, "the Host select");
  assert.deepEqual(Array.from(select.options).map(option => option.textContent), ["This Mac", "Build Mac"]);
  await act(async () => {
    select.value = buildMac.id;
    select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  await fill("Remote worker");
  await f.submit();
  const remote = f.hive.workerTemplates.list(f.project.id).find(template => template.slug === "remote-worker");
  assert.equal(remote?.spec.hostId, buildMac.id);
});

test("each template shows its statistics in the list and, per revision, in the editor, for the chosen window", async t => {
  const worktree = mkdtempSync(path.join(os.tmpdir(), "worker-templates-stats-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  let templateId = "", brainId = "", startedTaskId = "";
  const f = await fixture(t, (hive, projectId) => {
    const human = hive.identity.getAgent("human");
    const project = hive.projects.updateProject(human, hive.projects.getProject(projectId).slug, { worktree });
    const brain = hive.identity.join({ role: "brain", project: project.slug }).agent;
    const template = hive.workerTemplates.create(human, projectId, { slug: "codex", spec: { ...emptyTemplateSpec(),
      label: "Codex", description: "Tasks.", model: "gpt-6-sol", effort: "high" } });
    templateId = template.id;
    // One task: reworked once, then accepted; one block with its reason.
    const { task } = hive.workerOrchestration.request(brain, { requestId: crypto.randomUUID(), template: "codex",
      contract: { objective: "Stats", scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] } });
    const launch = hive.launcherQueue.next("http://127.0.0.1:7520");
    assert.ok(launch && launch.kind === "launch");
    hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
    const worker = hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(launch.command)![0] }).agent;
    const event = (actor: typeof brain, action: unknown) => hive.tasks.event(actor, task.id,
      { requestId: crypto.randomUUID(), expectedRevision: hive.tasks.get(human, task.id).revision, action });
    const result = { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] };
    event(worker, { type: "accept" });
    event(worker, { type: "block", needed: "Allow writes to the cache", reason: "permission" });
    event(worker, { type: "result", result });
    event(brain, { type: "review", decision: "changes_requested", summary: "Fix it", evidenceSeqs: [] });
    event(worker, { type: "result", result });
    event(brain, { type: "review", decision: "accepted", summary: "Good", evidenceSeqs: [] });
    // A second task, started and not reviewed yet: no change request, so rework is half the tasks.
    brainId = brain.id;
    startedTaskId = hive.workerOrchestration.request(brain, { requestId: crypto.randomUUID(), template: "codex",
      contract: { objective: "Started", scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] } }).task.id;
    // The accepted task's worker was archived: Server.app closes its session first.
    let second = hive.launcherQueue.next("http://127.0.0.1:7520");
    while (second?.kind === "kill") {
      hive.launcherQueue.result(second.id, { status: "killed" });
      second = hive.launcherQueue.next("http://127.0.0.1:7520");
    }
    assert.ok(second && second.kind === "launch");
    hive.launcherQueue.result(second.id, { status: "launched", session: second.session });
    const started = hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(second.command)![0] }).agent;
    hive.tasks.event(started, startedTaskId, { requestId: crypto.randomUUID(), expectedRevision: hive.tasks.get(human, startedTaskId).revision,
      action: { type: "accept" } });
  });
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(check());
  };
  const windowSelect = () => Array.from(f.host.querySelectorAll("label"))
    .find(label => label.firstChild?.textContent?.trim() === "Statistics")?.querySelector("select") ?? null;
  const chooseWindow = async (value: string) => {
    const select = windowSelect();
    assert.ok(select, "the window select");
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    });
  };

  await until(() => Boolean(f.host.querySelector(".template-stats-line")));
  assert.equal(windowSelect()!.value, "30d", "the last 30 days by default");
  assert.match(f.host.querySelector(".template-stats-line")!.textContent!,
    /^2 tasks · 1 accepted · rework 50% · median \d+ s to acceptance · 0\.5 blocks per task\.$/);

  await f.click("Edit Codex");
  const section = () => f.host.querySelector('section[aria-label="Statistics"]');
  await until(() => Boolean(section()?.querySelector("table")));
  const rows = () => Array.from(section()!.querySelectorAll("tbody tr")).map(row =>
    Array.from(row.children).map(cell => cell.textContent));
  assert.deepEqual(rows().map(row => row.slice(0, 5)), [
    ["All revisions", "2", "1", "50%", "2"],
    ["Revision 1 (current) · codex · gpt-6-sol · high", "2", "1", "50%", "2"],
  ]);
  assert.match(section()!.textContent!, /Rework is the share of tasks with at least one change request/);
  assert.match(section()!.textContent!, /Blocks: Permissions 1\./);
  assert.match(section()!.textContent!, /Account usage: Not available: Hivemind keeps only the latest usage reading/);

  // Saving a change makes a new revision; the task stays with the revision it ran.
  await f.type("Name", "Codex light");
  await f.submit();
  assert.equal(f.hive.workerTemplates.get(templateId).revision, 2);
  await f.click("Edit Codex light");
  await until(() => Boolean(section()?.querySelector("table")));
  assert.equal(rows()[1]![0], "Revision 1 · codex · gpt-6-sol · high");

  // Human cancels the second task and its brain gives it to a worker of revision 2: it ran on two revisions.
  const brain = f.hive.identity.getAgent(brainId);
  f.hive.tasks.control(f.hive.identity.getAgent("human"), startedTaskId, { requestId: crypto.randomUUID(),
    expectedRevision: f.hive.tasks.get(brain, startedTaskId).revision, action: { type: "cancel", reason: "Retry on the new settings" } });
  f.hive.workerOrchestration.request(brain, { requestId: crypto.randomUUID(), template: "codex", taskId: startedTaskId,
    expectedRevision: f.hive.tasks.get(brain, startedTaskId).revision,
    contract: { objective: "Started", scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] } });
  await chooseWindow("7d");
  await until(() => windowSelect()!.value === "7d" && rows().length === 3);
  assert.deepEqual(rows().map(row => row.slice(0, 3)), [
    ["All revisions", "2", "1"],
    ["Revision 1 · codex · gpt-6-sol · high", "1", "1"],
    ["Several revisions", "1", "0"],
  ]);
  assert.match(section()!.textContent!, /Several revisions: tasks whose workers ran more than one revision/);
  await f.click("Cancel");
  await chooseWindow("all");
  await until(() => (f.host.querySelector(".template-stats-line")?.textContent ?? "").startsWith("2 tasks · 1 accepted"));
});

test("the Permissions select starts new templates at Development, describes each profile for the CLI, and saves the choice", async t => {
  // A template saved before profiles has none in its spec: the upgrade gives it Unmanaged, which the editor keeps.
  const f = await fixture(t, (hive, projectId) => insertRow(hive, "worker_templates", { id: "t-before", project_id: projectId,
    slug: "before", revision: 1, created_at: 1, updated_at: 1, spec: JSON.stringify({ ...emptyTemplateSpec(), permissionProfile: undefined,
      label: "Before profiles", description: "Saved earlier.", software: "codex", extraFlags: "--dangerously-bypass-approvals-and-sandbox" }) }));
  const select = () => Array.from(f.host.querySelectorAll("label"))
    .find(label => label.firstChild?.textContent?.trim() === "Permissions")!.querySelector("select")!;
  const help = () => f.host.querySelector("#template-permission-help")!.textContent!;
  const preview = () => f.host.querySelector('[aria-label="Command preview"] .launch-pre')!.textContent!;
  const choose = async (value: string) => {
    const control = select();
    await act(async () => {
      control.value = value;
      control.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    });
  };
  assert.match(f.host.textContent!, /Before profiles.*Unmanaged permissions/);

  await f.click("New template");
  assert.deepEqual(Array.from(select().options).map(option => [option.value, option.textContent]),
    [["read-only", "Read-only"], ["development", "Development"], ["full", "Full"], ["unmanaged", "Unmanaged"]]);
  assert.equal(select().value, "development", "a new template starts at Development");
  assert.equal(select().getAttribute("aria-describedby"), "template-permission-help");
  assert.match(help(), /^Changes files and runs commands without asking/);
  assert.match(help(), /Codex runs in its workspace-write sandbox, with the network and the project's \.git folder writable, and never asks\.$/);
  assert.match(preview(), /codex -s workspace-write .* -a never /);
  await choose("read-only");
  assert.match(help(), /^Reads and searches the workspace.* Codex runs in its read-only sandbox and never asks\.$/);
  assert.match(preview(), /codex -s read-only -a never /);
  assert.equal(f.host.querySelector('[aria-label="Claude\'s permission rules"]'), null, "only Claude gets a settings file");

  // Claude: the rules the settings file will hold.
  await f.type("Software", "claude");
  assert.match(help(), /Claude gets a settings file on top of your own settings: the read tools and Hivemind's, no Bash and no file edits, in the dontAsk mode\.$/);
  const rules = f.host.querySelector('[aria-label="Claude\'s permission rules"] .launch-pre')!.textContent!;
  assert.match(rules, /"defaultMode": "dontAsk"/);
  assert.match(rules, /"Edit",/);
  assert.match(rules, /"deny": \[\s*"Bash",/, "Read-only has no shell");
  assert.match(preview(), /hivemind_claude_settings="\$\(hivemind claude-settings read-only\)" && HIVEMIND_ROLE='worker' claude --settings/);

  // A flag that sets permissions itself goes only with Unmanaged.
  await f.type("CLI flags", "--dangerously-skip-permissions");
  assert.match(f.host.querySelector('[aria-label="Command preview"] .err')!.textContent!, /CLI flags set permissions themselves \(--dangerously-skip-permissions\)/);
  assert.equal(f.button("Save template")!.disabled, true);
  await f.type("CLI flags", "");
  await f.type("Name", "Claude reviewer");
  await f.type("Slug", "claude-reviewer");
  await f.type("When to use it", "Reviews without changing files.");
  await f.submit();
  assert.equal(f.hive.workerTemplates.list(f.project.id).find(item => item.slug === "claude-reviewer")!.spec.permissionProfile, "read-only");
  assert.match(f.host.textContent!, /Claude reviewer.*Read-only permissions/);

  await f.click("Edit Before profiles");
  assert.equal(select().value, "unmanaged");
  assert.match(help(), /^Hivemind passes nothing: .* Nothing is passed to the CLI\.$/);
  assert.match(preview(), /codex --dangerously-bypass-approvals-and-sandbox '/);
  await f.type("Focus", "backend");
  await f.submit();
  assert.deepEqual([f.hive.workerTemplates.get("t-before").spec.permissionProfile, f.hive.workerTemplates.get("t-before").spec.focus],
    ["unmanaged", "backend"], "an edit keeps the template's flags working");
});

test("a profile its CLI does not get is shown as not applied, in the editor and in the list", async t => {
  const f = await fixture(t);
  const select = () => Array.from(f.host.querySelectorAll("label"))
    .find(label => label.firstChild?.textContent?.trim() === "Permissions")!.querySelector("select")!;
  const help = () => f.host.querySelector("#template-permission-help")!.textContent!;
  await f.click("New template");
  await f.type("Software", "agent");
  await act(async () => {
    const control = select();
    control.value = "read-only";
    control.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  // No promise that files cannot change: only what the CLI gets, which is nothing.
  assert.equal(help(), "Not applied: Cursor's CLI has no read-only sandbox, so nothing is passed and the worker can change files.");
  await f.type("Name", "Cursor reader");
  await f.type("Slug", "cursor-reader");
  await f.type("When to use it", "Reads code.");
  await f.submit();
  assert.match(f.host.textContent!, /Cursor reader.*Read-only permissions \(not applied to agent\)/);

  // Development on Claude says what its rules do not guard.
  await f.click("New template");
  await f.type("Software", "claude");
  assert.match(help(), /Bash is not sandboxed: a command reaches every file you can\.$/);
});
