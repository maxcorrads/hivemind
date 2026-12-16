import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { LauncherVerifier, launcherSignature } from "./launcher-channel.ts";
import { startServer } from "./serve.ts";
import { deleteRows, findRow, readValue, setAgentPresence, updateRows } from "./test-fixtures.ts";
import type { WorkerTemplate, WorkerTemplateSpec } from "../shared/worker-templates.ts";
import { toLaunchAccount, type AccountUsage } from "../shared/accounts.ts";
import { remoteHivemindMcp } from "../shared/hosts.ts";
import type { LaunchContext } from "../shared/launch-prompt.ts";
import { packageVersion } from "../shared/package-root.ts";

const SECRET = Buffer.alloc(32, 0x61);
// Unmanaged: these launches are checked word for word, without a profile's flags (permission-profiles.test.ts has those).
const spec = (cap = 2): WorkerTemplateSpec => ({ label: "Worker", description: "Task work", software: "codex2",
  model: "gpt-6-sol", effort: "high", extraFlags: "", environment: { TASK_ENV: "safe" }, secretNames: [],
  seniority: "mid", focus: "tasks", maxConcurrent: cap, enabled: true, permissionProfile: "unmanaged" });

function fixture(t: TestContext, cap = 2) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-launcher-channel-"));
  const file = path.join(dir, "hive.db"), hive = new Hive(file);
  t.after(async () => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const project = hive.projects.createProject(human, { name: "Project", slug: "project", worktree: dir });
  const brain = hive.identity.join({ role: "brain", project: project.slug }).agent;
  const template = hive.workerTemplates.create(human, project.id, { slug: "worker", spec: spec(cap) });
  const app = createApp(hive, { instanceSecret: SECRET });
  const request = () => {
    const { agent, ticket } = hive.identity.reserve(human, template, "task");
    const id = randomUUID();
    const view = hive.launcherQueue.create({ requestId: id, brain, template, agent, ticket, reason: "Test task" });
    return { id, view, agent, ticket };
  };
  let nonceCounter = 0;
  const signed = async (method: string, target: string, body?: unknown, secret = SECRET, timestamp = String(Math.floor(Date.now() / 1000)), nonce?: string) => {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const n = nonce ?? (nonceCounter++).toString(16).padStart(64, "0");
    return app.request(target, { method, headers: { "content-type": "application/json",
      "x-hivemind-timestamp": timestamp, "x-hivemind-nonce": n,
      "x-hivemind-signature": launcherSignature(secret, method, target, timestamp, n, Buffer.from(raw)) },
    ...(body === undefined ? {} : { body: raw }) });
  };
  return { dir, file, hive, app, human, project, brain, template, request, signed };
}

test("signed channel authenticates method/path/query/body, rejects replay, skew, wrong secret and no-secret", async t => {
  const f = fixture(t);
  const target = "/api/launcher/next?timeoutMs=0";
  assert.equal((await f.signed("GET", target, undefined, Buffer.alloc(32))).status, 401);
  const stale = String(Math.floor(Date.now() / 1000) - 61);
  assert.equal((await f.signed("GET", target, undefined, SECRET, stale)).status, 401);
  const first = await f.signed("GET", target);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { command: null });
  const nonce = "f".repeat(64), at = String(Math.floor(Date.now() / 1000));
  assert.equal((await f.signed("GET", target, undefined, SECRET, at, nonce)).status, 200);
  assert.equal((await f.signed("GET", target, undefined, SECRET, at, nonce)).status, 401);
  const signature = launcherSignature(SECRET, "GET", target, at, "e".repeat(64), Buffer.alloc(0));
  const tampered = await f.app.request("/api/launcher/next?timeoutMs=1", { headers: {
    "x-hivemind-timestamp": at, "x-hivemind-nonce": "e".repeat(64), "x-hivemind-signature": signature } });
  assert.equal(tampered.status, 401);
  const unavailable = createApp(f.hive);
  assert.equal((await unavailable.request(target)).status, 404);
});

test("future-dated nonce stays rejected for its entire 120 second validity interval", async () => {
  let now = 1_000_000;
  const verifier = new LauncherVerifier(SECRET, () => now);
  const at = String(Math.floor(now / 1000) + 60), nonce = "a".repeat(64), target = "/api/launcher/next?timeoutMs=0";
  const request = () => new Request(`http://127.0.0.1${target}`, { headers: {
    "x-hivemind-timestamp": at, "x-hivemind-nonce": nonce,
    "x-hivemind-signature": launcherSignature(SECRET, "GET", target, at, nonce, Buffer.alloc(0)) } });
  await verifier.verify(request());
  now += 61_000;
  await assert.rejects(verifier.verify(request()), /Invalid launcher proof/);
  now += 58_000;
  await assert.rejects(verifier.verify(request()), /Invalid launcher proof/);
});

test("a long poll hands out the launch a request queues while it waits", async t => {
  const f = fixture(t);
  const pending = f.signed("GET", "/api/launcher/next?timeoutMs=5000");
  for (let n = 0; n < 30 && f.hive.bus.listenerCount("launcher-queue") === 0; n++)
    await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(f.hive.bus.listenerCount("launcher-queue"), 1);
  const { id } = f.request();
  const { command } = await (await pending).json() as { command: { kind: string; requestId: string } };
  assert.deepEqual({ kind: command.kind, requestId: command.requestId }, { kind: "launch", requestId: id });
  assert.equal(f.hive.bus.listenerCount("launcher-queue"), 0);
});

test("a request queues at once, its encrypted claim survives restart, the result scrubs the payload and the public view hides the ticket", async t => {
  const f = fixture(t), { id, ticket, view } = f.request();
  assert.equal(view.state, "approved");
  assert.equal(JSON.stringify(view).includes(ticket), false);
  const row = findRow(f.hive, "launcher_commands", { request_id: id })!;
  assert.equal(String(row.payload).includes(ticket), false);
  assert.match(String(row.payload), /^v1:/);
  const key = path.join(f.dir, "launcher-queue.key");
  assert.equal(statSync(key).mode & 0o777, 0o600);
  assert.equal(readFileSync(f.file).includes(ticket), false);
  const response = await f.signed("GET", "/api/launcher/next?timeoutMs=0");
  assert.equal(response.status, 200);
  const command = (await response.json() as { command: { id: string; kind: string; session: string; command: string; cwd: string } }).command;
  assert.equal(command.kind, "launch");
  assert.ok(command.command.includes(ticket));
  assert.equal(command.cwd, realpathSync(f.dir));
  assert.match(command.session, /^hm-project-/);
  const other = new Hive(f.file);
  t.after(async () => { other.db.close(); });
  assert.deepEqual(other.launcherQueue.next("http://127.0.0.1:7520"), command);
  const result = await f.signed("POST", `/api/launcher/${command.id}/result`, { status: "launched", session: command.session });
  assert.equal(result.status, 200);
  assert.equal((await f.signed("POST", `/api/launcher/${command.id}/result`, { status: "launched", session: command.session })).status, 200);
  assert.equal(readValue(f.hive, "launcher_commands", "payload", { id: command.id }), "");
  assert.equal((await f.signed("GET", "/api/launcher/next?timeoutMs=0")).status, 200);
  assert.equal(f.hive.launcherQueue.get(id).state, "launched");
  assert.equal(JSON.stringify(f.hive.launcherQueue.get(id)).includes(ticket), false);
});

test("signed launch wire omits an empty template environment and keeps nonempty variables", async t => {
  const f = fixture(t), withVariables = f.request();
  const target = "/api/launcher/next?timeoutMs=0";
  const first = await f.signed("GET", target);
  assert.equal(first.status, 200);
  const withEnvironment = (await first.json() as { command: Record<string, unknown> }).command;
  assert.equal(withEnvironment.kind, "launch");
  assert.deepEqual(withEnvironment.environment, { TASK_ENV: "safe" });
  assert.equal((await f.signed("POST", `/api/launcher/${withEnvironment.id}/result`,
    { status: "launched", session: withEnvironment.session })).status, 200);
  assert.equal(f.hive.launcherQueue.get(withVariables.id).state, "launched");

  const template = f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "no-variables", spec: { ...spec(), environment: {} } });
  const { agent, ticket } = f.hive.identity.reserve(f.human, template, "task");
  f.hive.launcherQueue.create({ requestId: randomUUID(), brain: f.brain, template, agent, ticket });
  const second = await f.signed("GET", target);
  assert.equal(second.status, 200);
  const withoutEnvironment = (await second.json() as { command: Record<string, unknown> }).command;
  assert.equal(withoutEnvironment.kind, "launch");
  assert.equal("environment" in withoutEnvironment, false);
});

