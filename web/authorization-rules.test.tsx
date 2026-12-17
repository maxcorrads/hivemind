import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { Hive } from "../src/server/hive.ts";
import { createApp } from "../src/server/app.ts";
import { ruleLines, type AuthorizationRule } from "../src/shared/authorization.ts";
import { AuthorizationRulesSheet, cleanRule, draftsFrom, rulesFrom, sameRules, sheetRules, withPrefill } from "./AuthorizationRules.tsx";
import type { RulePrefill } from "./RuleShortcuts.tsx";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
after(() => window.happyDOM.close());

test("the rows stand for the rules: every catalog action once, Ask me saved as Ask first, then custom rules", () => {
  let key = 0;
  const asks = ["merge_pull_request", "push_branch", "open_pull_request", "deploy_non_production"].map(action => ({ action, decision: "ask" }));
  const empty = draftsFrom([], () => ++key);
  assert.deepEqual(Object.keys(empty.fixed), ["merge_pull_request", "push_branch", "open_pull_request", "deploy_non_production"]);
  assert.deepEqual(rulesFrom(empty), asks, "nothing is allowed by default, and every row is saved: Ask me as Ask first");
  assert.deepEqual(sheetRules([]), asks, "a project never saved reads as the sheet would save it: opening it is no change");
  const saved = [
    { action: "merge_pull_request" as const, decision: "allow" as const, requireCiGreen: true, requireBrainAccepted: false },
    { action: "push_branch" as const, decision: "ask" as const },
    { action: "custom" as const, decision: "ask" as const, text: "Change a migration" },
  ];
  const drafts = draftsFrom(saved, () => ++key);
  const stored = [saved[0]!, saved[1]!, { action: "open_pull_request", decision: "ask" }, { action: "deploy_non_production", decision: "ask" }, saved[2]!];
  assert.deepEqual(rulesFrom(drafts), stored, "an action without a rule is saved as Ask first, beside the rules saved before");
  assert.equal(sameRules(rulesFrom(drafts), sheetRules(saved)), true);
  assert.equal(sameRules(rulesFrom({ ...drafts, custom: [{ ...drafts.custom[0]!, text: "  Change a migration " }] }), sheetRules(saved)), true,
    "spaces around a custom rule's words change nothing");
  assert.equal(sameRules(rulesFrom({ ...drafts, fixed: { ...drafts.fixed, open_pull_request: { decision: "allow", requireCiGreen: false,
    requireBrainAccepted: false } } }), sheetRules(saved)), false);
  assert.deepEqual(cleanRule({ action: "merge_pull_request", decision: "ask", requireCiGreen: true }), { action: "merge_pull_request", decision: "ask" });
  // The conditions belong to an allowed merge: a merge the brain approves drops them.
  assert.deepEqual(cleanRule({ action: "merge_pull_request", decision: "brain", requireBrainAccepted: true }),
    { action: "merge_pull_request", decision: "brain" });
  assert.deepEqual(cleanRule({ action: "merge_pull_request", decision: "allow", requireCiGreen: true }),
    { action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: false });
  assert.deepEqual(cleanRule({ action: "push_branch", decision: "allow", text: "left over", requireCiGreen: true }), { action: "push_branch", decision: "allow" });
  assert.deepEqual(cleanRule({ action: "custom", decision: "ask", text: "  Rotate keys  " }), { action: "custom", decision: "ask", text: "Rotate keys" });
});

/**
 * The sheet on a real hive; `seed` writes rules before it opens, `before` runs before the app exists (agents that join),
 * and `prefill` is what a card's "Approve and add a rule…" drafts.
 */
