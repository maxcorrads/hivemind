import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { PULL_REQUEST_LIMITS, type PullRequestSnapshot } from "../shared/pull-requests.ts";
import type { TaskSnapshot } from "../shared/tasks.ts";
import { HiveError, type Agent, type Message, type WaitMailItem } from "../shared/types.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { launcherSignature } from "./launcher-channel.ts";
import { countRows, findRow, markInboxRead } from "./test-fixtures.ts";

const SECRET = Buffer.alloc(32, 0x71);
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const contract = (objective: string) => ({ objective, scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] });
const status = (code: number) => (error: unknown) => error instanceof HiveError && error.status === code;
/** A fingerprint of check attempts, as Server.app sends it; `n` stands for one set of attempts. */
const attempts = (n = 1) => n.toString(16).padStart(64, "0");
const checks = (failedNames: string[] = [], pending = 0, total = 3) =>
  ({ total, pending, failed: failedNames.length, failedNames, fingerprint: attempts() });
const snapshot = (patch: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
  state: "OPEN", mergeable: "MERGEABLE", head: HEAD, url: "https://github.com/Alpha/atlas/pull/12",
  checks: checks([], 3), reviews: [], ...patch });

function fixture(t: TestContext) {
  const home = mkdtempSync(path.join(os.tmpdir(), "hive-pull-requests-"));
  const hive = new Hive(path.join(home, "hive.db"), { routineBatchMs: 0 });
  t.after(() => { hive.close(); rmSync(home, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" }), worker = hive.identity.join({ role: "worker", seniority: "mid" });
  const other = hive.identity.join({ role: "worker", seniority: "mid" }), otherBrain = hive.identity.join({ role: "brain" });
  // The project's worktree: Server.app reads only the repositories that are its git remotes.
  const project = hive.projects.updateProject(human, brain.agent.project!, { worktree: home });
  // A private channel of the brain and both workers, so a task can move from one worker to the other.
  hive.channels.createChannel(brain.agent, { name: "work", type: "private", memberNames: [worker.agent.name, other.agent.name] });
  const assign = (to: Agent = worker.agent) => hive.tasks.assign(brain.agent, { requestId: randomUUID(), worker: to.name, channel: "work",
    contract: contract("Ship the importer") }).task as TaskSnapshot;
  const sessions = new Map<string, string>();
  const wait = async (agent: Agent) => {
    if (!sessions.has(agent.id)) sessions.set(agent.id, hive.delivery.openInboxSession(agent, randomUUID()));
    const result = await hive.delivery.wait(hive.identity.getAgent(agent.id), 1, undefined, { sessionId: sessions.get(agent.id)!, compact: true });
    if (result.delivery) hive.delivery.acknowledgeInbox(hive.identity.getAgent(agent.id), sessions.get(agent.id)!, result.delivery.id);
    return result.mail ?? [];
  };
  const app = createApp(hive, { instanceSecret: SECRET });
  let counter = 0;
  const signed = async (method: string, target: string, body?: unknown) => {
    const raw = body === undefined ? "" : JSON.stringify(body), at = String(Math.floor(Date.now() / 1000));
    const nonce = (counter++).toString(16).padStart(64, "0");
    const response = await app.request(target, { method, headers: { "content-type": "application/json", "x-hivemind-timestamp": at,
      "x-hivemind-nonce": nonce, "x-hivemind-signature": launcherSignature(SECRET, method, target, at, nonce, Buffer.from(raw)) },
    ...(body === undefined ? {} : { body: raw }) });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const agentRequest = async (method: string, url: string, body: unknown, token?: string) => {
    const response = await app.request(url, { method, headers: { "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const listed = async () => (await signed("GET", "/api/launcher/pull-requests")).data.watches as
    Array<{ id: string; repo: string; number: number; folder: string | null }>;
  const report = (id: string, body: unknown) => signed("POST", `/api/launcher/pull-requests/${id}`, body);
  /** The pull request notices of a task's thread, as Human reads them. */
  const notices = (task: TaskSnapshot) => hive.messageQueries.listMessages(human, task.channelId, { threadId: task.id }).messages
    .filter((message: Message) => message.pullRequest);
  return { hive, human, brain, worker, other, otherBrain, project, assign, wait, signed, agentRequest, listed, report, notices };
}

test("a task's worker or brain watches its pull request once; nobody else, and not for a task that ended", async t => {
  const f = fixture(t), task = f.assign();
  const watched = f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number: 12 });
  assert.equal(watched.ok, true);
  assert.deepEqual({ ...watched.watch, id: "", since: 0 }, { id: "", taskId: task.id, repo: "Alpha/atlas", number: 12, since: 0,
    checkedAt: null, error: null, watching: true });
  assert.match(watched.next, /every 2 minutes .* Keep waiting for mail\.$/);
  assert.match(watched.warning ?? "", /has not read pull requests lately/, "no Server.app has asked for the list yet");
  // The same pull request again, by the brain and with GitHub's other spelling of the name: the same watch.
  const again = f.hive.pullRequests.watch(f.brain.agent, task.id, { repo: "alpha/ATLAS", number: 12 });
  assert.deepEqual([again.watch.id, again.duplicate], [watched.watch.id, true]);
  await f.report(watched.watch.id, { snapshot: snapshot() });
  assert.equal(f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number: 12 }).warning, undefined,
    "a read reported is a sign of Server.app as much as a list");

  assert.throws(() => f.hive.pullRequests.watch(f.other.agent, task.id, { repo: "Alpha/atlas", number: 13 }), status(403));
  assert.throws(() => f.hive.pullRequests.watch(f.otherBrain.agent, task.id, { repo: "Alpha/atlas", number: 13 }), status(403));
  assert.throws(() => f.hive.pullRequests.watch(f.human, task.id, { repo: "Alpha/atlas", number: 13 }), status(403));
  assert.throws(() => f.hive.pullRequests.watch(f.worker.agent, randomUUID(), { repo: "Alpha/atlas", number: 13 }), status(404));
  assert.throws(() => f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "--upload-pack=x/atlas", number: 13 }),
    /Invalid request field: repo/);
  // A project without a worktree has no repository Hivemind may read.
  f.hive.projects.updateProject(f.human, f.project.slug, { worktree: null });
  assert.throws(() => f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number: 13 }),
    (error: unknown) => status(409)(error) && /no worktree/.test((error as Error).message));
  f.hive.projects.updateProject(f.human, f.project.slug, { worktree: f.project.worktree });
  for (const number of [2, 3, 4]) f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number });
  assert.throws(() => f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number: 5 }),
    (error: unknown) => status(409)(error) && /already watches 4 pull requests/.test((error as Error).message));
  assert.equal(countRows(f.hive, "pull_request_watches"), PULL_REQUEST_LIMITS.activePerTask);

  f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "cancel", reason: "No longer needed" } });
  assert.throws(() => f.hive.pullRequests.watch(f.brain.agent, task.id, { repo: "Alpha/atlas", number: 12 }),
    (error: unknown) => status(409)(error) && /This task was cancelled/.test((error as Error).message));
});

