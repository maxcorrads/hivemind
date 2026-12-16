import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { HiveError, type Agent } from "../shared/types.ts";
import { RELAUNCH_STARTUP_MS } from "./launcher-queue.ts";
import type { CliConversation } from "../shared/cli-conversations.ts";
import type { LaunchPermissionsView, PermissionProfile, TemplatePermissionProfile } from "../shared/permission-profiles.ts";
import { BLOCK_REASON_LABELS, type TaskEnvelope } from "../shared/tasks.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
import { codexMcpOverrides } from "../shared/launch-prompt.ts";
import { remoteHivemindMcp } from "../shared/hosts.ts";
import { packageVersion } from "../shared/package-root.ts";
import { cliHome, type ConversationFinder } from "./services/worker-orchestration.ts";
import { listRows } from "./test-fixtures.ts";

// CLI permission profiles (#426): a template's profile in the launch a brain requests, the project's maximum, the
// block reason, and the brain's relaunch of a blocked worker with a wider profile. No server, socket or CLI is started:
// the test plays Hivemind Server.app by taking the queue's commands and answering them.

const URL = "http://127.0.0.1:7520";
const CONVERSATION = "0199a213-81c0-7800-8aa1-bbab2a035a53";
const CODEX_MCP = "-c mcp_servers.hivemind.default_tools_approval_mode=approve";
/** Hivemind's approval mode, and the profile its MCP process learns (docs/worker-templates.md#launch-agent). */
const codexTools = (profile: string) => `${CODEX_MCP} -c mcp_servers.hivemind.env.HIVEMIND_PERMISSION_PROFILE=${profile}`;
const CODEX_DEVELOPMENT = `-s workspace-write -c sandbox_workspace_write.network_access=true -c 'sandbox_workspace_write.writable_roots=[".git"]' -a never ${codexTools("development")}`;
const spec = (software: string, permissionProfile?: TemplatePermissionProfile, patch: Partial<WorkerTemplateSpec> = {}): WorkerTemplateSpec => ({
  label: `${software} worker`, description: "Implement a task", software, model: "", effort: "", extraFlags: "", environment: {},
  secretNames: [], seniority: "mid", focus: "", maxConcurrent: 2, enabled: true, ...(permissionProfile ? { permissionProfile } : {}), ...patch });
const contract = (objective = "Build a settings view") => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["View works"],
  dependencies: [], evidenceSeqs: [] });
const status = (code: number, message?: RegExp) => (error: unknown) =>
  error instanceof HiveError && error.status === code && (!message || message.test(error.message));
const noConversation: ConversationFinder = async () => ({});
/** A transcript of the worker's current session (written now), in its project's worktree unless `patch` says otherwise. */
const found = (cli: CliConversation["cli"], software: string, patch: Partial<CliConversation> = {}): ConversationFinder => async agents =>
  Object.fromEntries(agents.map(agent => [agent.id, { cli, software, id: CONVERSATION, cwd: agent.worktree, at: Date.now(), ...patch }]));
/**
 * A queued command without the `notify` every Codex launch carries (#463; launch-prompt.test.ts checks its form): the
 * profiles' flags are checked word for word around it.
 */
const withoutNotify = (command: string) => command.replace(/ -c 'notify=\[.*?, "hivemind"\]'/, "");
const catalogHost = (n: number) => ({ id: `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`, label: `Build Mac ${n}`, online: true });

function fixture(t: TestContext, maximum: PermissionProfile = "development") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-permission-profiles-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 });
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const project = hive.projects.createProject(human, { name: "Project", slug: "project", worktree: dir });
  hive.projects.updateProject(human, project.slug, { maxPermissionProfile: maximum });
  const brainSession = hive.identity.join({ role: "brain", project: project.slug });
  const brain = brainSession.agent;
  const other = hive.identity.join({ role: "brain", project: project.slug }).agent;
  const template = (slug: string, software: string, profile?: TemplatePermissionProfile, patch: Partial<WorkerTemplateSpec> = {}) =>
    hive.workerTemplates.create(human, project.id, { slug, spec: spec(software, profile, patch) });
  const event = (actor: Agent, taskId: string, action: unknown) => hive.tasks.event(actor, taskId,
    { requestId: randomUUID(), expectedRevision: hive.tasks.get(human, taskId).revision, action });
  /** Takes the queue's next command, which must be of `kind`. */
  const take = <K extends "launch" | "kill">(kind: K) => {
    const command = hive.launcherQueue.next(URL);
    assert.ok(command && command.kind === kind, `expected a ${kind} command, got ${JSON.stringify(command?.kind ?? null)}`);
    const taken = command.kind === "launch" ? { ...command, command: withoutNotify(command.command) } : command;
    return taken as Extract<NonNullable<ReturnType<typeof hive.launcherQueue.next>>, { kind: K }>;
  };
  /** A worker of `slug`, launched, joined and working on its task. */
  const working = (slug: string, by = brain) => {
    const requested = hive.workerOrchestration.request(by, { requestId: randomUUID(), template: slug, contract: contract() });
    const launch = take("launch");
    hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
    const joined = hive.identity.join({ role: "worker", claim: /hmc_[0-9a-f]{48}/.exec(launch.command)![0] });
    event(joined.agent, requested.task.id, { type: "accept" });
    return { worker: joined.agent, token: joined.token, taskId: requested.task.id, launch };
  };
  /** The same, blocked on a permission its CLI refused. */
  const blocked = (slug: string, reason: string | undefined = "permission") => {
    const started = working(slug);
    event(started.worker, started.taskId, { type: "block", needed: "git push was refused by the sandbox", ...(reason ? { reason } : {}) });
    return started;
  };
  const relaunch = (worker: Agent, permissionProfile: string, requestId: string = randomUUID(), find = noConversation, by = brain) =>
    hive.workerOrchestration.relaunch(by, { requestId, worker: worker.name, permissionProfile }, find);
  return { dir, hive, human, project, brain, brainToken: brainSession.token, other, template, event, take, working, blocked, relaunch };
}

