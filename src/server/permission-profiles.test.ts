import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { HiveError, type Agent } from "../shared/types.ts";
import type { CliConversation } from "../shared/cli-conversations.ts";
import type { PermissionProfile, TemplatePermissionProfile } from "../shared/permission-profiles.ts";
import type { TaskEnvelope } from "../shared/tasks.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
import type { ConversationFinder } from "./services/worker-orchestration.ts";
import { listRows } from "./test-fixtures.ts";

// CLI permission profiles (#426): a template's profile in the launch a brain requests, the project's maximum, the
// block reason, and the brain's relaunch of a blocked worker with a wider profile. No server, socket or CLI is started:
// the test plays Hivemind Server.app by taking the queue's commands and answering them.

const URL = "http://127.0.0.1:7520";
const CONVERSATION = "0199a213-81c0-7800-8aa1-bbab2a035a53";
const CODEX_MCP = "-c mcp_servers.hivemind.default_tools_approval_mode=approve";
const CODEX_DEVELOPMENT = `-s workspace-write -c sandbox_workspace_write.network_access=true -c 'sandbox_workspace_write.writable_roots=[".git"]' -a never ${CODEX_MCP}`;
const spec = (software: string, permissionProfile?: TemplatePermissionProfile, patch: Partial<WorkerTemplateSpec> = {}): WorkerTemplateSpec => ({
  label: `${software} worker`, description: "Implement a task", software, model: "", effort: "", extraFlags: "", environment: {},
  secretNames: [], seniority: "mid", focus: "", maxConcurrent: 2, enabled: true, ...(permissionProfile ? { permissionProfile } : {}), ...patch });
const contract = (objective = "Build a settings view") => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["View works"],
  dependencies: [], evidenceSeqs: [] });
const status = (code: number, message?: RegExp) => (error: unknown) =>
  error instanceof HiveError && error.status === code && (!message || message.test(error.message));