test("signed resume wire also omits an empty template environment", async t => {
  const f = fixture(t), target = "/api/launcher/next?timeoutMs=0";
  const template = f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "no-variables", spec: { ...spec(), environment: {} } });
  const brain = f.hive.identity.getAgent(f.brain.id);
  const requested = f.hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: template.slug,
    contract: { objective: "Build a view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"],
      dependencies: [], evidenceSeqs: [] } });
  const claim = (await (await f.signed("GET", target)).json() as { command: Record<string, unknown> }).command;
  assert.equal(claim.kind, "launch");
  assert.equal("environment" in claim, false);
  const ticket = /hmc_[0-9a-f]{48}/.exec(String(claim.command))?.[0];
  assert.ok(ticket);
  assert.equal((await f.signed("POST", `/api/launcher/${claim.id}/result`,
    { status: "launched", session: claim.session })).status, 200);
  f.hive.identity.join({ role: "worker", claim: ticket });

  const task = () => f.hive.tasks.get(f.human, requested.task.id);
  const pause = f.hive.tasks.control(f.human, requested.task.id,
    { requestId: randomUUID(), expectedRevision: task().revision, action: { type: "pause", mode: "hard" } });
  f.hive.tasks.sweepHardPauses(pause.task.pause!.graceUntil!);
  const kill = (await (await f.signed("GET", target)).json() as { command: Record<string, unknown> }).command;
  assert.equal(kill.kind, "kill");
  assert.equal((await f.signed("POST", `/api/launcher/${kill.id}/result`, { status: "killed" })).status, 200);
  f.hive.tasks.control(f.human, requested.task.id,
    { requestId: randomUUID(), expectedRevision: task().revision, action: { type: "resume" } });
  const resume = (await (await f.signed("GET", target)).json() as { command: Record<string, unknown> }).command;
  assert.equal(resume.kind, "launch");
  assert.equal("environment" in resume, false);
});

test("missing, corrupt and non-private escrow keys fail closed while a command is pending", async t => {
  const f = fixture(t), { id } = f.request();
  const key = path.join(f.dir, "launcher-queue.key"), original = readFileSync(key);
  rmSync(key);
  assert.throws(() => new Hive(f.file), /key is missing/);
  writeFileSync(key, randomBytes(32), { mode: 0o600 });
  assert.throws(() => new Hive(f.file), /authentication failed/);
  writeFileSync(key, original, { mode: 0o600 });
  chmodSync(key, 0o644);
  assert.throws(() => new Hive(f.file), /private 0600/);
  chmodSync(key, 0o600);
  assert.equal(f.hive.launcherQueue.get(id).state, "approved");
});

test("an expired reservation is never launched and frees its template slot", async t => {
  const f = fixture(t, 1), stale = f.request();
  assert.throws(() => f.request(), /already has 1 of at most 1 workers/);
  updateRows(f.hive, "agents", { pending_until: 0 }, { id: stale.agent.id });
  assert.deepEqual(await (await f.signed("GET", "/api/launcher/next?timeoutMs=0")).json(), { command: null });
  assert.equal(f.hive.launcherQueue.get(stale.id).state, "expired");
  assert.equal(readValue(f.hive, "launcher_commands", "payload", { request_id: stale.id }), "");
  assert.equal(f.hive.identity.getAgent(stale.agent.id).removedAt !== undefined, true);
  const running = f.request();
  assert.equal(f.hive.launcherQueue.get(running.id).state, "approved");
});

test("a queued launch waits for a free slot after Human lowers its template's limit, without holding up other templates", async t => {
  const f = fixture(t, 2), requests = [f.request(), f.request()];
  const next = async () => (await (await f.signed("GET", "/api/launcher/next?timeoutMs=0")).json() as
    { command: { id: string; kind: string; requestId: string; session: string } | null }).command;
  const limit = (maxConcurrent: number) => f.hive.workerTemplates.update(f.human, f.template.id,
    { expectedRevision: f.hive.workerTemplates.get(f.template.id).revision, spec: { ...spec(), maxConcurrent } });
  // Both requests were made within the limit of two; then Human allows one.
  limit(1);
  const started = (await next())!;
  const waiting = requests.find(request => request.id !== started.requestId)!;
  assert.equal(requests.some(request => request.id === started.requestId), true);
  assert.equal((await f.signed("POST", `/api/launcher/${started.id}/result`, { status: "launched", session: started.session })).status, 200);
  assert.equal(await next(), null, "the one slot is taken");
  assert.equal(f.hive.launcherQueue.get(waiting.id).state, "approved");
  assert.equal(readValue(f.hive, "launcher_commands", "state", { request_id: waiting.id }), "queued");

  // A launch from another template behind it in the queue goes out meanwhile.
  const other = f.hive.workerTemplates.create(f.human, f.project.id, { slug: "other", spec: spec(1) });
  const reserved = f.hive.identity.reserve(f.human, other, "elsewhere"), otherId = randomUUID();
  f.hive.launcherQueue.create({ requestId: otherId, brain: f.brain, template: other, agent: reserved.agent, ticket: reserved.ticket });
  const elsewhere = (await next())!;
  assert.equal(elsewhere.requestId, otherId);
  assert.equal((await f.signed("POST", `/api/launcher/${elsewhere.id}/result`, { status: "launched", session: elsewhere.session })).status, 200);
  assert.equal(await next(), null);

  // With room again, the waiting launch starts with its own claim.
  limit(2);
  const resumed = (await next())!;
  assert.equal(resumed.requestId, waiting.id);
  assert.equal(f.hive.launcherQueue.get(waiting.id).state, "launching");
});

test("the reservation sweep expires a queued request whose worker never started", async t => {
  const f = fixture(t), pending = f.request();
  updateRows(f.hive, "agents", { pending_until: 0 }, { id: pending.agent.id });
  f.hive.identity.expireReservations();
  f.hive.launcherQueue.sweepExpired();
  assert.equal(f.hive.launcherQueue.get(pending.id).state, "expired");
  assert.deepEqual(await (await f.signed("GET", "/api/launcher/next?timeoutMs=0")).json(), { command: null });
});

test("historical request retains template snapshot after delete; project deletion purges its queue before identities", async t => {
  const f = fixture(t), retired = f.request();
  f.hive.launcherQueue.kill(retired.id);
  assert.equal(f.hive.launcherQueue.get(retired.id).state, "cancelled");
  f.hive.workerTemplates.delete(f.human, f.template.id, f.template.revision);
  const historical = f.hive.launcherQueue.get(retired.id);
  assert.equal(historical.templateId, f.template.id);
  assert.equal(historical.templateLabel, f.template.spec.label);
  setAgentPresence(f.hive, f.brain.id, { online: false });
  f.hive.projects.deleteProject(f.human, f.project.slug);
  assert.equal(findRow(f.hive, "launch_requests", { id: retired.id }), undefined);
  assert.equal(findRow(f.hive, "launcher_commands", { request_id: retired.id }), undefined);
});

