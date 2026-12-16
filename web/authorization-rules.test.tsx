import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { Hive } from "../src/server/hive.ts";
import { createApp } from "../src/server/app.ts";
import { AuthorizationRulesSheet, cleanRule, nextRule } from "./AuthorizationRules.tsx";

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
  // The conditions belong to an allowed merge: a merge the brain approves drops them.
  assert.deepEqual(cleanRule({ action: "merge_pull_request", decision: "brain", requireBrainAccepted: true }),
    { action: "merge_pull_request", decision: "brain" });
  assert.deepEqual(cleanRule({ action: "merge_pull_request", decision: "allow", requireCiGreen: true }),
    { action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: false });
  assert.deepEqual(cleanRule({ action: "push_branch", decision: "allow", text: "left over", requireCiGreen: true }), { action: "push_branch", decision: "allow" });
  assert.deepEqual(cleanRule({ action: "custom", decision: "ask", text: "  Rotate keys  " }), { action: "custom", decision: "ask", text: "Rotate keys" });
});

async function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "authorization-rules-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"));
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
  await act(async () => root.render(<AuthorizationRulesSheet project={project} onClose={() => { closed++; }} />));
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
  assert.match(f.host.textContent!, /Brain approves: a worker asks the brain that assigned its task, which approves or denies in your place/);
  assert.match(f.host.textContent!, /within 10 minutes or is offline\. A brain's own requests always come to you\./);

  await f.click("Add rule");
  assert.equal((f.row(0).querySelector("select") as unknown as HTMLSelectElement).value, "merge_pull_request");
  // Each rule offers the three decisions, Allowed first.
  const decisions = (index: number) => Array.from(f.row(index).querySelectorAll(".seg label")).map(label => [label.textContent?.trim(),
    (label.querySelector("input") as unknown as HTMLInputElement).checked]);
  assert.deepEqual(decisions(0), [["Allowed", true], ["Brain approves", false], ["Ask me", false]]);
  await f.tick(0, "Only when its CI checks are green");
  await f.click("Add rule");
  await f.tick(1, "Ask me");
  await f.click("Add rule");
  // A catalog action takes one rule: the third row cannot pick the merge or the push again.
  const options = Array.from(f.row(2).querySelectorAll("option")).map(option => (option as unknown as HTMLOptionElement).value);
  assert.deepEqual(options, ["open_pull_request", "deploy_non_production", "custom"]);
  await f.tick(2, "Brain approves");
  assert.deepEqual(decisions(2), [["Allowed", false], ["Brain approves", true], ["Ask me", false]]);
  await f.click("Add rule");
  await f.choose(3, "custom");
  assert.equal(f.button("Save rules")!.disabled, true, "a custom rule needs its words");
  await f.type(3, "Rerun a flaky CI job");
  assert.equal(f.button("Save rules")!.disabled, false);
  await f.submit();

  const saved = f.hive.authorization.get(f.project.id);
  assert.equal(saved.revision, 1);
  assert.deepEqual(saved.rules, [
    { action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: false },
    { action: "push_branch", decision: "ask" },
    { action: "open_pull_request", decision: "brain" },
    { action: "custom", decision: "allow", text: "Rerun a flaky CI job" },
  ]);
  assert.match(f.host.querySelector('[role="status"]')!.textContent!, /Running agents read the new rules the next time they read their standing orders/);

  // The merge's conditions belong to Allowed: under Brain approves they are gone, and so they are from the saved rule.
  await f.tick(0, "Brain approves");
  assert.equal(Array.from(f.row(0).querySelectorAll("label")).some(label => /CI checks are green/.test(label.textContent ?? "")), false);
  await f.click("Remove rule 2");
  await f.submit();
  assert.deepEqual(f.hive.authorization.get(f.project.id).rules, [{ action: "merge_pull_request", decision: "brain" },
    { action: "open_pull_request", decision: "brain" }, { action: "custom", decision: "allow", text: "Rerun a flaky CI job" }]);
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