test("a brain's launch carries its template's profile in each CLI's own terms, and an unmanaged template launches as before", t => {
  const f = fixture(t);
  f.template("codex-read", "codex", "read-only");
  f.template("codex-new", "codex2");
  f.template("codex-full", "codex", "full");
  f.template("cursor-dev", "agent", "development");
  f.template("claude-dev", "claude", "development");
  f.template("claude-alias", "claude-work", "read-only");
  f.template("legacy", "codex", "unmanaged", { extraFlags: "--dangerously-bypass-approvals-and-sandbox" });
  f.template("legacy-claude", "claude", "unmanaged");
  const command = (slug: string) => {
    f.hive.workerOrchestration.request(f.brain, { requestId: randomUUID(), template: slug, contract: contract(slug) });
    const launch = f.take("launch");
    f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
    return launch.command;
  };
  assert.ok(command("codex-read").startsWith(`HIVEMIND_ROLE='worker' codex -s read-only -a never ${codexTools("read-only")} '`));
  assert.ok(command("codex-new").startsWith(`HIVEMIND_ROLE='worker' codex2 ${CODEX_DEVELOPMENT} '`),
    "a template saved without a profile gets Development");
  assert.ok(command("codex-full").startsWith(`HIVEMIND_ROLE='worker' codex -s danger-full-access -a never ${codexTools("full")} '`));
  assert.ok(command("cursor-dev").startsWith("HIVEMIND_ROLE='worker' agent --sandbox enabled '"));
  // Claude: this server's own CLI writes the settings file in the session, with its files beside the MCP's.
  const cli = `HIVEMIND_HOME='${path.join(f.dir, "clients")}' '${process.execPath}' `;
  const claude = command("claude-dev");
  assert.ok(claude.startsWith(`hivemind_claude_settings="$(${cli}`), claude.slice(0, 200));
  assert.match(claude, / claude-settings development\)" && HIVEMIND_ROLE='worker' claude --settings "\$hivemind_claude_settings" --mcp-config /);
  assert.doesNotMatch(claude, /HIVEMIND_CLAUDE_SETTINGS/);
  assert.match(command("claude-alias"), / claude-settings read-only\)" && HIVEMIND_ROLE='worker' claude-work --settings "\$hivemind_claude_settings" /);
  assert.ok(command("legacy").startsWith("HIVEMIND_ROLE='worker' codex --dangerously-bypass-approvals-and-sandbox '"));
  assert.match(command("legacy-claude"), / claude-settings\)" && HIVEMIND_ROLE='worker' claude --settings "\$hivemind_claude_settings" --mcp-config /,
    "an unmanaged Claude template gets Hivemind's settings file without permissions (its Stop hook, and the tap's settings)");

  const listed = f.hive.workerOrchestration.templates(f.brain);
  assert.equal(listed.maxPermissionProfile, "development");
  assert.deepEqual(Object.fromEntries(listed.templates.map(template => [template.slug, template.permissionProfile])), {
    "claude-alias": "read-only", "claude-dev": "development", "codex-full": "full", "codex-new": "development", "codex-read": "read-only",
    "cursor-dev": "development", legacy: "unmanaged", "legacy-claude": "unmanaged" });
});

test("a project's maximum starts at read-only and only Human changes it, to a profile", async t => {
  const f = fixture(t);
  const human = f.human, app = createApp(f.hive);
  const fresh = f.hive.projects.createProject(human, { name: "Fresh", slug: "fresh" });
  assert.equal(fresh.maxPermissionProfile, "read-only", "nothing is widened until Human says so");
  const patch = (body: unknown) => app.request("/api/ui/projects/fresh", { method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify(body) });
  const raised = await patch({ maxPermissionProfile: "full" });
  assert.equal(raised.status, 200);
  assert.equal((await raised.json() as { project: { maxPermissionProfile: string } }).project.maxPermissionProfile, "full");
  // A change of the name or the worktree leaves it.
  assert.equal((await patch({ name: "Fresher" })).status, 200);
  assert.equal(f.hive.projects.getProjectBySlug("fresh").maxPermissionProfile, "full");
  for (const value of ["unmanaged", "Full", "", null, 2]) assert.equal((await patch({ maxPermissionProfile: value })).status, 400, String(value));
  assert.equal(f.hive.projects.getProjectBySlug("fresh").maxPermissionProfile, "full");
  assert.throws(() => f.hive.projects.updateProject(f.brain, "fresh", { maxPermissionProfile: "full" }), status(403));
  assert.throws(() => f.hive.projects.updateProject(human, "fresh", { maxPermissionProfile: "everything" }), status(400));
  const snapshot = await (await app.request("/api/ui/snapshot")).json() as { projects: Array<{ slug: string; maxPermissionProfile: string }> };
  assert.equal(snapshot.projects.find(project => project.slug === "fresh")!.maxPermissionProfile, "full");
});

test("a block records its reason in the task event, the thread and the roster status", t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only");
  const { worker, taskId } = f.working("codex");
  assert.equal(f.hive.tasks.pendingBlockReason(taskId), null, "not blocked");
  const plain = f.event(worker, taskId, { type: "block", needed: "Which API version?" });
  assert.equal(plain.message.body.includes("Block reason"), false);
  assert.equal(f.hive.tasks.pendingBlockReason(taskId), null, "a block without a reason has none");
  assert.equal(f.hive.tasks.workStatus()[worker.id]!.task!.blockReason, undefined);

  const blocked = f.event(worker, taskId, { type: "block", needed: "git push was refused by the sandbox", reason: "permission" });
  assert.match(blocked.message.body, /Decision\/input needed: git push was refused by the sandbox\nBlock reason: Permissions$/);
  assert.equal(f.hive.tasks.pendingBlockReason(taskId), "permission");
  assert.deepEqual(f.hive.tasks.workStatus()[worker.id]!.task, { id: taskId, channelId: blocked.task.channelId, state: "blocked",
    objective: "Build a settings view", needed: "git push was refused by the sandbox", blockReason: "permission" });
  // The reason is in the stored event, where statistics read it.
  const envelopes = listRows(f.hive.db, "task_events", { where: { task_id: taskId } }).map(row => JSON.parse(String(row.envelope)) as TaskEnvelope);
  assert.deepEqual(envelopes.filter(envelope => envelope.action.type === "block").map(envelope => envelope.action),
    [{ type: "block", needed: "Which API version?" }, { type: "block", needed: "git push was refused by the sandbox", reason: "permission" }]);

  for (const reason of ["authorization", "environment", "decision", "other"] as const) {
    const next = f.event(worker, taskId, { type: "block", needed: "Something else", reason });
    assert.ok(next.message.body.endsWith(`\nBlock reason: ${BLOCK_REASON_LABELS[reason]}`), next.message.body);
    assert.equal(f.hive.tasks.pendingBlockReason(taskId), reason);
  }
  assert.throws(() => f.event(worker, taskId, { type: "block", needed: "x", reason: "bored" }), status(400));
  // Working again clears it: only the current block counts.
  f.event(worker, taskId, { type: "accept" });
  assert.equal(f.hive.tasks.pendingBlockReason(taskId), null);
  assert.equal(f.hive.tasks.workStatus()[worker.id]!.task!.blockReason, undefined);
});

