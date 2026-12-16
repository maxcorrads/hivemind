import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive } from "../hive.ts";
import { LauncherQueueCipher } from "../launcher-queue-crypto.ts";
import { countRows, insertRow, listRows, rerunMigration } from "../test-fixtures.ts";
import { applyMigrations, LATEST_VERSION, MIGRATIONS, schemaVersion } from "./index.ts";

const VERSION = MIGRATIONS.find(migration => migration.name === "drop_task_pause_and_dependencies")!.version;
const SERVER = "http://127.0.0.1:7520";
const D1 = "00000000-0000-4000-8000-000000000001", D2 = "00000000-0000-4000-8000-000000000002";
const contract = { objective: "Build a view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], dependencies: [] as string[],
  evidenceSeqs: [] };
const HARD_STOP = "Hard-paused, its worker's session closed or closing, when task pause was removed";
const ROOM_STOP = "Stop requested in its room before rooms were removed";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
type Snapshot = Record<string, unknown>;

/**
 * A home as the previous release left it: a brain (Atlas) and task-bound workers of one template, with tasks Human had
 * paused (soft, hard in its grace period, hard with the session closed), the jobs those pauses held, contracts with
 * dependencies, a task its worker rejected, and the launches a hard pause left: a resume still queued, one Hivemind
 * Server.app is starting, and a relaunch.
 */
