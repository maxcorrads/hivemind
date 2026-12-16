import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { HiveError, type Agent } from "../shared/types.ts";
import { completeSettings, templateResume, type RecordedLaunchesView, type TemplateLaunchSettings } from "../shared/recorded-launch.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
import { updateRows } from "./test-fixtures.ts";

// What a worker started from a template last ran (#482, docs/worker-templates.md#resuming-a-template-worker): the
// apps' resumes read it from `GET /api/ui/agents/recorded-launches` and record theirs with
// `POST /api/ui/agents/:id/resumed-launch`; `whoami` and the relaunch checks read the profile it runs with. No server,
// socket or CLI is started: the test plays Hivemind Server.app by taking the queue's commands and answering them.

const URL = "http://127.0.0.1:7520";
const contract = { objective: "Build a settings view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], dependencies: [],
  evidenceSeqs: [] };
const status = (code: number) => (error: unknown) => error instanceof HiveError && error.status === code;

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-recorded-launches-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 });
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const app = createApp(hive);
  const human = hive.identity.getAgent("human");
  const project = hive.projects.createProject(human, { name: "Project", slug: "project", worktree: dir });
  hive.projects.updateProject(human, project.slug, { maxPermissionProfile: "full" });
  const brain = hive.identity.join({ role: "brain", project: project.slug });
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
    return command as Extract<NonNullable<ReturnType<typeof hive.launcherQueue.next>>, { kind: typeof kind }>;
  };
  const event = (actor: Agent, taskId: string, action: unknown) => hive.tasks.event(actor, taskId,
    { requestId: randomUUID(), expectedRevision: hive.tasks.get(human, taskId).revision, action });
  /** A brain's worker, launched by Server.app, joined and working on its task. */
  const requested = () => {
    const { task } = hive.workerOrchestration.request(brain.agent, { requestId: randomUUID(), template: "codex", contract });
    const launch = take("launch");
    if (launch.kind !== "launch") throw new Error("launch");
    hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
    const joined = hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(launch.command)![0] });
    event(joined.agent, task.id, { type: "accept" });
    return { worker: joined.agent, token: joined.token, taskId: task.id };
  };
  const view = () => hive.workerOrchestration.recordedLaunches();
  /** What `whoami` tells the worker of its profile. */
  const whoami = async (token: string) => (await (await app.request("/api/agent/me", { headers: { authorization: `Bearer ${token}` } }))
    .json() as { you: { permissionProfile?: string } }).you.permissionProfile;
  return { hive, app, human, project, brain, account, template, edit, take, event, requested, view, whoami };
}

const ran = (patch: Partial<TemplateLaunchSettings> = {}): TemplateLaunchSettings => ({ revision: 1, software: "codex", model: "gpt-6-sol",
  effort: "high", extraFlags: "--search", permissionProfile: "read-only", accountId: null, ...patch });