test("a brain relaunches its blocked worker with a wider profile: the session closes, then the same identity resumes its conversation", async t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only");
  const { worker, token, taskId, launch } = f.blocked("codex");
  const id = randomUUID();
  const result = await f.relaunch(worker, "development", id, found("codex", "codex"));
  assert.equal(result.permissionProfile, "development");
  assert.equal(result.worker.id, worker.id);
  assert.equal(result.task.state, "blocked", "the task stays as it is until the worker continues it");
  assert.deepEqual({ state: result.request.state, kind: result.request.launchKind, profile: result.request.permissionProfile,
    task: result.request.taskId, agent: result.request.agentId }, { state: "approved", kind: "resume", profile: "development", task: taskId, agent: worker.id });
  const thread = f.hive.messageQueries.listMessages(f.brain, result.task.channelId, { threadId: taskId }).messages;
  assert.equal(thread.at(-1)!.body, `${worker.name} relaunches with the Development permission profile (it had Read-only).`);

  // The old session closes first; the launch waits, however often the queue is asked.
  const kill = f.take("kill");
  assert.equal(kill.session, launch.session);
  assert.equal(f.take("kill").id, kill.id, "a dispatched command is handed out again, never the launch that waits for it");
  f.hive.launcherQueue.result(kill.id, { status: "killed" });
  assert.throws(() => f.hive.identity.agentByToken(token), status(401), "the closed session's key no longer works");

  const again = f.take("launch");
  assert.equal(again.session, launch.session, "the same worker, so the same session name");
  assert.equal(again.agent, worker.name);
  assert.ok(again.command.startsWith(`HIVEMIND_ROLE='worker' codex ${CODEX_DEVELOPMENT} resume ${CONVERSATION} '`), again.command.slice(0, 200));
  assert.match(again.command, new RegExp(`You are already a Hivemind worker\\. Call the hivemind MCP tool join with role=worker, seniority=mid, resume=${worker.name}, project=project\\.`));
  assert.match(again.command, /Your permission profile is Development\./, "the resumed worker learns what it may do now");
  assert.doesNotMatch(again.command, /claim=/);
  f.hive.launcherQueue.result(again.id, { status: "launched", session: again.session });
  assert.equal(f.hive.launcherQueue.get(id).state, "launched");
  assert.deepEqual([f.hive.launcherQueue.get(launch.requestId).launchedProfile, f.hive.launcherQueue.get(id).launchedProfile],
    ["read-only", "development"], "each launch records the profile it was handed out with");
  const events = listRows(f.hive.db, "task_events", { where: { task_id: taskId } }).map(row => JSON.parse(String(row.envelope)) as TaskEnvelope);
  assert.deepEqual(events.at(-1)!.action, { type: "launch", state: "launched", requestId: id }, "the relaunch is in the task's history");
  assert.equal(f.hive.tasks.get(f.brain, taskId).state, "blocked");

  // The worker comes back as itself and goes on with its task.
  const back = f.hive.identity.join({ role: "worker", seniority: "mid", resumeName: worker.name, project: "project" });
  assert.equal(back.agent.id, worker.id);
  assert.equal(f.event(back.agent, taskId, { type: "accept" }).task.state, "accepted");
  assert.equal(f.hive.workerOrchestration.templates(f.brain).templates[0]!.instancesInUse, 1, "it still holds one slot of its template");

  // Retrying the request changes nothing and queues nothing.
  const retried = await f.relaunch(worker, "development", id);
  assert.equal(retried.request.id, id);
  assert.equal(f.hive.launcherQueue.next(URL), null);
  await assert.rejects(f.relaunch(worker, "full", id), status(409, /requestId was already used/));
});

