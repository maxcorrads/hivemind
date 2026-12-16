import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive } from "../hive.ts";
import { LauncherQueueCipher } from "../launcher-queue-crypto.ts";
import { insertRow, listRows, rerunMigration } from "../test-fixtures.ts";
import { applyMigrations, LATEST_VERSION, MIGRATIONS, schemaVersion } from "./index.ts";

const VERSION = MIGRATIONS.find(migration => migration.name === "drop_task_pause_and_dependencies")!.version;
const SERVER = "http://127.0.0.1:7520";
const contract = { objective: "Build a view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], dependencies: [] as string[],
  evidenceSeqs: [] };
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
  const event = (taskId: string, actor: string, action: Snapshot, revision: number) => {
    const id = `${taskId}-${seq + 1}`;
    message(id, taskId, actor, `Task ${String(action.type)} · ${taskId} · revision ${revision} / contract 1`);
    insertRow(db, "task_events", { message_id: id, task_id: taskId, actor_id: actor, request_id: id, request_hash: "h",
      envelope: JSON.stringify({ taskId, channelId: "c", revision, contractVersion: 1, actorId: actor, actorRole: actor === "b" ? "brain" : actor === "human" ? "human" : "worker",
        assignerId: "b", workerId: `w-${taskId}`, action }) });
  };
  /** A task of its own task-bound worker, assigned with the contract (and its dependencies) as the previous release stored it. */
  const task = (id: string, extra: Snapshot, jobId: string | null = null, dependencies: string[] = []) => {
    agent(`w-${id}`, `Forge-${id}`, "worker", { project_id: "p", seniority: "mid", template_id: "tpl" });
    insertRow(db, "channel_members", { channel_id: "c", agent_id: `w-${id}` });
    const snapshot: Snapshot = { id, channelId: "c", assignerId: "b", assignerName: "Atlas", workerId: `w-${id}`, workerName: `Forge-${id}`,
      revision: 4, contractVersion: 1, state: "accepted", contract: { ...contract, dependencies }, dispatchSeq: 1, receivedAt: null,
      lastEventSeq: 1, updatedAt: at, result: null, review: null, ...(jobId ? { jobId } : {}), ...extra };
    message(id, null, "b", `Task assign · ${id}`);
    insertRow(db, "task_records", { id, channel_id: "c", worker_id: `w-${id}`, dispatch_seq: 1, received_at: null,
      snapshot: JSON.stringify(snapshot), job_id: jobId });
    insertRow(db, "task_events", { message_id: id, task_id: id, actor_id: "b", request_id: `assign-${id}`, request_hash: "h",
      envelope: JSON.stringify({ taskId: id, channelId: "c", revision: 1, contractVersion: 1, actorId: "b", actorRole: "brain",
        assignerId: "b", workerId: `w-${id}`, action: { type: "assign", contract: { ...contract, dependencies } } }) });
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
  const snapshots = () => Object.fromEntries(listRows(db, "task_records", { orderBy: "id" })
    .map(row => [String(row.id), JSON.parse(String(row.snapshot)) as Snapshot]));
  const open = () => {
    db.close();
    const hive = new Hive(file);
    t.after(() => hive.db.close());
    return hive;
  };
  return { db, at, task, event, launch, snapshots, open };
}

