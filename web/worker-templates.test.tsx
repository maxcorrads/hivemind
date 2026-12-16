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
import type { NativeMessage } from "./native-bridge.ts";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, CustomEvent: window.CustomEvent,
  IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { TERMINAL_EVENT } = await import("./native-bridge.ts");
const { resetTerminalHub } = await import("./use-terminal.ts");
const { advancedFieldOf, advancedProblems, emptyTemplateSpec, environmentText, secretNamesFrom, slugFromName, templateCommandPreview,
  WorkerTemplatesSheet } = await import("./WorkerTemplates.tsx");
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
  // Codex's turn-end notify (#463) is the last flag; no prompt follows it.
  assert.match(ok.text, /model_reasoning_effort=high -c 'notify=\[.*\]'$/);
  const refused = templateCommandPreview({ ...emptyTemplateSpec(), extraFlags: "--x $(whoami)" }, project);
  assert.equal(refused.ok, false);
});

test("the command preview runs the pinned account's command with Software's flags", () => {
  const project = { slug: "acme", worktree: "/work/acme" };
  // Unmanaged still gets Hivemind's settings file (its Stop hook and the tap's settings, #463), with no permissions.
  const spec = { ...emptyTemplateSpec(), software: "claude", model: "opus", effort: "high" as const, permissionProfile: "unmanaged" as const };
  const plain = templateCommandPreview(spec, project);
  const pinned = templateCommandPreview(spec, project, { driver: "claude", command: "claude-work" });
  assert.ok(plain.ok && pinned.ok);
  assert.match(plain.text, /^hivemind_claude_settings="\$\(hivemind claude-settings\)" && HIVEMIND_ROLE='worker' claude --settings "\$hivemind_claude_settings" --model opus --effort high$/);
  assert.equal(pinned.text, plain.text.replace("HIVEMIND_ROLE='worker' claude ", "HIVEMIND_ROLE='worker' claude-work "));
  // An account on its driver's own command changes nothing.
  assert.deepEqual(templateCommandPreview(spec, project, { driver: "claude", command: "claude" }), plain);
  assert.deepEqual(templateCommandPreview(spec, project, null), plain);
});

type FixtureOptions = {
  /** In Hivemind.app: the page posts to the app, which the test answers through `event`. */
  native?: boolean;
  /** Answers a request in place of the server (a held statistics request, say); undefined lets the server answer. */
  intercept?: (url: string) => Promise<Response> | undefined;
};

async function fixture(t: TestContext, seed?: (hive: Hive, projectId: string) => void, options: FixtureOptions = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "worker-templates-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const app = createApp(hive);
  const project = hive.projects.listProjects()[0]!;
  seed?.(hive, project.id);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    requests.push(`${init?.method ?? "GET"} ${url}`);
    return options.intercept?.(url) ?? app.request(url, init);
  });
  const posted: NativeMessage[] = [];
  const win = window as unknown as { webkit?: unknown };
  if (options.native) {
    win.webkit = { messageHandlers: { hivemind: { postMessage: (message: NativeMessage) => { posted.push(structuredClone(message)); } } } };
  }
  resetTerminalHub();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let closed = 0;
  t.after(async () => {
    await act(async () => root.unmount()); host.remove(); resetTerminalHub(); delete win.webkit;
    hive.db.close(); rmSync(dir, { recursive: true, force: true });
  });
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
  /** The list's figures for a template, as "value label" pairs; the empty window's sentence when it had no tasks. */
  const figures = (label: string) => {
    const card = host.querySelector(`section[aria-label="${label}"] .template-stats-line`);
    return card?.tagName === "DL" ? Array.from(card.querySelectorAll("div")).map(item =>
      `${item.querySelector("dd")!.textContent} ${item.querySelector("dt")!.textContent}`) : card?.textContent ?? null;
  };
  const heading = () => host.querySelector(".sheet-head h2")!.textContent;
  const advanced = () => host.querySelector("details.template-advanced") as unknown as HTMLDetailsElement | null;
  /** The app's answer, as Hivemind.app dispatches it. */
  const event = async (detail: Record<string, unknown>) => {
    await act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail })); });
    await settle();
  };
  const of = <T extends NativeMessage["type"]>(type: T) => posted.filter((message): message is Extract<NativeMessage, { type: T }> => message.type === type);
  const confirm = () => document.querySelector('[role="alertdialog"]')?.textContent ?? "";
  const alerts = () => Array.from(host.querySelectorAll('[role="alert"]')).map(item => item.textContent);
  return { hive, project, host, click, type, field, submit, button, requests, figures, heading, advanced, event, of, confirm, alerts, settle,
    closed: () => closed };
}