test("the project's maximum bounds a relaunch: above it the brain is told to ask Human, and nothing is closed", async t => {
  const f = fixture(t, "read-only");
  f.template("codex", "codex", "read-only");
  const { worker, taskId, token } = f.blocked("codex");
  await assert.rejects(f.relaunch(worker, "development"), status(403, /The Development profile is above this project's maximum \(Read-only\): ask Human\./));
  f.hive.projects.updateProject(f.human, "project", { maxPermissionProfile: "development" });
  await assert.rejects(f.relaunch(worker, "full"), status(403, /The Full profile is above this project's maximum \(Development\): ask Human\./));
  assert.equal(f.hive.launcherQueue.next(URL), null, "a refused relaunch closes no session");
  assert.equal(f.hive.identity.agentByToken(token).id, worker.id);
  assert.equal(listRows(f.hive.db, "launch_requests", { where: { agent_id: worker.id } }).length, 1);

  // Within the maximum it goes through, and a later block may go as far as Human then allows.
  const first = await f.relaunch(worker, "development");
  await assert.rejects(f.relaunch(worker, "full"), status(409, /A launch of this worker is still in progress/), "one relaunch at a time");
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  const launch = f.take("launch");
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  const back = f.hive.identity.join({ role: "worker", seniority: "mid", resumeName: worker.name, project: "project" }).agent;
  await assert.rejects(f.relaunch(back, "full"), status(409, /A relaunch already answers this block/), "the old block was answered");
  f.event(back, taskId, { type: "accept" });
  f.event(back, taskId, { type: "block", needed: "npm publish needs the network", reason: "permission" });
  await assert.rejects(f.relaunch(back, "development"), status(409, /already runs with the Development profile/));
  await assert.rejects(f.relaunch(back, "full"), status(403, /ask Human/));
  f.hive.projects.updateProject(f.human, "project", { maxPermissionProfile: "full" });
  const second = await f.relaunch(back, "full");
  assert.notEqual(second.request.id, first.request.id);
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  assert.ok(f.take("launch").command.startsWith(`HIVEMIND_ROLE='worker' codex -s danger-full-access -a never ${codexTools("full")} '`));
});

test("a relaunch runs with exactly the profile its brain asked for, whatever Human made the template since", async t => {
  const f = fixture(t);
  const codex = f.template("codex", "codex", "read-only");
  const { worker } = f.blocked("codex");
  // Human widens the template to Full; the running session keeps Read-only, and the project's maximum is Development.
  f.hive.workerTemplates.update(f.human, codex.id, { expectedRevision: 1, spec: spec("codex", "full") });
  const result = await f.relaunch(worker, "development");
  const thread = f.hive.messageQueries.listMessages(f.brain, result.task.channelId, { threadId: result.task.id }).messages;
  assert.equal(thread.at(-1)!.body, `${worker.name} relaunches with the Development permission profile (it had Read-only).`);
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  const launch = f.take("launch");
  assert.ok(launch.command.startsWith(`HIVEMIND_ROLE='worker' codex ${CODEX_DEVELOPMENT} '`), "never the template's Full, above the maximum");
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  assert.equal(f.hive.launcherQueue.get(result.request.id).launchedProfile, "development");

  // Turned Unmanaged meanwhile, a template has nothing for Hivemind to widen.
  const other = f.template("other", "codex", "read-only");
  const second = f.blocked("other");
  f.hive.workerTemplates.update(f.human, other.id, { expectedRevision: 1, spec: spec("codex", "unmanaged") });
  await assert.rejects(f.relaunch(second.worker, "development"), status(409, /has the Unmanaged permission profile/));
});

test("what allowed a queued relaunch is checked again when it would start: a lowered maximum or an Unmanaged template fail it", async t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only", { maxConcurrent: 4 });
  const lowered = f.blocked("codex");
  const first = await f.relaunch(lowered.worker, "development");
  // Human lowers the maximum after the brain's relaunch was accepted, before the old session closed.
  f.hive.projects.updateProject(f.human, "project", { maxPermissionProfile: "read-only" });
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  assert.equal(f.hive.launcherQueue.next(URL), null, "no launch is handed out");
  const failed = f.hive.launcherQueue.get(first.request.id);
  assert.equal(failed.state, "failed");
  assert.match(failed.error!, /above the project's maximum now; ask Human/);
  const events = listRows(f.hive.db, "task_events", { where: { task_id: lowered.taskId } }).map(row => JSON.parse(String(row.envelope)) as TaskEnvelope);
  assert.deepEqual(events.at(-1)!.action, { type: "launch", state: "failed", requestId: first.request.id }, "the brain sees it in the thread");
  assert.equal(f.hive.launcherQueue.next(URL), null);

  f.hive.projects.updateProject(f.human, "project", { maxPermissionProfile: "development" });
  const template = f.hive.workerTemplates.list(f.project.id)[0]!;
  const unmanaged = f.blocked("codex");
  const second = await f.relaunch(unmanaged.worker, "development");
  f.hive.workerTemplates.update(f.human, template.id, { expectedRevision: template.revision, spec: spec("codex", "unmanaged", { maxConcurrent: 4 }) });
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  assert.equal(f.hive.launcherQueue.next(URL), null);
  assert.match(f.hive.launcherQueue.get(second.request.id).error!, /the template is Unmanaged now/);
});

test("a queued relaunch never overrides a pause, a revision or a newer block: it answers exactly the block it was asked for", async t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only", { maxConcurrent: 8 });
  const control = (taskId: string, action: unknown) => f.hive.tasks.control(f.human, taskId, { requestId: randomUUID(),
    expectedRevision: f.hive.tasks.get(f.human, taskId).revision, action });
  const failedWith = (requestId: string) => {
    assert.equal(f.hive.launcherQueue.next(URL), null, "no launch is handed out");
    const request = f.hive.launcherQueue.get(requestId);
    assert.equal(request.state, "failed");
    assert.match(request.error!, /the permission block it answered was paused, revised or replaced/);
  };

  // Human hard-pauses the task: the session closes, the relaunch fails, and Human's resume starts as the template says.
  const paused = f.blocked("codex");
  const first = await f.relaunch(paused.worker, "development");
  control(paused.taskId, { type: "pause", mode: "hard" });
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  failedWith(first.request.id);
  f.hive.tasks.sweepHardPauses(Date.now() + 60_000);
  assert.ok(f.hive.tasks.get(f.human, paused.taskId).pause?.closedAt, "no other session is left to close");
  control(paused.taskId, { type: "resume" });
  const resumed = f.take("launch");
  assert.ok(resumed.command.startsWith(`HIVEMIND_ROLE='worker' codex -s read-only -a never ${codexTools("read-only")} '`), "a relaunch that never started widened nothing");
  f.hive.launcherQueue.result(resumed.id, { status: "launched", session: resumed.session });

  // A soft pause and resume before the close: the block is over even though the task is blocked again.
  const soft = f.blocked("codex");
  const second = await f.relaunch(soft.worker, "development");
  control(soft.taskId, { type: "pause", mode: "soft" });
  control(soft.taskId, { type: "resume" });
  assert.equal(f.hive.tasks.get(f.human, soft.taskId).state, "blocked");
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  failedWith(second.request.id);

  // The worker blocks again, for another reason, before its session closes.
  const reblocked = f.blocked("codex");
  const third = await f.relaunch(reblocked.worker, "development");
  f.event(reblocked.worker, reblocked.taskId, { type: "block", needed: "Which API version?", reason: "authorization" });
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  failedWith(third.request.id);
  // Retrying a relaunch that no longer applies settles it rather than closing anything.
  assert.equal((await f.relaunch(reblocked.worker, "development", third.request.id)).request.state, "failed");
});

test("only the owning brain relaunches, only a worker blocked on a permission, and only a profile Hivemind manages", async t => {
  const f = fixture(t, "full");
  f.template("codex", "codex", "read-only");
  f.template("legacy", "codex", "unmanaged");
  f.template("other-cli", "gemini", "read-only");
  f.template("cursor", "agent", "read-only");

  const busy = f.working("codex");
  await assert.rejects(f.relaunch(busy.worker, "development"), status(409, /blocked with reason permission/), "the task is not blocked");
  f.event(busy.worker, busy.taskId, { type: "block", needed: "Which API version?", reason: "decision" });
  await assert.rejects(f.relaunch(busy.worker, "development"), status(409, /blocked with reason permission/), "it waits for a decision");
  f.event(busy.worker, busy.taskId, { type: "block", needed: "The sandbox refused git push", reason: "permission" });
  await assert.rejects(f.relaunch(busy.worker, "development", randomUUID(), noConversation, f.other), status(403, /belongs to another brain/));
  await assert.rejects(f.relaunch(busy.worker, "read-only"), status(409, /already runs with the Read-only profile/));
  await assert.rejects(f.relaunch(busy.worker, "unmanaged"), status(400));
  await assert.rejects(f.relaunch({ ...busy.worker, name: "Nobody" }, "full"), status(404));
  await assert.rejects(f.hive.workerOrchestration.relaunch(busy.worker, { requestId: randomUUID(), worker: busy.worker.name, permissionProfile: "full" }),
    status(403, /Only a project brain relaunches workers/));
  await assert.rejects(f.hive.workerOrchestration.relaunch(f.brain, { requestId: "not-a-uuid", worker: busy.worker.name, permissionProfile: "full" }), status(400));

  const legacy = f.blocked("legacy");
  await assert.rejects(f.relaunch(legacy.worker, "full"), status(409, /has the Unmanaged permission profile: Hivemind passes it no permissions to widen\. Ask Human\./));
  const unknown = f.blocked("other-cli");
  await assert.rejects(f.relaunch(unknown.worker, "full"), status(409, /The Full profile is not applied to gemini/));
  // Cursor has something to pass from Development up.
  const cursor = f.blocked("cursor");
  assert.equal((await f.relaunch(cursor.worker, "development")).request.permissionProfile, "development");

  // A fixed worker, and a worker that was reserved but has not joined, are not relaunched.
  const fixed = f.hive.identity.join({ role: "worker", seniority: "mid", project: "project" }).agent;
  await assert.rejects(f.relaunch(fixed, "full"), status(404));
  const pending = f.hive.workerOrchestration.request(f.brain, { requestId: randomUUID(), template: "codex", contract: contract("Later") });
  await assert.rejects(f.relaunch(pending.worker, "full"), status(409, /Only a joined task-bound worker/));
  assert.equal(listRows(f.hive.db, "launch_requests", { where: { permission_profile: null } }).length,
    listRows(f.hive.db, "launch_requests").length - 1, "only the Cursor relaunch was queued");
});

test("a relaunch continues only a conversation of this session, in the project, in the CLI home its launch reaches", async t => {
  const f = fixture(t, "full");
  // Each case blocks a worker of its own, and none is released.
  f.template("claude", "claude", "read-only", { maxConcurrent: 8 });
  f.template("alias", "claude-work", "read-only", { maxConcurrent: 8 });
  f.template("codex", "codex", "read-only", { maxConcurrent: 8 });
  f.template("cursor", "cursor-agent", "development", { maxConcurrent: 8 });
  const relaunched = async (slug: string, find: ConversationFinder, profile = "development") => {
    const { worker } = f.blocked(slug);
    await f.relaunch(worker, profile, randomUUID(), find);
    f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
    const launch = f.take("launch");
    f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
    return launch;
  };
  // Without an account a command reaches only its own home: `claude` ~/.claude, an alias the home named after it.
  assert.match((await relaunched("claude", found("claude", "claude"))).command,
    / claude-settings development\)" && HIVEMIND_ROLE='worker' claude --settings "\$hivemind_claude_settings" --resume 0199a213-81c0-7800-8aa1-bbab2a035a53 --mcp-config /);
  assert.doesNotMatch((await relaunched("claude", found("claude", "claude-work"))).command, /--resume/, "another home's conversation is not reachable");
  assert.match((await relaunched("alias", found("claude", "claude-work"))).command, /claude-work --settings "\$hivemind_claude_settings" --resume 0199a213/);
  assert.doesNotMatch((await relaunched("alias", found("claude", "claude"))).command, /--resume/);
  // Not of this session, or not in the project's worktree: a new conversation.
  assert.doesNotMatch((await relaunched("claude", found("claude", "claude", { at: Date.now() - 3_600_000 }))).command, /--resume/);
  assert.doesNotMatch((await relaunched("claude", found("claude", "claude", { cwd: null }))).command, /--resume/);
  assert.doesNotMatch((await relaunched("codex", found("codex", "codex", { cwd: "/elsewhere" }))).command, / resume /);
  // Another CLI's conversation, none at all, or a finder that fails: a new conversation.
  assert.doesNotMatch((await relaunched("codex", found("claude", "claude"))).command, / resume /);
  assert.doesNotMatch((await relaunched("codex", noConversation)).command, / resume /);
  assert.doesNotMatch((await relaunched("codex", async () => { throw new Error("transcripts unreadable"); })).command, / resume /);
  // An ID that is no session ID is left out rather than breaking the launch.
  assert.doesNotMatch((await relaunched("codex", found("codex", "codex", { id: "not a session; rm -rf" }))).command, /rm -rf| resume /);
  // Cursor's chats name no folder, and `cursor-agent` reaches the chats `agent` writes.
  assert.match((await relaunched("cursor", found("cursor", "agent", { cwd: null }), "full")).command, /cursor-agent --force --resume 0199a213/);

  // Under an account, only that account's home holds the conversation, and the launch keeps that account.
  const work = f.hive.accounts.create(f.human, { driver: "claude", label: "Work", homePath: path.join(cliHome(), ".claude-work"), shadowPath: "" });
  const kept = await relaunched("claude", found("claude", "claude-work"));
  assert.match(kept.command, /--resume 0199a213/);
  assert.equal(kept.account?.id, work.id);
  assert.doesNotMatch((await relaunched("claude", found("claude", "claude"))).command, /--resume/, "the default home is not the account's");
});

test("a worker on a remote host relaunches there in a new conversation: this server cannot read that host's transcripts", async t => {
  const f = fixture(t);
  const host = catalogHost(1);
  f.hive.hosts.replace({ hosts: [host] });
  f.template("remote", "codex", "read-only", { hostId: host.id });
  const { worker, launch } = f.blocked("remote");
  assert.equal(launch.host, host.id);
  let asked = false;
  await f.relaunch(worker, "development", randomUUID(), async agents => { asked = true; return found("codex", "codex")(agents); });
  assert.equal(asked, false, "the finder is not asked for a remote worker");
  const kill = f.take("kill");
  f.hive.launcherQueue.result(kill.id, { status: "killed" });
  const again = f.take("launch");
  assert.equal(again.host, host.id);
  // No `resume`: a new conversation, with the host's MCP on Codex's command line (docs/remote-hosts.md#remote-runtime).
  const overrides = codexMcpOverrides(remoteHivemindMcp(packageVersion()), again.cwd);
  assert.ok(again.command.startsWith(`HIVEMIND_ROLE='worker' codex ${CODEX_DEVELOPMENT} ${overrides} '`), again.command.slice(0, 200));
});

test("a template moved to another host is not relaunched there automatically: its secrets and conversation stay where it ran", async t => {
  const f = fixture(t);
  const host = catalogHost(1);
  f.hive.hosts.replace({ hosts: [host] });
  const codex = f.template("codex", "codex", "read-only", { maxConcurrent: 4 });
  const moved = f.blocked("codex");
  f.hive.workerTemplates.update(f.human, codex.id, { expectedRevision: 1, spec: spec("codex", "read-only", { maxConcurrent: 4, hostId: host.id }) });
  await assert.rejects(f.relaunch(moved.worker, "development"), status(409, /template now runs on another host: a relaunch would move it there\. Ask Human\./));
  assert.equal(f.hive.launcherQueue.next(URL), null, "nothing was closed");

  // Moved after the relaunch was accepted: it fails before anything starts on the new host.
  f.hive.workerTemplates.update(f.human, codex.id, { expectedRevision: 2, spec: spec("codex", "read-only", { maxConcurrent: 4 }) });
  const second = f.blocked("codex");
  const request = await f.relaunch(second.worker, "development");
  f.hive.workerTemplates.update(f.human, codex.id, { expectedRevision: 3, spec: spec("codex", "read-only", { maxConcurrent: 4, hostId: host.id,
    environment: { TARGET: "elsewhere" } }) });
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  assert.equal(f.hive.launcherQueue.next(URL), null);
  assert.match(f.hive.launcherQueue.get(request.request.id).error!, /the template now runs on another host; ask Human/);
});

test("a template's CLI changed while its relaunch waited fails that relaunch alone, and the queue goes on", async t => {
  const f = fixture(t);
  const codex = f.template("codex", "codex", "read-only", { maxConcurrent: 4 });
  f.template("other", "codex", "read-only");
  const { worker } = f.blocked("codex");
  const request = await f.relaunch(worker, "development", randomUUID(), found("codex", "codex"));
  f.hive.workerTemplates.update(f.human, codex.id, { expectedRevision: 1, spec: spec("codex2", "read-only", { maxConcurrent: 4 }) });
  // An unrelated launch queued behind it.
  const later = f.hive.workerOrchestration.request(f.brain, { requestId: randomUUID(), template: "other", contract: contract("Later") });
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  assert.equal(f.hive.launcherQueue.next(URL), null, "the relaunch is settled");
  assert.match(f.hive.launcherQueue.get(request.request.id).error!, /the template's CLI changed since it was asked/);
  const next = f.take("launch");
  assert.equal(next.requestId, later.request.id, "the next command is handed out");
});

test("a close that failed is asked again by retrying the request, and a relaunch that fails tells the brain", async t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only");
  const { worker, taskId } = f.blocked("codex");
  const id = randomUUID();
  await f.relaunch(worker, "development", id);
  const kill = f.take("kill");
  f.hive.launcherQueue.result(kill.id, { status: "failed", error: "tmux did not answer" });
  assert.equal(f.hive.launcherQueue.next(URL), null, "the launch keeps waiting for a confirmed close");
  assert.equal(f.hive.launcherQueue.get(id).state, "approved");
  // The same request asks for the close again; the launch follows it.
  assert.equal((await f.relaunch(worker, "development", id)).request.id, id);
  const second = f.take("kill");
  assert.notEqual(second.id, kill.id);
  f.hive.launcherQueue.result(second.id, { status: "killed" });
  const launch = f.take("launch");
  f.hive.launcherQueue.result(launch.id, { status: "failed", error: "the session did not start" });
  assert.equal(f.hive.launcherQueue.get(id).state, "failed");
  const events = listRows(f.hive.db, "task_events", { where: { task_id: taskId } }).map(row => JSON.parse(String(row.envelope)) as TaskEnvelope);
  assert.deepEqual(events.at(-1)!.action, { type: "launch", state: "failed", requestId: id });
  const task = f.hive.tasks.get(f.brain, taskId);
  assert.equal(task.state, "blocked", "the task is still the worker's, and still blocked");
  assert.equal(f.hive.identity.getAgent(worker.id).archivedAt, undefined);

  // The brain may ask again: the failed launch's session is closed first.
  const retry = await f.relaunch(worker, "development");
  assert.notEqual(retry.request.id, id);
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  assert.ok(f.take("launch").command.startsWith(`HIVEMIND_ROLE='worker' codex ${CODEX_DEVELOPMENT} '`));
});

test("a worker keeps the profile a relaunch gave it when Human hard-pauses and resumes its task, and loses nothing when its task ends", async t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only");
  const { worker, taskId } = f.blocked("codex");
  await f.relaunch(worker, "development");
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  const launch = f.take("launch");
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  const back = f.hive.identity.join({ role: "worker", seniority: "mid", resumeName: worker.name, project: "project" }).agent;
  f.event(back, taskId, { type: "accept" });

  const control = (action: unknown) => f.hive.tasks.control(f.human, taskId, { requestId: randomUUID(),
    expectedRevision: f.hive.tasks.get(f.human, taskId).revision, action });
  control({ type: "pause", mode: "hard" });
  f.hive.tasks.sweepHardPauses(Date.now() + 60_000);
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  control({ type: "resume" });
  const resumed = f.take("launch");
  assert.ok(resumed.command.startsWith(`HIVEMIND_ROLE='worker' codex ${CODEX_DEVELOPMENT} '`),
    "the resume runs with the wider profile, not the template's");
  f.hive.launcherQueue.result(resumed.id, { status: "launched", session: resumed.session });

  // A relaunch that is still queued when the task is cancelled never starts.
  const second = f.blocked("codex");
  const queued = await f.relaunch(second.worker, "development");
  control({ type: "cancel", reason: "Not needed" });
  f.hive.tasks.control(f.human, second.taskId, { requestId: randomUUID(),
    expectedRevision: f.hive.tasks.get(f.human, second.taskId).revision, action: { type: "cancel", reason: "Not needed either" } });
  assert.equal(f.hive.launcherQueue.get(queued.request.id).state, "cancelled");
  for (let command = f.hive.launcherQueue.next(URL); command; command = f.hive.launcherQueue.next(URL)) {
    assert.equal(command.kind, "kill", "only sessions are closed from here on");
    f.hive.launcherQueue.result(command.id, { status: "killed" });
  }
});

test("relaunch_worker over HTTP is a brain's call, validated like the others", async t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only");
  const { worker, token } = f.blocked("codex");
  const app = createApp(f.hive);
  const post = (bearer: string, body: unknown) => app.request("/api/agent/workers/relaunch", { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
  const body = { requestId: randomUUID(), worker: worker.name, permissionProfile: "development" };
  assert.equal((await post(token, body)).status, 403, "a worker cannot widen itself");
  assert.equal((await post(f.brainToken, { ...body, permissionProfile: "root" })).status, 400);
  assert.equal((await post(f.brainToken, { ...body, extra: true })).status, 400);
  const above = await post(f.brainToken, { ...body, permissionProfile: "full" });
  assert.equal(above.status, 403);
  assert.match((await above.json() as { error: string }).error, /above this project's maximum \(Development\): ask Human\./);
  const done = await post(f.brainToken, body);
  assert.equal(done.status, 200);
  const answer = await done.json() as { worker: { name: string }; request: { state: string; permissionProfile: string }; permissionProfile: string };
  assert.deepEqual([answer.worker.name, answer.request.state, answer.request.permissionProfile, answer.permissionProfile],
    [worker.name, "approved", "development", "development"]);
  const templates = await (await app.request("/api/agent/worker-templates", { headers: { authorization: `Bearer ${f.brainToken}` } })).json() as
    { templates: Array<{ permissionProfile: string }>; maxPermissionProfile: string };
  assert.deepEqual([templates.maxPermissionProfile, templates.templates[0]!.permissionProfile], ["development", "read-only"]);
});

test("a brain whose session key was replaced while its relaunch looked for the conversation closes nothing", async t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only");
  const { worker } = f.blocked("codex");
  const authorize = () => f.hive.identity.agentByToken(f.brainToken);
  // The brain resumes elsewhere during the transcript lookup: its old key stops working.
  const rotate: ConversationFinder = async () => {
    f.hive.identity.join({ role: "brain", resumeName: f.brain.name, project: "project" });
    return {};
  };
  const id = randomUUID();
  await assert.rejects(f.hive.workerOrchestration.relaunch(f.brain, { requestId: id, worker: worker.name, permissionProfile: "development" },
    rotate, authorize), status(401));
  assert.equal(listRows(f.hive.db, "launch_requests", { where: { id } }).length, 0, "no relaunch was queued");
  assert.equal(f.hive.launcherQueue.next(URL), null, "and no session close");
  // A retry with the old key is refused before anything is read.
  await assert.rejects(f.hive.workerOrchestration.relaunch(f.brain, { requestId: id, worker: worker.name, permissionProfile: "development" },
    noConversation, authorize), status(401));
});

test("a session started before profiles counts as Unmanaged, whatever its template says now", async t => {
  const f = fixture(t, "full");
  const codex = f.template("codex", "codex", "read-only");
  const { worker, launch } = f.blocked("codex");
  // What the upgrade leaves for a worker that was running: its launch has no launched_profile.
  f.hive.db.prepare("UPDATE launch_requests SET launched_profile = NULL WHERE id = ?").run(launch.requestId);
  f.hive.workerTemplates.update(f.human, codex.id, { expectedRevision: 1, spec: spec("codex", "read-only") });
  await assert.rejects(f.relaunch(worker, "development"), status(409, /has the Unmanaged permission profile: Hivemind passes it no permissions to widen/));
  assert.equal(f.hive.launcherQueue.next(URL), null, "its session is left running");
});

test("a task-bound worker works only on its own task: a task revised away leaves it for release, never for other work", async t => {
  const f = fixture(t, "full");
  f.template("codex", "codex", "read-only", { maxConcurrent: 4 });
  const { worker, taskId } = f.blocked("codex");
  await f.relaunch(worker, "full");
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  const launch = f.take("launch");
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  const back = f.hive.identity.join({ role: "worker", seniority: "mid", resumeName: worker.name, project: "project" }).agent;
  // The brain revises the task to a fixed worker; the widened worker keeps its Full session until it is released.
  const fixed = f.hive.identity.join({ role: "worker", seniority: "mid", project: "project" }).agent;
  const channelId = f.hive.tasks.get(f.brain, taskId).channelId;
  f.hive.channels.invite(f.brain, channelId, [fixed.name]);
  f.event(f.brain, taskId, { type: "revise", reason: "Reassign", worker: fixed.name, contract: contract() });
  f.hive.projects.updateProject(f.human, "project", { maxPermissionProfile: "read-only" });
  // Neither brain can give it other work, in a new task or by revising another task to it.
  assert.throws(() => f.hive.tasks.assign(f.other, { requestId: randomUUID(), worker: back.name, contract: contract("Other work") }),
    status(409, /works only on the task it was launched for/));
  const own = f.hive.tasks.assign(f.brain, { requestId: randomUUID(), worker: fixed.name, channel: channelId, contract: contract("Fixed work") }).task;
  f.event(fixed, own.id, { type: "reject", reason: "Not mine" });
  assert.throws(() => f.event(f.brain, own.id, { type: "revise", reason: "Reassign", worker: back.name, contract: contract("Fixed work") }),
    status(409, /works only on the task it was launched for/));
  // Its own task may still come back to it.
  f.event(f.brain, taskId, { type: "revise", reason: "Back to you", worker: back.name, contract: contract() });
  assert.equal(f.hive.tasks.get(f.brain, taskId).workerId, back.id);
});

test("a close that failed before the task was cancelled is asked again, so no session and no template slot is left behind", async t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only", { maxConcurrent: 1 });
  const { worker, taskId, launch } = f.blocked("codex");
  const relaunched = await f.relaunch(worker, "development");
  const kill = f.take("kill");
  f.hive.launcherQueue.result(kill.id, { status: "failed", error: "tmux did not answer" });
  // Human cancels the task: the relaunch is called off and the predecessor's session gets a new close.
  f.hive.tasks.control(f.human, taskId, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, taskId).revision,
    action: { type: "cancel", reason: "Not needed" } });
  assert.equal(f.hive.launcherQueue.get(relaunched.request.id).state, "cancelled");
  const again = f.take("kill");
  assert.notEqual(again.id, kill.id);
  assert.equal(again.session, launch.session);
  assert.equal(f.hive.identity.templateWorkerCount(f.hive.workerTemplates.list(f.project.id)[0]!.id), 1, "the slot is held until the close is confirmed");
  f.hive.launcherQueue.result(again.id, { status: "killed" });
  assert.equal(f.hive.identity.templateWorkerCount(f.hive.workerTemplates.list(f.project.id)[0]!.id), 0);
  assert.equal(f.hive.launcherQueue.next(URL), null);
  // release_worker afterwards has nothing left to close.
  assert.equal(f.hive.workerOrchestration.release(f.brain, { worker: worker.name, reason: "Done" }).archived, true);
  assert.equal(f.hive.launcherQueue.next(URL), null);
});