test("real HTTP launcher channel bypasses Human cookie, and client disconnect releases long-poll waiter", async t => {
  const f = fixture(t);
  process.env.HIVEMIND_INSTANCE_SECRET = SECRET.toString("hex");
  const server = startServer({ port: 0, hive: f.hive });
  try {
    const port = await server.ready, base = `http://127.0.0.1:${port}`;
    const target = "/api/launcher/next?timeoutMs=30000";
    const at = String(Math.floor(Date.now() / 1000)), nonce = "d".repeat(64);
    const controller = new AbortController();
    const pending = fetch(base + target, { signal: controller.signal, headers: {
      "x-hivemind-timestamp": at, "x-hivemind-nonce": nonce,
      "x-hivemind-signature": launcherSignature(SECRET, "GET", target, at, nonce, Buffer.alloc(0)) } });
    for (let n = 0; n < 30 && f.hive.bus.listenerCount("launcher-queue") === 0; n++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.hive.bus.listenerCount("launcher-queue"), 1);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    for (let n = 0; n < 30 && f.hive.bus.listenerCount("launcher-queue") !== 0; n++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.hive.bus.listenerCount("launcher-queue"), 0);
    assert.equal(f.hive.bus.listenerCount("launch-requests"), 1, "only serve's realtime forwarder remains");
    const valid = "/api/launcher/next?timeoutMs=0", secondNonce = "c".repeat(64);
    const response = await fetch(base + valid, { headers: { "x-hivemind-timestamp": at,
      "x-hivemind-nonce": secondNonce,
      "x-hivemind-signature": launcherSignature(SECRET, "GET", valid, at, secondNonce, Buffer.alloc(0)) } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { command: null });
  } finally { await server.shutdown(); }
  const noSecret = startServer({ port: 0, hive: f.hive });
  try {
    const port = await noSecret.ready;
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/launcher/next?timeoutMs=0`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/launcher/accounts`)).status, 404);
  } finally { await noSecret.shutdown(); }
});

test("project deletion waits for a dispatched launch and its compensating kill", async t => {
  const f = fixture(t), launched = f.request();
  setAgentPresence(f.hive, f.brain.id, { online: false });
  const launch = f.hive.launcherQueue.next("http://127.0.0.1:7520")!;
  assert.equal(launch.kind, "launch");
  f.hive.launcherQueue.kill(launched.id);
  assert.throws(() => f.hive.projects.deleteProject(f.human, f.project.slug), /Settle launch and session commands/);
  if (launch.kind !== "launch") throw new Error("Expected launch");
  const next = f.hive.launcherQueue.next("http://127.0.0.1:7520")!;
  assert.equal(next.kind, "kill", "a cancelled dispatch is never redelivered as a fresh launch");
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  const kill = f.hive.launcherQueue.next("http://127.0.0.1:7520")!;
  assert.equal(kill.kind, "kill");
  assert.throws(() => f.hive.projects.deleteProject(f.human, f.project.slug), /Settle launch and session commands/);
  f.hive.launcherQueue.result(kill.id, { status: "killed" });
  assert.equal(f.hive.identity.getAgent(launched.agent.id).removedAt !== undefined, true);
  f.hive.projects.deleteProject(f.human, f.project.slug);
});

test("failed kill keeps project and command history until session closure is resolved", async t => {
  const f = fixture(t), launched = f.request();
  setAgentPresence(f.hive, f.brain.id, { online: false });
  const launch = f.hive.launcherQueue.next("http://127.0.0.1:7520")!;
  if (launch.kind !== "launch") throw new Error("Expected launch");
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  f.hive.launcherQueue.kill(launched.id);
  const kill = f.hive.launcherQueue.next("http://127.0.0.1:7520")!;
  f.hive.launcherQueue.result(kill.id, { status: "failed" });
  assert.match(f.hive.launcherQueue.get(launched.id).error ?? "", /Session close failed/);
  assert.throws(() => f.hive.projects.deleteProject(f.human, f.project.slug), /Settle launch and session commands/);
  assert.ok(findRow(f.hive, "launcher_commands", { id: kill.id }));
  f.hive.launcherQueue.kill(launched.id);
  const retry = f.hive.launcherQueue.next("http://127.0.0.1:7520")!;
  assert.equal(retry.kind, "kill");
  assert.notEqual(retry.id, kill.id);
  f.hive.launcherQueue.kill(launched.id);
  assert.equal(f.hive.launcherQueue.next("http://127.0.0.1:7520")!.id, retry.id);
  f.hive.launcherQueue.result(retry.id, { status: "killed" });
  assert.equal(f.hive.launcherQueue.get(launched.id).error, null);
  f.hive.projects.deleteProject(f.human, f.project.slug);
});

/** A brain request for `template`, as the launcher channel sees it. */
function queueLaunch(f: ReturnType<typeof fixture>, template: WorkerTemplate): string {
  const { agent, ticket } = f.hive.identity.reserve(f.human, template, "task");
  const requestId = randomUUID();
  f.hive.launcherQueue.create({ requestId, brain: f.brain, template, agent, ticket });
  return requestId;
}

/** The next launch command, settled as launched so that the following call moves on to the next request. */
function takeLaunch(f: ReturnType<typeof fixture>) {
  const command = f.hive.launcherQueue.next("http://127.0.0.1:7520");
  if (command?.kind !== "launch") throw new Error("Expected launch");
  f.hive.launcherQueue.result(command.id, { status: "launched", session: command.session });
  return command;
}

/** Phase 5 supplies usage; until then a test stands in for it through the account store's usage provider. */
function supplyUsage(f: ReturnType<typeof fixture>, usage: Map<string, AccountUsage>) {
  (f.hive.accounts as unknown as { usage: () => ReadonlyMap<string, AccountUsage> }).usage = () => usage;
}

const limited = (accountId: string, limitResetAt: number): AccountUsage => ({ accountId, snapshot: null, lastAttemptAt: null,
  lastError: null, limitResetAt, limitErrorAt: null });

/** A fresh snapshot whose only window is used up and gives no reset time. */
const full = (accountId: string): AccountUsage => ({ accountId, snapshot: { accountId, capturedAt: Date.now(), source: "codex",
  plan: "subscription", windows: [{ key: "five_hour", label: "5 h", usedPercent: 100, resetsAt: null }], error: null,
  limitErrorAt: null }, lastAttemptAt: null, lastError: null, limitResetAt: null, limitErrorAt: null });

test("a Codex template launch runs under the policy's account or its pin, and carries it on the command", async t => {
  const f = fixture(t);
  const worker = f.hive.workerTemplates.create(f.human, f.project.id, { slug: "codex-worker", spec: { ...spec(8), software: "codex" } });
  queueLaunch(f, worker);
  assert.equal("account" in takeLaunch(f), false, "no accounts, no field");

  const work = f.hive.accounts.create(f.human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  const personal = f.hive.accounts.create(f.human, { driver: "codex", label: "Codex personal", homePath: "", shadowPath: "~/.codex-personal" });
  queueLaunch(f, worker);
  assert.deepEqual(takeLaunch(f).account, toLaunchAccount(work), "sequential takes the first account");
  assert.notEqual(f.hive.accounts.get(work.id).lastSelectedAt, null, "the pick is recorded");

  const pinned = f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "codex-pinned", spec: { ...spec(8), software: "codex", accountId: personal.id } });
  queueLaunch(f, pinned);
  assert.deepEqual(takeLaunch(f).account, toLaunchAccount(personal), "the pin wins over the policy");
});