test("what Server.app reads is posted in the task thread to its worker and brain, once per change, until a merge", async t => {
  const f = fixture(t), task = f.assign();
  markInboxRead(f.hive);
  const { watch } = f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number: 12 });
  assert.deepEqual(await f.listed(), [{ id: watch.id, repo: "Alpha/atlas", number: 12, folder: f.project.worktree }]);

  assert.deepEqual((await f.report(watch.id, { snapshot: snapshot() })).data, { ok: true, watching: true, posted: 0 }, "checks still run");
  const failed = await f.report(watch.id, { snapshot: snapshot({ checks: checks(["lint"]) }) });
  assert.deepEqual(failed.data, { ok: true, watching: true, posted: 1 });
  const [notice] = f.notices(task);
  assert.ok(notice);
  assert.deepEqual([notice.kind, notice.authorId, notice.threadId, notice.eventType, [...notice.recipientIds!].sort(), notice.mentions],
    ["system", "human", task.id, "action_required", [f.worker.agent.id, f.brain.agent.id].sort(), []]);
  assert.equal(notice.body, "Pull request Alpha/atlas#12: checks failed (1 of 3) on 0123456: lint.");
  assert.deepEqual(notice.pullRequest, { watchId: watch.id, repo: "Alpha/atlas", number: 12, url: "https://github.com/Alpha/atlas/pull/12",
    kind: "checks_failed", head: "0123456", checks: { total: 3, failed: 1, failedNames: ["lint"] }, watching: true });

  // Both participants are woken with the typed event; nobody else is.
  for (const agent of [f.worker.agent, f.brain.agent]) {
    assert.equal(f.hive.delivery.isFor(agent, notice), true);
    const mail = await f.wait(agent) as WaitMailItem[];
    assert.deepEqual(mail.map(item => [item.messageId, item.from, item.kind, item.pullRequest?.kind]), [[notice.id, "Human", "system", "checks_failed"]]);
  }
  for (const agent of [f.other.agent, f.otherBrain.agent]) assert.equal(f.hive.delivery.isFor(agent, notice), false);
  // The thread's history carries it too, for an agent that reads it later.
  const history = await f.agentRequest("GET", `/api/agent/channels/${task.channelId}/messages?threadId=${task.id}`, undefined, f.worker.token);
  assert.equal((history.data.messages as Message[]).find(message => message.id === notice.id)?.pullRequest?.kind, "checks_failed");

  // The same read again is no news; a fix, a conflict and a review are, each once.
  assert.equal((await f.report(watch.id, { snapshot: snapshot({ checks: checks(["lint"]) }) })).data.posted, 0);
  const review = { id: "PRR_1", author: "octocat", state: "CHANGES_REQUESTED" as const, submittedAt: Date.now() + 1000 };
  const busy = await f.report(watch.id, { snapshot: snapshot({ head: "fedcba9876543210fedcba9876543210fedcba98", mergeable: "CONFLICTING",
    checks: checks(), reviews: [review] }) });
  assert.equal(busy.data.posted, 3);
  assert.deepEqual(f.notices(task).slice(1).map(message => [message.pullRequest!.kind, message.body]), [
    ["conflict", "Pull request Alpha/atlas#12 has a merge conflict with its base branch."],
    ["checks_passed", "Pull request Alpha/atlas#12: checks passed (3 of 3) on fedcba9."],
    ["review", "Pull request Alpha/atlas#12: octocat requested changes."],
  ]);
  assert.equal((await f.wait(f.worker.agent)).length, 3, "one wake brings all three");

  // Auto-merged once the checks of a new commit passed: both are told, the merge last.
  const merged = await f.report(watch.id, { snapshot: snapshot({ state: "MERGED", head: "abcdef0123456789abcdef0123456789abcdef01",
    checks: checks() }) });
  assert.deepEqual(merged.data, { ok: true, watching: false, posted: 2 });
  assert.deepEqual(f.notices(task).slice(-2).map(message => [message.pullRequest!.kind, message.pullRequest!.watching]),
    [["checks_passed", false], ["merged", false]]);
  assert.deepEqual(f.notices(task).at(-1)!.pullRequest, { watchId: watch.id, repo: "Alpha/atlas", number: 12,
    url: "https://github.com/Alpha/atlas/pull/12", kind: "merged", watching: false });
  assert.deepEqual(await f.listed(), [], "a merged pull request is no longer read");
  assert.deepEqual((await f.report(watch.id, { snapshot: snapshot({ state: "CLOSED" }) })).data, { ok: true, watching: false, posted: 0 });
  assert.deepEqual(findRow(f.hive, "pull_request_watches", { id: watch.id }, ["ended_at", "end_reason"])!.end_reason, "merged");
  // A merged pull request never opens again: asking again returns the watch that ended, and nothing is read or posted.
  const again = f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number: 12 });
  assert.deepEqual([again.watch.id, again.watch.watching, again.watch.ended, again.duplicate], [watch.id, false, "merged", true]);
  assert.match(again.next, /merged/);
  assert.deepEqual(await f.listed(), []);
});