function previousHome(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-drop-task-pause-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.db"), db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON");
  applyMigrations(db, { target: VERSION - 1, validate: false });
  const cipher = new LauncherQueueCipher(dir, false), at = Date.now() - 60_000;
  insertRow(db, "projects", { id: "p", slug: "project", name: "Project", worktree: dir, created_at: at });
  const agent = (id: string, name: string, role: string, extra: Record<string, unknown> = {}) => insertRow(db, "agents",
    { id, name, role, token_hash: `hash-${id}`, online: 0, last_seen_at: at, created_at: at, inbox_cursor: 0, ...extra });
  agent("human", "Human", "human");
  agent("b", "Atlas", "brain", { project_id: "p" });
  insertRow(db, "worker_templates", { id: "tpl", project_id: "p", slug: "worker", revision: 1, created_at: at, updated_at: at,
    spec: JSON.stringify({ label: "Worker", description: "Task work", software: "codex", model: "", effort: "", extraFlags: "",
      environment: {}, secretNames: [], seniority: "mid", focus: "", maxConcurrent: 8, enabled: true, permissionProfile: "read-only" }) });
  insertRow(db, "channels", { id: "c", name: "work", type: "private", created_by: "b", created_at: at, project_id: "p" });
  insertRow(db, "channel_members", { channel_id: "c", agent_id: "b" });
  for (const [id, title, state, closed] of [["held", "Held", "paused", null], ["stopped", "Stopped", "paused", null],
    ["running", "Running", "active", null], ["closed", "Closed", "done", at]] as const)
    insertRow(db, "jobs", { id, project_id: "p", brain_id: "b", title, state, revision: 1, created_at: at, updated_at: at, closed_at: closed });
  let seq = 0;
  const message = (id: string, threadId: string | null, author: string, body: string) => insertRow(db, "messages", { id, channel_id: "c",
    thread_id: threadId, author_id: author, body, kind: "chat", event_type: "progress", mentions: "[]", recipients: "[]", created_at: at + ++seq });
  /** A task event as the previous release stored it; `request` gives its request ID and hash. */
  const event = (taskId: string, actor: string, action: Snapshot, revision: number, request?: { id: string; hash: string }) => {
    const id = `${taskId}-${seq + 1}`;
    message(id, taskId, actor, `Task ${String(action.type)} · ${taskId} · revision ${revision} / contract 1`);
    insertRow(db, "task_events", { message_id: id, task_id: taskId, actor_id: actor, request_id: request?.id ?? id, request_hash: request?.hash ?? "h",
      envelope: JSON.stringify({ taskId, channelId: "c", revision, contractVersion: 1, actorId: actor, actorRole: actor === "b" ? "brain" : actor === "human" ? "human" : "worker",
        assignerId: "b", workerId: `w-${taskId}`, action }) });
  };
  /**
   * A task of its own task-bound worker (`w-<worker>`, named `Forge-<worker>`), assigned with the contract (and its
   * dependencies) as the previous release stored it; `assign` gives the assignment's request ID and hash.
   */
  const task = (id: string, extra: Snapshot, jobId: string | null = null, dependencies: string[] = [],
    { assign = { requestId: `assign-${id}`, hash: "h" }, worker = id }: { assign?: { requestId: string; hash: string }; worker?: string } = {}) => {
    agent(`w-${worker}`, `Forge-${worker}`, "worker", { project_id: "p", seniority: "mid", template_id: "tpl" });
    insertRow(db, "channel_members", { channel_id: "c", agent_id: `w-${worker}` });
    const snapshot: Snapshot = { id, channelId: "c", assignerId: "b", assignerName: "Atlas", workerId: `w-${worker}`, workerName: `Forge-${worker}`,
      revision: 4, contractVersion: 1, state: "accepted", contract: { ...contract, dependencies }, dispatchSeq: 1, receivedAt: null,
      lastEventSeq: 1, updatedAt: at, result: null, review: null, ...(jobId ? { jobId } : {}), ...extra };
    message(id, null, "b", `Task assign · ${id}`);
    insertRow(db, "task_records", { id, channel_id: "c", worker_id: `w-${worker}`, dispatch_seq: 1, received_at: null,
      snapshot: JSON.stringify(snapshot), job_id: jobId });
    insertRow(db, "task_events", { message_id: id, task_id: id, actor_id: "b", request_id: assign.requestId, request_hash: assign.hash,
      envelope: JSON.stringify({ taskId: id, channelId: "c", revision: 1, contractVersion: 1, actorId: "b", actorRole: "brain",
        assignerId: "b", workerId: `w-${worker}`, action: { type: "assign", contract: { ...contract, dependencies } } }) });
    return snapshot;
  };
  /** A launch of kind `resume` of the task's worker: a resume after a hard pause, or with a permission profile a relaunch. */
  const launch = (id: string, taskId: string, command: string, extra: Record<string, unknown>) => {
    insertRow(db, "launch_requests", { id, project_id: "p", brain_id: "b", template_id: "tpl", template_snapshot: JSON.stringify({ id: "tpl", label: "Worker" }),
      task_id: taskId, agent_id: `w-${taskId}`, ticket_hash: "", reason: "Resume hard-paused task", requested_at: at + ++seq,
      launch_kind: "resume", ...extra });
    insertRow(db, "launcher_commands", { id: `cmd-${id}`, request_id: id, kind: "launch", state: command,
      payload: cipher.seal(command === "dispatched" ? { id: `cmd-${id}`, kind: "launch", requestId: id, session: `hm-project-forge-${taskId}` } : { resume: true }),
      created_at: at + seq, updated_at: at + seq });
  };
  /**
   * The worker's own launch (request_worker's, with `id` and `hash` when given), started, then called off by the hard
   * stop, with the close of its session: confirmed (`done`) or handed to Hivemind Server.app and not answered yet.
   */
  const claimed = (taskId: string, kill: "done" | "dispatched" | null,
    { id = `claim-${taskId}`, hash = null, worker = taskId }: { id?: string; hash?: string | null; worker?: string } = {}) => {
    const session = `hm-project-forge-${worker}`;
    insertRow(db, "launch_requests", { id, project_id: "p", brain_id: "b", template_id: "tpl", template_snapshot: JSON.stringify({ id: "tpl", label: "Worker" }),
      task_id: taskId, agent_id: `w-${worker}`, ticket_hash: sha256("ticket"), state: kill ? "cancelled" : "launched", session,
      requested_at: at + ++seq, launch_kind: "claim", launched_profile: "read-only", request_hash: hash });
    insertRow(db, "launcher_commands", { id: `launch-${worker}`, request_id: id, kind: "launch", state: "done", payload: "",
      created_at: at + seq, updated_at: at + seq });
    if (kill) insertRow(db, "launcher_commands", { id: `kill-${worker}`, request_id: id, kind: "kill", state: kill,
      payload: kill === "dispatched" ? cipher.seal({ id: `kill-${worker}`, kind: "kill", session }) : "", created_at: at + seq, updated_at: at + seq });
  };
  const snapshots = () => Object.fromEntries(listRows(db, "task_records", { orderBy: "id" })
    .map(row => [String(row.id), JSON.parse(String(row.snapshot)) as Snapshot]));
  const open = () => {
    db.close();
    const hive = new Hive(file);
    t.after(() => hive.db.close());
    return hive;
  };
  return { db, at, task, event, launch, claimed, snapshots, open };
}