test("a queued launch runs the command its account names, for a template, a brain's request, a resume and a host", async t => {
  const f = fixture(t);
  const launchOf = (command: ReturnType<typeof takeLaunch>) => command.kind === "launch" ? command : assert.fail("Expected launch");
  const worker = f.hive.workerTemplates.create(f.human, f.project.id, { slug: "codex-worker", spec: { ...spec(8), software: "codex" } });
  const work = f.hive.accounts.create(f.human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "", command: "codex-work" });
  const plain = f.hive.accounts.create(f.human, { driver: "codex", label: "Codex plain", homePath: "", shadowPath: "~/.codex-plain" });

  // The policy's pick: Software stays codex, with Codex's flags, and the account's command is the word that runs.
  queueLaunch(f, worker);
  const picked = launchOf(takeLaunch(f));
  // Its notify runs this server's CLI after each turn (#463), with the CLI's files in the clients folder.
  assert.match(picked.command, /^HIVEMIND_ROLE='worker' codex-work -m gpt-6-sol -c model_reasoning_effort=high -c 'notify=\["\/bin\/sh", "-c", "HIVEMIND_HOME=.*\/clients.* codex-notify \\"\$@\\"", "hivemind"\]' '/,
    picked.command.slice(0, 120));
  assert.deepEqual(picked.account, { ...toLaunchAccount(work), command: "codex-work" }, "the broker learns the command with the account");

  // A pin to an account without a command of its own runs the driver's, and carries no command, as before the field.
  const pinned = f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "codex-pinned", spec: { ...spec(8), software: "codex", accountId: plain.id } });
  queueLaunch(f, pinned);
  const driver = launchOf(takeLaunch(f));
  assert.ok(driver.command.startsWith("HIVEMIND_ROLE='worker' codex -m gpt-6-sol "));
  assert.equal("command" in driver.account!, false);

  // A Software alias takes no account, so it runs as it always did.
  queueLaunch(f, f.template);
  const alias = launchOf(takeLaunch(f));
  assert.ok(alias.command.startsWith("HIVEMIND_ROLE='worker' codex2 -m gpt-6-sol "));
  assert.equal("account" in alias, false);

  // A brain's own request, on a remote host, then its resume there: the Claude account's command, with Claude's flags.
  const claude = f.hive.accounts.create(f.human, { driver: "claude", label: "Claude work", homePath: "", shadowPath: "", command: "/opt/tools/claude-work" });
  const host = catalogHost(1, { online: true }), target = "/api/launcher/next?timeoutMs=0";
  assert.equal((await f.signed("PUT", "/api/launcher/hosts", { hosts: [host] })).status, 200);
  const remote = f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "claude-remote", spec: { ...spec(8), software: "claude", model: "opus", environment: {}, hostId: host.id } });
  const brain = f.hive.identity.getAgent(f.brain.id);
  const requested = f.hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: remote.slug,
    contract: { objective: "Build a view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], dependencies: [], evidenceSeqs: [] } });
  const claim = (await (await f.signed("GET", target)).json() as { command: Record<string, any> }).command;
  assert.equal(claim.host, host.id);
  // Every Claude launch gets Hivemind's settings file, written by the host's runtime (its Stop hook, and the tap's).
  assert.match(String(claim.command), /^hivemind_claude_settings="\$\(HIVEMIND_HOME=~\/'[^']+\/clients' [^)]+ claude-settings\)" && /);
  assert.ok(String(claim.command).includes(`&& HIVEMIND_ROLE='worker' /opt/tools/claude-work --settings "$hivemind_claude_settings" --model opus --effort high --mcp-config '`),
    String(claim.command).slice(0, 300));
  assert.deepEqual(claim.account, { ...toLaunchAccount(claude), command: "/opt/tools/claude-work" });
  assert.match(String(claim.command), /\$support\/remote\//, "the host's MCP");
  const ticket = /hmc_[0-9a-f]{48}/.exec(String(claim.command))?.[0];
  assert.ok(ticket);
  assert.equal((await f.signed("POST", `/api/launcher/${claim.id}/result`, { status: "launched", session: claim.session })).status, 200);
  f.hive.identity.join({ role: "worker", claim: ticket });

  const task = () => f.hive.tasks.get(f.human, requested.task.id);
  const pause = f.hive.tasks.control(f.human, requested.task.id,
    { requestId: randomUUID(), expectedRevision: task().revision, action: { type: "pause", mode: "hard" } });
  f.hive.tasks.sweepHardPauses(pause.task.pause!.graceUntil!);
  const kill = (await (await f.signed("GET", target)).json() as { command: Record<string, any> }).command;
  assert.equal(kill.kind, "kill");
  assert.equal((await f.signed("POST", `/api/launcher/${kill.id}/result`, { status: "killed" })).status, 200);
  // Human renames the command meanwhile: the resume runs what the account names now.
  f.hive.accounts.update(f.human, claude.id, { expectedRevision: 1, command: "claude-work" });
  f.hive.tasks.control(f.human, requested.task.id, { requestId: randomUUID(), expectedRevision: task().revision, action: { type: "resume" } });
  const resume = (await (await f.signed("GET", target)).json() as { command: Record<string, any> }).command;
  assert.equal(resume.kind, "launch");
  assert.equal(resume.host, host.id);
  assert.ok(String(resume.command).includes(`&& HIVEMIND_ROLE='worker' claude-work --settings "$hivemind_claude_settings" --model opus `));
  assert.match(String(resume.command), /resume=/, "a resume prompt");
  assert.equal(resume.account.command, "claude-work");
});

test("a launch that cannot start yet picks no account: the policy's turn is not spent", async t => {
  const f = fixture(t);
  const account = f.hive.accounts.create(f.human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "", command: "codex-work" });
  const worker = f.hive.workerTemplates.create(f.human, f.project.id, { slug: "codex-worker", spec: { ...spec(8), software: "codex" } });
  const waiting = queueLaunch(f, worker);
  // The project loses its folder after the request was made: the launch waits, and no account counts as picked.
  updateRows(f.hive, "projects", { worktree: null }, { id: f.project.id });
  assert.throws(() => takeLaunch(f), { message: "Project needs a worktree before a worker can launch" });
  assert.equal(f.hive.accounts.get(account.id).lastSelectedAt, null);
  updateRows(f.hive, "projects", { worktree: f.dir }, { id: f.project.id });
  const launch = takeLaunch(f);
  assert.equal(launch.requestId, waiting);
  assert.ok(launch.kind === "launch" && launch.command.startsWith("HIVEMIND_ROLE='worker' codex-work "));
  assert.notEqual(f.hive.accounts.get(account.id).lastSelectedAt, null);
});

test("an exhausted pool keeps the launch queued until a reset passes, with the first reset in the message", async t => {
  const f = fixture(t);
  const soon = Date.now() + 3_600_000;
  const work = f.hive.accounts.create(f.human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  const personal = f.hive.accounts.create(f.human, { driver: "codex", label: "Codex personal", homePath: "", shadowPath: "~/.codex-personal" });
  const usage = new Map([[work.id, limited(work.id, soon)], [personal.id, limited(personal.id, soon + 3_600_000)]]);
  supplyUsage(f, usage);
  const worker = f.hive.workerTemplates.create(f.human, f.project.id, { slug: "codex-worker", spec: { ...spec(8), software: "codex" } });
  const waiting = queueLaunch(f, worker);
  assert.throws(() => takeLaunch(f), { message: `Every Codex account is used up until ${new Date(soon).toLocaleString()}` });
  assert.equal(f.hive.launcherQueue.get(waiting).state, "approved", "the request stays queued");
  usage.set(work.id, full(work.id)).set(personal.id, full(personal.id));
  assert.throws(() => takeLaunch(f), { message: "Every Codex account is used up" }, "no known reset, no time");

  usage.set(work.id, limited(work.id, Date.now() - 1));
  const launch = takeLaunch(f);
  assert.equal(launch.requestId, waiting);
  assert.deepEqual(launch.account, toLaunchAccount(work));
});

test("a launch variable the chosen account manages fails the queued launch and names the variable", async t => {
  const f = fixture(t);
  // Created before any account exists, which the template store allows; the policy then picks an account for it.
  const worker = f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "codex-worker", spec: { ...spec(8), software: "codex", environment: { CODEX_HOME: "/elsewhere" } } });
  f.hive.accounts.create(f.human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  queueLaunch(f, worker);
  assert.throws(() => takeLaunch(f), { message: "CODEX_HOME is managed by the account Codex work; remove it." });
});

test("a pin to an account that was removed fails the queued launch", async t => {
  const f = fixture(t);
  const work = f.hive.accounts.create(f.human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  const pinned = f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "codex-pinned", spec: { ...spec(8), software: "codex", accountId: work.id } });
  deleteRows(f.hive, "agent_accounts", { id: work.id });
  queueLaunch(f, pinned);
  assert.throws(() => takeLaunch(f), { message: "The pinned account no longer exists" });
});