async function fixture(t: TestContext, seed?: (hive: Hive, project: ReturnType<Hive["projects"]["listProjects"]>[number]) => void,
  { prefill, before }: { prefill?: RulePrefill; before?: (hive: Hive) => void } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "authorization-rules-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  before?.(hive);
  const app = createApp(hive);
  const project = hive.projects.listProjects()[0]!;
  seed?.(hive, project);
  const requests: string[] = [];
  /** Requests ("GET /api/…") the server answers with a 503 for now, as while Hivemind Server restarts. */
  const failing = new Set<string>();
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    const request = `${init?.method ?? "GET"} ${url}`;
    requests.push(request);
    if (failing.has(request)) return Response.json({ error: "Hivemind Server is restarting" }, { status: 503 });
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
  /** The row of a catalog action, by its label, or of a custom rule, by its 0-based place among them. */
  const fixedRow = (label: string) => {
    const found = Array.from(host.querySelectorAll(".rule-row")).find(item => item.querySelector(".rule-label")?.textContent === label);
    assert.ok(found, label);
    return found as unknown as HTMLElement;
  };
  const customRow = (index: number) => host.querySelectorAll(".rule-custom")[index] as unknown as HTMLElement;
  /** Picks Ask me or Allowed in a row. */
  const decide = async (row: HTMLElement, decision: "Ask me" | "Brain approves" | "Allowed") => {
    const found = Array.from(row.querySelectorAll(".rule-decision label")).find(item => item.textContent?.trim() === decision);
    assert.ok(found, decision);
    await act(async () => (found.querySelector("input") as unknown as HTMLInputElement).click());
  };
  const decision = (row: HTMLElement) => row.querySelector(".rule-decision label.on")?.textContent?.trim();
  const type = async (index: number, value: string) => {
    const input = customRow(index).querySelector("input:not([type])") as unknown as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    });
  };
  const tick = async (row: HTMLElement, label: string) => {
    const found = Array.from(row.querySelectorAll("label")).find(entry => entry.textContent?.trim() === label);
    assert.ok(found, label);
    await act(async () => (found.querySelector("input") as unknown as HTMLInputElement).click());
  };
  const submit = async () => {
    const form = host.querySelector("form")!;
    await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
    await settle();
  };
  return { hive, project, host, button, click, fixedRow, customRow, decide, decision, type, tick, submit, settle, requests, failing,
    closed: () => closed };
}

