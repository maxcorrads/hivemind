import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { HiveError } from "../shared/types.ts";
import { updateRows } from "./test-fixtures.ts";
import { WORKER_TEMPLATE_LIMITS, type WorkerTemplate, type WorkerTemplateSpec } from "../shared/worker-templates.ts";

// Worker templates (Phase A1, #276): Human-only CRUD over HTTP. In-process only: no server or socket is started.

const spec = (patch: Partial<WorkerTemplateSpec> = {}): WorkerTemplateSpec => ({
  label: "Codex senior", description: "Backend and API work that needs care.", software: "codex2", model: "gpt-6-sol",
  effort: "high", extraFlags: "", environment: { TOOL_DISABLE_CACHE: "1" }, secretNames: ["GITHUB_TOKEN"],
  seniority: "senior", focus: "backend", maxConcurrent: 2, enabled: true, ...patch,
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-worker-templates-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const app = createApp(hive);
  t.after(async () => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const call = async (method: string, url: string, body?: unknown) => {
    const response = await app.request(url, { method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, json: await response.json() as Record<string, any> };
  };
  const events: string[] = [];
  hive.bus.on("worker-templates", event => events.push(event.projectId));
  const project = hive.projects.listProjects()[0]!;
  return { hive, call, events, project };
}

test("Human creates, lists, edits and deletes a project's templates, with revisions", async t => {
  const { call, events, project } = fixture(t);
  const created = await call("POST", `/api/ui/projects/${project.slug}/worker-templates`, { slug: "codex-senior", spec: spec() });
  assert.equal(created.status, 201);
  const template = created.json as WorkerTemplate;
  assert.equal(template.revision, 1);
  assert.equal(template.projectId, project.id);
  assert.deepEqual(template.spec, { ...spec(), permissionProfile: "development" }, "a new template gets the Development profile");

  const listed = await call("GET", `/api/ui/projects/${project.id}/worker-templates`);
  assert.deepEqual(listed.json.templates, [template]);

  const edited = await call("PUT", `/api/ui/worker-templates/${template.id}`,
    { expectedRevision: 1, slug: "codex-review", spec: spec({ maxConcurrent: 4 }) });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.revision, 2);
  assert.equal(edited.json.slug, "codex-review");
  assert.equal(edited.json.spec.maxConcurrent, 4);

  const stale = await call("PUT", `/api/ui/worker-templates/${template.id}`, { expectedRevision: 1, spec: spec() });
  assert.equal(stale.status, 409);
  assert.equal((await call("DELETE", `/api/ui/worker-templates/${template.id}?revision=1`)).status, 409);
  assert.equal((await call("DELETE", `/api/ui/worker-templates/${template.id}?revision=2`)).status, 200);
  assert.deepEqual((await call("GET", `/api/ui/projects/${project.slug}/worker-templates`)).json.templates, []);
  assert.deepEqual(events, [project.id, project.id, project.id], "one event per committed change");
});

test("invalid templates are refused with the field and reason, never the value", async t => {
  const { call, project } = fixture(t);
  const url = `/api/ui/projects/${project.slug}/worker-templates`;
  const cases: Array<[unknown, RegExp]> = [
    [{ slug: "Bad Slug", spec: spec() }, /slug/],
    [{ slug: "a", spec: spec({ software: "codex; rm -rf ~" }) }, /spec\.software: Software must be one command/],
    [{ slug: "a", spec: spec({ extraFlags: "--x $(whoami)" }) }, /spec\.extraFlags: CLI flags cannot include shell metacharacters/],
    [{ slug: "a", spec: spec({ environment: { PATH: "/tmp" } }) }, /spec\.environment: .*PATH belongs to the shell/],
    [{ slug: "a", spec: spec({ secretNames: ["HIVEMIND_TOKEN"] }) }, /spec\.secretNames: HIVEMIND_TOKEN/],
    [{ slug: "a", spec: spec({ secretNames: ["TOKEN", "token"] }) }, /named twice/],
    [{ slug: "a", spec: spec({ environment: { TOKEN: "x" }, secretNames: ["TOKEN"] }) }, /both a secret and an environment variable/],
    [{ slug: "a", spec: spec({ maxConcurrent: 0 }) }, /spec\.maxConcurrent/],
    [{ slug: "a", spec: { ...spec(), secrets: { GITHUB_TOKEN: "sk-live-secret" } } }, /spec/],
  ];
  for (const [body, message] of cases) {
    const refused = await call("POST", url, body);
    assert.equal(refused.status, 400, JSON.stringify(refused.json));
    assert.match(refused.json.error, message);
    assert.doesNotMatch(refused.json.error, /rm -rf|whoami|sk-live-secret|\/tmp/, "values are never echoed");
  }
});

test("slugs are unique per project and a project has a bounded number of templates", async t => {
  const { hive, call, project } = fixture(t);
  const url = `/api/ui/projects/${project.slug}/worker-templates`;
  assert.equal((await call("POST", url, { slug: "one", spec: spec() })).status, 201);
  assert.equal((await call("POST", url, { slug: "one", spec: spec() })).status, 409);
  const other = hive.projects.createProject(hive.identity.getAgent("human"), { name: "Beta", slug: "beta" });
  assert.equal((await call("POST", `/api/ui/projects/${other.slug}/worker-templates`, { slug: "one", spec: spec() })).status, 201);
  for (let i = 1; i < WORKER_TEMPLATE_LIMITS.perProject; i++) assert.equal((await call("POST", url, { slug: `t${i}`, spec: spec() })).status, 201);
  assert.equal((await call("POST", url, { slug: "overflow", spec: spec() })).status, 429);
});

test("only Human manages templates, and deleting a project deletes its templates", async t => {
  const { hive, project } = fixture(t);
  const human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" }).agent;
  const isForbidden = (error: unknown) => error instanceof HiveError && error.status === 403;
  assert.throws(() => hive.workerTemplates.create(brain, project.id, { slug: "x", spec: spec() }), isForbidden);
  const other = hive.projects.createProject(human, { name: "Gamma", slug: "gamma" });
  hive.workerTemplates.create(human, other.id, { slug: "x", spec: spec() });
  hive.projects.deleteProject(human, other.slug);
  assert.deepEqual(hive.workerTemplates.list(other.id), []);
});

test("a pinned account must exist, match Software's driver and leave the template's variables and secrets clear", async t => {
  const { hive, call, project } = fixture(t);
  const human = hive.identity.getAgent("human");
  const codex = hive.accounts.create(human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  const claude = hive.accounts.create(human, { driver: "claude", label: "Claude work", homePath: "~/.claude-work", shadowPath: "" });
  const url = `/api/ui/projects/${project.slug}/worker-templates`;
  const cases: Array<[WorkerTemplateSpec, RegExp]> = [
    [spec({ software: "codex", accountId: "missing" }), /account_unknown: /],
    [spec({ software: "codex", accountId: claude.id }), /account_driver_mismatch: Pin an account only when Software is exactly codex or claude\./],
    [spec({ software: "codex2", accountId: codex.id }), /account_driver_mismatch/],
    [spec({ software: "codex", environment: { CODEX_HOME: "/elsewhere" }, accountId: codex.id }),
      /account_env_conflict: CODEX_HOME is managed by the account Codex work; remove it\./],
    [spec({ software: "claude", model: "", effort: "", environment: {}, secretNames: ["anthropic_api_key"], accountId: claude.id }),
      /account_env_conflict: anthropic_api_key is managed by the account Claude work/],
  ];
  for (const [template, message] of cases) {
    const refused = await call("POST", url, { slug: "pinned", spec: template });
    assert.equal(refused.status, 400, JSON.stringify(refused.json));
    assert.match(refused.json.error, message);
  }
  const pinned = await call("POST", url, { slug: "pinned", spec: spec({ software: "codex", model: "", effort: "", environment: {}, accountId: codex.id }) });
  assert.equal(pinned.status, 201, JSON.stringify(pinned.json));
  assert.equal(pinned.json.spec.accountId, codex.id);
});

test("a template saved without accountId reads back unchanged, and a cleared pin is stored as null", async t => {
  const { hive, call, project } = fixture(t);
  const human = hive.identity.getAgent("human");
  const codex = hive.accounts.create(human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  const created = hive.workerTemplates.create(human, project.id, { slug: "policy", spec: spec({ software: "codex", model: "", effort: "", environment: {} }) });
  assert.deepEqual(hive.workerTemplates.get(created.id).spec,
    spec({ software: "codex", model: "", effort: "", environment: {}, permissionProfile: "development" }));
  const pinned = await call("PUT", `/api/ui/worker-templates/${created.id}`,
    { expectedRevision: 1, spec: spec({ software: "codex", model: "", effort: "", environment: {}, accountId: codex.id }) });
  assert.equal(pinned.status, 200, JSON.stringify(pinned.json));
  const cleared = await call("PUT", `/api/ui/worker-templates/${created.id}`,
    { expectedRevision: 2, spec: spec({ software: "codex", model: "", effort: "", environment: {}, accountId: null }) });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
  assert.equal(cleared.json.spec.accountId, null);
});

test("a template keeps the permission profile it is saved with, and one saved before profiles is unmanaged", async t => {
  const { hive, call, project } = fixture(t);
  const url = `/api/ui/projects/${project.slug}/worker-templates`;
  for (const permissionProfile of ["read-only", "development", "full", "unmanaged"] as const) {
    const created = await call("POST", url, { slug: permissionProfile, spec: spec({ permissionProfile }) });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.spec.permissionProfile, permissionProfile);
  }
  const refused = await call("POST", url, { slug: "wide", spec: { ...spec(), permissionProfile: "everything" } });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /spec\.permissionProfile/);

  // An edit that leaves the profile out keeps it; one that names it changes it.
  const full = (await call("GET", url)).json.templates.find((template: WorkerTemplate) => template.slug === "full") as WorkerTemplate;
  const kept = await call("PUT", `/api/ui/worker-templates/${full.id}`, { expectedRevision: 1, spec: spec({ maxConcurrent: 3 }) });
  assert.equal(kept.json.spec.permissionProfile, "full");
  const narrowed = await call("PUT", `/api/ui/worker-templates/${full.id}`, { expectedRevision: 2, spec: spec({ permissionProfile: "read-only" }) });
  assert.equal(narrowed.json.spec.permissionProfile, "read-only");

  // A spec stored before profiles has no field: it reads as unmanaged, and an edit that says nothing keeps it so.
  const before = hive.workerTemplates.create(hive.identity.getAgent("human"), project.id, { slug: "before", spec: spec() });
  const { permissionProfile: _profile, ...stored } = before.spec;
  updateRows(hive.db, "worker_templates", { spec: JSON.stringify(stored) }, { id: before.id });
  assert.equal(hive.workerTemplates.get(before.id).spec.permissionProfile, "unmanaged");
  const edited = await call("PUT", `/api/ui/worker-templates/${before.id}`, { expectedRevision: 1, spec: spec({ focus: "api" }) });
  assert.equal(edited.json.spec.permissionProfile, "unmanaged");
});

test("a managed profile refuses CLI flags that set permissions themselves; an unmanaged template may pass them", async t => {
  const { call, project } = fixture(t);
  const url = `/api/ui/projects/${project.slug}/worker-templates`;
  const cases: Array<[Partial<WorkerTemplateSpec>, RegExp]> = [
    [{ software: "codex", extraFlags: "--sandbox danger-full-access" }, /CLI flags set permissions themselves \(--sandbox\)/],
    [{ software: "codex", extraFlags: "-a never" }, /\(-a\)/],
    [{ software: "codex", extraFlags: "--dangerously-bypass-approvals-and-sandbox" }, /--dangerously-bypass-approvals-and-sandbox/],
    [{ software: "claude", model: "", effort: "", extraFlags: "--dangerously-skip-permissions" }, /--dangerously-skip-permissions/],
    [{ software: "claude", model: "", effort: "", extraFlags: "--permission-mode=plan" }, /\(--permission-mode\)/],
    [{ software: "agent", model: "", effort: "", extraFlags: "--force" }, /\(--force\)/],
  ];
  for (const [patch, message] of cases) {
    const refused = await call("POST", url, { slug: "flags", spec: spec({ ...patch, permissionProfile: "development" }) });
    assert.equal(refused.status, 400, JSON.stringify(refused.json));
    assert.match(refused.json.error, message);
    assert.match(refused.json.error, /choose the Unmanaged permission profile/);
    const allowed = await call("POST", url, { slug: "flags", spec: spec({ ...patch, permissionProfile: "unmanaged" }) });
    assert.equal(allowed.status, 201, JSON.stringify(allowed.json));
    assert.equal((await call("DELETE", `/api/ui/worker-templates/${allowed.json.id}?revision=1`)).status, 200);
  }
  // Keeping a managed profile while adding such a flag is refused too.
  const created = await call("POST", url, { slug: "kept", spec: spec({ software: "codex", permissionProfile: "full" }) });
  const { permissionProfile: _profile, ...withoutProfile } = spec({ software: "codex", extraFlags: "--full-auto" });
  const refused = await call("PUT", `/api/ui/worker-templates/${created.json.id}`, { expectedRevision: 1, spec: withoutProfile });
  assert.equal(refused.status, 400, JSON.stringify(refused.json));
  assert.match(refused.json.error, /--full-auto/);
});