test("a closed pull request asked again is a new watch: a read still under way for the old one touches nothing", async t => {
  const f = fixture(t), task = f.assign();
  const { watch } = f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number: 12 });
  await f.report(watch.id, { snapshot: snapshot() });
  const review = { id: "PRR_9", author: "hubot", state: "CHANGES_REQUESTED" as const, submittedAt: Date.now() + 1000 };
  const closed = await f.report(watch.id, { snapshot: snapshot({ state: "CLOSED", checks: checks(["lint"]), reviews: [review] }) });
  assert.deepEqual(closed.data, { ok: true, watching: false, posted: 3 });
  assert.deepEqual(f.notices(task).map(message => message.pullRequest!.kind), ["checks_failed", "review", "closed"],
    "what the closing read shows is told, the close last");
  const restarted = f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number: 12 });
  assert.notEqual(restarted.watch.id, watch.id);
  assert.deepEqual([restarted.watch.watching, restarted.duplicate], [true, undefined]);
  assert.deepEqual((await f.report(watch.id, { snapshot: snapshot({ state: "MERGED" }) })).status, 404, "the old watch is gone");
  assert.deepEqual((await f.listed()).map(watch => watch.id), [restarted.watch.id]);
});

test("a repository that is not a git remote of the project's worktree is refused once and ends the watch", async t => {
  const f = fixture(t), task = f.assign();
  const { watch } = f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Beta/secret", number: 4 });
  assert.deepEqual((await f.report(watch.id, { refused: "repository" })).data, { ok: true, watching: false, posted: 1 });
  const [notice] = f.notices(task);
  assert.equal(notice!.body,
    "Hivemind does not read pull request Beta/secret#4: Beta/secret is not a git remote of this project's worktree. Hivemind no longer watches it.");
  assert.deepEqual([notice!.eventType, notice!.pullRequest!.kind, notice!.pullRequest!.watching], ["action_required", "refused", false]);
  assert.equal(findRow(f.hive, "pull_request_watches", { id: watch.id }, "end_reason")!.end_reason, "refused");
  assert.deepEqual(await f.listed(), []);
  assert.deepEqual((await f.report(watch.id, { snapshot: snapshot({ checks: checks(["secret-job"]) }) })).data,
    { ok: true, watching: false, posted: 0 }, "a read of it that comes anyway is dropped");
});