/** A usage snapshot as Server.app posts it; `overrides` replaces any field. */
const usageSnapshot = (accountId: string, overrides: Record<string, unknown> = {}) => ({ accountId, capturedAt: Date.now(),
  source: "codex", plan: "subscription", windows: [{ key: "codex.primary", label: "5 h", usedPercent: 40, resetsAt: Date.now() + 3_600_000 }],
  error: null, limitErrorAt: null, ...overrides });

test("launcher accounts and usage refuse an unsigned request exactly as /next does", async t => {
  const f = fixture(t);
  const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
  const next = await answer(await f.app.request("/api/launcher/next?timeoutMs=0"));
  const accounts = await answer(await f.app.request("/api/launcher/accounts"));
  const usage = await answer(await f.app.request("/api/launcher/usage", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ snapshots: [] }) }));
  assert.equal(next.status, 401);
  assert.deepEqual(accounts, next);
  assert.deepEqual(usage, next);
  const unavailable = createApp(f.hive);
  assert.equal((await unavailable.request("/api/launcher/accounts")).status, 404);
  assert.equal((await unavailable.request("/api/launcher/usage", { method: "POST", body: "{}" })).status, 404);
});

test("signed accounts list answers each catalog entry as a LaunchAccount and nothing more", async t => {
  const f = fixture(t);
  assert.deepEqual(await (await f.signed("GET", "/api/launcher/accounts")).json(), { accounts: [] });
  const work = f.hive.accounts.create(f.human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  const personal = f.hive.accounts.create(f.human, { driver: "claude", label: "Claude personal", homePath: "", shadowPath: "~/.claude-personal" });
  const response = await f.signed("GET", "/api/launcher/accounts");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { accounts: [toLaunchAccount(personal), toLaunchAccount(work)] });
  // An account that names its command carries it, for the usage probe and the login hints; the others are as before.
  const wrapped = f.hive.accounts.create(f.human, { driver: "codex", label: "Codex wrapped", homePath: "~/.codex-wrapped", shadowPath: "", command: "codex-work" });
  const listed = await (await f.signed("GET", "/api/launcher/accounts")).json() as { accounts: Record<string, unknown>[] };
  assert.deepEqual(listed.accounts, [
    { id: personal.id, driver: "claude", label: "Claude personal", homePath: "", shadowPath: "~/.claude-personal" },
    { id: work.id, driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" },
    { id: wrapped.id, driver: "codex", label: "Codex wrapped", homePath: "~/.codex-wrapped", shadowPath: "", command: "codex-work" },
  ]);
});

test("signed usage post stores snapshots, refuses unknown keys, sizes and accounts, and an error keeps the windows", async t => {
  const f = fixture(t);
  const work = f.hive.accounts.create(f.human, { driver: "codex", label: "Codex work", homePath: "~/.codex-work", shadowPath: "" });
  const post = (body: unknown) => f.signed("POST", "/api/launcher/usage", body);
  assert.equal((await post({ snapshots: [], extra: true })).status, 400);
  assert.equal((await post({ snapshots: [usageSnapshot(work.id, { extra: true })] })).status, 400);
  assert.equal((await post({ snapshots: Array.from({ length: 17 }, () => usageSnapshot(work.id)) })).status, 400);
  assert.equal((await post({ snapshots: [usageSnapshot(work.id), usageSnapshot("missing-account")] })).status, 404);
  assert.deepEqual(f.hive.accountUsage.list(), [], "a refused batch stores nothing");

  const good = usageSnapshot(work.id);
  assert.equal((await post({ snapshots: [good] })).status, 200);
  assert.deepEqual(f.hive.accountUsage.map().get(work.id)?.snapshot?.windows, good.windows);

  const failed = usageSnapshot(work.id, { capturedAt: good.capturedAt + 60_000, windows: [], error: "Usage read failed" });
  assert.equal((await post({ snapshots: [failed] })).status, 200);
  const usage = f.hive.accountUsage.map().get(work.id)!;
  assert.deepEqual(usage.snapshot?.windows, good.windows, "an error keeps the previous windows");
  assert.equal(usage.snapshot?.capturedAt, good.capturedAt);
  assert.equal(usage.lastError, "Usage read failed");
  assert.equal(usage.lastAttemptAt, failed.capturedAt);

  const windows = Array.from({ length: 8 }, (_, n) => ({ key: `codex.window${n}`, label: `Window ${n} label`, usedPercent: n * 10, resetsAt: null }));
  const sixteen = { snapshots: Array.from({ length: 16 }, () => usageSnapshot(work.id, { windows })) };
  assert.ok(JSON.stringify(sixteen).length > 4096, "the usage post carries more than the 4 KiB launcher limit");
  assert.equal((await post(sixteen)).status, 200);
  assert.equal((await post({ snapshots: [], padding: "x".repeat(64 * 1024) })).status, 413);
  assert.equal((await f.signed("POST", `/api/launcher/${randomUUID()}/result`, { status: "killed", padding: "x".repeat(5000) })).status, 413,
    "the 4 KiB limit still applies to the other launcher routes");
});

/** A host as Server.app's catalog sends it (HivemindKit HostCatalogEntry). */
const catalogHost = (n: number, overrides: Record<string, unknown> = {}) => ({
  id: `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`, label: `Build Mac ${n}`, online: false, ...overrides });

test("with no host the server holds an empty catalog, and an unsigned catalog put is refused like /next", async t => {
  const f = fixture(t);
  assert.deepEqual(f.hive.hosts.list(), [], "a hive without hosts has none, as before hosts");
  const next = await f.app.request("/api/launcher/next?timeoutMs=0");
  const put = await f.app.request("/api/launcher/hosts", { method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ hosts: [catalogHost(1)] }) });
  assert.equal(put.status, 401);
  assert.deepEqual(await put.json(), await next.json());
  assert.equal((await createApp(f.hive).request("/api/launcher/hosts", { method: "PUT", body: "{}" })).status, 404);
  assert.deepEqual(f.hive.hosts.list(), []);
});

test("a signed catalog put replaces the hosts whole and refuses anything but id, label, online and a problem", async t => {
  const f = fixture(t);
  const put = (body: unknown) => f.signed("PUT", "/api/launcher/hosts", body);
  const first = [catalogHost(1), catalogHost(2, { online: true })];
  assert.equal((await put({ hosts: first })).status, 200);
  assert.deepEqual(f.hive.hosts.list(), first);
  assert.deepEqual(f.hive.hosts.get(first[1]!.id), first[1]);
  assert.equal((await put({ hosts: [catalogHost(2)] })).status, 200);
  assert.deepEqual(f.hive.hosts.list(), [catalogHost(2)], "the catalog is replaced, not merged");

  const refused = async (body: unknown) => {
    const response = await put(body);
    assert.equal(response.status, 400, JSON.stringify(body).slice(0, 80));
    return (await response.json() as { error: string }).error;
  };
  const leak = await refused({ hosts: [catalogHost(3, { ssh: "user@mini.local" })] });
  assert.ok(!leak.includes("mini.local"), "a refusal names fields, never values");
  await refused({ hosts: [catalogHost(3, { id: "20000000-0000-4000-8000-00000000000A" })] });
  await refused({ hosts: [catalogHost(3, { label: " " })] });
  await refused({ hosts: [catalogHost(3, { label: "Build\nMac" })] });
  await refused({ hosts: [catalogHost(3, { label: "x".repeat(81) })] });
  await refused({ hosts: [catalogHost(3, { online: "yes" })] });
  await refused({ hosts: [catalogHost(3), catalogHost(3)] });
  await refused({ hosts: Array.from({ length: 17 }, (_, n) => catalogHost(n)) });
  await refused({ hosts: [], extra: true });
  await refused({ hosts: [catalogHost(3, { problem: { kind: "unreachable", message: "Host is down", since: 1, extra: 1 } })] });
  await refused({ hosts: [catalogHost(3, { problem: { kind: "unreachable", message: "x".repeat(301), since: 1 } })] });
  assert.deepEqual(f.hive.hosts.list(), [catalogHost(2)], "a refused catalog changes nothing");
  const troubled = catalogHost(3, { problem: { kind: "listing", message: "list-sessions failed: tmux: server exited", since: 5 } });
  assert.equal((await put({ hosts: [troubled] })).status, 200);
  assert.deepEqual(f.hive.hosts.list(), [troubled], "a host's problem is kept for Needs you");
  assert.deepEqual((await (await f.app.request("/api/ui/hosts")).json() as { hosts: unknown[] }).hosts, [troubled]);

  const sixteen = { hosts: Array.from({ length: 16 }, (_, n) => catalogHost(n, { label: "日".repeat(80) })) };
  assert.ok(Buffer.byteLength(JSON.stringify(sixteen)) > 4096, "sixteen long labels pass the 4 KiB launcher limit");
  assert.equal((await put(sixteen)).status, 200);
  assert.equal(f.hive.hosts.list().length, 16);
  const problems = { hosts: Array.from({ length: 16 }, (_, n) => catalogHost(n, { label: "日".repeat(80),
    problem: { kind: "unreachable", message: "日".repeat(300), since: 1 } })) };
  assert.ok(Buffer.byteLength(JSON.stringify(problems)) > 16 * 1024, "sixteen hosts with long problems pass 16 KiB");
  assert.equal((await put(problems)).status, 200);
  assert.equal((await put({ hosts: [], padding: "x".repeat(32 * 1024) })).status, 413);
  assert.equal((await put({ hosts: [] })).status, 200);
  assert.deepEqual(f.hive.hosts.list(), [], "the last host removed clears the catalog");
});

