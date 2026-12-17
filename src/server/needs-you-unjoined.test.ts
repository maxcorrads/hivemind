import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_DISCONNECTED_AFTER_MS, NEEDS_YOU_KINDS_HEADER, PROMPT_CHECK_EVERY_MS, PROMPT_CHECK_LIMIT, PROMPT_CHECK_QUIET_MS,
  promptWords, UNJOINED_AFTER_MS, type NeedsYouSummary, type NeedsYouUnjoined, type NeedsYouView,
  type UnjoinedCheckResult } from "../shared/needs-you.ts";
import type { WorkerTemplateSpec } from "../shared/worker-templates.ts";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { launcherSignature } from "./launcher-channel.ts";
import { markInboxRead, updateRows } from "./test-fixtures.ts";

// Needs you's "Not joined" (#536, docs/needs-you.md#not-joined): a session the broker lists for a launch no agent has
// joined from, a few minutes on (a CLI not logged in, at a prompt, or gone), with what the broker read on its screen.

const HOST = "4f1c2b8e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";
const SECRET = Buffer.alloc(32, 0x64);
const NOT_LOGGED_IN = "⎿ Not logged in · Please run /login\nNot logged in · run /login";

function fixture(t: TestContext) {
  // One clock for the hive and the test, in whole seconds as tmux gives a session's creation.
  t.mock.timers.enable({ apis: ["Date"], now: Math.floor(Date.now() / 1000) * 1000 });
  const home = mkdtempSync(path.join(os.tmpdir(), "hive-needs-you-unjoined-"));
  const hive = new Hive(path.join(home, "hive.db"), { routineBatchMs: 0 });
  t.after(() => { hive.close(); rmSync(home, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const alpha = hive.projects.createProject(human, { name: "Alpha", slug: "alpha", worktree: home });
  const brain = hive.identity.join({ role: "brain", project: alpha.slug, terminalSession: "hm-alpha-atlas" });
  markInboxRead(hive);
  hive.needsYou.refresh();
  const events: NeedsYouSummary[] = [];
  hive.bus.on("needs-you", summary => events.push(summary));
  const app = createApp(hive, { instanceSecret: SECRET });
  let counter = 0;
  const signed = async (method: string, target: string, body?: unknown) => {
    const raw = body === undefined ? "" : JSON.stringify(body), at = String(Math.floor(Date.now() / 1000));
    const nonce = (counter++).toString(16).padStart(64, "0");
    return app.request(target, { method, headers: { "content-type": "application/json", "x-hivemind-timestamp": at,
      "x-hivemind-nonce": nonce, "x-hivemind-signature": launcherSignature(SECRET, method, target, at, nonce, Buffer.from(raw)) },
    ...(body === undefined ? {} : { body: raw }) });
  };
  /** Moves the clock to `at`; the brain's MCP heartbeat keeps it online. */
  const at = (time: number) => {
    t.mock.timers.setTime(time);
    updateRows(hive, "agents", { last_seen_at: time, online: 1 }, { id: brain.agent.id });
  };
  const items = (time = Date.now()) => hive.needsYou.view(human, time).projects.flatMap(group => group.items);
  const unjoined = (time = Date.now()) => items(time).filter((item): item is NeedsYouUnjoined => item.kind === "unjoined");
  const sessions = (list: Array<{ name: string; host?: string; project?: string | null; agent: string | null; createdAt: number }>) =>
    hive.terminalSessions.replace({ sessions: list.map(session => ({ project: "alpha", ...session })) });
  const read = (overrides: Partial<UnjoinedCheckResult> = {}): UnjoinedCheckResult => ({
    session: { name: "hm-alpha-new-1", createdAt: 0 }, state: "login", rule: "login.not-logged-in", text: NOT_LOGGED_IN,
    at: Date.now(), ...overrides });
  const record = (...reads: UnjoinedCheckResult[]) => hive.needsYou.recordPromptChecks({ results: [], unjoined: reads });
  const template = () => {
    const spec: WorkerTemplateSpec = { label: "Claude mid", description: "Backend work.", software: "claude", model: "", effort: "",
      extraFlags: "", seniority: "mid", focus: "backend", maxConcurrent: 4, enabled: true };
    return hive.workerTemplates.create(human, alpha.id, { slug: "claude-mid", spec });
  };
  /** `GET /api/ui/needs-you` as a page asks for it: naming the newer item kinds it shows (`kinds`), or none (an older page). */
  const page = async (kinds?: string) => (await app.request("/api/ui/needs-you",
    { headers: kinds === undefined ? {} : { [NEEDS_YOU_KINDS_HEADER]: kinds } })).json() as Promise<NeedsYouView>;
  return { hive, human, alpha, brain, events, signed, at, items, unjoined, sessions, read, record, template, page };
}

test("a reserved worker whose launch has not joined is listed a few minutes on, with its session, until it joins", async t => {
  const f = fixture(t);
  const start = Date.now();
  const { agent, ticket } = f.hive.identity.reserve(f.brain.agent, f.template(), null);
  const name = `hm-alpha-${agent.name.toLowerCase()}`;
  f.sessions([{ name, host: HOST, agent: agent.name, createdAt: start + 1_000 }]);
  f.at(start + 1_000 + UNJOINED_AFTER_MS - 1);
  assert.deepEqual(f.unjoined(), [], "a launch may take a few minutes to join");
  const events = f.events.length;
  f.at(start + 1_000 + UNJOINED_AFTER_MS);
  const [item, ...more] = f.unjoined();
  assert.deepEqual(more, []);
  assert.deepEqual([item!.id, item!.since, item!.agent?.id, item!.agent?.pending !== undefined, item!.session, item!.reason],
    [`unjoined:${HOST}/${name}@${start + 1_000}`, start + 1_000, agent.id, true,
      { name, host: { id: HOST, label: "a remote host" }, createdAt: start + 1_000 }, null]);
  const summary = f.hive.needsYou.refresh();
  assert.ok(f.events.length > events && summary.count === 1 && summary.projects?.[f.alpha.id] === 1, "counted, and published");
  const notice = f.hive.needsYou.notices().notices.find(entry => entry.id === item!.id);
  assert.deepEqual(notice && [notice.title, notice.body], [`${agent.name} has not joined · Alpha`,
    `Its session ${name} on a remote host started, but nothing joined from it. Open its terminal in Needs you.`]);

  // Its launch joins at last: the session is its, and nothing is listed again for it.
  f.hive.identity.join({ role: "worker", claim: ticket, terminalSession: name });
  assert.deepEqual(f.unjoined(), []);
  updateRows(f.hive, "agents", { online: 0, last_seen_at: start }, { id: agent.id });
  assert.deepEqual(f.unjoined(), [], "a session an agent was seen to join from is never listed afterwards, whatever its agent does since");
});

test("a relaunch of a known agent that never joined is listed, not taken for the agent's own session", async t => {
  const f = fixture(t);
  const start = Date.now();
  const forge = f.hive.identity.join({ role: "worker", seniority: "mid", project: "alpha", terminalSession: "hm-alpha-forge" });
  // Forge's session is stopped, and a relaunch of it started a minute later never joins: Forge's label still names it.
  updateRows(f.hive, "agents", { online: 0, last_seen_at: start }, { id: forge.agent.id });
  f.sessions([{ name: "hm-alpha-forge", agent: forge.agent.name, createdAt: start + 60_000 }]);
  f.at(start + 60_000 + UNJOINED_AFTER_MS);
  assert.deepEqual(f.unjoined().map(item => [item.agent?.id, item.session.name]), [[forge.agent.id, "hm-alpha-forge"]]);
  // Hours later it is still that, not a disconnected agent's session too.
  f.at(start + DEFAULT_DISCONNECTED_AFTER_MS + 60_000);
  assert.deepEqual(f.items().map(item => item.kind), ["unjoined"]);
  // It resumes from that session: joined.
  f.hive.identity.join({ role: "worker", resumeName: forge.agent.name, terminalSession: "hm-alpha-forge" });
  assert.deepEqual(f.items(), []);

  // A CLI that passes no session label on: its agent, which joined after the session started, joined from it.
  const quill = f.hive.identity.join({ role: "worker", seniority: "mid", project: "alpha" });
  const now = Date.now();
  f.sessions([{ name: "hm-alpha-quill", agent: quill.agent.name, createdAt: now - UNJOINED_AFTER_MS - 5_000 }]);
  assert.deepEqual(f.unjoined(), []);
  updateRows(f.hive, "agents", { last_seen_at: now, joined_at: now - UNJOINED_AFTER_MS - 2_000, online: 1 }, { id: quill.agent.id });
  f.sessions([{ name: "hm-alpha-quill", agent: quill.agent.name, createdAt: now - UNJOINED_AFTER_MS - 1_000 }]);
  assert.deepEqual(f.unjoined().map(item => item.agent?.id), [quill.agent.id],
    "it last joined before the session started, though heard from since: it never joined from it");
});

test("a new agent's launch is listed with no agent until an agent joins from it; a doubt lists nothing", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.sessions([{ name: "hm-alpha-new-1", agent: null, createdAt: start }]);
  f.at(start + UNJOINED_AFTER_MS);
  const [item] = f.unjoined();
  assert.deepEqual([item?.agent, item?.session.host, item?.since], [null, null, start]);
  assert.equal(f.hive.needsYou.notices().notices.find(entry => entry.id === item!.id)?.title, "A new agent has not joined · Alpha");
  // An agent that joins from it, reporting it.
  const joined = f.hive.identity.join({ role: "brain", project: "alpha", terminalSession: "hm-alpha-new-1" });
  assert.deepEqual(f.unjoined(), []);
  f.hive.identity.join({ role: "brain", resumeName: joined.agent.name, terminalSession: "hm-alpha-elsewhere" });
  assert.deepEqual(f.unjoined(), [], "its label moved on, but it was seen joining from it");

  // Another new agent's launch, and an agent new to the project that reports no session: it may be the one it started.
  f.sessions([{ name: "hm-alpha-new-2", agent: null, createdAt: Date.now() }]);
  f.hive.identity.join({ role: "worker", seniority: "junior", project: "alpha" });
  f.at(Date.now() + UNJOINED_AFTER_MS);
  assert.deepEqual(f.unjoined(), []);
});

test("only a project's own launches are listed: no project, another hive's, a removed agent's, or an agent at work", async t => {
  const f = fixture(t);
  const start = Date.now();
  const removed = f.hive.identity.join({ role: "worker", seniority: "mid", project: "alpha" });
  f.hive.identity.removeAgent(f.human, removed.agent.name);
  f.sessions([
    { name: "hm-shell", project: null, agent: null, createdAt: start },
    { name: "hm-beta-new-1", project: "beta", agent: null, createdAt: start },
    { name: "hm-alpha-ghost", agent: "Ghost", createdAt: start },
    { name: `hm-alpha-${removed.agent.name.toLowerCase()}`, agent: removed.agent.name, createdAt: start },
    { name: "hm-alpha-atlas", agent: f.brain.agent.name, createdAt: start },
  ]);
  f.at(start + 10 * UNJOINED_AFTER_MS);
  assert.deepEqual(f.items(), []);
  assert.deepEqual(f.hive.needsYou.promptChecks().unjoined, []);
  // Before Server.app reported its sessions, nothing is known.
  const other = mkdtempSync(path.join(os.tmpdir(), "hive-needs-you-unjoined-"));
  const fresh = new Hive(path.join(other, "hive.db"), { routineBatchMs: 0 });
  t.after(() => { fresh.close(); rmSync(other, { recursive: true, force: true }); });
  assert.deepEqual(fresh.needsYou.promptChecks(), { checks: [], unjoined: [] });
});

test("the broker reads such a session from a few minutes on, and the card says why: a login problem, a prompt, an exit", async t => {
  const f = fixture(t);
  const start = Date.now();
  f.sessions([{ name: "hm-alpha-new-1", agent: null, createdAt: start }, { name: "hm-alpha-new-2", host: HOST, agent: null, createdAt: start + 1_000 }]);
  f.at(start + PROMPT_CHECK_QUIET_MS - 1);
  assert.deepEqual(f.hive.needsYou.promptChecks().unjoined, []);
  f.at(start + PROMPT_CHECK_QUIET_MS + 1_000);
  assert.deepEqual(f.hive.needsYou.promptChecks().unjoined, [{ session: { name: "hm-alpha-new-1", createdAt: start } },
    { session: { name: "hm-alpha-new-2", host: HOST, createdAt: start + 1_000 } }], "the oldest first, with its host");
  const first = Date.now();
  f.record(f.read({ session: { name: "hm-alpha-new-1", createdAt: start }, at: first }));
  assert.deepEqual(f.hive.needsYou.promptChecks().unjoined.map(check => check.session.name), ["hm-alpha-new-2"], "not read again at once");
  assert.deepEqual(f.unjoined(), [], "read before it is listed");
  f.at(start + UNJOINED_AFTER_MS + 1_000);
  const reasons = () => f.unjoined().map(item => [item.session.name, item.reason]);
  assert.deepEqual(reasons(), [["hm-alpha-new-1", { state: "login", text: NOT_LOGGED_IN }], ["hm-alpha-new-2", null]]);
  const item = f.unjoined()[0]!;
  assert.equal(f.hive.needsYou.notices().notices.find(entry => entry.id === item.id)?.body,
    `Its terminal shows a login problem: ${NOT_LOGGED_IN.replace("\n", " ")}`, "on one line");
  assert.deepEqual(f.hive.needsYou.promptChecks().unjoined.map(check => check.session.name), ["hm-alpha-new-2", "hm-alpha-new-1"],
    "never read first, then the least recently read");

  // What a later read says: a read it cannot tell keeps the reason, an older one is dropped, a clear one has none.
  const exact = { name: "hm-alpha-new-1", createdAt: start };
  f.record(f.read({ session: exact, state: "unknown", rule: "host.unreachable", text: undefined, at: first + 60_000 }));
  assert.deepEqual(reasons()[0], ["hm-alpha-new-1", { state: "login", text: NOT_LOGGED_IN }]);
  f.record(f.read({ session: exact, state: "prompt", rule: "menu.pointer-number", text: "Choose how you want to use Codex.\n> 1. Sign in with ChatGPT",
    at: first + 70_000 }));
  assert.deepEqual(reasons()[0], ["hm-alpha-new-1", { state: "prompt", text: "Choose how you want to use Codex.\n> 1. Sign in with ChatGPT" }]);
  f.record(f.read({ session: exact, state: "exited", rule: "pane.shell", text: undefined, at: first + 65_000 }));
  assert.equal(f.unjoined()[0]!.reason?.state, "prompt", "a read that began before the one kept says nothing new");
  f.record(f.read({ session: exact, state: "exited", rule: "pane.shell", text: "ignored", at: first + 80_000 }));
  assert.deepEqual(reasons()[0], ["hm-alpha-new-1", { state: "exited", text: null }]);
  assert.match(f.hive.needsYou.notices().notices.find(entry => entry.id === item.id)!.body, /^Its CLI exited in hm-alpha-new-1: only a shell is left/);
  f.record(f.read({ session: exact, state: "login", text: " \u0007 ", at: first + 85_000 }));
  assert.equal(f.unjoined()[0]!.reason?.state, "exited", "a login problem with no words is none");
  f.record(f.read({ session: exact, state: "clear", rule: "footer.mode", text: undefined, at: first + 90_000 }));
  assert.deepEqual(reasons()[0], ["hm-alpha-new-1", null]);
  // A read of another session, or of one made again under the name, says nothing of this one.
  f.record(f.read({ session: { name: "hm-alpha-new-1", createdAt: start - 1_000 }, at: first + 95_000 }),
    f.read({ session: { name: "hm-alpha-new-1", host: HOST, createdAt: start }, at: first + 95_000 }));
  assert.deepEqual(reasons()[0], ["hm-alpha-new-1", null]);
  assert.equal(f.unjoined().find(entry => entry.session.name === "hm-alpha-new-1")?.id, item.id, "the same item throughout");
});

test("under load, every unjoined session is read in turn", async t => {
  const f = fixture(t);
  const start = Date.now();
  const count = 2 * PROMPT_CHECK_LIMIT + 1;
  f.sessions(Array.from({ length: count }, (_, index) => ({ name: `hm-alpha-new-${index}`, agent: null, createdAt: start })));
  const read = new Set<string>();
  for (let round = 0; round < 6; round++) {
    f.at(start + PROMPT_CHECK_QUIET_MS + round * (PROMPT_CHECK_EVERY_MS / 2 + 1_000));
    const { unjoined } = f.hive.needsYou.promptChecks();
    assert.ok(unjoined.length <= PROMPT_CHECK_LIMIT);
    for (const check of unjoined) read.add(check.session.name);
    f.record(...unjoined.map(check => f.read({ session: check.session, state: "clear", rule: "footer.mode", text: undefined })));
  }
  assert.equal(read.size, count, "every one of them was read");
});

test("launcher channel: the reads of unjoined sessions go over the signed channel, beside the agents' checks", async t => {
  const f = fixture(t);
  const start = Date.now();
  assert.equal((await f.signed("PUT", "/api/launcher/sessions",
    { sessions: [{ name: "hm-alpha-new-1", project: "alpha", agent: null, createdAt: start }] })).status, 200);
  f.at(start + UNJOINED_AFTER_MS);
  const asked = await f.signed("GET", "/api/launcher/prompt-checks");
  assert.deepEqual(await asked.json(), { checks: [], unjoined: [{ session: { name: "hm-alpha-new-1", createdAt: start } }] });
  const before = f.hive.needsYou.summary();
  const exact = { name: "hm-alpha-new-1", createdAt: start };
  assert.equal((await f.signed("PUT", "/api/launcher/prompts", { results: [], unjoined: [f.read({ session: exact })] })).status, 200);
  assert.notEqual(f.hive.needsYou.summary().revision, before.revision, "the card says why at once");
  assert.equal(f.unjoined()[0]?.reason?.state, "login");
  // An older Server.app sends no `unjoined`: its body stays valid.
  assert.equal((await f.signed("PUT", "/api/launcher/prompts", { results: [] })).status, 200);
  for (const bad of [{ results: [], unjoined: [{ ...f.read({ session: exact }), state: "maybe" }] },
    { results: [], unjoined: [{ ...f.read({ session: exact }), agentId: f.brain.agent.id }] },
    { results: [], unjoined: [{ ...f.read(), session: { name: "not-a-session", createdAt: 5 } }] },
    { results: [], unjoined: Array.from({ length: 2 * PROMPT_CHECK_LIMIT + 1 }, () => f.read({ session: exact })) }]) {
    assert.equal((await f.signed("PUT", "/api/launcher/prompts", bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  }
});

test("a page opened before the upgrade gets no Not joined item, and a count without it; a page that shows them gets them", async t => {
  const f = fixture(t);
  const start = Date.now();
  const quill = f.hive.identity.join({ role: "worker", seniority: "mid", project: "alpha", terminalSession: "hm-alpha-quill" });
  f.sessions([{ name: "hm-alpha-quill", agent: quill.agent.name, createdAt: start - 1_000 },
    { name: "hm-alpha-new-1", agent: null, createdAt: start }]);
  f.at(start + DEFAULT_DISCONNECTED_AFTER_MS);
  const kinds = (view: NeedsYouView) => view.projects.flatMap(group => group.items.map(item => item.kind)).sort();
  // Its bundle takes a kind it does not know for a disconnected agent's card, and throws on it: it never gets one.
  const older = await f.page();
  assert.deepEqual([kinds(older), older.count], [["disconnected"], 1], "the headline counts what it shows");
  const current = await f.page("unjoined");
  assert.deepEqual([kinds(current), current.count], [["disconnected", "unjoined"], 2]);
  assert.deepEqual(kinds(await f.page("unjoined, something-newer")), ["disconnected", "unjoined"]);
  assert.equal(f.hive.needsYou.summary().count, 2, "the server's own count is every item's");
});

test("an unnamed launch is not hidden by another launch's agent, nor by one that joined before it on this Mac; a guess is never kept", async t => {
  const f = fixture(t);
  const start = Date.now();
  // An agent that joined without a session label two minutes before a launch here, and went offline.
  const early = f.hive.identity.join({ role: "worker", seniority: "mid", project: "alpha" });
  updateRows(f.hive, "agents", { online: 0, created_at: start - 120_000, joined_at: start - 120_000, last_seen_at: start - 120_000 },
    { id: early.agent.id });
  // A reserved worker whose CLI passes no label on claims its ticket after the launch started: it is its own launch's.
  const { agent: reserved, ticket } = f.hive.identity.reserve(f.brain.agent, f.template(), null);
  f.at(start + 10_000);
  f.hive.identity.join({ role: "worker", claim: ticket });
  f.sessions([{ name: "hm-alpha-new-1", agent: null, createdAt: start }]);
  f.at(start + UNJOINED_AFTER_MS);
  assert.deepEqual(f.unjoined().map(item => item.session.name), ["hm-alpha-new-1"],
    "this Mac's tmux and the server read one clock; a template's worker is no new agent");
  const own = `hm-alpha-${reserved.name.toLowerCase()}`;
  f.sessions([{ name: "hm-alpha-new-1", agent: null, createdAt: start }, { name: own, agent: reserved.name, createdAt: start + 5_000 }]);
  assert.deepEqual(f.unjoined().map(item => item.session.name), ["hm-alpha-new-1"], "the worker joined from its own launch");
  // On a host, whose clock may run ahead, the same agent may be its new agent: a guess, so nothing is listed.
  f.sessions([{ name: "hm-alpha-new-2", host: HOST, agent: null, createdAt: start }]);
  assert.deepEqual(f.unjoined(), []);
  // An agent new to the project since the launch here, reporting no session: maybe its own, so nothing is listed...
  f.sessions([{ name: "hm-alpha-new-1", agent: null, createdAt: start }]);
  const later = f.hive.identity.join({ role: "worker", seniority: "junior", project: "alpha" });
  assert.deepEqual(f.unjoined(), []);
  // ...but a guess is never kept: once that agent is gone, the launch is listed again.
  f.hive.identity.removeAgent(f.human, later.agent.name);
  assert.deepEqual(f.unjoined().map(item => item.session.name), ["hm-alpha-new-1"]);
});

test("a resume that joined just after its session started is its own launch, whatever the heartbeat left, here and on a host ahead", async t => {
  const f = fixture(t);
  const start = Date.now();
  const forge = f.hive.identity.join({ role: "worker", seniority: "mid", project: "alpha", terminalSession: "hm-alpha-forge" });
  const quill = f.hive.identity.join({ role: "worker", seniority: "mid", project: "alpha", terminalSession: "hm-alpha-quill" });
  // A heartbeat at 60 s; the sessions are made again at 62 s and resumed from at 66 s, within the heartbeat's throttle.
  f.at(start + 60_000);
  f.hive.identity.touch(forge.agent.id);
  f.hive.identity.touch(quill.agent.id);
  f.at(start + 66_000);
  f.hive.identity.join({ role: "worker", resumeName: forge.agent.name, terminalSession: "hm-alpha-forge" });
  f.hive.identity.join({ role: "worker", resumeName: quill.agent.name, terminalSession: "hm-alpha-quill" });
  assert.equal(f.hive.identity.getAgent(forge.agent.id).lastSeenAt, start + 60_000, "the join wrote no heartbeat");
  // Forge's session is this Mac's; Quill's is on a host whose clock runs a minute ahead.
  f.sessions([{ name: "hm-alpha-forge", agent: forge.agent.name, createdAt: start + 62_000 },
    { name: "hm-alpha-quill", host: HOST, agent: quill.agent.name, createdAt: start + 62_000 + 60_000 }]);
  f.at(start + 66_000 + UNJOINED_AFTER_MS);
  assert.deepEqual(f.unjoined(), []);
  // Hours later they are disconnected agents, with their sessions to resume.
  f.at(start + 60_000 + DEFAULT_DISCONNECTED_AFTER_MS);
  assert.deepEqual(f.items().map(item => [item.kind, "agent" in item ? item.agent?.name : null]).sort(),
    [["disconnected", forge.agent.name], ["disconnected", quill.agent.name]].sort());
});

test("an agent heard from on one host says nothing of a session made since under its name on another", async t => {
  const f = fixture(t);
  const start = Date.now();
  const remote = { name: "hm-alpha-vega", host: HOST, agent: "Vega", createdAt: start - 10_000 };
  const vega = f.hive.identity.join({ role: "worker", seniority: "mid", project: "alpha", terminalSession: "hm-alpha-vega" });
  updateRows(f.hive, "agents", { name: "Vega" }, { id: vega.agent.id });
  f.sessions([remote]);
  f.at(start + UNJOINED_AFTER_MS);
  assert.deepEqual(f.unjoined(), []);
  // A relaunch here, under the same name, that never joins.
  const here = { name: "hm-alpha-vega", agent: "Vega", createdAt: start + 10 * 60_000 };
  f.sessions([remote, here]);
  f.at(here.createdAt + UNJOINED_AFTER_MS);
  const listed = () => f.unjoined().map(item => `${item.session.host?.id ?? "here"}/${item.session.name}`);
  assert.deepEqual(listed(), ["here/hm-alpha-vega"]);
  // Vega, on the host, is heard from: still nothing joined here.
  updateRows(f.hive, "agents", { last_seen_at: Date.now(), online: 1 }, { id: vega.agent.id });
  assert.deepEqual(listed(), ["here/hm-alpha-vega"]);
  // The host cannot be reached for a while (its sessions are not listed): the one here is still not joined.
  f.sessions([here]);
  assert.deepEqual(listed(), ["here/hm-alpha-vega"]);
});

test("a host that cannot be reached for a while forgets no join; a week without it does", async t => {
  const f = fixture(t);
  const start = Date.now();
  const a = { name: "hm-alpha-lyra-a", host: HOST, agent: null, createdAt: start - 10_000 };
  const b = { name: "hm-alpha-lyra-b", agent: null, createdAt: start + 60_000 };
  const lyra = f.hive.identity.join({ role: "worker", seniority: "mid", project: "alpha", terminalSession: a.name });
  f.sessions([a]);
  f.at(start + 30_000);
  assert.deepEqual(f.unjoined(), []);
  // It resumes from B; A's host then drops off the broker's list, and comes back.
  f.at(start + 70_000);
  f.hive.identity.join({ role: "worker", resumeName: lyra.agent.name, terminalSession: b.name });
  f.sessions([a, b]);
  f.at(start + 70_000 + UNJOINED_AFTER_MS);
  assert.deepEqual(f.unjoined(), []);
  f.sessions([b]);
  assert.deepEqual(f.unjoined(), []);
  f.at(start + 70_000 + 2 * UNJOINED_AFTER_MS);
  f.sessions([a, b]);
  assert.deepEqual(f.unjoined(), [], "A, unchanged, is still the session Lyra joined from");
  // A host away for more than a week: what was kept of its sessions goes.
  f.sessions([b]);
  f.at(start + 8 * 24 * 60 * 60_000);
  assert.deepEqual(f.unjoined(), []);
  f.sessions([a, b]);
  assert.deepEqual(f.unjoined().map(item => item.session.name), [a.name]);
});

test("a launch's ticket, or a key, on its screen never reaches Needs you, its notice or the API", async t => {
  const f = fixture(t);
  const start = Date.now();
  const ticket = `hmc_${"0123456789abcdef".repeat(3)}`;
  f.sessions([{ name: "hm-alpha-new-1", agent: null, createdAt: start }]);
  f.at(start + UNJOINED_AFTER_MS);
  const dialog = `Tool use\nhivemind - join(role: "worker", claim: "${ticket.slice(0, 30)}\n${ticket.slice(30)}", terminalSession:\n` +
    `"hm-alpha-new-1") (MCP)\nDo you want to proceed?\n❯ 1. Yes\nexport KEY=sk-ant-api03-abcdef123456`;
  f.record(f.read({ session: { name: "hm-alpha-new-1", createdAt: start }, state: "prompt", rule: "prompt.do-you-want", text: dialog }));
  const [item] = f.unjoined();
  assert.equal(item?.reason?.text, `Tool use\nhivemind - join(role: "worker", claim: "[key]", terminalSession:\n"hm-alpha-new-1") (MCP)\n` +
    "Do you want to proceed?\n❯ 1. Yes\nexport KEY=[key]");
  const shown = JSON.stringify([await f.page("unjoined"), f.hive.needsYou.notices()]);
  assert.ok(!shown.includes("hmc_") && !shown.includes("sk-ant") && !shown.includes(ticket.slice(30)));
  // The same for an agent's prompt, from the screen or its hook.
  assert.equal(promptWords(`Allow command\ncurl -H "Authorization: Bearer ghp_abcdef1234567890"`), "Allow command\ncurl -H \"Authorization: Bearer [key]\"");
});