test("Human creates, edits, duplicates and deletes a template from the sheet", async t => {
  const f = await fixture(t);
  assert.match(f.host.textContent!, /No templates yet/);
  await f.click("New template");
  assert.equal(f.heading(), "New template");
  assert.equal(f.advanced()?.open, false, "a new template's Advanced holds only defaults, so it starts closed");
  await f.type("Name", "Codex senior");
  assert.equal(f.field("Slug").value, "codex-senior", "the slug follows the name");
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
  assert.equal(f.heading(), "Edit Codex senior");
  assert.equal(f.advanced()?.open, true, "variables and secrets are in Advanced, which opens for them");
  assert.match(f.host.textContent!, /Secret values are entered in Hivemind\.app on the Mac, and kept/,
    "a browser has no bridge to Hivemind Server's Keychain");
  // Turning it off says what saving it then cancels; turning it on again takes that back.
  const enabled = f.host.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement;
  await act(async () => enabled.click());
  assert.match(f.host.textContent!, /Saving cancels its launches still waiting to start, and a task waiting for a new worker of it is cancelled\s+too\./);
  await act(async () => enabled.click());
  assert.doesNotMatch(f.host.textContent!, /Saving cancels its launches/);
  await f.type("At most at once", "4");
  await f.submit();
  assert.equal(f.hive.workerTemplates.get(saved.id).spec.maxConcurrent, 4);
  assert.equal(f.hive.workerTemplates.get(saved.id).revision, 2);

  await f.click("Duplicate Codex senior");
  assert.equal(f.field("Slug").value, "codex-senior-copy");
  await f.submit();
  assert.equal(f.hive.workerTemplates.list(f.project.id).length, 2);

  await f.click("Delete Codex senior (copy)");
  const confirm = f.confirm;
  assert.match(confirm(), /It has no statistics yet\./, "what goes with it, once counted");
  assert.match(confirm(), /Any values saved for its secrets \(GITHUB_TOKEN\) stay in Hivemind Server's Keychain: delete it in Hivemind\.app to remove them too\./,
    "a browser cannot ask Hivemind Server for its secret values, so it says they stay");
  assert.match(confirm(), /Disable instead keeps it, with its statistics and secret values: brains stop using it until you turn it\s+on again\. Its launches still\s+waiting to start are cancelled, and a task waiting for a new worker of it is cancelled too\./,
    "what Disable instead cancels");
  await f.click("Cancel");
  assert.equal(f.hive.workerTemplates.list(f.project.id).length, 2);
  // Disable instead keeps it, its statistics and its secrets; brains stop using it.
  await f.click("Delete Codex senior (copy)");
  await f.click("Disable instead");
  const copy = f.hive.workerTemplates.list(f.project.id).find(item => item.slug === "codex-senior-copy")!;
  assert.equal(copy.spec.enabled, false);
  assert.equal(document.querySelector('[role="alertdialog"]'), null);
  await f.click("Delete Codex senior (copy)");
  assert.equal(f.button("Disable instead"), undefined, "a disabled template has nothing to disable");
  await f.click("Delete");
  assert.deepEqual(f.hive.workerTemplates.list(f.project.id).map(item => item.slug), ["codex-senior"]);
});

