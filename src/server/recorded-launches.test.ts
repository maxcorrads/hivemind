import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import type { Agent } from "../shared/types.ts";
import type { TemplatePermissionProfile } from "../shared/permission-profiles.ts";
import { templateResume, type RecordedLaunchesView } from "../shared/recorded-launch.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
import { updateRows } from "./test-fixtures.ts";

// What a worker started from a template last ran (#482, docs/worker-templates.md#resuming-a-template-worker): the
// apps' resumes read it from `GET /api/ui/agents/recorded-launches`. No server, socket or CLI is started: the test
// plays Hivemind Server.app by taking the queue's commands and answering them.

const URL = "http://127.0.0.1:7520";
const contract = { objective: "Build a settings view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], dependencies: [],
  evidenceSeqs: [] };

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-recorded-launches-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 });
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const project = hive.projects.createProject(human, { name: "Project", slug: "project", worktree: dir });
  hive.projects.updateProject(human, project.slug, { maxPermissionProfile: "full" });
  const brain = hive.identity.join({ role: "brain", project: project.slug }).agent;
  const account = hive.accounts.create(human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  const spec = (patch: Partial<WorkerTemplateSpec> = {}): WorkerTemplateSpec => ({ label: "Codex", description: "Implement a task",
    software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "--search", environment: {}, secretNames: [], seniority: "mid",
    focus: "", maxConcurrent: 4, enabled: true, permissionProfile: "read-only", accountId: account.id, ...patch });
  const template = hive.workerTemplates.create(human, project.id, { slug: "codex", spec: spec() });
  const edit = (patch: Partial<WorkerTemplateSpec>) => hive.workerTemplates.update(human, template.id,
    { expectedRevision: hive.workerTemplates.get(template.id).revision, spec: spec(patch) });
  const take = (kind: "launch" | "kill") => {
    const command = hive.launcherQueue.next(URL);
    assert.ok(command && command.kind === kind, `expected a ${kind} command`);
    return command;
  };
  const event = (actor: Agent, taskId: string, action: unknown) => hive.tasks.event(actor, taskId,
    { requestId: randomUUID(), expectedRevision: hive.tasks.get(human, taskId).revision, action });
  /** A brain's worker, launched by Server.app, joined and working on its task. */
  const requested = () => {
    const { task } = hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: "codex", contract });
    const launch = take("launch");
    assert.equal(launch.kind, "launch");
    if (launch.kind !== "launch") throw new Error("launch");
    hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
    const worker = hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(launch.command)![0] }).agent;
    event(worker, task.id, { type: "accept" });
    return { worker, taskId: task.id };
  };
  const view = () => hive.workerOrchestration.recordedLaunches();
  return { hive, human, project, brain, account, template, edit, take, event, requested, view };
}

test("each template worker's launch records the settings it ran; the view adds its template now", async t => {
  const f = fixture(t);
  const ran = { revision: 1, software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "--search",
    permissionProfile: "read-only" as TemplatePermissionProfile, accountId: f.account.id };
  // A brain's worker, and one Human started From a template…, which has no launch request.
  const { worker } = f.requested();
  const response = await createApp(f.hive).request(`/api/ui/worker-templates/${f.template.id}/reserve`,
    { method: "POST", body: JSON.stringify({ label: "By hand", revision: 1 }), headers: { "content-type": "application/json" } });
  assert.equal(response.status, 201);
  const { ticket } = await response.json() as { ticket: string };
  const byHand = f.hive.identity.join({ role: "worker", claim: ticket }).agent;
  const fixed = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.project.slug }).agent;

  const first = f.view();
  assert.deepEqual(Object.keys(first.workers).sort(), [worker.id, byHand.id].sort(), "workers started from a template only");
  for (const id of [worker.id, byHand.id]) {
    assert.deepEqual(first.workers[id], { templateId: f.template.id, label: "Codex", recorded: { ...ran, templateProfile: "read-only" },
      current: ran });
  }
  assert.equal(first.workers[fixed.id], undefined);

  // Edited since: the record stays what ran, and the template says what it is now.
  f.edit({ model: "gpt-6-terra", extraFlags: "", permissionProfile: "development", accountId: null });
  const edited = f.view().workers[worker.id]!;
  assert.deepEqual(edited.recorded, { ...ran, templateProfile: "read-only" });
  assert.deepEqual(edited.current, { ...ran, revision: 2, model: "gpt-6-terra", extraFlags: "", permissionProfile: "development", accountId: null });
  assert.deepEqual(templateResume(edited)!.changed, { recorded: 1, current: 2 });

  // Human's only: served over the UI API, and an archived worker is not resumed.
  const served = await createApp(f.hive).request("/api/ui/agents/recorded-launches");
  assert.equal(served.status, 200);
  assert.deepEqual(await served.json() as RecordedLaunchesView, f.view());
  f.hive.identity.archiveTaskWorker(byHand.id);
  assert.equal(f.view().workers[byHand.id], undefined);
});

test("a relaunch's wider profile is what the session ran, and a resume keeps it: the project's maximum does not cap Human", async t => {
  const f = fixture(t);
  const { worker, taskId } = f.requested();
  f.event(worker, taskId, { type: "block", needed: "git push was refused by the sandbox", reason: "permission" });
  await f.hive.workerOrchestration.relaunch(f.brain, { requestId: randomUUID(), worker: worker.name, permissionProfile: "full" },
    async () => ({}));
  const kill = f.take("kill");
  f.hive.launcherQueue.result(kill.id, { status: "killed" });
  const again = f.take("launch");
  f.hive.launcherQueue.result(again.id, { status: "launched", session: again.kind === "launch" ? again.session : "" });

  const entry = f.view().workers[worker.id]!;
  assert.equal(entry.recorded?.permissionProfile, "full", "the session's profile, as its launch was handed out");
  assert.equal(entry.recorded?.templateProfile, "read-only");
  // The maximum limits what brains do on their own; Human's resume runs what the session ran.
  f.hive.projects.updateProject(f.human, f.project.slug, { maxPermissionProfile: "read-only" });
  assert.equal(templateResume(f.view().workers[worker.id]!)!.settings.permissionProfile, "full");
});

test("a launch recorded before resumes read the record takes the CLI flags, profile and account its template has", t => {
  const f = fixture(t);
  const { worker } = f.requested();
  const older = JSON.stringify({ id: f.template.id, label: "Codex", revision: 1, software: "codex", model: "gpt-6-sol", effort: "high" });
  updateRows(f.hive, "launch_requests", { template_snapshot: older }, { agent_id: worker.id });
  const entry = f.view().workers[worker.id]!;
  assert.deepEqual(entry.recorded, { revision: 1, software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "--search",
    permissionProfile: "read-only", templateProfile: "read-only", accountId: f.account.id });
  // Recorded before Hivemind kept the revision: the template's current settings, with nothing to switch to.
  updateRows(f.hive, "launch_requests", { template_snapshot: JSON.stringify({ id: f.template.id, label: "Codex" }) }, { agent_id: worker.id });
  const unknown = f.view().workers[worker.id]!;
  assert.equal(unknown.recorded, null);
  assert.deepEqual(templateResume(unknown)!.settings, unknown.current);
});