test("a hard pause waits for every session of a relaunched worker, and offers to retry the close that failed", async t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only");
  const { worker, taskId, launch } = f.blocked("codex");
  await f.relaunch(worker, "development");
  const kill = f.take("kill");
  f.hive.launcherQueue.result(kill.id, { status: "failed", error: "tmux did not answer" });
  const control = (action: unknown) => f.hive.tasks.control(f.human, taskId, { requestId: randomUUID(),
    expectedRevision: f.hive.tasks.get(f.human, taskId).revision, action });
  control({ type: "pause", mode: "hard" });
  f.hive.tasks.sweepHardPauses(Date.now() + 60_000);
  const retried = f.take("kill");
  assert.equal(retried.session, launch.session, "the predecessor's session is closed again");
  f.hive.launcherQueue.result(retried.id, { status: "failed", error: "still no answer" });
  assert.equal(f.hive.tasks.get(f.human, taskId).pause?.closedAt, undefined);
  assert.equal(f.hive.taskViews.get(f.human, taskId).controls.retryClose, true, "Human sees the failed close");
  control({ type: "pause", mode: "hard" });
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  assert.ok(f.hive.tasks.get(f.human, taskId).pause?.closedAt, "closed once every session is");
});

test("a relaunched session that never rejoins frees its block after the startup window, and a late acknowledgement answers only its own block", async t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only", { maxConcurrent: 4 });
  const { worker, taskId } = f.blocked("codex");
  const first = await f.relaunch(worker, "development");
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  const launch = f.take("launch");
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  // tmux started, but the CLI never joined.
  await assert.rejects(f.relaunch(worker, "development"), status(409, /A relaunch already answers this block/), "within the startup window");
  // The window passes: the launch was acknowledged long ago, and the worker was last seen before it, in its old session.
  const acknowledged = Date.now() - RELAUNCH_STARTUP_MS - 1;
  f.hive.db.prepare("UPDATE launcher_commands SET updated_at = ? WHERE request_id = ? AND kind = 'launch'").run(acknowledged, first.request.id);
  f.hive.db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(acknowledged - 60_000, worker.id);
  const second = await f.relaunch(worker, "development");
  assert.notEqual(second.request.id, first.request.id, "the same profile again: the session it blocked in had Read-only");
  const stale = f.take("kill");
  assert.equal(stale.session, launch.session, "the session that never joined is closed first");
  f.hive.launcherQueue.result(stale.id, { status: "killed" });

  // The next launch is acknowledged only after its worker joined and blocked again: that new block is still open.
  const next = f.take("launch");
  const back = f.hive.identity.join({ role: "worker", seniority: "mid", resumeName: worker.name, project: "project" }).agent;
  f.event(back, taskId, { type: "accept" });
  f.event(back, taskId, { type: "block", needed: "npm publish needs the network", reason: "permission" });
  await assert.rejects(f.relaunch(back, "full"), status(409, /still in progress/));
  f.hive.launcherQueue.result(next.id, { status: "launched", session: next.session });
  f.hive.projects.updateProject(f.human, "project", { maxPermissionProfile: "full" });
  assert.equal((await f.relaunch(back, "full")).request.permissionProfile, "full", "the late acknowledgement answered only the old block");
});