test("with no host a template launch carries no host and this Mac's MCP, exactly as before hosts", async t => {
  const f = fixture(t);
  const claude = f.hive.workerTemplates.create(f.human, f.project.id, { slug: "claude-worker", spec: { ...spec(8), software: "claude" } });
  const requestId = queueLaunch(f, claude);
  assert.equal(f.hive.launcherQueue.get(requestId).hostId, null);
  assert.equal(f.hive.launcherQueue.get(requestId).hostWaiting, false);
  const command = takeLaunch(f);
  assert.equal("host" in command, false, "no host, no field: the native journal's digest is unchanged");
  assert.ok(command.kind === "launch" && command.command.includes(process.execPath), "the MCP is this Mac's node");
  assert.ok(command.kind === "launch" && !command.command.includes("Hivemind/remote"));
  const codex = f.hive.workerTemplates.create(f.human, f.project.id, { slug: "codex-worker", spec: spec(8) });
  queueLaunch(f, codex);
  const local = takeLaunch(f);
  assert.ok(local.kind === "launch" && !local.command.includes("mcp_servers.hivemind.command"), "Codex keeps this Mac's config.toml");
  assert.deepEqual(await (await f.app.request("/api/ui/hosts")).json(), { hosts: [] });
});

test("a template on a host waits while the host is offline, without holding up the launches behind it", async t => {
  const f = fixture(t);
  const hostId = catalogHost(1).id;
  const put = (online: boolean) => f.signed("PUT", "/api/launcher/hosts", { hosts: [catalogHost(1, { online })] });
  assert.throws(() => f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "remote", spec: { ...spec(8), software: "claude", hostId } }), /hostId: the host does not exist/);
  assert.equal((await put(false)).status, 200);
  assert.deepEqual(await (await f.app.request("/api/ui/hosts")).json(), { hosts: [catalogHost(1)] });
  const remote = f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "remote", spec: { ...spec(8), software: "claude", hostId } });
  const local = f.hive.workerTemplates.create(f.human, f.project.id, { slug: "local", spec: spec(8) });
  const waiting = queueLaunch(f, remote);
  assert.equal(f.hive.launcherQueue.get(waiting).hostId, hostId);
  assert.equal(f.hive.launcherQueue.get(waiting).hostWaiting, true);
  queueLaunch(f, local);
  const first = takeLaunch(f);
  assert.equal(first.kind === "launch" && first.templateId, local.id, "the local launch goes first while the host is offline");
  assert.equal(f.hive.launcherQueue.next("http://127.0.0.1:7520"), null, "the remote launch waits");

  // The host coming online wakes a waiting long poll; its launch is then handed out (again, if the wake-up answered
  // null for the request's change, as every launch's long poll does).
  const polled = f.signed("GET", "/api/launcher/next?timeoutMs=5000");
  await new Promise(resolve => setTimeout(resolve, 50));
  const putAt = Date.now();
  assert.equal((await put(true)).status, 200);
  assert.equal((await polled).status, 200);
  assert.ok(Date.now() - putAt < 2000, "the poll did not wait out its timeout");
  const command = (await (await f.signed("GET", "/api/launcher/next?timeoutMs=0")).json() as { command: Record<string, unknown> }).command;
  assert.equal(command.kind, "launch");
  assert.equal(command.host, hostId);
  assert.equal(command.templateId, remote.id);
  const text = String(command.command);
  assert.match(text, /"command":"\/bin\/sh"/, "Claude's MCP runs through /bin/sh on the host");
  assert.ok(text.includes(`$support/remote/${packageVersion()}`), "the remote runtime of this version");
  assert.ok(text.includes("http://127.0.0.1:7422"), "the MCP talks to the agent forward");
  assert.ok(!text.includes(process.execPath), "never this Mac's node");
  assert.equal(f.hive.launcherQueue.get(waiting).hostWaiting, false);

  // Saving the template again keeps its host once the host is gone; a new pick must be in the catalog.
  assert.equal((await f.signed("PUT", "/api/launcher/hosts", { hosts: [] })).status, 200);
  const kept = f.hive.workerTemplates.update(f.human, remote.id, { expectedRevision: remote.revision, spec: { ...remote.spec, label: "Renamed" } });
  assert.equal(kept.spec.hostId, hostId);
  assert.throws(() => f.hive.workerTemplates.update(f.human, local.id,
    { expectedRevision: local.revision, spec: { ...local.spec, hostId } }), /the host does not exist/);
});

test("disabling a template cancels its launch waiting for an offline host, with its task: turned on again, nothing starts", async t => {
  const f = fixture(t);
  const hostId = catalogHost(1).id;
  const put = (online: boolean) => f.signed("PUT", "/api/launcher/hosts", { hosts: [catalogHost(1, { online })] });
  assert.equal((await put(false)).status, 200);
  const remote = f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "remote", spec: { ...spec(8), software: "claude", hostId } });
  const contract = { objective: "Build a view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], dependencies: [], evidenceSeqs: [] };
  const requested = f.hive.workerOrchestration.request(f.brain, { requestId: randomUUID(), template: "remote", contract });
  const [waiting] = f.hive.launcherQueue.list().filter(request => request.templateId === remote.id);
  assert.equal(waiting?.state, "approved");
  assert.equal(f.hive.launcherQueue.next("http://127.0.0.1:7520"), null, "it waits for the host");

  const disabled = f.hive.workerTemplates.update(f.human, remote.id,
    { expectedRevision: remote.revision, spec: { ...remote.spec, enabled: false } });
  assert.equal(f.hive.launcherQueue.get(waiting!.id).state, "expired", "cancelled at once, not when the host is back");
  assert.equal(f.hive.tasks.get(f.human, requested.task.id).state, "cancelled", "the task waiting for the worker with it");
  assert.notEqual(f.hive.identity.getAgent(waiting!.agentId).archivedAt, undefined, "and the reserved worker");
  assert.equal(f.hive.launcherQueue.hasActiveTemplateRequests(remote.id), false);

  f.hive.workerTemplates.update(f.human, remote.id, { expectedRevision: disabled.revision, spec: { ...disabled.spec, enabled: true } });
  assert.equal((await put(true)).status, 200);
  assert.equal(f.hive.launcherQueue.next("http://127.0.0.1:7520"), null, "turned on again, the cancelled launch does not start");
  assert.equal(f.hive.launcherQueue.get(waiting!.id).state, "expired");
});

