import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { Hive } from "../src/server/hive.ts";
import { createApp } from "../src/server/app.ts";
import type { AuthorizationRule } from "../src/shared/authorization.ts";
import { AuthorizationRulesSheet, cleanRule, nextRule, withPrefill } from "./AuthorizationRules.tsx";
import type { RulePrefill } from "./RuleShortcuts.tsx";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
after(() => window.happyDOM.close());

test("a new row takes the first catalog action without a rule; a saved rule keeps only the fields it uses", () => {
  assert.deepEqual(nextRule([]), { action: "merge_pull_request", decision: "allow" });
  assert.deepEqual(nextRule([{ action: "merge_pull_request", decision: "ask" }, { action: "open_pull_request", decision: "allow" }]),
    { action: "push_branch", decision: "allow" });
  assert.deepEqual(nextRule(["merge_pull_request", "push_branch", "open_pull_request", "deploy_non_production"]
    .map(action => ({ action: action as "push_branch", decision: "allow" as const }))), { action: "custom", decision: "allow", text: "" });
  assert.deepEqual(cleanRule({ action: "merge_pull_request", decision: "ask", requireCiGreen: true }), { action: "merge_pull_request", decision: "ask" });
  assert.deepEqual(cleanRule({ action: "merge_pull_request", decision: "allow", requireCiGreen: true }),
    { action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: false });
  assert.deepEqual(cleanRule({ action: "push_branch", decision: "allow", text: "left over", requireCiGreen: true }), { action: "push_branch", decision: "allow" });
  assert.deepEqual(cleanRule({ action: "custom", decision: "ask", text: "  Rotate keys  " }), { action: "custom", decision: "ask", text: "Rotate keys" });
});

async function fixture(t: TestContext, prefill?: RulePrefill, before?: (hive: Hive) => void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "authorization-rules-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  before?.(hive);
  const app = createApp(hive);
  const project = hive.projects.listProjects()[0]!;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    requests.push(`${init?.method ?? "GET"} ${url}`);
    return app.request(url, init);
  });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let closed = 0;
  t.after(async () => { await act(async () => root.unmount()); host.remove(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  await act(async () => root.render(<AuthorizationRulesSheet project={project} prefill={prefill} onClose={() => { closed++; }} />));
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  await settle();
  const button = (label: string) => Array.from(host.querySelectorAll("button"))
    .find(b => b.textContent?.trim() === label || b.getAttribute("aria-label") === label) as unknown as HTMLButtonElement | undefined;
  const click = async (label: string) => { const b = button(label); assert.ok(b, label); await act(async () => b.click()); await settle(); };
  const row = (index: number) => host.querySelectorAll(".authorization-rule")[index] as unknown as HTMLElement;
  const choose = async (index: number, action: string) => {
    const select = row(index).querySelector("select") as unknown as HTMLSelectElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(select, action);
      select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    });
  };
  const type = async (index: number, value: string) => {
    const input = row(index).querySelector('input:not([type])') as unknown as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    });
  };
  const tick = async (index: number, label: string) => {
    const found = Array.from(row(index).querySelectorAll("label")).find(entry => entry.textContent?.trim() === label);
    assert.ok(found, label);
    await act(async () => (found.querySelector("input") as unknown as HTMLInputElement).click());
  };
  const submit = async () => {
    const form = host.querySelector("form")!;
    await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
    await settle();
  };
  return { hive, project, host, button, click, row, choose, type, tick, submit, settle, requests, closed: () => closed };
}

test("Human adds rules from the catalog and in their own words, saves them, and removes one", async t => {
  const f = await fixture(t);
  assert.match(f.host.textContent!, /No rules: agents ask you before they merge, push, open a pull request, deploy/);
  assert.match(f.host.textContent!, /not a sandbox/);

  await f.click("Add rule");
  assert.equal((f.row(0).querySelector("select") as unknown as HTMLSelectElement).value, "merge_pull_request");
  await f.tick(0, "Only when its CI checks are green");
  await f.click("Add rule");
  await f.tick(1, "Ask first");
  await f.click("Add rule");
  // A catalog action takes one rule: the third row cannot pick the merge or the push again.
  const options = Array.from(f.row(2).querySelectorAll("option")).map(option => (option as unknown as HTMLOptionElement).value);
  assert.deepEqual(options, ["open_pull_request", "deploy_non_production", "custom"]);
  await f.choose(2, "custom");
  assert.equal(f.button("Save rules")!.disabled, true, "a custom rule needs its words");
  await f.type(2, "Rerun a flaky CI job");
  assert.equal(f.button("Save rules")!.disabled, false);
  await f.submit();

  const saved = f.hive.authorization.get(f.project.id);
  assert.equal(saved.revision, 1);
  assert.deepEqual(saved.rules, [
    { action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: false },
    { action: "push_branch", decision: "ask" },
    { action: "custom", decision: "allow", text: "Rerun a flaky CI job" },
  ]);
  assert.match(f.host.querySelector('[role="status"]')!.textContent!, /Running agents read the new rules the next time they read their standing orders/);

  await f.click("Remove rule 2");
  await f.submit();
  assert.deepEqual(f.hive.authorization.get(f.project.id).rules.map(rule => rule.action), ["merge_pull_request", "custom"]);
  assert.equal(f.hive.authorization.get(f.project.id).revision, 2);
  await f.click("Close");
  assert.equal(f.closed(), 1);
});