test("the upgrade puts each paused task back where its pause held it, keeps a stop by cancelling, drops dependencies and fails a queued hard-pause resume", t => {
  const home = previousHome(t), { db } = home;
  const pause = (mode: "soft" | "hard", previousState: unknown, extra: Snapshot = {}) =>
    ({ mode, requestId: "p-1", previousState, requestedAt: home.at, graceUntil: mode === "hard" ? home.at + 30_000 : null, ...extra });
  const handoff = { completedSteps: [], unresolvedQuestions: [], nextAction: "Wait", artifacts: [], checks: [], evidenceSeqs: [] };
  const checkpoint = { version: 1, taskRevision: 4, contractVersion: 1, workerId: "w-soft", objective: "Build a view", savedAt: home.at,
    state: "paused", messageId: "x", messageSeq: 1, data: handoff };
  const before = {
    soft: home.task("soft", { state: "paused", pause: pause("soft", "accepted"), checkpoint }, "held"),
    done: home.task("done", { state: "accepted_complete" }, "held", [D1]),
    grace: home.task("grace", { state: "paused", pause: pause("hard", "changes_requested") }),
    closed: home.task("closed", { state: "paused", pause: pause("hard", "blocked", { stopRequestedAt: home.at + 1, closedAt: home.at + 2,
      resumeRequestId: "r-queued" }) }, "stopped"),
    starting: home.task("starting", { state: "paused", pause: pause("hard", "result_submitted", { stopRequestedAt: home.at + 1,
      closedAt: home.at + 2, resumeRequestId: "r-starting" }) }),
    // A pause that does not say which state it kept: the task's events do, or none and the worker must accept.
    unreadable: home.task("unreadable", { state: "paused", pause: { mode: "soft" } }),
    recovered: home.task("recovered", { state: "paused", pause: pause("soft", "paused") }),
    // The pause drop_unused_coordination put on a task whose room had asked to stop it.
    room: home.task("room", { state: "paused", pause: pause("soft", "result_submitted", { requestId: "drop_unused_coordination.room" }) }),
    rejected: home.task("rejected", { state: "rejected" }, "running"),
    blocked: home.task("blocked", { state: "blocked" }),
  };
  home.event("rejected", "w-rejected", { type: "reject", reason: "Not mine" }, 2);
  home.event("soft", "human", { type: "pause", mode: "soft" }, 2);
  home.event("recovered", "w-recovered", { type: "accept" }, 2);
  home.event("recovered", "w-recovered", { type: "checkpoint", checkpoint: handoff }, 3);
  home.event("recovered", "human", { type: "pause", mode: "soft" }, 4);
  home.event("closed", "human", { type: "pause", mode: "hard" }, 2);
  home.event("closed", "human", { type: "hard_stop_requested" }, 3);
  home.event("closed", "human", { type: "hard_stopped" }, 4);
  home.launch("r-starting", "starting", "dispatched", { state: "launching", session: "hm-project-forge-starting" });
  home.launch("r-queued", "closed", "queued", { state: "approved" });
  home.launch("r-relaunch", "blocked", "queued", { state: "approved", permission_profile: "development", block_event_id: "x",
    reason: "Relaunch with a wider permission profile" });
  const kept = () => Object.fromEntries(["messages", "task_events", "channels"].map(table => [table, listRows(db, table, { orderBy: "rowid" })]));
  const history = kept(), agents = listRows(db, "agents", { orderBy: "id" }), members = listRows(db, "channel_members", { orderBy: "agent_id" });
  const requests = listRows(db, "launch_requests", { orderBy: "id" }), commands = listRows(db, "launcher_commands", { orderBy: "id" });

  assert.deepEqual(applyMigrations(db, { target: VERSION }).map(migration => migration.name), ["drop_task_pause_and_dependencies"]);
  const after = home.snapshots(), at = (after.closed!.cancellation as { at: number }).at;
  assert.ok(at > home.at);
  const settled = (id: keyof typeof before, state: string, extra: Snapshot = {}) => {
    const { pause: _pause, contract: { dependencies: _dependencies, ...current }, ...rest } = before[id] as Snapshot & { contract: Snapshot };
    assert.deepEqual(after[id], { ...rest, contract: current, state, revision: 5, updatedAt: at, ...extra }, id);
  };
  settled("soft", "accepted");
  settled("grace", "changes_requested");
  settled("starting", "result_submitted");
  settled("unreadable", "sent");
  settled("recovered", "accepted");
  settled("closed", "cancelled", { cancellation: { reason: HARD_STOP, at } });
  settled("room", "cancelled", { cancellation: { reason: ROOM_STOP, at } });
  for (const id of ["done", "rejected", "blocked"] as const) {
    const { contract: { dependencies: _dependencies, ...current }, ...rest } = before[id] as Snapshot & { contract: Snapshot };
    assert.deepEqual(after[id], { ...rest, contract: current }, `${id} only loses its dependencies`);
  }
  assert.equal((after.soft!.checkpoint as Snapshot).state, "paused", "a saved checkpoint stays as it was saved");
  assert.deepEqual(kept(), history, "messages and task events, with their old contracts and actions, are untouched");

  // The worker whose session the hard pause closed is archived, as a cancel does; every other agent is as it was.
  const archived = listRows(db, "agents", { orderBy: "id" });
  assert.deepEqual(archived.filter(row => row.id !== "w-closed"), agents.filter(row => row.id !== "w-closed"));
  const { archived_at: archivedAt, token_hash: token, ...closed } = archived.find(row => row.id === "w-closed")!;
  const { archived_at: _wasArchived, token_hash: _token, ...was } = agents.find(row => row.id === "w-closed")!;
  assert.deepEqual([archivedAt, closed], [at, was]);
  assert.match(String(token), /^[0-9a-f]{64}$/, "its session key stops working");
  assert.deepEqual(listRows(db, "channel_members", { orderBy: "agent_id" }), members.filter(row => row.agent_id !== "w-closed"));
  assert.deepEqual(listRows(db, "agent_lifecycle_events", { columns: ["agent_id", "project_id", "kind", "at", "source"] }),
    [{ agent_id: "w-closed", project_id: "p", kind: "archived", at, source: "server" }]);

  assert.deepEqual(listRows(db, "jobs", { orderBy: "id", columns: ["id", "state", "revision", "closed_at"] }), [
    { id: "closed", state: "done", revision: 1, closed_at: home.at },
    { id: "held", state: "active", revision: 2, closed_at: null },
    { id: "running", state: "active", revision: 1, closed_at: null },
    { id: "stopped", state: "cancelled", revision: 2, closed_at: null }], "no job is paused any more");
  const failed = listRows(db, "launch_requests", { orderBy: "id" });
  assert.deepEqual(failed, requests.map(row => row.id === "r-queued"
    ? { ...row, state: "failed", error: "Task pause was removed: this resume did not start" } : row),
  "only the resume still queued fails; the one starting and the relaunch stay as they were");
  const calledOff = listRows(db, "launcher_commands", { orderBy: "id" });
  assert.deepEqual(calledOff.map(({ updated_at: _at, ...row }) => row), commands.map(({ updated_at: _at, ...row }) =>
    row.id === "cmd-r-queued" ? { ...row, state: "cancelled", payload: "" } : row), "its launch command is called off");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  const migrated = { snapshots: home.snapshots(), jobs: listRows(db, "jobs"), requests: listRows(db, "launch_requests"),
    agents: listRows(db, "agents"), lifecycle: listRows(db, "agent_lifecycle_events") };
  rerunMigration(db, "drop_task_pause_and_dependencies");
  assert.deepEqual({ snapshots: home.snapshots(), jobs: listRows(db, "jobs"), requests: listRows(db, "launch_requests"),
    agents: listRows(db, "agents"), lifecycle: listRows(db, "agent_lifecycle_events") }, migrated, "running it again changes nothing");

  // The upgraded home opens. The tasks go on, and their old events still read.
  const hive = home.open();
  assert.equal(schemaVersion(hive.db), LATEST_VERSION);
  const human = hive.identity.getAgent("human"), brain = hive.identity.getAgent("b");
  const soft = hive.tasks.get(human, "soft");
  assert.deepEqual([soft.state, Object.hasOwn(soft, "pause"), soft.revision], ["accepted", false, 5]);
  // Nobody is taken to have accepted work: the task whose pause said nothing waits for its worker's accept.
  const unread = hive.identity.getAgent("w-unreadable");
  assert.throws(() => hive.tasks.event(unread, "unreadable", { requestId: "late-result", expectedRevision: 5,
    action: { type: "result", result: { summary: "Done", artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } } }), /Accept the current contract/);
  assert.equal(hive.tasks.event(unread, "unreadable", { requestId: "late-accept", expectedRevision: 5, action: { type: "accept" } }).task.state, "accepted");
  assert.throws(() => hive.identity.join({ role: "worker", resumeName: "Forge-closed" }), /archived and cannot resume/);
  assert.equal(hive.identity.getAgent("w-room").archivedAt, undefined, "a room's stop cancels the task and leaves its worker as it was");
  const thread = hive.messageQueries.listMessages(human, "c", { threadId: "closed", limit: 20 }).messages;
  assert.deepEqual(thread.map(message => message.taskEvent?.action.type), ["assign", "pause", "hard_stop_requested", "hard_stopped"]);
  assert.deepEqual(hive.messageQueries.listMessages(human, "c", { threadId: "rejected" }).messages.at(-1)!.taskEvent!.action,
    { type: "reject", reason: "Not mine" });
  assert.equal(hive.tasks.get(brain, "rejected").state, "rejected");
  assert.equal(hive.tasks.isOpenFor("rejected", "w-rejected"), false, "a rejected task stays finished");
  assert.deepEqual(hive.jobs.get(human, "held").counts, { total: 2, completed: 1, cancelled: 0, active: 1 });
  assert.equal(hive.needsYou.view(human).projects.find(group => group.project.slug === "project")!.running.tasks, 6);

  // Hivemind Server.app reports the resume it was starting: it enters the thread like a relaunch, and the task keeps its state.
  const starting = hive.launcherQueue.next(SERVER);
  assert.deepEqual([starting?.kind, starting?.kind === "launch" && starting.requestId], ["launch", "r-starting"]);
  hive.launcherQueue.result(starting!.id, { status: "launched", session: "hm-project-forge-starting" });
  const started = hive.tasks.get(human, "starting");
  assert.deepEqual([started.state, started.revision], ["result_submitted", 6]);
  assert.deepEqual(hive.messageQueries.listMessages(human, "c", { threadId: "starting" }).messages.at(-1)!.taskEvent!.action,
    { type: "launch", state: "launched", requestId: "r-starting" });
});

