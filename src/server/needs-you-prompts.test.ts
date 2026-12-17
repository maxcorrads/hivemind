import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ACTIVITY_STALL_MS, ACTIVITY_TURN_END_STALL_MS } from "../shared/agent-activity.ts";
import { DEFAULT_STALLED_AFTER_MS, PROMPT_CHECK_EVERY_MS, PROMPT_CHECK_LIMIT, PROMPT_CHECK_QUIET_MS, PROMPT_HOOK_CONFIRM_MS, promptWords,
  type NeedsYouPrompt, type NeedsYouStalled, type NeedsYouSummary, type PromptCheckResult } from "../shared/needs-you.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { launcherSignature } from "./launcher-channel.ts";
import { listRows, markInboxRead, updateRows } from "./test-fixtures.ts";
import { PRESENCE_IDLE_MS } from "../shared/types.ts";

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
  assert.deepEqual(notice && [notice.title, notice.body],
    [`${f.worker.agent.name} is waiting at its terminal · Alpha`, `Its session reports: ${PERMISSION}`],
    "the hook's words are the agent session's own report, and said so");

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
  // So is a wait that starts.
  const token = f.hive.activity.waitStarted(f.worker.agent.id, "inbox", start + 61_000);
  assert.deepEqual(f.prompts(start + 61_000), []);
  f.hive.activity.waitEnded(f.worker.agent.id, token, "aborted", start + 62_000);
  f.beat(start + 63_000);
  await f.report(PERMISSION);
  assert.equal(f.prompts().length, 1);
  // A resume replaces the agent's session (a new key): whatever the old one waited at is behind it.
  f.beat(start + 64_000);
  const resumed = await f.agentRequest("POST", "/api/agent/join", null,
    { role: "worker", resume: f.worker.agent.name, project: "alpha", terminalSession: "hm-alpha-forge" });
  assert.equal(resumed.status, 200);
  assert.deepEqual(f.prompts(), [], "the resumed session starts afresh");
  assert.equal((await f.report(PERMISSION)).status, 401, "the old session's key reports nothing any more");
  assert.equal((await f.report(PERMISSION, resumed.data.token)).status, 200);
  assert.deepEqual(f.prompts().map(entry => entry.id), [`prompt:${f.worker.agent.id}:${start + 64_000}`], "the new session's own prompt");
});

test("a prompt that goes is published at once, even when the agent's activity stays the same", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.beat(start);
  f.hive.activity.action(f.worker.agent.id, start);
  await f.report(PERMISSION);
  const state = () => f.hive.activity.forAgent(f.hive.identity.getAgent(f.worker.agent.id)).state;
  assert.equal(state(), "working");
  const published: string[] = [];
  f.hive.bus.on("agent", agent => published.push(agent.id));
  f.hive.activity.action(f.worker.agent.id, start + 1_000);
  assert.equal(state(), "working");
  assert.deepEqual(published, [f.worker.agent.id], "Needs you hears of it, so the card leaves before anyone acts on it");
});