test("Launch agent reads each task-bound worker's own profile as it is right now, and no maximum: that limits brains only", async t => {
  // docs/worker-templates.md#launch-agent: read right before each launch, and what a task-bound worker resumes with.
  const f = fixture(t, "development");
  const app = createApp(f.hive);
  const ask = async () => await (await app.request("/api/ui/launch-permissions")).json() as LaunchPermissionsView;
  f.template("codex-read", "codex", "read-only");
  f.template("codex-full", "codex", "full");
  // A brain's request, and a launch from From a template…, which reserves the worker without a launch request.
  const requested = f.working("codex-read");
  const reserved = f.hive.identity.reserve(f.human, f.hive.workerTemplates.list(f.project.id).find(item => item.slug === "codex-full")!, null);
  const direct = f.hive.identity.join({ role: "worker", claim: reserved.ticket }).agent;
  const fixed = f.hive.identity.join({ role: "worker", seniority: "mid", project: f.project.slug }).agent;
  let view = await ask();
  assert.deepEqual(view, { workers: { [requested.worker.id]: "read-only", [direct.id]: "full" } },
    "each its template's launch's, above the maximum too; a fixed agent's and a brain's are Human's to choose in Launch agent");
  assert.equal(view.workers[fixed.id], undefined);
  // Another window lowers the maximum: a task-bound worker keeps its template's profile.
  f.hive.projects.updateProject(f.human, f.project.slug, { maxPermissionProfile: "read-only" });
  view = await ask();
  assert.equal(view.workers[direct.id], "full", "a worker template's profile is not capped by the maximum");
  // A worker that is gone is not listed.
  f.hive.identity.removeAgent(f.human, direct.name);
  assert.equal((await ask()).workers[direct.id], undefined);
});