test("a task whose hard pause closed its worker's session is cancelled: the worker stays out beside a late close, and the brain replaces it through the launcher", t => {
  const home = previousHome(t), { db } = home;
  const stop = (extra: Snapshot = {}) => ({ state: "paused", pause: { mode: "hard", requestId: "p-1", previousState: "accepted",
    requestedAt: home.at, graceUntil: home.at + 30_000, stopRequestedAt: home.at + 30_000, ...extra } });
  // request_worker replaces a task by its UUID.
  const tasks = { closing: "20000000-0000-4000-8000-000000000001", closed: "20000000-0000-4000-8000-000000000002" };
  home.task(tasks.closing, stop(), "stopped", [], { worker: "closing" });
  home.task(tasks.closed, stop({ closedAt: home.at + 31_000 }), null, [], { worker: "closed" });
  home.claimed(tasks.closing, "dispatched", { worker: "closing" });
  home.claimed(tasks.closed, "done", { worker: "closed" });
  // The session the close has not reached yet still holds its key.
  db.prepare("UPDATE agents SET token_hash = ?, online = 1 WHERE id = 'w-closing'").run(sha256("closing-session"));
  const hive = home.open();
  const human = hive.identity.getAgent("human"), brain = hive.identity.getAgent("b");
  for (const id of ["closing", "closed"] as const) {
    const task = hive.tasks.get(human, tasks[id]);
    assert.deepEqual([task.state, task.cancellation?.reason, task.revision, Object.hasOwn(task, "pause")], ["cancelled", HARD_STOP, 5, false]);
    assert.notEqual(hive.identity.getAgent(`w-${id}`).archivedAt, undefined, `${id}: its worker is archived`);
    assert.throws(() => hive.identity.join({ role: "worker", resumeName: `Forge-${id}` }), /archived and cannot resume/);
  }
  assert.throws(() => hive.identity.join({ role: "worker", token: "closing-session" }), /no longer valid/);
  assert.equal(hive.jobs.get(human, "stopped").state, "cancelled");

  // The template still counts the worker whose close is on its way, and no longer the one whose close was confirmed.
  assert.equal(hive.identity.templateWorkerCount("tpl"), 1);
  const kill = hive.launcherQueue.next(SERVER);
  assert.deepEqual(kill, { id: "kill-closing", kind: "kill", session: "hm-project-forge-closing" });
  // Server.app confirms the close after the upgrade: nothing it could end is running under the worker's name.
  hive.launcherQueue.result(kill!.id, { status: "killed" });
  assert.notEqual(hive.identity.getAgent("w-closing").archivedAt, undefined);
  assert.equal(hive.identity.templateWorkerCount("tpl"), 0);

  // The brain replaces the worker of the cancelled task with a launch the launcher counts and cleans up after.
  const replaced = hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: "worker",
    contract: { objective: "Build a view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], evidenceSeqs: [] },
    taskId: tasks.closed, expectedRevision: 5 });
  assert.deepEqual([replaced.task.state, replaced.task.workerId], ["sent", replaced.worker.id]);
  assert.equal(hive.identity.templateWorkerCount("tpl"), 1);
  const launch = hive.launcherQueue.next(SERVER);
  assert.ok(launch?.kind === "launch" && launch.requestId === replaced.request.id);
  hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  const revision = hive.tasks.get(human, tasks.closed).revision;
  hive.tasks.control(human, tasks.closed, { requestId: randomUUID(), expectedRevision: revision, action: { type: "cancel", reason: "Not needed" } });
  assert.deepEqual(hive.launcherQueue.next(SERVER), { id: (listRows(hive, "launcher_commands", { where: { request_id: replaced.request.id, kind: "kill" } })[0]!.id),
    kind: "kill", session: launch.session }, "cancelling it closes the replacement's session");
});