test("Human allows actions, adds a rule in their own words, saves them, and removes one", async t => {
  const f = await fixture(t);
  assert.match(f.host.textContent!, /Nothing is allowed by default/);
  assert.match(f.host.textContent!, /not a sandbox/);
  // Every catalog action is a row, Ask me until Human allows it; Save waits for a change.
  assert.deepEqual(Array.from(f.host.querySelectorAll(".rule-label")).map(item => item.textContent), [
    "Merge a pull request", "Push to a branch other than the default branch", "Open or update a pull request",
    "Deploy to a non-production environment"]);
  assert.ok(Array.from(f.host.querySelectorAll(".rule-row:not(.rule-custom)")).every(row => f.decision(row as unknown as HTMLElement) === "Ask me"));
  assert.equal(f.button("Save rules")!.disabled, true, "nothing changed yet");
  assert.match(f.host.textContent!, /Brain approves: a worker asks the brain that assigned its task, which approves or denies in your place/);
  assert.match(f.host.textContent!, /within 10 minutes or is offline\. A brain's own request goes to another brain of\s+the project that is online, never back to the brain asking, and to you when there is none\./);
  // Each row offers the three decisions (#467), Ask me first.
  assert.deepEqual(Array.from(f.fixedRow("Push to a branch other than the default branch").querySelectorAll(".rule-decision label"))
    .map(label => label.textContent?.trim()), ["Ask me", "Brain approves", "Allowed"]);

  // The merge's conditions show only while it is allowed.
  const merge = f.fixedRow("Merge a pull request");
  assert.equal(merge.querySelector(".rule-conditions"), null);
  await f.decide(merge, "Allowed");
  await f.tick(merge, "Only when its CI checks are green");
  await f.decide(f.fixedRow("Open or update a pull request"), "Brain approves");
  assert.equal(f.button("Save rules")!.disabled, false);
  await f.click("Add custom rule");
  assert.equal(f.button("Save rules")!.disabled, true, "a custom rule needs its words");
  assert.equal(f.decision(f.customRow(0)), "Ask me", "a new custom rule asks first: words alone never allow anything");
  assert.equal(f.customRow(0).querySelector("input")!.getAttribute("placeholder"), "e.g. Change a database migration",
    "the example is an action, for the toggle to decide");
  await f.type(0, "Rerun a flaky CI job");
  await f.decide(f.customRow(0), "Allowed");
  await f.click("Add custom rule");
  await f.type(1, "Change a database migration");
  assert.equal(f.button("Save rules")!.disabled, false);
  await f.submit();

  const saved = f.hive.authorization.get(f.project.id);
  assert.equal(saved.revision, 1);
  assert.deepEqual(saved.rules, [
    { action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: false },
    { action: "push_branch", decision: "ask" },
    { action: "open_pull_request", decision: "brain" },
    { action: "deploy_non_production", decision: "ask" },
    { action: "custom", decision: "allow", text: "Rerun a flaky CI job" },
    { action: "custom", decision: "ask", text: "Change a database migration" },
  ], "every action is saved, Ask me as Ask first; the action typed alone asks");
  assert.deepEqual(ruleLines(saved.rules).slice(-1), ["Ask Human first (Human's words): Change a database migration"]);
  const status = f.host.querySelector('[role="status"]')!;
  assert.match(status.textContent!, /^Saved\. Running agents read the new rules the next time they read their standing orders/);
  assert.ok(status.classList.contains("sheet-saved"), "a success style");
  assert.equal(f.button("Save rules")!.disabled, true, "saved: nothing to save until the next change");

  // The merge's conditions belong to Allowed: under Brain approves they are gone, and so they are from the saved rule.
  await f.decide(merge, "Brain approves");
  assert.equal(merge.querySelector(".rule-conditions"), null);
  await f.decide(f.fixedRow("Open or update a pull request"), "Ask me");
  await f.click("Remove custom rule 1");
  await f.submit();
  assert.deepEqual(f.hive.authorization.get(f.project.id).rules, [
    { action: "merge_pull_request", decision: "brain" },
    { action: "push_branch", decision: "ask" }, { action: "open_pull_request", decision: "ask" }, { action: "deploy_non_production", decision: "ask" },
    { action: "custom", decision: "ask", text: "Change a database migration" }]);
  assert.equal(f.hive.authorization.get(f.project.id).revision, 2);
  await f.click("Close");
  assert.equal(f.closed(), 1, "nothing unsaved: Close closes");
});

test("an explicit Ask first rule stays as saved, and closing with unsaved changes asks first", async t => {
  const f = await fixture(t, (hive, project) => hive.authorization.update(hive.identity.getAgent("human"), project.id, { expectedRevision: 0,
    rules: [{ action: "push_branch", decision: "ask" }, { action: "custom", decision: "ask", text: "Ask before changing a migration" }] }));
  const push = f.fixedRow("Push to a branch other than the default branch");
  assert.equal(f.decision(push), "Ask me");
  assert.equal(f.decision(f.customRow(0)), "Ask me");
  await f.decide(push, "Allowed");
  await f.decide(push, "Ask me");
  assert.equal(f.button("Save rules")!.disabled, true, "back to the saved Ask first: nothing changed");

  await f.decide(f.fixedRow("Deploy to a non-production environment"), "Allowed");
  await f.click("Close");
  assert.equal(f.closed(), 0, "unsaved changes are not dropped at once");
  const confirm = () => document.querySelector('[role="alertdialog"]');
  assert.equal(confirm()!.getAttribute("aria-label"), "Discard unsaved changes?");
  await f.click("Keep editing");
  assert.equal(confirm(), null);
  assert.equal(f.decision(f.fixedRow("Deploy to a non-production environment")), "Allowed", "the edit is still there");
  await f.click("Close dialog");
  await f.click("Discard");
  assert.equal(f.closed(), 1);
  assert.deepEqual(f.hive.authorization.get(f.project.id).rules.map(rule => rule.action), ["push_branch", "custom"], "nothing was saved");
});

test("Ask me stays in force beside a custom rule that allows part of the action, whether an Ask first was saved before or not", async t => {
  const allowance = { action: "custom" as const, decision: "allow" as const, text: "Deploy the docs to staging" };
  for (const before of [[{ action: "deploy_non_production" as const, decision: "ask" as const }, allowance], [allowance]]) {
    const f = await fixture(t, (hive, project) => hive.authorization.update(hive.identity.getAgent("human"), project.id,
      { expectedRevision: 0, rules: before }));
    const deploy = f.fixedRow("Deploy to a non-production environment");
    assert.equal(f.decision(deploy), "Ask me");
    assert.equal(f.button("Save rules")!.disabled, true, "opening the sheet changes nothing");
    await f.decide(deploy, "Allowed");
    await f.decide(deploy, "Ask me");
    await f.decide(f.fixedRow("Merge a pull request"), "Allowed");
    await f.submit();
    const saved = f.hive.authorization.get(f.project.id).rules;
    assert.deepEqual(saved.filter(rule => rule.action === "deploy_non_production" || rule.action === "custom"),
      [{ action: "deploy_non_production", decision: "ask" }, allowance], "the row's Ask me is saved, so asking wins over the allowance");
    assert.ok(ruleLines(saved).includes("Ask Human first: deploy to a non-production environment."), "and the agents read it");
  }
});

test("a save over rules changed meanwhile is refused and offers to reload them", async t => {
  const f = await fixture(t);
  await f.decide(f.fixedRow("Merge a pull request"), "Allowed");
  // Another window saves first.
  f.hive.authorization.update(f.hive.identity.getAgent("human"), f.project.id, { expectedRevision: 0,
    rules: [{ action: "deploy_non_production", decision: "allow" }] });
  await f.submit();
  assert.match(f.host.querySelector('[role="alert"]')!.textContent!, /changed since you opened them; reload them and try again\./);
  assert.deepEqual(f.hive.authorization.get(f.project.id).rules, [{ action: "deploy_non_production", decision: "allow" }]);
  const alert = () => f.host.querySelector('[role="alert"]');
  assert.ok(alert()!.closest(".sheet-foot"), "beside Save rules, in view wherever the form is scrolled");
  assert.match(alert()!.textContent!, /Reloading replaces your changes here\./);

  // A reload that fails keeps the draft, and Reload the rules stays to try again.
  f.failing.add(`GET /api/ui/projects/${f.project.id}/authorization-rules`);
  await f.click("Reload the rules");
  assert.match(alert()!.textContent!, /Could not reload the rules: Hivemind Server is restarting\. Your changes are kept\./);
  assert.equal(f.decision(f.fixedRow("Merge a pull request")), "Allowed", "the edit is still there");
  await f.click("Close");
  assert.equal(document.querySelector('[role="alertdialog"]')!.getAttribute("aria-label"), "Discard unsaved changes?",
    "still unsaved: closing asks first");
  await f.click("Keep editing");

  f.failing.clear();
  await f.click("Reload the rules");
  assert.equal(alert(), null);
  assert.equal(f.decision(f.fixedRow("Deploy to a non-production environment")), "Allowed");
  assert.equal(f.decision(f.fixedRow("Merge a pull request")), "Ask me");
});

test("the sheet reads and saves by the project's id: a draft never reaches a new project that took the slug", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.requests, [`GET /api/ui/projects/${f.project.id}/authorization-rules`]);
  await f.decide(f.fixedRow("Merge a pull request"), "Allowed");
  // Another window deletes the project and makes a new one with the same slug, which has no rules yet either.
  const human = f.hive.identity.getAgent("human");
  f.hive.projects.deleteProject(human, f.project.slug);
  const replacement = f.hive.projects.createProject(human, { name: "Replacement", slug: f.project.slug });
  assert.notEqual(replacement.id, f.project.id);
  await f.submit();
  assert.equal(f.requests.at(-1), `PUT /api/ui/projects/${f.project.id}/authorization-rules`);
  assert.match(f.host.querySelector('[role="alert"]')!.textContent!, /Could not save the rules: Project not found/);
  assert.deepEqual(f.hive.authorization.get(replacement.id), { projectId: replacement.id, revision: 0, updatedAt: null, rules: [] });
});