test("a worker's permission profile reaches its MCP and its standing orders, and a Read-only worker is told to change nothing", async t => {
  const f = fixture(t);
  f.template("codex", "codex", "read-only");
  f.template("dev", "codex", "development");
  const app = createApp(f.hive);
  const me = async (token: string, orders = false) => (await (await app.request(`/api/agent/me${orders ? "?orders=1" : ""}`,
    { headers: { authorization: `Bearer ${token}` } })).json()) as { you: { permissionProfile?: string }; standingOrders?: string };
  const readOnly = f.working("codex");
  assert.equal((await me(readOnly.token)).you.permissionProfile, "read-only");
  const orders = (await me(readOnly.token, true)).standingOrders!;
  assert.match(orders, /Your permission profile is Read-only: work in the existing checkout and change no files/);
  assert.doesNotMatch(orders, /create a separate git worktree/);
  assert.match(readOnly.launch.command, /Your permission profile is Read-only: when your task arrives, work in the existing checkout and change no files\./);
  assert.doesNotMatch(readOnly.launch.command, /first create your own git worktree/);

  const development = f.working("dev");
  assert.equal((await me(development.token)).you.permissionProfile, "development");
  assert.match((await me(development.token, true)).standingOrders!, /create a separate git worktree and branch/);
  assert.match(development.launch.command, /Your permission profile is Development\. When your task arrives, first create your own git worktree/);
  assert.equal((await me(f.brainToken)).you.permissionProfile, undefined, "a brain has none");
});