test("a host's launch context is its remote runtime on the agent forward, and names no path of this Mac", async t => {
  const f = fixture(t);
  assert.equal((await f.app.request(`/api/ui/launch-context?project=project&host=${catalogHost(1).id}`)).status, 404);
  const local = await (await f.app.request("/api/ui/launch-context?project=project")).json() as LaunchContext;
  assert.equal(local.hivemindMcp.command, process.execPath, "no host: this Mac's MCP, as before hosts");
  assert.equal(local.codexMcpFlags, undefined, "no host: Codex keeps its config.toml");
  assert.equal((await f.signed("PUT", "/api/launcher/hosts", { hosts: [catalogHost(1)] })).status, 200);
  const remote = await (await f.app.request(`/api/ui/launch-context?project=project&host=${catalogHost(1).id}`)).json() as LaunchContext;
  assert.equal(remote.hivemindMcp.command, "/bin/sh");
  assert.equal(remote.codexMcpFlags, true, "a host: Codex gets the MCP on its command line");
  assert.deepEqual(remote.hivemindMcp.env, { HIVEMIND_URL: "http://127.0.0.1:7422", HIVEMIND_TOKEN: "" });
  assert.equal(remote.hivemindMcp.args[0], "-c");
  assert.ok(remote.hivemindMcp.args[1]!.endsWith(`"$support/remote/${packageVersion()}"/server/bin/hivemind.mjs mcp`));
  assert.ok(!JSON.stringify(remote.hivemindMcp).includes(f.hive.home), "nothing of this Mac's paths");
  assert.throws(() => remoteHivemindMcp("../x"), /cannot name a remote runtime/);
});

test("a resume goes back to the host its worker ran on, even after the template moved to another", async t => {
  const f = fixture(t), target = "/api/launcher/next?timeoutMs=0";
  const first = catalogHost(1, { online: true }), second = catalogHost(2, { online: true });
  assert.equal((await f.signed("PUT", "/api/launcher/hosts", { hosts: [first, second] })).status, 200);
  const template = f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "remote", spec: { ...spec(), environment: {}, hostId: first.id } });
  const brain = f.hive.identity.getAgent(f.brain.id);
  const requested = f.hive.workerOrchestration.request(brain, { requestId: randomUUID(), template: template.slug,
    contract: { objective: "Build a view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"],
      dependencies: [], evidenceSeqs: [] } });
  const claim = (await (await f.signed("GET", target)).json() as { command: Record<string, unknown> }).command;
  assert.equal(claim.host, first.id);
  const remoteMcp = `-c 'mcp_servers.hivemind.command="/bin/sh"'`;
  assert.ok(String(claim.command).includes(remoteMcp), "a Codex worker on a host gets the MCP on its command line");
  const ticket = /hmc_[0-9a-f]{48}/.exec(String(claim.command))?.[0];
  assert.ok(ticket);
  assert.equal((await f.signed("POST", `/api/launcher/${claim.id}/result`, { status: "launched", session: claim.session })).status, 200);
  f.hive.identity.join({ role: "worker", claim: ticket });
  f.hive.workerTemplates.update(f.human, template.id, { expectedRevision: template.revision, spec: { ...template.spec, hostId: second.id } });

  const task = () => f.hive.tasks.get(f.human, requested.task.id);
  const pause = f.hive.tasks.control(f.human, requested.task.id,
    { requestId: randomUUID(), expectedRevision: task().revision, action: { type: "pause", mode: "hard" } });
  f.hive.tasks.sweepHardPauses(pause.task.pause!.graceUntil!);
  const kill = (await (await f.signed("GET", target)).json() as { command: Record<string, unknown> }).command;
  assert.equal(kill.kind, "kill");
  assert.equal((await f.signed("POST", `/api/launcher/${kill.id}/result`, { status: "killed" })).status, 200);
  f.hive.tasks.control(f.human, requested.task.id, { requestId: randomUUID(), expectedRevision: task().revision, action: { type: "resume" } });
  const resume = (await (await f.signed("GET", target)).json() as { command: Record<string, unknown> }).command;
  assert.equal(resume.kind, "launch");
  assert.equal(resume.host, first.id, "its conversation is on the first host");
  assert.ok(String(resume.command).includes(remoteMcp), "and so does its resume");
});

test("a kill of a worker on a host waits while the host is offline, without holding up this Mac's kills", async t => {
  const f = fixture(t);
  const put = (online: boolean) => f.signed("PUT", "/api/launcher/hosts", { hosts: [catalogHost(1, { online })] });
  assert.equal((await put(true)).status, 200);
  const remote = f.hive.workerTemplates.create(f.human, f.project.id,
    { slug: "remote", spec: { ...spec(8), environment: {}, hostId: catalogHost(1).id } });
  const local = f.hive.workerTemplates.create(f.human, f.project.id, { slug: "local", spec: spec(8) });
  const remoteRequest = queueLaunch(f, remote);
  const launched = takeLaunch(f);
  assert.equal(launched.kind === "launch" && launched.host, catalogHost(1).id);
  const localRequest = queueLaunch(f, local);
  const localLaunch = takeLaunch(f);

  // The host drops: Server.app cannot list it, so it could not tell its session from a gone one.
  assert.equal((await put(false)).status, 200);
  f.hive.launcherQueue.kill(remoteRequest);
  f.hive.launcherQueue.kill(localRequest);
  const first = f.hive.launcherQueue.next("http://127.0.0.1:7520");
  assert.deepEqual([first?.kind, first?.session], ["kill", localLaunch.session], "this Mac's kill goes first");
  f.hive.launcherQueue.result(first!.id, { status: "killed" });
  assert.equal(f.hive.launcherQueue.next("http://127.0.0.1:7520"), null, "the host's kill waits, queued");
  assert.equal((await put(true)).status, 200);
  const second = f.hive.launcherQueue.next("http://127.0.0.1:7520");
  assert.deepEqual(second, { id: second?.id, kind: "kill", session: launched.session }, "the same kill payload as before hosts");
});

// A session close names the exact session its launch started (#481): the tmux creation time Server.app reports with
// the launch goes with the kill, and the host with it, so a later session that took the same name is never stopped.
const SERVER = "http://127.0.0.1:7520";

/** The next command, read through the signed channel as Server.app reads it. */
async function poll(f: ReturnType<typeof fixture>) {
  return (await (await f.signed("GET", "/api/launcher/next?timeoutMs=0")).json() as { command: Record<string, unknown> | null }).command;
}

/** A brain's task whose worker Server.app launched, reporting `createdAt` unless undefined, and which then joined. */
async function launchTaskWorker(f: ReturnType<typeof fixture>, template: WorkerTemplate, createdAt?: number) {
  const requested = f.hive.workerOrchestration.request(f.hive.identity.getAgent(f.brain.id), { requestId: randomUUID(), template: template.slug,
    contract: { objective: "Build a view", scope: [], nonGoals: [], acceptanceCriteria: ["View works"], dependencies: [], evidenceSeqs: [] } });
  const claim = (await poll(f))!;
  assert.equal(claim.kind, "launch");
  const ticket = /hmc_[0-9a-f]{48}/.exec(String(claim.command))?.[0];
  assert.ok(ticket);
  assert.equal((await f.signed("POST", `/api/launcher/${claim.id}/result`,
    { status: "launched", session: claim.session, ...(createdAt === undefined ? {} : { createdAt }) })).status, 200);
  const worker = f.hive.identity.join({ role: "worker", claim: ticket }).agent;
  return { task: requested.task.id, claim, worker, requestId: String(claim.requestId) };
}

test("a launch's reported creation time is kept, and the close of its removed task-bound worker names exactly that session", async t => {
  const f = fixture(t);
  const { claim, worker, requestId } = await launchTaskWorker(f, f.template, 1_765_000_000_123);
  assert.equal(readValue(f.hive, "launch_requests", "session_created_at", { id: requestId }), 1_765_000_000_123);
  f.hive.lifecycle.removeAgent(f.human, worker.name);
  const kill = await poll(f);
  assert.deepEqual(kill, { id: kill?.id, kind: "kill", session: claim.session, createdAt: 1_765_000_000_123 }, "this Mac: no host");
  assert.deepEqual(await poll(f), kill, "a dispatched kill is handed out again unchanged");
  assert.equal((await f.signed("POST", `/api/launcher/${kill!.id}/result`, { status: "killed" })).status, 200);
  assert.equal(await poll(f), null, "one close for the worker's one session");
});