test("a failed read is told once it failed three times in a row, then not again until a read succeeds", async t => {
  const f = fixture(t), task = f.assign();
  const { watch } = f.hive.pullRequests.watch(f.brain.agent, task.id, { repo: "Alpha/atlas", number: 12 });
  await f.report(watch.id, { snapshot: snapshot() });
  const fail = () => f.report(watch.id, { error: "gh is not logged in: run gh auth login" });
  assert.deepEqual([(await fail()).data.posted, (await fail()).data.posted, (await fail()).data.posted, (await fail()).data.posted], [0, 0, 1, 0]);
  const [notice] = f.notices(task);
  assert.equal(notice!.body, "Hivemind cannot read pull request Alpha/atlas#12: gh is not logged in: run gh auth login. It keeps trying every 2 minutes.");
  assert.deepEqual([notice!.pullRequest!.kind, notice!.pullRequest!.error, notice!.pullRequest!.url],
    ["unreadable", "gh is not logged in: run gh auth login", "https://github.com/Alpha/atlas/pull/12"]);
  assert.deepEqual({ ...findRow(f.hive, "pull_request_watches", { id: watch.id }, ["error", "failures"]) },
    { error: "gh is not logged in: run gh auth login", failures: 4 });
  await f.report(watch.id, { snapshot: snapshot() });
  assert.deepEqual({ ...findRow(f.hive, "pull_request_watches", { id: watch.id }, ["error", "failures"]) }, { error: null, failures: 0 });
  await fail(); await fail(); await fail();
  assert.equal(f.notices(task).length, 2, "a new run of failures is told again");
});