test("a save over rules changed meanwhile is refused and offers to reload them", async t => {
  const f = await fixture(t);
  await f.click("Add rule");
  // Another window saves first.
  f.hive.authorization.update(f.hive.identity.getAgent("human"), f.project.id, { expectedRevision: 0,
    rules: [{ action: "deploy_non_production", decision: "allow" }] });
  await f.submit();
  assert.match(f.host.querySelector('[role="alert"]')!.textContent!, /changed since you opened them/);
  assert.deepEqual(f.hive.authorization.get(f.project.id).rules, [{ action: "deploy_non_production", decision: "allow" }]);
  await f.click("Reload the rules");
  assert.equal(f.host.querySelector('[role="alert"]'), null);
  assert.equal(f.host.querySelectorAll(".authorization-rule").length, 1);
  assert.equal((f.row(0).querySelector("select") as unknown as HTMLSelectElement).value, "deploy_non_production");
});

test("the sheet reads and saves by the project's id: a draft never reaches a new project that took the slug", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.requests, [`GET /api/ui/projects/${f.project.id}/authorization-rules`]);
  await f.click("Add rule");
  // Another window deletes the project and makes a new one with the same slug, which has no rules yet either.
  const human = f.hive.identity.getAgent("human");
  f.hive.projects.deleteProject(human, f.project.slug);
  const replacement = f.hive.projects.createProject(human, { name: "Replacement", slug: f.project.slug });
  assert.notEqual(replacement.id, f.project.id);
  await f.submit();
  assert.equal(f.requests.at(-1), `PUT /api/ui/projects/${f.project.id}/authorization-rules`);
  assert.match(f.host.querySelector('[role="alert"]')!.textContent!, /Project not found/);
  assert.deepEqual(f.hive.authorization.get(replacement.id), { projectId: replacement.id, revision: 0, updatedAt: null, rules: [] });
});

test("a drafted rule takes the place of its action's rule, and a custom one is not added twice", () => {
  const push: AuthorizationRule = { action: "push_branch", decision: "ask" };
  const custom: AuthorizationRule = { action: "custom", decision: "ask", text: "Rotate the staging key" };
  assert.deepEqual(withPrefill([push, custom], undefined), [push, custom]);
  assert.deepEqual(withPrefill([push], { action: "push_branch", decision: "allow" }), [{ action: "push_branch", decision: "allow" }]);
  assert.deepEqual(withPrefill([push, custom], { action: "custom", decision: "allow", text: "rotate the staging key " }),
    [push, { action: "custom", decision: "allow", text: "rotate the staging key " }]);
  assert.deepEqual(withPrefill([push], { action: "custom", decision: "allow", text: "Run the migrations" }),
    [push, { action: "custom", decision: "allow", text: "Run the migrations" }]);
});

test("opened from a request, the sheet shows the rule drafted, and after a save offers to ask running agents to reread", async t => {
  let agents: string[] = [];
  const f = await fixture(t, { rule: { action: "custom", decision: "allow", text: "Run the staging database migrations" } }, hive => {
    agents = [hive.identity.join({ role: "brain" }).agent.name, hive.identity.join({ role: "worker", seniority: "mid" }).agent.name];
  });
  assert.equal(f.host.querySelectorAll(".authorization-rule").length, 1, "the drafted rule is there, not saved yet");
  assert.equal((f.row(0).querySelector('input:not([type])') as unknown as HTMLInputElement).value, "Run the staging database migrations");
  assert.match(f.host.querySelector("[role=status]")!.textContent!, /The rule from the request is added below\. Check it, then save the rules\./);
  assert.equal(f.hive.authorization.get(f.project.id).revision, 0);
  await f.submit();
  assert.deepEqual(f.hive.authorization.get(f.project.id).rules, [{ action: "custom", decision: "allow", text: "Run the staging database migrations" }]);
  // The agents joined before the save: both hold older rules.
  const prompt = () => f.host.querySelector(".reread-prompt");
  assert.match(prompt()!.textContent!, /^2 running agents hold older revisions · Ask them to reread$/);
  await f.click("Ask them to reread");
  const sorted = [...agents].sort((a, b) => a.localeCompare(b));
  assert.equal(prompt()!.textContent, `Asked ${sorted[0]} and ${sorted[1]} in #general to reread their orders.`);
  assert.ok(f.requests.includes(`POST /api/ui/projects/${f.project.id}/authorization-rules/reread`));
});

test("a rule cut from a longer request shows the whole request, and is saved only once Human checked the shorter words", async t => {
  const request = `Run the migrations once, ${"on the staging database with the release tag, ".repeat(5)}only on staging, never production`;
  const cut = Array.from(request).slice(0, 240).join("").trim();
  const f = await fixture(t, { rule: { action: "custom", decision: "allow", text: cut }, cutFrom: request });
  const note = () => f.row(0).querySelector(".authorization-cut");
  assert.ok(note(), "the row says the rule was cut");
  assert.equal(note()!.querySelector("blockquote")!.textContent, request, "with the whole request");
  assert.match(f.host.querySelector("[role=status]")!.textContent!, /cut to fit a rule\. Check that it does not allow more than the request/);
  const save = () => f.button("Save rules")!;
  assert.equal(save().disabled, true, "not saved before Human checked it");
  await f.submit();
  assert.equal(f.hive.authorization.get(f.project.id).revision, 0);
  await f.tick(0, "I checked the shorter rule: it allows no more than the request");
  assert.equal(save().disabled, false);
  await f.tick(0, "I checked the shorter rule: it allows no more than the request");
  assert.equal(save().disabled, true, "unticked, it waits again");
  // Writing the rule in other words is checking it.
  await f.type(0, "Run the migrations once, on staging only");
  assert.equal(save().disabled, false);
  await f.submit();
  assert.deepEqual(f.hive.authorization.get(f.project.id).rules, [{ action: "custom", decision: "allow", text: "Run the migrations once, on staging only" }]);
});