test("the upgrade puts each paused task back where its pause held it, drops dependencies and fails a queued hard-pause resume", t => {
  const home = previousHome(t), { db } = home;
  const pause = (mode: "soft" | "hard", previousState: unknown, extra: Snapshot = {}) =>
    ({ mode, requestId: "p-1", previousState, requestedAt: home.at, graceUntil: mode === "hard" ? home.at + 30_000 : null, ...extra });
  const checkpoint = { version: 1, taskRevision: 4, contractVersion: 1, workerId: "w-soft", objective: "Build a view", savedAt: home.at,
    state: "paused", messageId: "x", messageSeq: 1, data: { completedSteps: [], unresolvedQuestions: [], nextAction: "Wait", artifacts: [],
      checks: [], evidenceSeqs: [] } };
  const before = {
    soft: home.task("soft", { state: "paused", pause: pause("soft", "accepted"), checkpoint }, "held"),
    done: home.task("done", { state: "accepted_complete" }, "held", ["00000000-0000-4000-8000-000000000001"]),
    grace: home.task("grace", { state: "paused", pause: pause("hard", "changes_requested") }),
    closed: home.task("closed", { state: "paused", pause: pause("hard", "blocked", { stopRequestedAt: home.at + 1, closedAt: home.at + 2,
      resumeRequestId: "r-queued" }) }, "stopped"),
    starting: home.task("starting", { state: "paused", pause: pause("hard", "result_submitted", { stopRequestedAt: home.at + 1,
      closedAt: home.at + 2, resumeRequestId: "r-starting" }) }),
    unreadable: home.task("unreadable", { state: "paused", pause: { mode: "soft" } }),
    rejected: home.task("rejected", { state: "rejected" }, "running"),
    blocked: home.task("blocked", { state: "blocked" }),
  };
  home.event("rejected", "w-rejected", { type: "reject", reason: "Not mine" }, 2);
  home.event("soft", "human", { type: "pause", mode: "soft" }, 2);
  home.event("closed", "human", { type: "pause", mode: "hard" }, 2);
  home.event("closed", "human", { type: "hard_stop_requested" }, 3);
  home.event("closed", "human", { type: "hard_stopped" }, 4);
  home.launch("r-starting", "starting", "dispatched", { state: "launching", session: "hm-project-forge-starting" });
  home.launch("r-queued", "closed", "queued", { state: "approved" });
  home.launch("r-relaunch", "blocked", "queued", { state: "approved", permission_profile: "development", block_event_id: "x",
    reason: "Relaunch with a wider permission profile" });
  const kept = () => Object.fromEntries(["messages", "task_events", "agents", "channels"].map(table => [table, listRows(db, table, { orderBy: "rowid" })]));
  const history = kept();
  const requests = listRows(db, "launch_requests", { orderBy: "id" }), commands = listRows(db, "launcher_commands", { orderBy: "id" });

  assert.deepEqual(applyMigrations(db, { target: VERSION }).map(migration => migration.name), ["drop_task_pause_and_dependencies"]);
  const after = home.snapshots();
  const back = (id: keyof typeof before, state: string) => {
    const { pause: _pause, contract: { dependencies: _dependencies, ...current }, ...rest } = before[id] as Snapshot & { contract: Snapshot };
    assert.deepEqual(after[id], { ...rest, contract: current, state, revision: 5, updatedAt: (after[id] as Snapshot).updatedAt }, id);
    assert.ok(Number(after[id]!.updatedAt) > home.at, `${id} was updated`);
  };
  back("soft", "accepted");
  back("grace", "changes_requested");
  back("closed", "blocked");
  back("starting", "result_submitted");
  back("unreadable", "accepted");
  for (const id of ["done", "rejected", "blocked"] as const) {
    const { contract: { dependencies: _dependencies, ...current }, ...rest } = before[id] as Snapshot & { contract: Snapshot };
    assert.deepEqual(after[id], { ...rest, contract: current }, `${id} only loses its dependencies`);
  }
  assert.equal((after.soft!.checkpoint as Snapshot).state, "paused", "a saved checkpoint stays as it was saved");
  assert.deepEqual(kept(), history, "messages and task events, with their old contracts and actions, are untouched");

  assert.deepEqual(listRows(db, "jobs", { orderBy: "id", columns: ["id", "state", "revision", "closed_at"] }), [
    { id: "closed", state: "done", revision: 1, closed_at: home.at },
    { id: "held", state: "active", revision: 2, closed_at: null },
    { id: "running", state: "active", revision: 1, closed_at: null },
    { id: "stopped", state: "active", revision: 2, closed_at: null }], "no job is paused any more");
  const failed = listRows(db, "launch_requests", { orderBy: "id" });
  assert.deepEqual(failed, requests.map(row => row.id === "r-queued"
    ? { ...row, state: "failed", error: "Task pause was removed: this resume did not start" } : row),
  "only the resume still queued fails; the one starting and the relaunch stay as they were");
  const calledOff = listRows(db, "launcher_commands", { orderBy: "id" });
  assert.deepEqual(calledOff.map(({ updated_at: _at, ...row }) => row), commands.map(({ updated_at: _at, ...row }) =>
    row.id === "cmd-r-queued" ? { ...row, state: "cancelled", payload: "" } : row), "its launch command is called off");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  const migrated = { snapshots: home.snapshots(), jobs: listRows(db, "jobs"), requests: listRows(db, "launch_requests") };
  rerunMigration(db, "drop_task_pause_and_dependencies");
  assert.deepEqual({ snapshots: home.snapshots(), jobs: listRows(db, "jobs"), requests: listRows(db, "launch_requests") }, migrated,
    "running it again changes nothing");

  // The upgraded home opens. The tasks go on, and their old events still read.
  const hive = home.open();
  assert.equal(schemaVersion(hive.db), LATEST_VERSION);
  const human = hive.identity.getAgent("human"), brain = hive.identity.getAgent("b");
  const soft = hive.tasks.get(human, "soft");
  assert.deepEqual([soft.state, Object.hasOwn(soft, "pause"), soft.revision], ["accepted", false, 5]);
  const worker = hive.identity.join({ role: "worker", resumeName: "Forge-closed" }).agent;
  assert.equal(worker.id, "w-closed", "a worker a hard pause closed resumes by name");
  assert.equal(hive.tasks.event(worker, "closed", { requestId: "late", expectedRevision: 5, action: { type: "accept" } }).task.state, "accepted");
  const thread = hive.messageQueries.listMessages(human, "c", { threadId: "closed", limit: 20 }).messages;
  assert.deepEqual(thread.map(message => message.taskEvent?.action.type), ["assign", "pause", "hard_stop_requested", "hard_stopped", "accept"]);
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