const noConversation: ConversationFinder = async () => ({});
const found = (cli: CliConversation["cli"], software: string): ConversationFinder => async agents =>
  Object.fromEntries(agents.map(agent => [agent.id, { cli, software, id: CONVERSATION, cwd: agent.worktree, at: 1 }]));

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
    return command as Extract<NonNullable<ReturnType<typeof hive.launcherQueue.next>>, { kind: K }>;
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
  const relaunch = (worker: Agent, permissionProfile: string, requestId = randomUUID(), find = noConversation, by = brain) =>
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
  assert.ok(command("codex-read").startsWith(`HIVEMIND_ROLE='worker' codex -s read-only -a never ${CODEX_MCP} '`));
  assert.ok(command("codex-new").startsWith(`HIVEMIND_ROLE='worker' codex2 ${CODEX_DEVELOPMENT} '`),
    "a template saved without a profile gets Development");
  assert.ok(command("codex-full").startsWith(`HIVEMIND_ROLE='worker' codex -s danger-full-access -a never ${CODEX_MCP} '`));
  assert.ok(command("cursor-dev").startsWith("HIVEMIND_ROLE='worker' agent --sandbox enabled '"));
  // Claude: this server's own CLI writes the settings file in the session, with its files beside the MCP's.
  const cli = `HIVEMIND_HOME='${path.join(f.dir, "clients")}' '${process.execPath}' `;
  const claude = command("claude-dev");
  assert.ok(claude.startsWith(`hivemind_claude_settings="$(${cli}`), claude.slice(0, 200));
  assert.match(claude, / claude-settings development\)" && HIVEMIND_ROLE='worker' claude --settings "\$hivemind_claude_settings" --mcp-config /);
  assert.doesNotMatch(claude, /HIVEMIND_CLAUDE_SETTINGS/);
  assert.match(command("claude-alias"), / claude-settings read-only\)" && HIVEMIND_ROLE='worker' claude-work --settings "\$hivemind_claude_settings" /);
  assert.ok(command("legacy").startsWith("HIVEMIND_ROLE='worker' codex --dangerously-bypass-approvals-and-sandbox '"));
  assert.ok(command("legacy-claude").startsWith("HIVEMIND_ROLE='worker' claude ${HIVEMIND_CLAUDE_SETTINGS:+--settings} "),
    "an unmanaged Claude template keeps only the tap's own flag");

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
  assert.match(blocked.message.body, /Decision\/input needed: git push was refused by the sandbox\nBlock reason: permission$/);
  assert.equal(f.hive.tasks.pendingBlockReason(taskId), "permission");
  assert.deepEqual(f.hive.tasks.workStatus()[worker.id]!.task, { id: taskId, channelId: blocked.task.channelId, state: "blocked",
    objective: "Build a settings view", needed: "git push was refused by the sandbox", blockReason: "permission" });
  // The reason is in the stored event, where statistics read it.
  const envelopes = listRows(f.hive.db, "task_events", { where: { task_id: taskId } }).map(row => JSON.parse(String(row.envelope)) as TaskEnvelope);
  assert.deepEqual(envelopes.filter(envelope => envelope.action.type === "block").map(envelope => envelope.action),
    [{ type: "block", needed: "Which API version?" }, { type: "block", needed: "git push was refused by the sandbox", reason: "permission" }]);

  for (const reason of ["authorization", "environment", "decision", "other"]) {
    const next = f.event(worker, taskId, { type: "block", needed: "Something else", reason });
    assert.match(next.message.body, new RegExp(`Block reason: ${reason.replace("_", " ")}$`));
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
  await assert.rejects(f.relaunch(back, "full"), status(409, /needs the worker's task blocked with reason permission/), "the old block was answered");
  f.event(back, taskId, { type: "accept" });
  f.event(back, taskId, { type: "block", needed: "npm publish needs the network", reason: "permission" });
  await assert.rejects(f.relaunch(back, "development"), status(409, /already runs with the Development profile/));
  await assert.rejects(f.relaunch(back, "full"), status(403, /ask Human/));
  f.hive.projects.updateProject(f.human, "project", { maxPermissionProfile: "full" });
  const second = await f.relaunch(back, "full");
  assert.notEqual(second.request.id, first.request.id);
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  assert.ok(f.take("launch").command.startsWith(`HIVEMIND_ROLE='worker' codex -s danger-full-access -a never ${CODEX_MCP} '`));
});

test("a template Human edits while its worker runs: the relaunch goes by what the session runs with, and takes the wider", async t => {
  const f = fixture(t);
  const codex = f.template("codex", "codex", "read-only");
  const { worker } = f.blocked("codex");
  // Human widens the template; the running session keeps the profile it started with.
  f.hive.workerTemplates.update(f.human, codex.id, { expectedRevision: 1, spec: spec("codex", "full") });
  const result = await f.relaunch(worker, "development");
  const thread = f.hive.messageQueries.listMessages(f.brain, result.task.channelId, { threadId: result.task.id }).messages;
  assert.equal(thread.at(-1)!.body, `${worker.name} relaunches with the Full permission profile (it had Read-only).`);
  f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
  const launch = f.take("launch");
  assert.ok(launch.command.startsWith(`HIVEMIND_ROLE='worker' codex -s danger-full-access -a never ${CODEX_MCP} '`));
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  assert.equal(f.hive.launcherQueue.get(result.request.id).launchedProfile, "full");

  // Turned Unmanaged meanwhile, a template has nothing for Hivemind to widen.
  const other = f.template("other", "codex", "read-only");
  const second = f.blocked("other");
  f.hive.workerTemplates.update(f.human, other.id, { expectedRevision: 1, spec: spec("codex", "unmanaged") });
  await assert.rejects(f.relaunch(second.worker, "development"), status(409, /has the Unmanaged permission profile/));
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

test("a relaunch continues the conversation only of the template's CLI and home, and never guesses on a remote host", async t => {
  const f = fixture(t, "full");
  // Each case blocks a worker of its own, and none is released.
  f.template("claude", "claude", "read-only", { maxConcurrent: 8 });
  f.template("alias", "claude-work", "read-only", { maxConcurrent: 8 });
  f.template("codex", "codex", "read-only", { maxConcurrent: 8 });
  const relaunched = async (slug: string, find: ConversationFinder) => {
    const { worker } = f.blocked(slug);
    await f.relaunch(worker, "development", randomUUID(), find);
    f.hive.launcherQueue.result(f.take("kill").id, { status: "killed" });
    const launch = f.take("launch");
    f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
    return launch.command;
  };
  // Claude, under an account's home: any home may hold the account's transcripts.
  const claude = await relaunched("claude", found("claude", "claude-work"));
  assert.match(claude, / claude-settings development\)" && HIVEMIND_ROLE='worker' claude --settings "\$hivemind_claude_settings" --resume 0199a213-81c0-7800-8aa1-bbab2a035a53 --mcp-config /);
  // An alias reaches only its own home.
  assert.match(await relaunched("alias", found("claude", "claude-work")), /claude-work --settings "\$hivemind_claude_settings" --resume 0199a213/);
  assert.doesNotMatch(await relaunched("alias", found("claude", "claude")), /--resume/);
  // Another CLI's conversation, none at all, or a finder that fails: a new conversation.
  assert.doesNotMatch(await relaunched("codex", found("claude", "claude")), / resume /);
  assert.doesNotMatch(await relaunched("codex", noConversation), / resume /);
  assert.doesNotMatch(await relaunched("codex", async () => { throw new Error("transcripts unreadable"); }), / resume /);
  // An ID that is no session ID is left out rather than breaking the launch.
  const odd: ConversationFinder = async agents => Object.fromEntries(agents.map(agent =>
    [agent.id, { cli: "codex" as const, software: "codex", id: "not a session; rm -rf", cwd: null, at: 1 }]));
  assert.doesNotMatch(await relaunched("codex", odd), /rm -rf| resume /);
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
