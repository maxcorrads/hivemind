import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act, useEffect } from "react";
import { Hive } from "../src/server/hive.ts";
import { createApp } from "../src/server/app.ts";
import type { Project } from "../src/shared/types.ts";

// The project settings sheet's Permission maximum (#426, docs/worker-templates.md#permissions).

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { ProjectSettingsSheet, rulesSummary, templatesSummary } = await import("./ProjectSheets.tsx");
const { useProjectSheets } = await import("./use-sheets.ts");
after(() => window.happyDOM.close());

/** The sheet as App opens it: the form state from useProjectSheets, filled from the project. */
function Harness({ project, onClosed, onError }: { project: Project; onClosed: () => void; onError: (error: string) => void }) {
  const form = useProjectSheets(null, { createIn: null, setCreateIn: () => {} });
  useEffect(() => form.editProject(project), []);
  useEffect(() => { if (form.editingProject === null) onClosed(); }, [form.editingProject]);
  return form.editingProject
    ? <ProjectSettingsSheet form={form} project={form.editingProject} projectId={project.id} name={project.name} agents={[]} onWorkerTemplates={() => {}} onAuthorizationRules={() => {}}
      refreshSnap={async () => {}} setErr={onError} />
    : null;
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "project-settings-ui-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const app = createApp(hive);
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    return app.request(url, init);
  });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host as unknown as Element);
  let closed = 0;
  const errors: string[] = [];
  t.after(async () => { await act(async () => root.unmount()); host.remove(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  const open = async () => {
    const project = hive.projects.listProjects()[0]!;
    await act(async () => root.render(<Harness key={Math.random()} project={project} onClosed={() => { closed++; }}
      onError={error => { errors.push(error); }} />));
    await settle();
  };
  const select = () => Array.from(host.querySelectorAll("label"))
    .find(label => label.firstChild?.textContent?.trim() === "Permission maximum")!.querySelector("select")!;
  const help = () => host.querySelector("#project-permission-help")!.textContent!;
  const choose = async (value: string) => {
    const control = select();
    await act(async () => {
      control.value = value;
      control.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    });
  };
  const submit = async () => {
    const form = host.querySelector("form")!;
    await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
    await settle();
  };
  return { hive, open, select, help, choose, submit, closed: () => closed, errors: () => errors };
}

test("the Permission maximum starts at Read-only, says what a brain may do at each level, and saves with the project", async t => {
  const f = await fixture(t);
  await f.open();
  assert.deepEqual(Array.from(f.select().options).map(option => [option.value, option.textContent]),
    [["read-only", "Read-only (brains widen nothing)"], ["development", "Development"], ["full", "Full"]]);
  assert.equal(f.select().value, "read-only", "a project starts at the narrowest maximum");
  assert.equal(f.select().getAttribute("aria-describedby"), "project-permission-help");
  assert.match(f.help(), /^When a worker blocks on a permission, its brain asks you\./);
  assert.match(f.help(), /Launch agent offers the profiles up to this one, and Unmanaged\.$/);
  await f.choose("full");
  assert.match(f.help(), /any wider profile, Full included, without asking you/);
  await f.choose("development");
  assert.match(f.help(), /with the Development profile without asking you\. For Full it asks\./);
  const before = f.closed();
  await f.submit();
  assert.equal(f.closed(), before + 1, "the sheet closes once saved");
  const saved = f.hive.projects.listProjects()[0]!;
  assert.equal(saved.maxPermissionProfile, "development");
  assert.deepEqual(f.errors(), []);

  // Opened again, it shows the saved maximum.
  await f.open();
  assert.equal(f.select().value, "development");
});

test("a save that leaves the maximum alone sends none, and a stale sheet cannot put back a maximum lowered elsewhere", async t => {
  const f = await fixture(t);
  const bodies: Array<Record<string, unknown>> = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return fetch(url, init);
  });
  const human = f.hive.identity.getAgent("human");
  const slug = f.hive.projects.listProjects()[0]!.slug;
  f.hive.projects.updateProject(human, slug, { maxPermissionProfile: "full" });
  await f.open();
  await f.submit();
  assert.equal(bodies.at(-1)!.maxPermissionProfile, undefined, "an unchanged maximum is not sent");
  assert.equal(f.hive.projects.listProjects()[0]!.maxPermissionProfile, "full");

  // This sheet read Full; another window lowers it to Read-only; this one then picks Development.
  await f.open();
  f.hive.projects.updateProject(human, slug, { maxPermissionProfile: "read-only" });
  await f.choose("development");
  await f.submit();
  assert.deepEqual([bodies.at(-1)!.maxPermissionProfile, bodies.at(-1)!.expectedMaxPermissionProfile], ["development", "full"]);
  assert.match(f.errors().at(-1)!, /The permission maximum was changed elsewhere; open Project settings again/);
  assert.equal(f.hive.projects.listProjects()[0]!.maxPermissionProfile, "read-only", "the lowered maximum stays");
});

test("the sheet is headed with the project's name, and What agents may do sums up its rules and templates", async t => {
  const f = await fixture(t);
  const human = f.hive.identity.getAgent("human");
  const project = f.hive.projects.listProjects()[0]!;
  const heading = () => document.querySelector("form.sheet h2")!.textContent;
  const summaries = () => Array.from(document.querySelectorAll("section.settings-section button.settings-summary"))
    .map(button => button.textContent);
  await f.open();
  assert.equal(heading(), `${project.name} · Settings`);
  assert.equal(document.querySelector("section.settings-section h3")!.textContent, "What agents may do");
  assert.deepEqual(summaries(), ["Authorization rulesNo rules: agents ask you first", "Worker templatesNone"]);

  f.hive.authorization.update(human, project.id, { expectedRevision: 0, rules: [
    { action: "deploy_non_production", decision: "allow" }, { action: "custom", decision: "ask", text: "Touch the production database" },
    { action: "push_branch", decision: "allow" }] });
  const spec = { label: "Codex senior", description: "Backend work.", software: "codex", model: "", effort: "", extraFlags: "",
    environment: {}, secretNames: [], seniority: "senior" as const, focus: "backend", maxConcurrent: 2, enabled: true };
  f.hive.workerTemplates.create(human, project.id, { slug: "codex-senior", spec: { ...spec, permissionProfile: "development" } });
  f.hive.workerTemplates.create(human, project.id, { slug: "codex-free", spec: { ...spec, label: "Codex free", permissionProfile: "unmanaged" } });
  f.hive.workerTemplates.create(human, project.id, { slug: "codex-read", spec: { ...spec, label: "Codex read", permissionProfile: "read-only" } });
  await f.open();
  assert.deepEqual(summaries(), ["Authorization rules3 rules", "Worker templates3, 1 Unmanaged"]);
});

test("each summary says only what it read: a failed or pending read never shows a count, and one failing leaves the other", () => {
  assert.equal(rulesSummary({ state: "loading" }), "…");
  assert.equal(rulesSummary({ state: "failed" }), "could not be loaded", "not 'No rules: agents ask you first'");
  assert.equal(rulesSummary({ state: "ready", value: 0 }), "No rules: agents ask you first");
  assert.equal(rulesSummary({ state: "ready", value: 1 }), "1 rule");
  assert.equal(templatesSummary({ state: "failed" }), "could not be loaded");
  assert.equal(templatesSummary({ state: "ready", value: { templates: 2, unmanaged: 0 } }), "2");
});