/**
 * Request hashes exactly as the release before #474 (a7c02bb, schema 57) stored them: TaskStore.assign hashed
 * `{assign: input}`, TaskStore.event `{taskId, event: input}` and WorkerOrchestration.request the input itself, each
 * parsed with its contract's `dependencies`. Computed by running that release's code on the inputs below.
 */
const LEGACY_HASHES = {
  assignEmpty: "63d2527198d5f9e93207b1f9545f9ff9a502bff23e6ee9c405c3a9b84a4b9d7c",
  assignListed: "5ffcbe24c3f711f8e2ed4be8e277692ddddc37049caca7f7499f7475eb6a9bfb",
  reviseEmpty: "971e69e0fa8858bb78d054c386176966ff65f086464f9e2507adfb7bc2ebf4d5",
  reviseListed: "0f60bf07596e160f79a8894adcdabe0e54b6eeb056a518e1bbaa94782f00119a",
  workerEmpty: "5b07c715e0b3bd7f59eeb9b2d11dad15fc2b55a03fc67f0b0964ea0ec48371dc",
  workerListed: "6ae9cb594697726e7d3a4f838d22e02ce432aad9e037028e5b7716f5db1ef821",
};

test("a request made before the upgrade, with or without dependencies, is retried as the same request; a changed one is refused", t => {
  const home = previousHome(t);
  const smaller = (dependencies: string[]) => ({ ...contract, objective: "Build a smaller view", dependencies });
  const requests = { empty: "10000000-0000-4000-8000-000000000000", listed: "10000000-0000-4000-8000-000000000001" };
  for (const [id, dependencies, revised] of [["empty", [], []], ["listed", [D1], [D1, D2]]] as const) {
    const key = id === "empty" ? "Empty" : "Listed";
    home.task(id, {}, null, [...dependencies], { assign: { requestId: `assign-${id}`, hash: LEGACY_HASHES[`assign${key}`] } });
    home.event(id, "b", { type: "revise", reason: "Narrower", worker: `Forge-${id}`, contract: smaller([...revised]) }, 2,
      { id: `revise-${id}`, hash: LEGACY_HASHES[`revise${key}`] });
    // request_worker assigned its task under its own request ID, and kept its hash on the launch.
    home.task(`launched-${id}`, {}, null, [...dependencies], { assign: { requestId: requests[id], hash: "h" } });
    home.claimed(`launched-${id}`, null, { id: requests[id], hash: LEGACY_HASHES[`worker${key}`] });
  }
  const hive = home.open(), brain = hive.identity.getAgent("b");
  const count = () => ({ tasks: countRows(hive, "task_records"), events: countRows(hive, "task_events"), launches: countRows(hive, "launch_requests") });
  const before = count();
  const without = ({ dependencies: _dependencies, ...current }: { dependencies: readonly string[] } & Snapshot) => current;
  for (const [id, dependencies, revised] of [["empty", [], []], ["listed", [D1], [D1, D2]]] as const) {
    // The same request from a client of either release: with the list it sent, or without the field.
    for (const sent of [{ ...contract, dependencies: [...dependencies] }, without(contract)]) {
      assert.equal(hive.tasks.assign(brain, { requestId: `assign-${id}`, worker: `Forge-${id}`, contract: sent }).duplicate, true, `assign ${id}`);
      const retried = hive.workerOrchestration.request(brain, { requestId: requests[id], template: "worker", contract: sent });
      assert.deepEqual([retried.task.id, retried.request.id], [`launched-${id}`, requests[id]], `request_worker ${id}`);
    }
    for (const sent of [smaller([...revised]), without(smaller([]))])
      assert.equal(hive.tasks.event(brain, id, { requestId: `revise-${id}`, expectedRevision: 1,
        action: { type: "revise", reason: "Narrower", worker: `Forge-${id}`, contract: sent } }).duplicate, true, `revise ${id}`);
    // A different request under the same ID is still refused, whatever dependencies it lists.
    for (const sent of [{ ...contract, objective: "Build another view", dependencies: [...dependencies] }, { ...without(contract), objective: "Build another view" }]) {
      assert.throws(() => hive.tasks.assign(brain, { requestId: `assign-${id}`, worker: `Forge-${id}`, contract: sent }), /different task event/);
      assert.throws(() => hive.workerOrchestration.request(brain, { requestId: requests[id], template: "worker", contract: sent }),
        /different worker request/);
    }
    assert.throws(() => hive.tasks.event(brain, id, { requestId: `revise-${id}`, expectedRevision: 1,
      action: { type: "revise", reason: "Narrower still", worker: `Forge-${id}`, contract: smaller([...revised]) } }), /different task event/);
  }
  assert.deepEqual(count(), before, "no retry wrote anything");
});