test("a task that ends ends its watches at once: a revision before the next list finds them ended", async t => {
  const f = fixture(t), task = f.assign();
  const { watch } = f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number: 12 });
  await f.report(watch.id, { snapshot: snapshot({ mergeable: "CONFLICTING" }) });
  f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "cancel", reason: "Wrong worker" } });
  assert.equal(findRow(f.hive, "pull_request_watches", { id: watch.id }, "end_reason")!.end_reason, "task_ended", "no list needed");
  // Revised to another worker with no list or read in between: the task is sent again, its old watch stays ended.
  f.hive.tasks.event(f.brain.agent, task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "revise", reason: "Reassigned", worker: f.other.agent.name, contract: contract("Ship the importer") } });
  assert.equal(f.hive.tasks.get(f.human, task.id).state, "sent");
  assert.deepEqual(await f.listed(), []);
  // A read of the old watch that was under way reaches nobody, the new worker included.
  assert.deepEqual((await f.report(watch.id, { snapshot: snapshot({ checks: checks(["lint"]) }) })).data, { ok: true, watching: false, posted: 0 });
  assert.equal(f.notices(task).length, 1);
  // The new worker watches it again: a new watch, from nothing.
  const again = f.hive.pullRequests.watch(f.other.agent, task.id, { repo: "Alpha/atlas", number: 12 });
  assert.notEqual(again.watch.id, watch.id);
  assert.equal((await f.report(again.watch.id, { snapshot: snapshot({ mergeable: "CONFLICTING" }) })).data.posted, 1,
    "the conflict told to the old worker is told again to the new one");
  assert.deepEqual([...f.notices(task).at(-1)!.recipientIds!].sort(), [f.other.agent.id, f.brain.agent.id].sort());
});

test("a pull request notice is nobody's part in a thread, and no request of Human's for a job", async t => {
  const f = fixture(t);
  // A task in a DM of the brain and the worker, and one in their private channel: Human wrote in neither.
  const dm = f.hive.channels.openDm(f.brain.agent, f.worker.agent.name);
  for (const channel of [dm.id, "work"]) {
    const task = f.hive.tasks.assign(f.brain.agent, { requestId: randomUUID(), worker: f.worker.agent.name, channel,
      contract: contract("Ship the importer") }).task as TaskSnapshot;
    const { watch } = f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number: 12 });
    await f.report(watch.id, { snapshot: snapshot({ checks: checks(["lint"]) }) });
    const [notice] = f.notices(task);
    assert.ok(notice);
    const reply = f.hive.messages.postMessage(f.worker.agent, { channel: task.channelId, threadId: task.id, body: "Fixing lint." });
    const forYou = f.hive.reads.activity(f.human, { unreadOnly: false }).items.map(item => item.message.id);
    assert.ok(!forYou.includes(reply.id), `a reply after a notice is not For you as a reply to Human (${channel})`);
    assert.throws(() => f.hive.jobs.event(f.brain.agent, { requestId: randomUUID(), type: "open", title: "Importer", originMessageId: notice!.id }),
      (error: unknown) => status(403)(error) && /visible Human request/.test((error as Error).message));
  }
});