test("a new template's slug is made from its name, numbered past the others, until Human edits it", async t => {
  assert.equal(slugFromName("Docs writer (EU)"), "docs-writer-eu");
  assert.equal(slugFromName("Équipe café"), "equipe-cafe");
  assert.equal(slugFromName("  --  "), "");
  assert.equal(slugFromName("Codex senior", ["codex-senior", "codex-senior-2"]), "codex-senior-3");
  assert.equal(slugFromName("a".repeat(40), ["a".repeat(32)]), `${"a".repeat(30)}-2`, "within 32 characters");
  const f = await fixture(t, (hive, projectId) => hive.workerTemplates.create(hive.identity.getAgent("human"), projectId, { slug: "reviewer",
    spec: { ...emptyTemplateSpec(), label: "Reviewer", description: "Reviews." } }));
  await f.click("New template");
  await f.type("Name", "Reviewer");
  assert.equal(f.field("Slug").value, "reviewer-2", "another template is already reviewer");
  await f.type("Name", "!!!");
  assert.equal(f.advanced()?.open, true, "a name with nothing to make a slug from opens Advanced");
  assert.match(f.host.textContent!, /Enter a slug: the name has no letter or digit to make one from\./);
  await f.type("Slug", "Reviewer");
  assert.match(f.host.textContent!, /Another template of this project is already reviewer\./);
  await f.type("Slug", "bang");
  await f.type("Name", "Bang bang");
  assert.equal(f.field("Slug").value, "bang", "an edited slug no longer follows the name");
  await f.type("When to use it", "Loud work.");
  await f.submit();
  assert.ok(f.hive.workerTemplates.list(f.project.id).some(item => item.slug === "bang"));
  // A saved template keeps its slug when it is renamed: brains name it.
  await f.click("Edit Reviewer");
  await f.type("Name", "Careful reviewer");
  assert.equal(f.field("Slug").value, "reviewer");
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
  assert.equal(f.advanced()?.open, true, "the error opens Advanced, where the command preview says it");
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

test("secret names Advanced cannot save open it, say why under the field, and keep Save off while it is folded", async t => {
  const f = await fixture(t);
  await f.click("New template");
  await f.type("Name", "Bad");
  await f.type("When to use it", "Never.");
  assert.equal(f.advanced()?.open, false);
  await f.type("Secret names", "HIVEMIND_TOKEN\nGITHUB_TOKEN\ngithub_token");
  assert.equal(f.advanced()?.open, true, "the error opens Advanced");
  const problems = () => f.host.querySelector("#template-secrets-problems")?.textContent ?? "";
  assert.match(problems(), /HIVEMIND_TOKEN: Hivemind sets HIVEMIND_\* variables itself\./);
  assert.match(problems(), /A secret is named twice\./);
  assert.equal(f.field("Secret names").getAttribute("aria-describedby"), "template-secrets-problems");
  assert.equal(f.button("Save template")!.disabled, true);
  // Folded again, Advanced still says it needs a fix, and Save stays off.
  await act(async () => {
    f.advanced()!.open = false;
    f.advanced()!.dispatchEvent(new window.Event("toggle") as unknown as Event);
  });
  assert.equal(f.advanced()?.open, false);
  assert.match(f.advanced()!.querySelector("summary")!.textContent!, /Needs a fix/);
  assert.equal(f.button("Save template")!.disabled, true);
  await f.type("Secret names", "GITHUB_TOKEN");
  await f.type("Environment variables", "GITHUB_TOKEN=1");
  assert.match(problems(), /GITHUB_TOKEN is both a secret and an environment variable\./);
  await f.type("Environment variables", "");
  assert.equal(problems(), "");
  assert.equal(f.button("Save template")!.disabled, false);
  assert.deepEqual(f.hive.workerTemplates.list(f.project.id), [], "nothing was sent");
  assert.deepEqual(advancedProblems({ ...emptyTemplateSpec(), secretNames: ["OLD_KEY"] }, true, null), []);
});

test("a save the server refuses for a field in Advanced shows its reason, opens Advanced and focuses the field", async t => {
  const f = await fixture(t);
  await f.click("New template");
  await f.type("Name", "Reviewer");
  await f.type("When to use it", "Reviews.");
  assert.equal(f.advanced()?.open, false);
  // Another window takes the slug the name made, after this editor read the others.
  f.hive.workerTemplates.create(f.hive.identity.getAgent("human"), f.project.id, { slug: "reviewer",
    spec: { ...emptyTemplateSpec(), label: "Other", description: "Elsewhere." } });
  await f.submit();
  assert.ok(f.alerts().some(text => /A worker template named reviewer already exists/.test(text ?? "")), "the server's reason");
  assert.equal(f.advanced()?.open, true);
  assert.equal(document.activeElement, f.field("Slug"), "at the field it names");
  assert.equal(f.hive.workerTemplates.list(f.project.id).length, 1, "nothing else was saved");
  assert.equal(advancedFieldOf("Invalid worker template: secretNames: a secret is named twice"), "template-secrets");
  assert.equal(advancedFieldOf("Invalid worker template: label: Too small"), null, "a field outside Advanced");
});

test("a failed delete or disable keeps its reason over the list it reloads", async t => {
  let templateId = "";
  const f = await fixture(t, (hive, projectId) => {
    const human = hive.identity.getAgent("human");
    const busy = hive.workerTemplates.create(human, projectId, { slug: "busy", spec: { ...emptyTemplateSpec(), label: "Busy", description: "Has a worker." } });
    hive.identity.reserve(human, busy, "waiting");
    templateId = hive.workerTemplates.create(human, projectId, { slug: "edited", spec: { ...emptyTemplateSpec(), label: "Edited", description: "Changes." } }).id;
  });
  await f.click("Delete Busy");
  await f.click("Delete");
  assert.ok(f.alerts().some(text => /Worker template has active workers or pending launches/.test(text ?? "")), "the server's refusal stays");
  assert.equal(f.hive.workerTemplates.list(f.project.id).length, 2);

  // Another window edits it after this list read it: Disable instead is refused, and says so over the reloaded list.
  const edited = f.hive.workerTemplates.get(templateId);
  f.hive.workerTemplates.update(f.hive.identity.getAgent("human"), templateId, { expectedRevision: edited.revision, spec: { ...edited.spec, focus: "api" } });
  await f.click("Delete Edited");
  await f.click("Disable instead");
  await f.settle();
  assert.deepEqual(f.alerts(), ["The worker template changed; reload it before saving"], "only the latest change's reason");
  assert.equal(f.hive.workerTemplates.get(templateId).spec.enabled, true);
});

test("Delete waits for what goes with the template: known consequences first, the button once counted", async t => {
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t, (hive, projectId) => hive.workerTemplates.create(hive.identity.getAgent("human"), projectId, { slug: "codex",
    spec: { ...emptyTemplateSpec(), label: "Codex", description: "Work.", secretNames: ["GITHUB_TOKEN"] } }), {
    intercept: url => /stats\?window=all/.test(url)
      ? held.then(() => Response.json({ projectId: "p", window: "all", since: null, computedAt: 1, templates: [],
        accountUsage: { available: false, reason: "n/a" } })) : undefined,
  });
  await f.click("Delete Codex");
  assert.match(f.confirm(), /Counting what goes with it…/);
  assert.match(f.confirm(), /stay in Hivemind Server's Keychain/, "what is known shows at once");
  assert.equal(f.button("Delete")!.disabled, true, "not before it is counted");
  await act(async () => { release(); await held; });
  await f.settle();
  assert.match(f.confirm(), /It has no statistics yet\./);
  assert.equal(f.button("Delete")!.disabled, false);
});

test("in Hivemind.app, Delete counts the secret values Hivemind Server keeps, declared or not, and asks it to remove them", async t => {
  const f = await fixture(t, (hive, projectId) => hive.workerTemplates.create(hive.identity.getAgent("human"), projectId, { slug: "codex",
    spec: { ...emptyTemplateSpec(), label: "Codex", description: "Work.", secretNames: ["GITHUB_TOKEN"] } }), { native: true });
  const [template] = f.hive.workerTemplates.list(f.project.id);
  await f.click("Delete Codex");
  // Not connected yet: what may stay in the Keychain is said; once connected, Hivemind Server is asked.
  assert.match(f.confirm(), /may stay in Hivemind Server's Keychain: Hivemind Server is not connected\./);
  await f.event({ type: "terminal-status", tmux: "available", broker: "connected" });
  const [listed] = f.of("template-secrets-list");
  assert.ok(listed, "Hivemind Server is asked what it keeps");
  assert.equal(f.button("Delete")!.disabled, true, "not before it answers");
  // A value kept for a name the template no longer declares counts too; the declared one has none.
  await f.event({ type: "template-secrets", id: listed.id, template: template!.id, names: ["OLD_KEY"] });
  assert.match(f.confirm(), /1 secret value goes with it\./);
  assert.doesNotMatch(f.confirm(), /stay in Hivemind Server's Keychain/);
  await f.click("Delete");
  assert.deepEqual(f.hive.workerTemplates.list(f.project.id), []);
  const [removal] = f.of("template-secrets-delete");
  assert.deepEqual([removal?.template, removal?.name], [template!.id, null], "every value it keeps");
  await f.event({ type: "terminal-error", id: removal!.id, code: "internal", message: "the Keychain is locked", stream: null });
  await f.settle();
  assert.ok(f.alerts().some(text => text === "The template is deleted, but its secret values are still in the Keychain: the Keychain is locked"),
    "the warning stays over the reloaded list");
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
  const windowSelect = () => f.host.querySelector<HTMLSelectElement>("label.template-stats-window select");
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
  const listed = f.figures("Codex") as string[];
  assert.deepEqual([listed[0], listed[1], listed[2], listed[4]], ["2 tasks", "1 accepted", "1 of 2 rework", "0.5 blocks per task"],
    "rework on so few tasks is a count");
  assert.match(listed[3]!, /^\d+ s median to accept$/);
  assert.equal(f.host.querySelector("table"), null, "one template has nothing to be compared with");

  await f.click("Edit Codex");
  await until(() => Boolean(f.host.querySelector(".template-permission-blocks .tone-chip")));
  assert.equal(f.host.querySelector(".template-permission-blocks")!.textContent, "1 permission block · last 30 days",
    "next to Permissions: the blocks its profile caused");
  const section = () => f.host.querySelector('section[aria-label="Statistics"]');
  await until(() => Boolean(section()?.querySelector("table")));
  const rows = () => Array.from(section()!.querySelectorAll("tbody tr")).map(row =>
    Array.from(row.children).map(cell => cell.textContent));
  assert.deepEqual(rows().map(row => row.slice(0, 5)), [
    ["All revisions", "2", "1", "1 of 2", "2"],
    ["Revision 1 (current) · codex · gpt-6-sol · high", "2", "1", "1 of 2", "2"],
  ]);
  assert.match(section()!.textContent!, /Rework is the share of tasks with at least one change request/);
  assert.match(section()!.textContent!, /Blocks: Permissions 1\./);
  assert.match(section()!.textContent!, /Account usage is not shown per template\. Hivemind keeps only the latest usage reading/);
  // The editor's own heading names the statistics; its period select is not labelled "Statistics" again on screen.
  assert.equal(section()!.querySelector("label.template-stats-window")!.firstElementChild!.className, "sr-only");
  assert.equal(section()!.querySelector("label.template-stats-window")!.textContent!.startsWith("Statistics period"), true);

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
  await until(() => JSON.stringify((f.figures("Codex light") as string[] | null)?.slice(0, 2)) === JSON.stringify(["2 tasks", "1 accepted"]));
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
  assert.match(f.host.textContent!, /Before profiles.*Unmanaged · brains cannot widen.*Choose a profile/);
  // Choose a profile opens the editor at Permissions.
  await f.click("Choose a profile for Before profiles");
  assert.equal(f.heading(), "Edit Before profiles");
  assert.equal(document.activeElement, select(), "the Permissions select has the focus");
  await f.click("Cancel");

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
  assert.equal(help(), "Hivemind passes nothing: the CLI's own configuration and its CLI flags decide, as before profiles.",
    "said once");
  assert.match(preview(), /codex -c 'notify=\[.*\]' --dangerously-bypass-approvals-and-sandbox '/);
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
  assert.match(f.host.textContent!, /Cursor reader.*Read-only · not applied to agent/);

  // Development on Claude says what its rules do not guard.
  await f.click("New template");
  await f.type("Software", "claude");
  assert.match(help(), /Bash is not sandboxed: a command reaches every file you can\.$/);
});

test("two or more templates are compared at the top, over the same window", async t => {
  const f = await fixture(t, (hive, projectId) => {
    const human = hive.identity.getAgent("human");
    for (const [slug, label] of [["codex", "Codex"], ["claude", "Claude"]]) {
      hive.workerTemplates.create(human, projectId, { slug, spec: { ...emptyTemplateSpec(), label, description: "Work." } });
    }
  });
  const region = () => f.host.querySelector('[role="region"][aria-label="Templates compared"]');
  const table = () => region()?.querySelector("table") ?? null;
  for (let i = 0; i < 50 && !table(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.deepEqual(Array.from(table()!.querySelectorAll("thead th")).map(cell => cell.textContent),
    ["Template", "Tasks", "Rework", "Median to accept", "Blocks/task"]);
  assert.deepEqual(Array.from(table()!.querySelectorAll("tbody tr")).map(row => [row.className, ...Array.from(row.children).map(cell => cell.textContent)]),
    [["few", "Claude", "0", "–", "–", "–"], ["few", "Codex", "0", "–", "–", "–"]], "no tasks yet: dimmed, nothing marked");
  assert.equal(region()!.getAttribute("tabindex"), "0", "its region takes the focus, so the keyboard can scroll a table wider than the sheet");
  assert.match(f.host.textContent!, /Dimmed: fewer than 5 tasks, too few to compare/);
});

test("the sheet lists and creates by the project's id: a new template never reaches a new project that took the slug", async t => {
  const f = await fixture(t);
  assert.ok(f.requests.includes(`GET /api/ui/projects/${f.project.id}/worker-templates`));
  assert.ok(f.requests.some(request => request.startsWith(`GET /api/ui/projects/${f.project.id}/worker-templates/stats?`)));
  await f.click("New template");
  await f.type("Name", "Codex senior");
  await f.type("Slug", "codex-senior");
  await f.type("When to use it", "Backend work that needs care.");
  // Another window deletes the project and makes a new one with the same slug.
  const human = f.hive.identity.getAgent("human");
  f.hive.projects.deleteProject(human, f.project.slug);
  const replacement = f.hive.projects.createProject(human, { name: "Replacement", slug: f.project.slug });
  assert.notEqual(replacement.id, f.project.id);
  await f.submit();
  assert.equal(f.requests.at(-1), `POST /api/ui/projects/${f.project.id}/worker-templates`);
  assert.deepEqual(f.hive.workerTemplates.list(replacement.id), [], "nothing reached the replacement");
  // The refusal is said beside Save, in the footer, wherever the form is scrolled.
  const alert = f.host.querySelector('[role="alert"]')!;
  assert.match(alert.textContent!, /Project not found/);
  assert.ok(alert.closest(".sheet-foot"), "in the footer, beside Save template");
  assert.equal(f.field("Name").value, "Codex senior", "the draft stays");
});
