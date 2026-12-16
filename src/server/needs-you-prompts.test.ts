import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ACTIVITY_STALL_MS } from "../shared/agent-activity.ts";
import { DEFAULT_STALLED_AFTER_MS, PROMPT_CHECK_EVERY_MS, PROMPT_CHECK_QUIET_MS, PROMPT_HOOK_CONFIRM_MS, promptWords,
  type NeedsYouPrompt, type NeedsYouSummary, type PromptCheckResult } from "../shared/needs-you.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { launcherSignature } from "./launcher-channel.ts";
import { markInboxRead, updateRows } from "./test-fixtures.ts";

// Needs you's "Waiting at its terminal" (#465, docs/needs-you.md#waiting-at-its-terminal): an agent at a CLI prompt,
// reported by Claude Code's Notification hook through the agent's MCP process, or read on its pane by Server.app's
// broker when it looks busy but went quiet.

const HOST = "4f1c2b8e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";
const SECRET = Buffer.alloc(32, 0x63);
const PERMISSION = "Claude needs your permission to use Bash";

function fixture(t: TestContext) {
  // One clock for the hive and the test.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const home = mkdtempSync(path.join(os.tmpdir(), "hive-needs-you-prompts-"));
  const hive = new Hive(path.join(home, "hive.db"), { routineBatchMs: 0 });
  t.after(() => { hive.close(); rmSync(home, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const alpha = hive.projects.createProject(human, { name: "Alpha", slug: "alpha", worktree: home });
  const brain = hive.identity.join({ role: "brain", project: alpha.slug });
  const worker = hive.identity.join({ role: "worker", seniority: "mid", project: alpha.slug, terminalSession: "hm-alpha-forge" });
  markInboxRead(hive);
  // The view as the running server holds it from the start: what changes after this is published.
  hive.needsYou.refresh();
  const events: NeedsYouSummary[] = [];
  hive.bus.on("needs-you", summary => events.push(summary));
  const app = createApp(hive, { instanceSecret: SECRET });
  const agentRequest = async (method: string, url: string, token: string | null, body?: unknown) => {
    const response = await app.request(url, { method, headers: { "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const report = (text: unknown, token = worker.token) => agentRequest("POST", "/api/agent/prompt", token, { text });
  let counter = 0;
  const signed = async (method: string, target: string, body?: unknown) => {
    const raw = body === undefined ? "" : JSON.stringify(body), at = String(Math.floor(Date.now() / 1000));
    const nonce = (counter++).toString(16).padStart(64, "0");
    return app.request(target, { method, headers: { "content-type": "application/json", "x-hivemind-timestamp": at,
      "x-hivemind-nonce": nonce, "x-hivemind-signature": launcherSignature(SECRET, method, target, at, nonce, Buffer.from(raw)) },
    ...(body === undefined ? {} : { body: raw }) });
  };
  /** At `at`: the agents' MCP heartbeats, which keep them online, then the server's sweep. */
  const beat = (at: number) => {
    t.mock.timers.setTime(at);
    for (const agent of [brain.agent, worker.agent]) updateRows(hive, "agents", { last_seen_at: at, online: 1 }, { id: agent.id });
    hive.activity.sweep(at);
  };
  const items = (at = Date.now()) => hive.needsYou.view(human, at).projects.flatMap(group => group.items);
  const prompts = (at = Date.now()) => items(at).filter((item): item is NeedsYouPrompt => item.kind === "prompt");
  const sessions = (list: Array<{ name: string; host?: string; agent: string | null; createdAt: number }>) =>
    hive.terminalSessions.replace({ sessions: list.map(session => ({ project: "alpha", ...session })) });
  const result = (overrides: Partial<PromptCheckResult> = {}): PromptCheckResult => ({ agentId: worker.agent.id,
    session: { name: "hm-alpha-forge", createdAt: 5 }, state: "prompt", rule: "prompt.do-you-want", text: "Do you want to proceed?",
    at: Date.now(), ...overrides });
  const record = (...results: PromptCheckResult[]) => hive.needsYou.recordPromptChecks({ results });
  return { hive, human, alpha, brain, worker, events, agentRequest, report, signed, beat, items, prompts, sessions, result, record };
}

test("a permission prompt the hook reported is listed at once with its words, and leaves when the agent does anything", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.beat(start);
  assert.equal((await f.report(PERMISSION)).status, 200);
  const [item, ...more] = f.prompts();
  assert.deepEqual(more, []);
  assert.deepEqual([item!.id, item!.since, item!.text, item!.source, item!.queued, item!.session, item!.agent.id],
    [`prompt:${f.worker.agent.id}:${start}`, start, PERMISSION, "hook", 0, null, f.worker.agent.id],
    "listed at once, with no session before Server.app reported them");
  assert.ok(f.events.length > 0, "a needs-you event goes out");
  const notice = f.hive.needsYou.notices().notices.find(entry => entry.id === item!.id);
  assert.deepEqual(notice && [notice.title, notice.body], [`${f.worker.agent.name} is waiting at its terminal · Alpha`, PERMISSION]);

  // Another prompt before the agent did anything: the same wait, with the newest words.
  f.beat(start + 30_000);
  assert.equal((await f.report("Claude needs your permission to use Write")).status, 200);
  assert.deepEqual(f.prompts().map(entry => [entry.id, entry.text]), [[item!.id, "Claude needs your permission to use Write"]]);

  // The report itself is the CLI's, not the agent's doing; anything the agent does ends the wait.
  assert.equal((await f.agentRequest("GET", "/api/agent/me", f.worker.token)).status, 200);
  assert.deepEqual(f.prompts(), []);
  // A new prompt is a new item.
  f.beat(start + 60_000);
  await f.report(PERMISSION);
  assert.deepEqual(f.prompts().map(entry => entry.id), [`prompt:${f.worker.agent.id}:${start + 60_000}`]);
  // So is a wait that starts, or a session that replaced this one.
  const token = f.hive.activity.waitStarted(f.worker.agent.id, "inbox", start + 61_000);
  assert.deepEqual(f.prompts(start + 61_000), []);
  f.hive.activity.waitEnded(f.worker.agent.id, token, "aborted", start + 62_000);
  await f.report(PERMISSION);
  f.hive.activity.sessionSuperseded(f.worker.agent.id, start + 63_000);
  assert.deepEqual(f.prompts(start + 63_000), []);
});

test("a prompt report is the prompt's words in plain text, and only an agent's MCP process can make one", async t => {
  const f = fixture(t);
  f.beat(Date.now());
  assert.equal(promptWords("  Do you want\tto proceed?\r\n\u0007\n\n❯ 1. Yes  \u202e"), "Do you want to proceed?\n❯ 1. Yes");
  assert.equal(promptWords(Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")).split("\n").length, 12);
  assert.equal(Array.from(promptWords("x".repeat(5000))).length, 1000);
  assert.equal((await f.report("Do you want\u0000 to proceed?\n\n  ❯ 1. Yes")).status, 200);
  assert.equal(f.prompts()[0]!.text, "Do you want to proceed?\n❯ 1. Yes");
  for (const body of [{}, { text: "   \n " }, { text: 5 }, { text: "x".repeat(9000) }]) {
    assert.equal((await f.agentRequest("POST", "/api/agent/prompt", f.worker.token, body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal((await f.agentRequest("POST", "/api/agent/prompt", f.worker.token, { text: "x", more: 1 })).status, 400);
  assert.equal((await f.report(PERMISSION, "")).status, 401, "no session key, no report");
  assert.equal((await f.agentRequest("POST", "/api/ui/prompt", null, { text: PERMISSION })).status, 404);
});

test("an agent waiting at a prompt is listed as such, not also as not listening; offline, it is not listed", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.beat(start);
  f.hive.activity.action(f.worker.agent.id, start);
  const dm = f.hive.channels.openDm(f.human, f.worker.agent.name);
  f.hive.messages.postMessage(f.human, { channel: dm.id, body: "Where are you with the migration?" });
  const listedAt = start + ACTIVITY_STALL_MS + DEFAULT_STALLED_AFTER_MS;
  f.beat(start + ACTIVITY_STALL_MS);
  f.beat(listedAt);
  assert.deepEqual(f.items(listedAt).map(item => item.kind), ["stalled"]);
  await f.report(PERMISSION);
  const [prompt, ...others] = f.items(listedAt);
  assert.deepEqual([prompt!.kind, others], ["prompt", []], "the prompt is why it does not listen; Wake up would refuse");
  assert.equal(prompt!.kind === "prompt" && prompt.queued, 1, "the card says what waits meanwhile");
  updateRows(f.hive, "agents", { online: 0 }, { id: f.worker.agent.id });
  assert.deepEqual(f.items(listedAt), [], "an agent gone offline waits at no prompt Hivemind can vouch for");
});

test("Server.app is asked to read the panes of agents that look busy but went quiet, each with its session, and not too often", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.beat(start);
  f.hive.activity.action(f.worker.agent.id, start);
  f.hive.activity.action(f.brain.agent.id, start);
  assert.deepEqual(f.hive.needsYou.promptChecks(start + PROMPT_CHECK_QUIET_MS).checks, [], "no session known before Server.app reports them");
  f.sessions([{ name: "hm-alpha-forge", agent: f.worker.agent.name, createdAt: 5 },
    { name: "hm-alpha-atlas", host: HOST, agent: f.brain.agent.name, createdAt: 6 }]);
  f.beat(start + PROMPT_CHECK_QUIET_MS - 1);
  assert.deepEqual(f.hive.needsYou.promptChecks().checks, [], "not quiet long enough");
  f.hive.activity.action(f.brain.agent.id, start + 1_000);
  f.beat(start + PROMPT_CHECK_QUIET_MS + 1_000);
  assert.deepEqual(f.hive.needsYou.promptChecks().checks, [
    { agentId: f.worker.agent.id, session: { name: "hm-alpha-forge", createdAt: 5 } },
    { agentId: f.brain.agent.id, session: { name: "hm-alpha-atlas", host: HOST, createdAt: 6 } },
  ], "the quietest first, with the host its session runs on");
  // A wait in flight is no prompt; a pane read a moment ago is not read again yet.
  const token = f.hive.activity.waitStarted(f.brain.agent.id, "inbox", Date.now());
  f.record(f.result({ state: "clear", rule: "footer.shortcuts", text: undefined }));
  assert.deepEqual(f.hive.needsYou.promptChecks().checks, []);
  f.hive.activity.waitEnded(f.brain.agent.id, token, "aborted", Date.now());
  f.beat(Date.now() + PROMPT_CHECK_EVERY_MS);
  // The brain's wait was its progress: quiet again for less than the threshold.
  assert.deepEqual(f.hive.needsYou.promptChecks().checks.map(check => check.agentId), [f.worker.agent.id], "read again once the interval passed");
  // A session made after the agent went quiet never answered for it: no check.
  f.sessions([{ name: "hm-alpha-forge", agent: f.worker.agent.name, createdAt: start + 10_000 }]);
  assert.deepEqual(f.hive.needsYou.promptChecks().checks.filter(check => check.agentId === f.worker.agent.id), []);
});

test("a prompt the hook reported is read on the screen a minute later, to see it is still there", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.beat(start);
  f.sessions([{ name: "hm-alpha-forge", agent: f.worker.agent.name, createdAt: 5 }]);
  f.hive.activity.action(f.worker.agent.id, start);
  await f.report(PERMISSION);
  f.beat(start + PROMPT_HOOK_CONFIRM_MS - 1);
  assert.deepEqual(f.hive.needsYou.promptChecks().checks, []);
  f.beat(start + PROMPT_HOOK_CONFIRM_MS);
  assert.deepEqual(f.hive.needsYou.promptChecks().checks.map(check => check.agentId), [f.worker.agent.id], "before it is quiet for long");
  // Answered meanwhile: the read finds no prompt, and the hook's prompt goes.
  f.record(f.result({ state: "clear", rule: "busy.interrupt", text: undefined }));
  assert.deepEqual(f.prompts(), []);
  assert.deepEqual(f.hive.needsYou.promptChecks().checks, [], "and the pane is not read again at once");
});

test("what the broker read lists the agent with the prompt's words; a read with no prompt, or none it can tell, ends it", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.beat(start);
  f.hive.activity.action(f.worker.agent.id, start);
  f.sessions([{ name: "hm-alpha-forge", agent: f.worker.agent.name, createdAt: 5 }]);
  const read = start + PROMPT_CHECK_QUIET_MS;
  f.beat(read);
  f.record(f.result({ text: "Bash command\nnpm publish\nDo you want to proceed?\n❯ 1. Yes", at: read }));
  const [item] = f.prompts();
  assert.deepEqual([item!.id, item!.since, item!.source, item!.text, item!.session?.name, item!.session?.createdAt],
    [`prompt:${f.worker.agent.id}:${read}`, read, "screen", "Bash command\nnpm publish\nDo you want to proceed?\n❯ 1. Yes", "hm-alpha-forge", 5]);
  // Read again, still a prompt: the same item, with what the screen shows now.
  f.beat(read + PROMPT_CHECK_EVERY_MS);
  f.record(f.result({ text: "Do you trust the files in this folder?", rule: "prompt.do-you-trust", at: read + PROMPT_CHECK_EVERY_MS }));
  assert.deepEqual(f.prompts().map(entry => [entry.id, entry.text]), [[item!.id, "Do you trust the files in this folder?"]]);
  // A screen it cannot tell proves no prompt.
  f.record(f.result({ state: "unknown", rule: "composer.none", text: undefined }));
  assert.deepEqual(f.prompts(), []);

  // The screen's words are shown over the hook's, and a read from before the hook's report does not end it.
  await f.report(PERMISSION);
  const reported = Date.now();
  f.record(f.result({ at: reported + 1 }));
  assert.deepEqual(f.prompts().map(entry => [entry.source, entry.text, entry.since]), [["screen", "Do you want to proceed?", reported]]);
  f.record(f.result({ state: "unknown", rule: "pane.copy-mode", text: undefined, at: reported + 2 }));
  assert.deepEqual(f.prompts().map(entry => [entry.source, entry.text]), [["hook", PERMISSION]], "copy mode proves nothing of the hook's prompt");
  f.record(f.result({ state: "clear", rule: "footer.shortcuts", text: undefined, at: reported - 1 }));
  assert.equal(f.prompts().length, 1, "a read made before the report says nothing of it");

  // Reads of another session, of another agent's, or from before the agent's last progress count for nothing.
  f.hive.activity.action(f.worker.agent.id, reported + 10);
  f.record(f.result({ session: { name: "hm-alpha-forge", createdAt: 6 }, at: reported + 20 }),
    f.result({ session: { name: "hm-alpha-forge", host: HOST, createdAt: 5 }, at: reported + 20 }),
    f.result({ agentId: f.brain.agent.id, at: reported + 20 }),
    f.result({ at: reported + 5 }));
  assert.deepEqual(f.prompts(), []);
  // A prompt with no words is none.
  f.record(f.result({ text: " \u0007 ", at: reported + 30 }));
  assert.deepEqual(f.prompts(), []);
});

test("launcher channel: the checks and the results go over the signed channel only", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.beat(start);
  f.hive.activity.action(f.worker.agent.id, start);
  assert.equal((await createApp(f.hive).request("/api/launcher/prompt-checks")).status, 404, "no secret, no channel");
  assert.equal((await f.agentRequest("GET", "/api/launcher/prompt-checks", f.worker.token)).status, 401);
  assert.equal((await f.signed("PUT", "/api/launcher/sessions",
    { sessions: [{ name: "hm-alpha-forge", project: "alpha", agent: f.worker.agent.name, createdAt: 5 }] })).status, 200);
  f.beat(start + PROMPT_CHECK_QUIET_MS);
  const asked = await f.signed("GET", "/api/launcher/prompt-checks");
  assert.equal(asked.status, 200);
  assert.deepEqual(await asked.json(), { checks: [{ agentId: f.worker.agent.id, session: { name: "hm-alpha-forge", createdAt: 5 } }] });
  const before = f.hive.needsYou.summary();
  assert.equal((await f.signed("PUT", "/api/launcher/prompts", { results: [f.result()] })).status, 200);
  assert.notEqual(f.hive.needsYou.summary().revision, before.revision, "the view moved on");
  assert.equal(f.prompts()[0]?.source, "screen");
  for (const bad of [{ results: [{ ...f.result(), state: "maybe" }] }, { results: [{ ...f.result(), rule: "Not A Rule" }] },
    { results: [{ ...f.result(), session: { name: "not-a-session", createdAt: 5 } }] }, { results: [f.result()], extra: true }]) {
    assert.equal((await f.signed("PUT", "/api/launcher/prompts", bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  }
});