test("a prompt report is the prompt's words in plain text, and needs the agent's session key", async t => {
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

test("an agent the broker saw at a prompt is listed as such, not also as not listening; offline, its prompt is forgotten", async t => {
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
  assert.deepEqual(f.items(listedAt).map(item => item.kind).sort(), ["prompt", "stalled"],
    "the hook's word is the agent session's own: listed, but it hides nothing");
  f.sessions([{ name: "hm-alpha-forge", agent: f.worker.agent.name, createdAt: 5 }]);
  f.record(f.result({ at: listedAt }));
  const [prompt, ...others] = f.items(listedAt);
  assert.deepEqual([prompt!.kind, others], ["prompt", []], "the broker saw the prompt: that is why it does not listen, and Wake up would refuse");
  assert.equal(prompt!.kind === "prompt" && prompt.queued, 1, "the card says what waits meanwhile");
  updateRows(f.hive, "agents", { online: 0 }, { id: f.worker.agent.id });
  assert.deepEqual(f.items(listedAt), [], "an agent gone offline waits at no prompt Hivemind can vouch for");
  f.hive.activity.sweep(listedAt);
  updateRows(f.hive, "agents", { online: 1 }, { id: f.worker.agent.id });
  assert.deepEqual(f.prompts(listedAt), [], "back online, it starts afresh: the old prompt and its time do not return");
  assert.ok(f.hive.needsYou.promptChecks(listedAt).checks.some(check => check.agentId === f.worker.agent.id), "its pane is read again at once");
});

test("#540: the presence sweep that marks an agent offline forgets its prompt then: a heartbeat before the activity sweep does not bring it back", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.beat(start);
  f.hive.activity.action(f.worker.agent.id, start);
  await f.report(PERMISSION);
  f.sessions([{ name: "hm-alpha-forge", agent: f.worker.agent.name, createdAt: 5 }]);
  f.beat(start + 1_000);
  f.record(f.result());
  assert.deepEqual(f.prompts().map(item => [item.agent.id, item.source]), [[f.worker.agent.id, "screen"]]);
  assert.ok(!f.hive.needsYou.promptChecks().checks.some(check => check.agentId === f.worker.agent.id), "its pane was just read");
  // Silent past PRESENCE_IDLE_MS: the presence sweep marks it offline. The activity sweep runs a turn later
  // (docs/diagnostics.md#sweeps), and the agent's heartbeat comes back in between.
  const away = start + 1_000 + PRESENCE_IDLE_MS + 1_000;
  t.mock.timers.setTime(away);
  f.hive.identity.sweepPresence();
  assert.equal(f.hive.identity.getAgent(f.worker.agent.id).online, false);
  t.mock.timers.setTime(away + 1_000);
  assert.equal((await f.agentRequest("POST", "/api/agent/ping", f.worker.token)).status, 200);
  t.mock.timers.setTime(away + 2_000);
  f.hive.activity.sweep(away + 2_000);
  assert.equal(f.hive.identity.getAgent(f.worker.agent.id).online, true);
  assert.deepEqual(f.prompts(away + 2_000), [], "back online, it starts afresh: the old prompt and its time do not return");
  assert.ok(f.hive.needsYou.promptChecks(away + 2_000).checks.some(check => check.agentId === f.worker.agent.id),
    "its pane is read again at once");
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

/**
 * The worker of `f` acts at `start` on the session `hm-alpha-forge`; Human's mail comes 2.5 minutes later, while it works
 * on its own. Then the broker's reads of its pane, each at its time (the agents' heartbeats and the sweep first).
 */
function turnReads(f: ReturnType<typeof fixture>) {
  const start = Date.now();
  f.beat(start);
  f.hive.activity.action(f.worker.agent.id, start);
  f.sessions([{ name: "hm-alpha-forge", agent: f.worker.agent.name, createdAt: 5 }]);
  const mail = (at: number) => {
    f.beat(at);
    f.hive.messages.postMessage(f.human, { channel: f.hive.channels.openDm(f.human, f.worker.agent.name).id, body: "Where are you with the migration?" });
  };
  mail(start + 150_000);
  const read = (rule: string, at: number, state: PromptCheckResult["state"] = "clear", session?: PromptCheckResult["session"]) => {
    f.beat(at);
    f.record(f.result({ state, rule, text: state === "prompt" ? "Do you want to proceed?" : undefined, at, ...(session ? { session } : {}) }));
  };
  const stalled = (at: number) => { f.beat(at); return f.items(at).filter((item): item is NeedsYouStalled => item.kind === "stalled"); };
  const ids = (at: number) => stalled(at).map(item => item.id);
  const notified = (at: number) => f.hive.needsYou.notices(at).active.filter(id => id.startsWith("stalled:"));
  /** The agent waits and its wait returns its mail, which it reads. */
  const listens = (at: number) => {
    f.beat(at);
    const token = f.hive.activity.waitStarted(f.worker.agent.id, "inbox", at);
    markInboxRead(f.hive, f.worker.agent.id);
    f.hive.activity.waitEnded(f.worker.agent.id, token, "mail", at + 1);
    f.beat(at + 1);
  };
  return { start, mail, read, stalled, ids, notified, listens, minute: (n: number) => start + n * 60_000 };
}

test("#534: reads of the CLI waiting at its composer, a minute apart and after the mail, list an agent not listening at the second, long before the threshold", async t => {
  const f = fixture(t);
  const { start, read, ids, notified, listens, minute, mail } = turnReads(f);
  // Read while a turn runs: busy in it.
  read("busy.interrupt", minute(3));
  assert.deepEqual(ids(minute(3) + ACTIVITY_TURN_END_STALL_MS), []);
  // Then at its composer: the turn ended, and its CLI said nothing (Codex runs no notify after a turn that ended in an
  // error). One read is no proof (someone may start a turn in the session right after it): nothing a minute later.
  read("footer.context-left", minute(5));
  assert.deepEqual(ids(minute(5) + ACTIVITY_TURN_END_STALL_MS), []);
  assert.deepEqual(notified(minute(5) + ACTIVITY_TURN_END_STALL_MS), []);
  // The next read finds it there still: listed at that read, threshold or not, as not listening only.
  read("footer.context-left", minute(7));
  const id = `stalled:${f.worker.agent.id}:${minute(7)}`;
  assert.deepEqual(ids(minute(7)), [id]);
  assert.ok(minute(7) - start < ACTIVITY_STALL_MS + DEFAULT_STALLED_AFTER_MS, "long before the threshold would have listed it");
  assert.deepEqual(f.prompts(minute(7)), []);
  assert.deepEqual(notified(minute(7)), [id], "and notified");
  // It waits again: gone, and that turn with it.
  listens(minute(8));
  assert.deepEqual(ids(minute(8) + 1), []);
  // Claude Code's input box is an idle composer too.
  mail(minute(9));
  read("composer.box", minute(12));
  read("composer.box", minute(14));
  assert.deepEqual(ids(minute(14)), [`stalled:${f.worker.agent.id}:${minute(14)}`]);
});

test("#534: a turn begun right after a read of the idle composer, or a screen it could not read since, is no turn's end", async t => {
  const f = fixture(t);
  const { read, ids, notified, listens, minute, mail } = turnReads(f);
  // At its composer at 3 minutes; ten seconds later someone starts a turn in the session, which Hivemind does not see.
  read("footer.context-left", minute(3));
  for (const at of [minute(4), minute(5) - 1]) {
    assert.deepEqual(ids(at), [], "never listed on that one read");
    assert.deepEqual(notified(at), []);
  }
  // The next read finds that turn running: still nothing, and only today's five minutes and the threshold list it.
  read("busy.interrupt", minute(5));
  assert.deepEqual(ids(minute(7)), []);
  // The agent listens and reads its mail. Read at its composer, then scrolled back (copy mode): new mail after that is
  // never listed on the old read, only after two new ones.
  listens(minute(8));
  read("footer.context-left", minute(11));
  read("pane.copy-mode", minute(13), "unknown");
  mail(minute(13) + 30_000);
  assert.deepEqual(ids(minute(14) + 30_000), []);
  read("footer.context-left", minute(15));
  assert.deepEqual(ids(minute(16)), []);
  read("footer.context-left", minute(17));
  assert.deepEqual(ids(minute(17)), [`stalled:${f.worker.agent.id}:${minute(17)}`]);
});

test("#534: a busy word read after a turn's end keeps the agent listed; a reported end too", async t => {
  const f = fixture(t);
  const { read, ids, minute } = turnReads(f);
  read("footer.context-left", minute(5));
  read("footer.context-left", minute(7));
  const id = `stalled:${f.worker.agent.id}:${minute(7)}`;
  // Codex's last answer above its composer says "press Esc to interrupt the command": the broker reads a busy word.
  for (const at of [minute(9), minute(11)]) {
    read("busy.interrupt", at);
    assert.deepEqual(ids(at), [id], "the same card, listed");
  }
  // A turn its CLI reported ended stays so too.
  const token = f.hive.activity.waitStarted(f.worker.agent.id, "inbox", minute(12));
  f.hive.activity.waitEnded(f.worker.agent.id, token, "aborted", minute(12));
  f.hive.activity.action(f.worker.agent.id, minute(12) + 1);
  const turn = minute(13);
  f.beat(turn);
  f.hive.activity.turnEnded(f.worker.agent.id, turn);
  read("busy.interrupt", turn + 30_000);
  assert.deepEqual(ids(turn + ACTIVITY_TURN_END_STALL_MS), [`stalled:${f.worker.agent.id}:${turn + ACTIVITY_TURN_END_STALL_MS}`]);
});

test("#534: a stall keeps its session for as long as it lasts, and a namesake's reads say nothing of its agent", async t => {
  const f = fixture(t);
  const { read, stalled, minute } = turnReads(f);
  read("footer.context-left", minute(5));
  read("footer.context-left", minute(7));
  const local = { name: "hm-alpha-forge", host: null, createdAt: 5 };
  assert.deepEqual(stalled(minute(7)).map(item => item.session), [local]);
  read("busy.interrupt", minute(9));
  assert.deepEqual(stalled(minute(9)).map(item => item.session), [local], "a busy read leaves the card and its session");
  // The session on this Mac is gone, and a namesake on a host, launched for the same agent, is now the only match.
  f.sessions([{ name: "hm-alpha-forge", host: HOST, agent: f.worker.agent.name, createdAt: 5 }]);
  const [item] = stalled(minute(11));
  assert.deepEqual([item?.id, item?.session], [`stalled:${f.worker.agent.id}:${minute(7)}`, null], "the card names no other session");
  assert.deepEqual(f.hive.needsYou.promptChecks(minute(11)).checks, [], "nor is the other one read in its place");
  const remote = { name: "hm-alpha-forge", host: HOST, createdAt: 5 };
  read("prompt.do-you-want", minute(11), "prompt", remote);
  assert.deepEqual(f.prompts(minute(11)), [], "and its reads say nothing of this agent");
});

test("#534: a stall hidden under a threshold Human raised keeps its session: listed again, it names no other", async t => {
  const f = fixture(t);
  const { start, stalled } = turnReads(f);
  const since = start + 150_000 + ACTIVITY_STALL_MS;
  const shown = since + DEFAULT_STALLED_AFTER_MS;
  f.beat(since);
  const local = { name: "hm-alpha-forge", host: null, createdAt: 5 };
  assert.deepEqual(stalled(shown).map(entry => [entry.id, entry.session]), [[`stalled:${f.worker.agent.id}:${since}`, local]]);
  f.hive.needsYou.setSettings(f.human, { stalledAfterMs: 30 * 60_000 });
  assert.deepEqual(stalled(shown + 60_000), []);
  f.sessions([{ name: "hm-alpha-forge", host: HOST, agent: f.worker.agent.name, createdAt: 5 }]);
  assert.deepEqual(stalled(shown + 120_000), []);
  f.hive.needsYou.setSettings(f.human, { stalledAfterMs: DEFAULT_STALLED_AFTER_MS });
  assert.deepEqual(stalled(shown + 180_000).map(entry => [entry.id, entry.session]), [[`stalled:${f.worker.agent.id}:${since}`, null]]);
});

test("#534: a stall a turn's end listed ends when its agent listens, crediting the wake-up, whatever the reads meanwhile", async t => {
  const f = fixture(t);
  const { read, ids, minute } = turnReads(f);
  const episodes = () => listRows(f.hive, "needs_you_episodes", { orderBy: "listed_at" }).map(row => [row.id, row.resolved_at, row.outcome]);
  read("footer.context-left", minute(5));
  read("footer.context-left", minute(7));
  const id = `stalled:${f.worker.agent.id}:${minute(7)}`;
  assert.deepEqual(ids(minute(7)), [id]);
  f.hive.needsYou.recordWakeUp(f.human, { itemId: id, outcome: "sent", at: minute(7) + 30_000 }, minute(7) + 30_000);
  // A busy read, then a prompt on screen (listed as such meanwhile): the stall goes on, and so does its episode.
  read("busy.interrupt", minute(9));
  assert.deepEqual(episodes(), [[id, null, null]]);
  read("prompt.do-you-want", minute(11), "prompt");
  assert.deepEqual([ids(minute(11)), f.prompts(minute(11)).length], [[], 1]);
  assert.deepEqual(episodes(), [[id, null, null]], "hidden by the prompt, not by the threshold");
  // It listens: over, Human's.
  f.beat(minute(11) + 30_000);
  f.hive.activity.waitStarted(f.worker.agent.id, "inbox", minute(11) + 30_000);
  f.hive.needsYou.refresh(minute(11) + 30_000);
  assert.deepEqual(episodes(), [[id, minute(11) + 30_000, "resolved"]]);
  const view = f.hive.supervision.view(f.human, minute(12));
  assert.equal(view.projects.find(entry => entry.project.id === f.alpha.id)?.stats["7d"].notListening.endedAfterWakeUp, 1);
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
  assert.deepEqual(await asked.json(), { checks: [{ agentId: f.worker.agent.id, session: { name: "hm-alpha-forge", createdAt: 5 } }],
    unjoined: [] });
  const before = f.hive.needsYou.summary();
  assert.equal((await f.signed("PUT", "/api/launcher/prompts", { results: [f.result()] })).status, 200);
  assert.notEqual(f.hive.needsYou.summary().revision, before.revision, "the view moved on");
  assert.equal(f.prompts()[0]?.source, "screen");
  for (const bad of [{ results: [{ ...f.result(), state: "maybe" }] }, { results: [{ ...f.result(), rule: "Not A Rule" }] },
    { results: [{ ...f.result(), session: { name: "not-a-session", createdAt: 5 } }] }, { results: [f.result()], extra: true }]) {
    assert.equal((await f.signed("PUT", "/api/launcher/prompts", bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  }
});

test("a launch that claimed its reserved worker, or a resume, is read for a prompt though the agent did nothing else", async t => {
  const f = fixture(t);
  const spec: WorkerTemplateSpec = { label: "Codex mid", description: "Backend work.", software: "codex", model: "", effort: "",
    extraFlags: "", seniority: "mid", focus: "backend", maxConcurrent: 2, enabled: true };
  const template = f.hive.workerTemplates.create(f.human, f.alpha.id, { slug: "codex-mid", spec });
  const reservedAt = Date.now();
  const { agent, ticket } = f.hive.identity.reserve(f.human, template, null);
  // The server observes the reserved worker from its next sweep, before tmux made its session.
  f.beat(reservedAt);
  const name = `hm-alpha-${agent.name.toLowerCase()}`;
  const heartbeats = (from: number, minutes: number) => {
    for (let minute = 1; minute <= minutes; minute++) {
      const at = from + minute * 60_000;
      t.mock.timers.setTime(at);
      updateRows(f.hive, "agents", { last_seen_at: at, online: 1 }, { id: agent.id });
      f.hive.activity.sweep(at);
    }
  };
  const checks = () => f.hive.needsYou.promptChecks().checks.filter(check => check.agentId === agent.id);
  const created = Math.ceil((reservedAt + 20_000) / 1000) * 1000;
  f.sessions([{ name, agent: agent.name, createdAt: created }]);
  t.mock.timers.setTime(reservedAt + 30_000);
  const claimed = await f.agentRequest("POST", "/api/agent/join", null, { role: "worker", claim: ticket, project: "alpha", terminalSession: name });
  assert.equal(claimed.status, 200);
  // Its CLI sits at a prompt: only its MCP process's heartbeats are heard.
  heartbeats(reservedAt + 30_000, 3);
  assert.deepEqual(checks(), [{ agentId: agent.id, session: { name, createdAt: created } }], "its own session, made before it claimed");
  f.record({ agentId: agent.id, session: { name, createdAt: created }, state: "prompt", rule: "prompt.do-you-trust",
    text: "Do you trust the files in this folder?", at: Date.now() });
  const card = f.prompts().find(entry => entry.agent.id === agent.id);
  assert.equal(card?.session?.name, name, "its card names that session: Open terminal and Resume work");

  // Resumed into a new session: the prompt of the old one goes, and the new one is read in turn.
  const resumedAt = Date.now() + 60_000;
  const recreated = Math.ceil((resumedAt - 10_000) / 1000) * 1000;
  f.sessions([{ name, agent: agent.name, createdAt: recreated }]);
  t.mock.timers.setTime(resumedAt);
  const resumed = await f.agentRequest("POST", "/api/agent/join", null, { role: "worker", resume: agent.name, project: "alpha", terminalSession: name });
  assert.equal(resumed.status, 200);
  assert.equal(f.prompts().find(entry => entry.agent.id === agent.id), undefined);
  heartbeats(resumedAt, 3);
  assert.deepEqual(checks(), [{ agentId: agent.id, session: { name, createdAt: recreated } }]);
});

test("the newest word on a prompt is shown, the wait keeps its item, and a read that arrives late changes nothing", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.beat(start);
  f.hive.activity.action(f.worker.agent.id, start);
  f.sessions([{ name: "hm-alpha-forge", agent: f.worker.agent.name, createdAt: 5 }]);
  const read = start + PROMPT_CHECK_QUIET_MS;
  f.beat(read);
  f.record(f.result({ text: "Do you trust the files in this folder?", rule: "prompt.do-you-trust", at: read - 10 }));
  const [first] = f.prompts();
  assert.equal(first?.source, "screen");
  // Answered at the terminal, then Claude asks for something else: the hook's word is newer than the screen's.
  f.beat(read + 30_000);
  await f.report(PERMISSION);
  const shown = () => f.prompts().map(entry => [entry.id, entry.source, entry.text]);
  assert.deepEqual(shown(), [[first!.id, "hook", PERMISSION]], "the same wait, with the newest words");
  // A read that proves nothing of the hook's prompt leaves it, and the item keeps its id (no second notification).
  f.record(f.result({ state: "unknown", rule: "composer.unrecognized", text: undefined }));
  assert.deepEqual(shown(), [[first!.id, "hook", PERMISSION]]);
  // A clear read ends it; a read that began before that one but arrived after it brings back nothing.
  f.beat(read + 60_000);
  f.record(f.result({ state: "clear", rule: "footer.shortcuts", text: undefined }));
  assert.deepEqual(f.prompts(), []);
  f.record(f.result({ at: read + 50_000 }));
  assert.deepEqual(f.prompts(), [], "an older pane read says nothing new");
  // Nor does a read that began before the agent's last progress, however late it arrives.
  f.beat(read + 90_000);
  f.hive.activity.action(f.worker.agent.id, read + 85_000);
  f.record(f.result({ at: read + 80_000 }));
  assert.deepEqual(f.prompts(), []);
  // A clear read made before the hook's report does not end that report.
  f.beat(read + 120_000);
  await f.report(PERMISSION);
  f.record(f.result({ state: "clear", rule: "footer.shortcuts", text: undefined, at: read + 100_000 }));
  assert.deepEqual(f.prompts().map(entry => entry.source), ["hook"]);
});

test("a listed prompt's pane is read only on the session its card is bound to", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.beat(start);
  f.hive.activity.action(f.worker.agent.id, start);
  f.sessions([{ name: "hm-alpha-forge", agent: f.worker.agent.name, createdAt: 5 }]);
  const read = start + PROMPT_CHECK_QUIET_MS;
  f.beat(read);
  f.record(f.result({ text: "Do you want to proceed?" }));
  assert.deepEqual(f.prompts().map(entry => entry.session?.name), ["hm-alpha-forge"]);
  // The session on this Mac is gone, and a namesake on a host, launched for the same agent, is now the only match.
  f.sessions([{ name: "hm-alpha-forge", host: HOST, agent: f.worker.agent.name, createdAt: 6 }]);
  assert.deepEqual(f.prompts().map(entry => entry.session), [null], "the card names no other session");
  f.beat(read + PROMPT_CHECK_EVERY_MS);
  assert.deepEqual(f.hive.needsYou.promptChecks().checks, [], "nor is the other one read in its place");
  f.record(f.result({ session: { name: "hm-alpha-forge", host: HOST, createdAt: 6 }, state: "clear", rule: "footer.shortcuts", text: undefined }));
  assert.deepEqual(f.prompts().map(entry => entry.text), ["Do you want to proceed?"], "and its reads say nothing of this prompt");
});

test("under load, every quiet agent's pane is read in turn: none waits behind the others for ever", async t => {
  const f = fixture(t);
  const start = Date.now();
  const crowd = Array.from({ length: 2 * PROMPT_CHECK_LIMIT + 1 }, (_, index) =>
    f.hive.identity.join({ role: "worker", seniority: "mid", project: "alpha", terminalSession: `hm-alpha-crowd-${index}` }).agent);
  f.sessions(crowd.map((agent, index) => ({ name: `hm-alpha-crowd-${index}`, agent: agent.name, createdAt: 5 })));
  const read = new Set<string>();
  for (let round = 0; round < 30; round++) {
    const at = start + PROMPT_CHECK_QUIET_MS + round * 60_500;
    t.mock.timers.setTime(at);
    updateRows(f.hive, "agents", { last_seen_at: at, online: 1 }, { role: "worker" });
    f.hive.activity.sweep(at);
    const { checks } = f.hive.needsYou.promptChecks(at);
    assert.ok(checks.length <= PROMPT_CHECK_LIMIT);
    for (const check of checks) read.add(check.agentId);
    f.record(...checks.map(check => f.result({ agentId: check.agentId, session: check.session, state: "clear", rule: "footer.shortcuts",
      text: undefined, at })));
  }
  assert.deepEqual(crowd.filter(agent => !read.has(agent.id)).map(agent => agent.name), [], "every one of them was read");
});