test("each template worker's launch records the settings it ran; the view adds its template now, for Human only", async t => {
  const f = fixture(t);
  const recorded = ran({ accountId: f.account.id });
  // A brain's worker, and one Human started From a template…, which has no launch request.
  const { worker } = f.requested();
  const response = await f.app.request(`/api/ui/worker-templates/${f.template.id}/reserve`,
    { method: "POST", body: JSON.stringify({ label: "By hand", revision: 1 }), headers: { "content-type": "application/json" } });
  assert.equal(response.status, 201);
  const { ticket } = await response.json() as { ticket: string };
  const byHand = f.hive.identity.join({ role: "worker", claim: ticket }).agent;
  const fixed = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.project.slug }).agent;

  const first = f.view();
  assert.deepEqual(Object.keys(first.workers).sort(), [worker.id, byHand.id].sort(), "workers started from a template only");
  assert.deepEqual(first.workers[worker.id]!.recorded && { ...first.workers[worker.id]!.recorded, at: 0 },
    { ...recorded, at: 0, source: "launch" });
  assert.equal(first.workers[byHand.id]!.recorded?.source, "reservation");
  for (const id of [worker.id, byHand.id]) {
    assert.deepEqual(completeSettings(first.workers[id]!.recorded), recorded);
    assert.deepEqual([first.workers[id]!.label, first.workers[id]!.current], ["Codex", recorded]);
  }
  assert.equal(first.workers[fixed.id], undefined);

  // Edited since: the record stays what ran, and the template says what it is now.
  f.edit({ model: "gpt-6-terra", extraFlags: "", permissionProfile: "development", accountId: null });
  const edited = f.view().workers[worker.id]!;
  assert.deepEqual(completeSettings(edited.recorded), recorded);
  assert.deepEqual(edited.current, ran({ revision: 2, model: "gpt-6-terra", extraFlags: "", permissionProfile: "development" }));
  assert.deepEqual(templateResume(edited).changed, { recorded: 1, current: 2 });

  // Served over the UI API to Human only: never to an agent's key, nor to another site.
  const served = await f.app.request("/api/ui/agents/recorded-launches");
  assert.equal(served.status, 200);
  assert.deepEqual(await served.json() as RecordedLaunchesView, f.view());
  assert.equal((await f.app.request("/api/ui/agents/recorded-launches", { headers: { authorization: `Bearer ${f.brain.token}` } })).status, 403);
  assert.equal((await f.app.request("/api/ui/agents/recorded-launches", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  f.hive.identity.archiveTaskWorker(byHand.id);
  assert.equal(f.view().workers[byHand.id], undefined, "an archived worker is not resumed");
});

test("only a launch Server.app confirmed counts: one dispatched, or called off before it started, never replaces what ran", async t => {
  const f = fixture(t);
  const { worker, taskId } = f.requested();
  f.event(worker, taskId, { type: "block", needed: "git push was refused by the sandbox", reason: "permission" });
  const relaunch = await f.hive.workerOrchestration.relaunch(f.brain.agent,
    { requestId: randomUUID(), worker: worker.name, permissionProfile: "full" }, async () => ({}));
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  const again = f.take("launch");
  // Dispatched, not confirmed: the session that ran (since closed) is still the last one.
  assert.equal(f.view().workers[worker.id]!.recorded?.permissionProfile, "read-only");
  assert.equal(f.hive.workerOrchestration.sessionProfile(worker), "read-only");
  // Called off before it was confirmed: it never ran.
  f.hive.launcherQueue.kill(relaunch.request.id);
  assert.equal(f.hive.launcherQueue.get(relaunch.request.id).state, "cancelled");
  assert.equal(f.view().workers[worker.id]!.recorded?.permissionProfile, "read-only");
  assert.equal(f.hive.launcherQueue.startedLaunch(worker.id)?.profile, "read-only");
  assert.ok(again.kind === "launch");
  // A confirmed relaunch is what the session runs, a wider profile included, even with the maximum lowered since.
  const second = await f.hive.workerOrchestration.relaunch(f.brain.agent,
    { requestId: randomUUID(), worker: worker.name, permissionProfile: "full" }, async () => ({}));
  for (let command = f.hive.launcherQueue.next(URL); command; command = f.hive.launcherQueue.next(URL)) {
    if (command.kind === "kill") { f.hive.launcherQueue.result(command.id, { status: "killed" }); continue; }
    f.hive.launcherQueue.result(command.id, { status: "launched", session: command.session });
    break;
  }
  assert.equal(f.hive.launcherQueue.get(second.request.id).state, "launched");
  f.hive.projects.updateProject(f.human, f.project.slug, { maxPermissionProfile: "read-only" });
  const entry = f.view().workers[worker.id]!;
  assert.equal(templateResume(entry).settings?.permissionProfile, "full", "Human's resume is not capped by the maximum");
  assert.equal(f.hive.workerOrchestration.sessionProfile(worker), "full", "what whoami tells it");
});

test("a resume from the apps is recorded, and whoami, the relaunch checks and the next resume read it", async t => {
  const f = fixture(t);
  const { worker, token } = f.requested();
  assert.equal(await f.whoami(token), "read-only");
  // Human resumed it with the template's current settings, after an edit.
  f.edit({ model: "gpt-6-terra", permissionProfile: "development" });
  const resumed = ran({ revision: 2, model: "gpt-6-terra", permissionProfile: "development" });
  const post = (body: unknown, headers: Record<string, string> = {}) => f.app.request(`/api/ui/agents/${worker.id}/resumed-launch`,
    { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
  const answer = await post(resumed);
  assert.equal(answer.status, 200);
  assert.equal(((await answer.json()) as { recorded: { source: string } }).recorded.source, "resume");
  assert.equal(await f.whoami(token), "development", "whoami tells it the profile it runs with now");
  assert.equal(f.hive.workerOrchestration.sessionProfile(worker), "development", "and so do the relaunch checks");
  const entry = f.view().workers[worker.id]!;
  assert.deepEqual([completeSettings(entry.recorded), templateResume(entry).changed], [resumed, null], "its next resume starts there");

  // Human's only, for a worker started from a template, with every setting.
  assert.equal((await post(resumed, { authorization: `Bearer ${token}` })).status, 403);
  assert.equal((await post({ ...resumed, permissionProfile: "root" })).status, 400);
  assert.equal((await post({ ...resumed, accountId: undefined })).status, 400);
  const fixed = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.project.slug }).agent;
  assert.throws(() => f.hive.workerOrchestration.recordResume(f.human, fixed.id, resumed), status(404));
  assert.throws(() => f.hive.workerOrchestration.recordResume(worker, worker.id, resumed), status(403));
});

test("a launch recorded before resumes read the record is rebuilt only from its own revision; else Human chooses", t => {
  const f = fixture(t);
  const { worker } = f.requested();
  const older = JSON.stringify({ id: f.template.id, label: "Codex", revision: 1, software: "codex", model: "gpt-6-sol", effort: "high" });
  updateRows(f.hive, "launch_requests", { template_snapshot: older }, { agent_id: worker.id });
  updateRows(f.hive, "agents", { template_snapshot: older }, { id: worker.id });
  // Still revision 1: its CLI flags and account are that revision's, its profile the session's.
  assert.deepEqual(completeSettings(f.view().workers[worker.id]!.recorded), ran({ accountId: f.account.id }));
  // The template moved on: nothing is borrowed from revision 2, so the card waits for Human's choice.
  f.edit({ extraFlags: "", accountId: null });
  const entry = f.view().workers[worker.id]!;
  assert.equal(entry.recorded?.extraFlags, undefined);
  assert.equal(entry.recorded?.permissionProfile, "read-only", "the session's profile is known");
  assert.deepEqual([templateResume(entry).settings, templateResume(entry).partial], [null, true]);
  assert.equal(templateResume(entry, { useCurrent: true }).settings?.revision, 2);
  // Hivemind 0.11.0 recorded the template's id and label only.
  updateRows(f.hive, "launch_requests", { template_snapshot: JSON.stringify({ id: f.template.id, label: "Codex" }) }, { agent_id: worker.id });
  assert.deepEqual(f.view().workers[worker.id]!.recorded && { ...f.view().workers[worker.id]!.recorded, at: 0 },
    { permissionProfile: "read-only", at: 0, source: "launch" });
});