test("the close of a launch on a host names the host with the creation time; LauncherQueue.kill reads them as it hands the kill out", async t => {
  const f = fixture(t), host = catalogHost(1, { online: true });
  assert.equal((await f.signed("PUT", "/api/launcher/hosts", { hosts: [host] })).status, 200);
  const remote = f.hive.workerTemplates.create(f.human, f.project.id, { slug: "remote", spec: { ...spec(8), environment: {}, hostId: host.id } });
  const requestId = queueLaunch(f, remote);
  const launch = f.hive.launcherQueue.next(SERVER);
  assert.ok(launch?.kind === "launch" && launch.host === host.id);
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session, createdAt: 1_765_000_000_000 });
  f.hive.launcherQueue.kill(requestId);
  const kill = f.hive.launcherQueue.next(SERVER);
  assert.deepEqual(kill, { id: kill?.id, kind: "kill", session: launch.session, host: host.id, createdAt: 1_765_000_000_000 });
  f.hive.launcherQueue.result(kill!.id, { status: "failed" });
  // A close asked again after one failed names the same session.
  f.hive.launcherQueue.kill(requestId);
  const retry = f.hive.launcherQueue.next(SERVER);
  assert.notEqual(retry?.id, kill?.id);
  assert.deepEqual(retry, { ...kill, id: retry?.id });
});

test("a launch whose creation time is unknown, or that failed, is still closed by its session name alone", async t => {
  const f = fixture(t, 4);
  const unknown = queueLaunch(f, f.template), launched = takeLaunch(f);
  assert.equal(readValue(f.hive, "launch_requests", "session_created_at", { id: unknown }), null);
  f.hive.launcherQueue.kill(unknown);
  const byName = f.hive.launcherQueue.next(SERVER);
  assert.deepEqual(byName, { id: byName?.id, kind: "kill", session: launched.session }, "exactly the kill of before");
  f.hive.launcherQueue.result(byName!.id, { status: "killed" });

  queueLaunch(f, f.template);
  const failing = f.hive.launcherQueue.next(SERVER);
  assert.ok(failing?.kind === "launch");
  f.hive.launcherQueue.result(failing.id, { status: "failed" });
  const cleanup = f.hive.launcherQueue.next(SERVER);
  assert.deepEqual(cleanup, { id: cleanup?.id, kind: "kill", session: failing.session }, "a failed launch reports no session to name");
});

test("a close queued while its launch is still running names the session that launch then reports", async t => {
  const f = fixture(t), { id } = f.request();
  const launch = f.hive.launcherQueue.next(SERVER);
  assert.ok(launch?.kind === "launch");
  f.hive.launcherQueue.kill(id);
  // Server.app runs one command at a time: the launch's result comes before it asks for the next command.
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session, createdAt: 42 });
  assert.equal(f.hive.launcherQueue.get(id).state, "cancelled", "the launch stays called off");
  assert.equal(readValue(f.hive, "launcher_commands", "state", { id: launch.id }), "cancelled");
  const kill = f.hive.launcherQueue.next(SERVER);
  assert.deepEqual(kill, { id: kill?.id, kind: "kill", session: launch.session, createdAt: 42 });
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session, createdAt: 43 });
  assert.equal(readValue(f.hive, "launch_requests", "session_created_at", { id }), 42, "a repeated report changes nothing");
  assert.deepEqual(f.hive.launcherQueue.next(SERVER), kill);
});

test("createdAt is refused on a kill's result, with any status but launched, and unless a non-negative integer", async t => {
  const f = fixture(t), requestId = queueLaunch(f, f.template);
  const launch = f.hive.launcherQueue.next(SERVER);
  assert.ok(launch?.kind === "launch");
  const post = (id: string, body: unknown) => f.signed("POST", `/api/launcher/${id}/result`, body);
  for (const createdAt of [-1, 1.5, "1765000000000", null, Number.MAX_SAFE_INTEGER + 1])
    assert.equal((await post(launch.id, { status: "launched", session: launch.session, createdAt })).status, 400, String(createdAt));
  assert.equal((await post(launch.id, { status: "failed", createdAt: 1 })).status, 400, "a failed launch has no session");
  assert.throws(() => f.hive.launcherQueue.result(launch.id, { status: "failed", createdAt: 1 }), /createdAt/);
  assert.throws(() => f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session, createdAt: -1 }), /createdAt/);
  assert.equal(f.hive.launcherQueue.get(requestId).state, "launching", "a refused result settles nothing");
  assert.equal(readValue(f.hive, "launcher_commands", "state", { id: launch.id }), "dispatched");
  assert.equal((await post(launch.id, { status: "launched", session: launch.session, createdAt: 0 })).status, 200);
  assert.equal(readValue(f.hive, "launch_requests", "session_created_at", { id: requestId }), 0);

  f.hive.launcherQueue.kill(requestId);
  const kill = f.hive.launcherQueue.next(SERVER);
  assert.deepEqual(kill, { id: kill?.id, kind: "kill", session: launch.session, createdAt: 0 });
  assert.equal((await post(kill!.id, { status: "killed", createdAt: 0 })).status, 400);
  assert.equal((await post(kill!.id, { status: "failed", createdAt: 0 })).status, 400);
  assert.equal(readValue(f.hive, "launcher_commands", "state", { id: kill!.id }), "dispatched", "the kill is still in Server.app's hands");
});

test("a resumed worker's close names its new session, never the one its name had before", async t => {
  const f = fixture(t);
  const { task, claim, worker, requestId } = await launchTaskWorker(f, f.template, 1_000);
  const revision = () => f.hive.tasks.get(f.human, task).revision;
  const pause = f.hive.tasks.control(f.human, task, { requestId: randomUUID(), expectedRevision: revision(), action: { type: "pause", mode: "hard" } });
  f.hive.tasks.sweepHardPauses(pause.task.pause!.graceUntil!);
  const pauseKill = await poll(f);
  assert.deepEqual(pauseKill, { id: pauseKill?.id, kind: "kill", session: claim.session, createdAt: 1_000 });
  assert.equal((await f.signed("POST", `/api/launcher/${pauseKill!.id}/result`, { status: "killed" })).status, 200);

  f.hive.tasks.control(f.human, task, { requestId: randomUUID(), expectedRevision: revision(), action: { type: "resume" } });
  const resume = (await poll(f))!;
  assert.equal(resume.kind, "launch");
  assert.equal(resume.session, claim.session, "the resume starts a session under the same name");
  assert.notEqual(resume.requestId, requestId);
  assert.equal(readValue(f.hive, "launch_requests", "session_created_at", { id: String(resume.requestId) }), null);
  assert.equal((await f.signed("POST", `/api/launcher/${resume.id}/result`,
    { status: "launched", session: resume.session, createdAt: 2_000 })).status, 200);
  f.hive.lifecycle.removeAgent(f.human, worker.name);
  const kill = await poll(f);
  assert.deepEqual(kill, { id: kill?.id, kind: "kill", session: claim.session, createdAt: 2_000 });
});

test("handing a launch out clears any creation time its request held: a stale one never names its session", async t => {
  const f = fixture(t), requestId = queueLaunch(f, f.template);
  updateRows(f.hive, "launch_requests", { session_created_at: 99 }, { id: requestId });
  const launch = f.hive.launcherQueue.next(SERVER);
  assert.ok(launch?.kind === "launch");
  assert.equal(readValue(f.hive, "launch_requests", "session_created_at", { id: requestId }), null);
  f.hive.launcherQueue.result(launch.id, { status: "launched", session: launch.session });
  assert.equal(readValue(f.hive, "launch_requests", "session_created_at", { id: requestId }), null, "no time reported, none kept");
  f.hive.launcherQueue.kill(requestId);
  const kill = f.hive.launcherQueue.next(SERVER);
  assert.deepEqual(kill, { id: kill?.id, kind: "kill", session: launch.session });
});