test("watching ends with the task, and a revised task's notices go to its new worker", async t => {
  const f = fixture(t), task = f.assign();
  const first = f.hive.pullRequests.watch(f.worker.agent, task.id, { repo: "Alpha/atlas", number: 12 }).watch;
  // Revised to another worker: the next notice goes to the task's worker now, and its brain.
  f.hive.tasks.event(f.brain.agent, task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "revise", reason: "Reassigned", worker: f.other.agent.name, contract: contract("Ship the importer") } });
  await f.report(first.id, { snapshot: snapshot({ mergeable: "CONFLICTING" }) });
  assert.deepEqual([...f.notices(task)[0]!.recipientIds!].sort(), [f.other.agent.id, f.brain.agent.id].sort());

  const second = f.assign(f.worker.agent);
  const watched = f.hive.pullRequests.watch(f.worker.agent, second.id, { repo: "Alpha/atlas", number: 13 }).watch;
  assert.deepEqual((await f.listed()).map(watch => watch.id).sort(), [first.id, watched.id].sort());
  f.hive.tasks.control(f.human, task.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, task.id).revision,
    action: { type: "cancel", reason: "No longer needed" } });
  // A read that was under way when the task ended posts nothing; the next list leaves the watch out.
  assert.deepEqual((await f.report(first.id, { snapshot: snapshot({ state: "MERGED" }) })).data, { ok: true, watching: false, posted: 0 });
  assert.equal(findRow(f.hive, "pull_request_watches", { id: first.id }, "end_reason")!.end_reason, "task_ended");
  f.hive.tasks.event(f.worker.agent, second.id, { requestId: randomUUID(), expectedRevision: f.hive.tasks.get(f.human, second.id).revision,
    action: { type: "reject", reason: "Not mine" } });
  assert.deepEqual(await f.listed(), [], "the list ends the watch of a task that ended meanwhile");
  assert.equal(findRow(f.hive, "pull_request_watches", { id: watched.id }, "end_reason")!.end_reason, "task_ended");
  assert.equal(f.notices(second).length, 0);
});

test("HTTP: an agent watches with its token; Server.app's channel is signed and checks every read", async t => {
  const f = fixture(t), task = f.assign();
  const url = `/api/agent/tasks/${task.id}/pull-requests`;
  assert.equal((await f.agentRequest("POST", url, { repo: "Alpha/atlas", number: 12 })).status, 401);
  const refused = await f.agentRequest("POST", url, { repo: "Alpha/atlas", number: 1.5 }, f.worker.token);
  assert.deepEqual([refused.status, refused.data.error], [400, "Invalid request field: number"]);
  assert.equal((await f.agentRequest("POST", url, { repo: "Alpha/atlas", number: 12, taskId: task.id }, f.worker.token)).status, 400);
  assert.equal((await f.agentRequest("POST", url, { repo: "Alpha/atlas", number: 12 }, f.other.token)).status, 403);
  const watched = await f.agentRequest("POST", url, { repo: "Alpha/atlas", number: 12 }, f.worker.token);
  assert.equal(watched.status, 200);
  const id = watched.data.watch.id as string;

  assert.equal((await createApp(f.hive).request("/api/launcher/pull-requests")).status, 404, "no secret, no channel");
  assert.equal((await createApp(f.hive, { instanceSecret: SECRET }).request("/api/launcher/pull-requests")).status, 401, "unsigned");
  const listed = await f.signed("GET", "/api/launcher/pull-requests");
  assert.deepEqual(listed.data, { watches: [{ id, repo: "Alpha/atlas", number: 12, folder: f.project.worktree }] });
  assert.equal((await f.report(randomUUID(), { snapshot: snapshot() })).status, 404);
  for (const body of [{}, { snapshot: { ...snapshot(), body: "the review's text" } }, { error: "" }, { snapshot: snapshot({ url: "file:///etc" }) },
    { refused: "anything" }])
    assert.equal((await f.report(id, body)).status, 400, JSON.stringify(body).slice(0, 60));
  const big = await f.report(id, { error: "x".repeat(20_000) });
  assert.equal(big.status, 413, "a read is at most 16 KiB");
  const full = snapshot({ checks: { total: 40, pending: 0, failed: 20, failedNames: Array.from({ length: 20 }, (_, i) => `${"check".repeat(19)}${i}`),
    fingerprint: attempts() },
    reviews: Array.from({ length: 30 }, (_, i) => ({ id: `PRR_${"x".repeat(90)}${i}`, author: "a".repeat(39), state: "COMMENTED" as const, submittedAt: i })) });
  assert.ok(Buffer.byteLength(JSON.stringify({ snapshot: full })) < 16 * 1024);
  assert.deepEqual((await f.report(id, { snapshot: full })).data, { ok: true, watching: true, posted: 1 }, "the largest read fits");
});