/** What the sheet saves for the catalog actions left on Ask me. */
const ASKS: AuthorizationRule[] = ["merge_pull_request", "push_branch", "open_pull_request", "deploy_non_production"]
  .map(action => ({ action: action as AuthorizationRule["action"], decision: "ask" }));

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
  const f = await fixture(t, undefined, { prefill: { rule: { action: "custom", decision: "allow", text: "Run the staging database migrations" } },
    before: hive => {
      agents = [hive.identity.join({ role: "brain" }).agent.name, hive.identity.join({ role: "worker", seniority: "mid" }).agent.name];
    } });
  assert.equal(f.host.querySelectorAll(".rule-custom").length, 1, "the drafted rule is there, not saved yet");
  assert.equal((f.customRow(0).querySelector('input:not([type])') as unknown as HTMLInputElement).value, "Run the staging database migrations");
  assert.equal(f.decision(f.customRow(0)), "Allowed", "drafted from an approved request: it allows");
  assert.match(f.host.querySelector("[role=status]")!.textContent!, /The rule from the request is added below\. Check it, then save the rules\./);
  assert.equal(f.hive.authorization.get(f.project.id).revision, 0);
  await f.submit();
  assert.deepEqual(f.hive.authorization.get(f.project.id).rules, [...ASKS, { action: "custom", decision: "allow", text: "Run the staging database migrations" }]);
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
  const f = await fixture(t, undefined, { prefill: { rule: { action: "custom", decision: "allow", text: cut }, cutFrom: request } });
  const note = () => f.customRow(0).querySelector(".authorization-cut");
  assert.ok(note(), "the row says the rule was cut");
  assert.equal(note()!.querySelector("blockquote")!.textContent, request, "with the whole request");
  assert.match(f.host.querySelector("[role=status]")!.textContent!, /cut to fit a rule\. Check that it does not allow more than the request/);
  const save = () => f.button("Save rules")!;
  assert.equal(save().disabled, true, "not saved before Human checked it");
  await f.submit();
  assert.equal(f.hive.authorization.get(f.project.id).revision, 0);
  await f.tick(f.customRow(0), "I checked the shorter rule: it allows no more than the request");
  assert.equal(save().disabled, false);
  await f.tick(f.customRow(0), "I checked the shorter rule: it allows no more than the request");
  assert.equal(save().disabled, true, "unticked, it waits again");
  // Writing the rule in other words is checking it.
  await f.type(0, "Run the migrations once, on staging only");
  assert.equal(save().disabled, false);
  await f.submit();
  assert.deepEqual(f.hive.authorization.get(f.project.id).rules, [...ASKS, { action: "custom", decision: "allow", text: "Run the migrations once, on staging only" }]);
});