test("stale settings never come back: the maximum is changed against the value it was read with, and a launch against the template's revision", async t => {
  const f = fixture(t, "full");
  const app = createApp(f.hive);
  const patch = (body: unknown) => app.request("/api/ui/projects/project", { method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify(body) });
  // Two sheets opened at Full: one lowers it, the other then tries to raise it back.
  assert.equal((await patch({ maxPermissionProfile: "read-only", expectedMaxPermissionProfile: "full" })).status, 200);
  const stale = await patch({ name: "Renamed", maxPermissionProfile: "full", expectedMaxPermissionProfile: "full" });
  assert.equal(stale.status, 409);
  assert.match((await stale.json() as { error: string }).error, /changed elsewhere/);
  assert.equal(f.hive.projects.getProjectBySlug("project").maxPermissionProfile, "read-only");
  assert.equal(f.hive.projects.getProjectBySlug("project").name, "Project", "nothing of the stale change is saved");
  assert.equal((await patch({ name: "Renamed" })).status, 200, "a change that leaves the maximum out keeps it");
  assert.equal(f.hive.projects.getProjectBySlug("project").maxPermissionProfile, "read-only");

  const template = f.template("codex", "codex", "full");
  const reserve = (body: unknown) => app.request(`/api/ui/worker-templates/${template.id}/reserve`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  f.hive.workerTemplates.update(f.human, template.id, { expectedRevision: 1, spec: spec("codex", "read-only") });
  const refused = await reserve({ label: "Later", revision: 1 });
  assert.equal(refused.status, 409);
  assert.match((await refused.json() as { error: string }).error, /Worker template changed/);
  assert.equal((await reserve({ label: "Later", revision: 2 })).status, 201);
});

test("worker_templates tells a brain whether each template's CLI applies its profile", t => {
  const f = fixture(t);
  f.template("cursor-read", "agent", "read-only");
  f.template("gemini", "gemini", "development");
  f.template("codex", "codex", "read-only");
  f.template("legacy", "codex", "unmanaged");
  const listed = f.hive.workerOrchestration.templates(f.brain).templates;
  assert.deepEqual(Object.fromEntries(listed.map(template => [template.slug, template.permissionProfileApplied])),
    { codex: true, "cursor-read": false, gemini: false, legacy: true });
});
