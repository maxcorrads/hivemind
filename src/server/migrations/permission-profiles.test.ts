import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive, hashToken } from "../hive.ts";
import { LauncherQueueCipher } from "../launcher-queue-crypto.ts";
import { insertRow, listRows, rerunMigration } from "../test-fixtures.ts";
import type { WorkerTemplateSpec } from "../../shared/worker-templates.ts";
import { applyMigrations, MIGRATIONS } from "./index.ts";
import { hasColumn } from "./schema.ts";

// Migration permission_profiles (#426, docs/worker-templates.md#permissions): a home the previous release left keeps
// launching exactly as before, and every project starts with the narrowest maximum.

const VERSION = MIGRATIONS.find(migration => migration.name === "permission_profiles")!.version;
const SERVER = "http://127.0.0.1:7520";
const spec = (overrides: Partial<WorkerTemplateSpec> = {}): WorkerTemplateSpec => ({ label: "Worker", description: "Task work",
  software: "codex", model: "", effort: "", extraFlags: "", environment: {}, secretNames: [], seniority: "mid", focus: "",
  maxConcurrent: 4, enabled: true, ...overrides });

function previousHome(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-permission-profiles-migration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.db");
  const db = new DatabaseSync(file);
  applyMigrations(db, { target: VERSION - 1, validate: false });
  const cipher = new LauncherQueueCipher(dir, false);
  const at = Date.now() - 60_000;
  insertRow(db, "projects", { id: "p1", slug: "project", name: "Project", worktree: dir, created_at: at });
  insertRow(db, "projects", { id: "p2", slug: "other", name: "Other", worktree: null, created_at: at });
  insertRow(db, "agents", { id: "b1", name: "Atlas", role: "brain", token_hash: "hash-b1", online: 0, last_seen_at: at, created_at: at,
    inbox_cursor: 0, project_id: "p1" });
  const template = (id: string, overrides: Partial<WorkerTemplateSpec> = {}, revision = 1) => insertRow(db, "worker_templates",
    { id, project_id: "p1", slug: id, spec: JSON.stringify(spec(overrides)), revision, created_at: at, updated_at: at });
  /** A brain's request queued before the upgrade, with its ticket sealed as the previous release did. */
  const queued = (templateId: string) => {
    const id = randomUUID(), ticket = `hmc_${randomBytes(24).toString("hex")}`;
    insertRow(db, "agents", { id: `w-${templateId}`, name: `Forge-${templateId}`, role: "worker", token_hash: `hash-w-${templateId}`, online: 0,
      last_seen_at: at, created_at: at, inbox_cursor: 0, project_id: "p1", seniority: "mid", template_id: templateId,
      pending_until: Date.now() + 30 * 60_000, claim_hash: hashToken(ticket), reserved_by_brain_id: "b1" });
    insertRow(db, "launch_requests", { id, project_id: "p1", brain_id: "b1", template_id: templateId,
      template_snapshot: JSON.stringify({ id: templateId, label: "Worker" }), agent_id: `w-${templateId}`, ticket_hash: hashToken(ticket),
      state: "approved", reason: "Test task", requested_at: at });
    insertRow(db, "launcher_commands", { id: randomUUID(), request_id: id, kind: "launch", state: "queued",
      payload: cipher.seal({ ticket }), created_at: at, updated_at: at });
    return id;
  };
  const upgrade = () => applyMigrations(db, { target: VERSION }).map(migration => migration.name);
  const open = () => {
    db.close();
    const hive = new Hive(file);
    t.after(() => hive.db.close());
    return hive;
  };
  return { db, template, queued, upgrade, open };
}

test("every existing template becomes Unmanaged with nothing else changed, and every project starts at Read-only", t => {
  const home = previousHome(t), { db } = home;
  home.template("t-codex", { extraFlags: "--dangerously-bypass-approvals-and-sandbox" }, 3);
  home.template("t-claude", { software: "claude", model: "opus" });
  home.template("t-off", { software: "agent", enabled: false });
  const before = listRows(db, "worker_templates", { orderBy: "id" });
  assert.equal(hasColumn(db, "projects", "max_permission_profile"), false);

  assert.deepEqual(home.upgrade(), ["permission_profiles"]);
  assert.deepEqual(listRows(db, "worker_templates", { orderBy: "id" }), before.map(row =>
    ({ ...row, spec: JSON.stringify({ ...JSON.parse(String(row.spec)), permissionProfile: "unmanaged" }) })),
    "the profile is added to each spec; revision, timestamps and every other setting stay");
  assert.deepEqual(listRows(db, "projects", { orderBy: "id" }).map(row => [row.id, row.max_permission_profile]),
    [["p1", "read-only"], ["p2", "read-only"]]);
  assert.ok(hasColumn(db, "launch_requests", "permission_profile") && hasColumn(db, "launch_requests", "launched_profile") &&
    hasColumn(db, "launch_requests", "block_event_id"));
  assert.throws(() => db.prepare("UPDATE projects SET max_permission_profile = 'unmanaged' WHERE id = 'p1'").run(), /CHECK constraint/,
    "a maximum is a profile a brain can widen to");

  // Running it again changes nothing, and a template that already names a profile keeps it.
  db.prepare("UPDATE worker_templates SET spec = ? WHERE id = 't-off'").run(JSON.stringify(spec({ software: "agent", permissionProfile: "full" })));
  const after = listRows(db, "worker_templates", { orderBy: "id" });
  rerunMigration(db, "permission_profiles");
  assert.deepEqual(listRows(db, "worker_templates", { orderBy: "id" }), after);
});

test("a launch queued before the upgrade starts exactly as it would have, and records that it ran Unmanaged", t => {
  const home = previousHome(t);
  home.template("t-codex", { extraFlags: "--dangerously-bypass-approvals-and-sandbox" });
  const id = home.queued("t-codex");
  home.upgrade();
  const hive = home.open();
  const launch = hive.launcherQueue.next(SERVER);
  assert.ok(launch && launch.kind === "launch");
  // As every Codex launch now does, it reports its finished turns through notify (#463); nothing about permissions changes.
  assert.match(launch.command, /^HIVEMIND_ROLE='worker' codex -c 'notify=\[.*?, "hivemind"\]' --dangerously-bypass-approvals-and-sandbox '/,
    launch.command.slice(0, 120));
  assert.doesNotMatch(launch.command, / -s | -a never |claude-settings/);
  assert.deepEqual([hive.launcherQueue.get(id).launchedProfile, hive.launcherQueue.get(id).permissionProfile], ["unmanaged", null]);
  assert.equal(listRows(hive.db, "launch_requests", { where: { id } })[0]!.block_event_id, null, "only a relaunch answers a block");
  assert.equal(hive.workerTemplates.get("t-codex").spec.permissionProfile, "unmanaged");
  assert.equal(hive.projects.getProjectBySlug("project").maxPermissionProfile, "read-only");
});
