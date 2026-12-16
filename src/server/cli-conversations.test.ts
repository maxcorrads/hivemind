import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { childEnv } from "../test-support/child-process.ts";
import { buildLaunchPrompt, type LaunchInput } from "../shared/launch-prompt.ts";
import { standingOrders } from "../shared/standing-orders.ts";
import type { Agent } from "../shared/types.ts";
import { JOIN_SESSION, joinNext } from "../mcp/tool-text.ts";
import { conversationsAnswer, lastConversations, MAX_LOOKBACK_MS, scanSince } from "./cli-conversations.ts";
import { Hive } from "./hive.ts";
import { createApp } from "./app.ts";

const NOW = Date.UTC(2026, 9, 14, 0, 0);
const HOUR = 3_600_000;

function write(file: string, text: string, at: number) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, at / 1000, at / 1000);
}

// Transcripts as the CLIs write them, around what Hivemind really sends: the launch prompt of the Launch sheet
// (buildLaunchPrompt) and join's answer (src/mcp/index.ts), so a change to either shows here.
const prompt = (patch: Partial<LaunchInput>) => buildLaunchPrompt({ software: "claude", workspacePath: "/Users/me/acme", cdWorktree: true,
  projectSlug: "acme", passProject: false, role: "brain", adoptUntrusted: false, ...patch });
/** Resume same employees' prompt for `name`. */
const resumed = (name: string) => prompt({ resume: true, resumeName: name });
/** A reserved worker's prompt for `name`. */
const reserved = (name: string) => prompt({ role: "worker", claim: `hmc_${"a".repeat(48)}`, claimName: name });
/** join's answer to a new agent, as the MCP tool returns it: one text item of JSON. */
function joinAnswer(name: string): string {
  const agent: Agent = { id: "x", name, role: "brain", seniority: null, focus: null, online: true, lastSeenAt: 0, createdAt: 0,
    projectId: "p1", project: "acme" };
  return JSON.stringify({ name, describe: "brain", created: true, session: JOIN_SESSION, standingOrders: standingOrders(agent),
    ordersRef: "orders-1", next: joinNext(true, false) });
}
/** Claude Code's JSONL: the first user turn, then the tool result of its join call. */
function claudeTranscript(id: string, cwd: string, first: string, answer?: string): string {
  const lines = [{ type: "user", cwd, sessionId: id, message: { role: "user", content: first } }];
  if (answer) lines.push({ type: "user", cwd, sessionId: id, message: { role: "user", content: [{ type: "tool_result",
    tool_use_id: "toolu_1", content: [{ type: "text", text: answer }] }] } as never });
  return lines.map(line => JSON.stringify(line)).join("\n") + "\n";
}
/** A Codex rollout: session_meta, the first user turn, then the output of its join call (the MCP result, nested once more). */
function codexRollout(id: string, cwd: string, first: string, answer?: string): string {
  const lines: object[] = [{ type: "session_meta", payload: { id, cwd, originator: "codex_cli_rs", source: "cli" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: first }] } }];
  if (answer) lines.push({ type: "response_item", payload: { type: "function_call_output", call_id: "call_1",
    output: JSON.stringify({ content: [{ type: "text", text: answer }] }) } });
  return lines.map(line => JSON.stringify(line)).join("\n") + "\n";
}
const rolloutPath = (home: string, codexHome: string, id: string) =>
  path.join(home, codexHome, `sessions/2026/10/13/rollout-2026-10-13T22-00-00-${id}.jsonl`);

test("each agent gets its newest conversation in its own CLI home, by the first name its transcript gives", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "hm-cli-conversations-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = "/Users/me/acme";
  // Claude in a second home: the launch prompt names Atlas; a later line names another agent.
  write(path.join(home, ".claude2/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000001.jsonl"),
    claudeTranscript("c1a2b3c4-0000-4000-8000-000000000001", repo, resumed("Atlas")) +
    JSON.stringify({ type: "user", message: `ask Bea: ${reserved("Bea")}` }) + "\n", NOW - 2 * HOUR);
  // An older Claude conversation of Atlas loses to the newer one.
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000002.jsonl"),
    claudeTranscript("c1a2b3c4-0000-4000-8000-000000000002", repo, resumed("Atlas")), NOW - 5 * HOUR);
  // Atlas in another project's folder is a different agent.
  write(path.join(home, ".claude/projects/-Users-me-other/c1a2b3c4-0000-4000-8000-000000000003.jsonl"),
    claudeTranscript("c1a2b3c4-0000-4000-8000-000000000003", "/Users/me/other", resumed("Atlas")), NOW - HOUR);
  // Codex: a reserved worker; the second account home shares the sessions folder, so it counts once.
  write(rolloutPath(home, ".codex", "01a13757-5872-7e90-8bde-22d6bdb43926"),
    codexRollout("01a13757-5872-7e90-8bde-22d6bdb43926", repo, reserved("Bea")), NOW - 3 * HOUR);
  mkdirSync(path.join(home, ".codex2"));
  symlinkSync(path.join(home, ".codex/sessions"), path.join(home, ".codex2/sessions"));
  // A newer guardian review thread of Bea repeats her prompt, but is a subagent: it never counts.
  write(path.join(home, ".codex/sessions/2026/10/13/rollout-2026-10-13T23-00-00-01a16003-cd9d-7fa0-9b9e-652b67e9aa1b.jsonl"),
    `{"type":"session_meta","payload":{"id":"01a16003-cd9d-7fa0-9b9e-652b67e9aa1b","cwd":"${repo}",` +
    `"parent_thread_id":"01a13757-5872-7e90-8bde-22d6bdb43926","source":{"subagent":{"other":"guardian"}}}}\n` +
    JSON.stringify({ type: "message", content: reserved("Bea") }) + "\n", NOW - HOUR);
  // An agent started by hand gets its name from whoami's or wait's answer.
  write(path.join(home, ".codex-tw/sessions/2026/10/13/rollout-x-01a134f5-af77-7400-8dbf-bff4550d64dd.jsonl"),
    `{"type":"session_meta","payload":{"id":"01a134f5-af77-7400-8dbf-bff4550d64dd","cwd":"${repo}"}}\n` +
    String.raw`{"output":"{\"you\":{\"name\":\"Quorum\",\"role\":\"brain\"}}"}` + "\n", NOW - 4 * HOUR);
  // Cursor keeps the chat in SQLite: the name sits somewhere in the store.
  write(path.join(home, ".cursor/chats/ws1/b14326cc-7c9d-455d-8960-ada07cb85589/store.db"),
    "SQLite format 3\0" + "x".repeat(5000) + reserved("Cy"), NOW - 6 * HOUR);
  // Too old to count.
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000004.jsonl"),
    claudeTranscript("c1a2b3c4-0000-4000-8000-000000000004", repo, resumed("Dee")), NOW - 30 * 24 * HOUR);

  const agents = ["Atlas", "Bea", "Quorum", "Cy", "Dee"].map(name => ({ id: name.toLowerCase(), name, worktree: repo }));
  const found = await lastConversations(home, agents, NOW);
  assert.deepEqual(Object.fromEntries(Object.entries(found).map(([id, c]) => [id, [c.cli, c.software, c.id]])), {
    atlas: ["claude", "claude2", "c1a2b3c4-0000-4000-8000-000000000001"],
    bea: ["codex", "codex", "01a13757-5872-7e90-8bde-22d6bdb43926"],
    quorum: ["codex", "codex-tw", "01a134f5-af77-7400-8dbf-bff4550d64dd"],
    cy: ["cursor", "agent", "b14326cc-7c9d-455d-8960-ada07cb85589"],
  });
  assert.equal(found.atlas!.cwd, repo);
  assert.equal(found.atlas!.at, NOW - 2 * HOUR);
  // Restart recovery looks back as far as the lost session ran (docs/terminal-broker.md#restart-recovery): Dee's month-old
  // conversation is found then, and never further back than 90 days.
  const recovering = await lastConversations(home, agents, NOW, [], NOW - 40 * 24 * HOUR);
  assert.equal(recovering.dee?.id, "c1a2b3c4-0000-4000-8000-000000000004");
  assert.equal(scanSince(NOW), NOW - 7 * 24 * HOUR);
  assert.equal(scanSince(NOW, NOW - HOUR), NOW - 7 * 24 * HOUR, "never less than the week");
  assert.equal(scanSince(NOW, 0), NOW - MAX_LOOKBACK_MS);
});

test("each conversation names its folder and the accounts whose config folder holds it, shadows included", async t => {
  // docs/accounts.md#resuming-a-conversation: a Claude shadow links `projects` to its shared tree, a Codex shadow links
  // `sessions` to its home, so a conversation is in every account on that tree; an account folder named nothing like
  // ~/.claude* is scanned too, and reached only with its account.
  const home = mkdtempSync(path.join(os.tmpdir(), "hm-cli-conversations-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = "/Users/me/acme";
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-00000000000a.jsonl"),
    `{"type":"user","cwd":"${repo}","message":"Call the hivemind MCP tool join with role=worker, resume=Atlas"}\n`, NOW - HOUR);
  mkdirSync(path.join(home, ".claude-personal"));
  symlinkSync(path.join(home, ".claude/projects"), path.join(home, ".claude-personal/projects"));
  write(path.join(home, "work/claude-config/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-00000000000b.jsonl"),
    `{"type":"user","cwd":"${repo}","message":"Call the hivemind MCP tool join with role=worker, resume=Bea"}\n`, NOW - HOUR);
  write(path.join(home, ".claude2/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-00000000000c.jsonl"),
    `{"type":"user","cwd":"${repo}","message":"Call the hivemind MCP tool join with role=worker, resume=Cy"}\n`, NOW - HOUR);
  write(path.join(home, ".codex/sessions/2026/10/13/rollout-x-01a13757-5872-7e90-8bde-22d6bdb4392d.jsonl"),
    `{"type":"session_meta","payload":{"id":"01a13757-5872-7e90-8bde-22d6bdb4392d","cwd":"${repo}"}}\nCall the hivemind MCP tool join with role=worker, resume=Dee\n`, NOW - HOUR);
  mkdirSync(path.join(home, ".codex_personal"));
  symlinkSync(path.join(home, ".codex/sessions"), path.join(home, ".codex_personal/sessions"));
  const accounts = [
    { id: "claude-main", driver: "claude" as const, homePath: "", shadowPath: "" },
    { id: "claude-personal", driver: "claude" as const, homePath: "", shadowPath: "~/.claude-personal" },
    { id: "claude-work", driver: "claude" as const, homePath: path.join(home, "work/claude-config"), shadowPath: "" },
    { id: "codex-personal", driver: "codex" as const, homePath: "", shadowPath: "~/.codex_personal" },
  ];
  const agents = ["Atlas", "Bea", "Cy", "Dee"].map(name => ({ id: name.toLowerCase(), name, worktree: repo }));
  const found = await lastConversations(home, agents, NOW, accounts);
  assert.deepEqual(Object.fromEntries(Object.entries(found).map(([id, c]) => [id, [c.software, c.folder, c.accounts]])), {
    atlas: ["claude", "~/.claude", ["claude-main", "claude-personal"]],
    bea: ["claude", "~/work/claude-config", ["claude-work"]],
    cy: ["claude2", "~/.claude2", []],
    dee: ["codex", "~/.codex", ["codex-personal"]],
  });
  // Without the catalog every conversation is found as before, in no account.
  const plain = await lastConversations(home, agents, NOW);
  assert.deepEqual(Object.keys(plain).sort(), ["atlas", "cy", "dee"]);
  assert.deepEqual(plain.atlas!.accounts, []);
});

test("the server's Find last conversations looks back further only when `since` asks", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "hm-cli-conversations-"));
  const dir = mkdtempSync(path.join(os.tmpdir(), "hm-cli-conversations-hive-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const previous = process.env.HIVEMIND_CLI_HOME;
  process.env.HIVEMIND_CLI_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HIVEMIND_CLI_HOME; else process.env.HIVEMIND_CLI_HOME = previous;
    hive.db.close(); rmSync(dir, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  });
  const { agent } = hive.identity.join({ role: "worker", seniority: "mid" });
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-00000000000e.jsonl"),
    `{"type":"user","cwd":"/Users/me/acme","message":"Call the hivemind MCP tool join with role=worker, resume=${agent.name}"}\n`, Date.now() - 20 * 24 * HOUR);
  const app = createApp(hive);
  const ask = async (query: string) => (await (await app.request(`/api/ui/agents/conversations${query}`)).json()) as
    { conversations: Record<string, { id: string }> };
  assert.deepEqual((await ask("")).conversations, {}, "the last week only");
  assert.deepEqual((await ask("?since=nonsense")).conversations, {});
  assert.equal((await ask(`?since=${Date.now() - 30 * 24 * HOUR}`)).conversations[agent.id]?.id, "c1a2b3c4-0000-4000-8000-00000000000e");
});

test("a Claude or Codex conversation carries its transcript's size in bytes, a Cursor chat none", async t => {
  // What the agent panel shows next to the conversation (docs/terminal-broker.md#conversation-size).
  const home = mkdtempSync(path.join(os.tmpdir(), "hm-cli-conversations-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const claude = claudeTranscript("c1a2b3c4-0000-4000-8000-000000000001", "/Users/me/acme", resumed("Atlas")) + "x".repeat(3000) + "\n";
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000001.jsonl"), claude, NOW - HOUR);
  // The older, larger transcript of the same agent is not the one measured.
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000002.jsonl"), claude + "y".repeat(9000), NOW - 2 * HOUR);
  const codex = codexRollout("01a13757-5872-7e90-8bde-22d6bdb43926", "/Users/me/acme", `${reserved("Bea")} héllo`);
  write(path.join(home, ".codex/sessions/2026/10/13/rollout-2026-10-13T22-00-00-01a13757-5872-7e90-8bde-22d6bdb43926.jsonl"), codex, NOW - HOUR);
  write(path.join(home, ".cursor/chats/ws1/b14326cc-7c9d-455d-8960-ada07cb85589/store.db"),
    "SQLite format 3\0" + reserved("Cy"), NOW - HOUR);
  const agents = ["Atlas", "Bea", "Cy"].map(name => ({ id: name.toLowerCase(), name, worktree: "/Users/me/acme" }));
  const found = await lastConversations(home, agents, NOW);
  assert.equal(found.atlas!.size, Buffer.byteLength(claude));
  assert.equal(found.bea!.size, Buffer.byteLength(codex), "bytes, not characters");
  assert.equal(found.cy!.id, "b14326cc-7c9d-455d-8960-ada07cb85589");
  assert.equal("size" in found.cy!, false);
});

test("a new agent's conversation is named by join's first answer, in Claude and Codex, before any mail", async t => {
  // A fresh launch's prompt names no one: the name Hivemind assigns comes back in join's answer.
  const home = mkdtempSync(path.join(os.tmpdir(), "hm-cli-conversations-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = "/Users/me/acme";
  const fresh = prompt({ role: "worker", seniority: "mid", focus: "api" });
  assert.doesNotMatch(fresh, /Nova|Orin/);
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000011.jsonl"),
    claudeTranscript("c1a2b3c4-0000-4000-8000-000000000011", repo, fresh, joinAnswer("Nova")), NOW - HOUR);
  write(rolloutPath(home, ".codex", "01a13757-5872-7e90-8bde-22d6bdb43911"),
    codexRollout("01a13757-5872-7e90-8bde-22d6bdb43911", repo, fresh, joinAnswer("Orin")), NOW - HOUR);
  // Launched but not joined yet: no name, no conversation.
  write(rolloutPath(home, ".codex", "01a13757-5872-7e90-8bde-22d6bdb43912"),
    codexRollout("01a13757-5872-7e90-8bde-22d6bdb43912", repo, fresh), NOW - HOUR / 2);
  const agents = ["Nova", "Orin"].map(name => ({ id: name.toLowerCase(), name, worktree: repo }));
  const found = await lastConversations(home, agents, NOW);
  assert.equal(found.nova?.id, "c1a2b3c4-0000-4000-8000-000000000011");
  assert.equal(found.orin?.id, "01a13757-5872-7e90-8bde-22d6bdb43911");
});

test("a conversation that only mentions an agent is not that agent's, however new", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "hm-cli-conversations-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = "/Users/me/acme";
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000021.jsonl"),
    claudeTranscript("c1a2b3c4-0000-4000-8000-000000000021", repo, resumed("Atlas")), NOW - 2 * HOUR);
  // Newer conversations in the same folder that talk about Atlas, or quote Hivemind's own words without being its launch.
  write(rolloutPath(home, ".codex", "01a13757-5872-7e90-8bde-22d6bdb43921"),
    codexRollout("01a13757-5872-7e90-8bde-22d6bdb43921", repo, "Update the docs about resume=Atlas and join with resume=Atlas."), NOW - HOUR);
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000022.jsonl"),
    claudeTranscript("c1a2b3c4-0000-4000-8000-000000000022", repo,
      'Why does the log say "name":"Atlas" and You are the Hivemind worker Atlas?'), NOW - HOUR);
  const found = await lastConversations(home, [{ id: "a1", name: "Atlas", worktree: repo }], NOW);
  assert.equal(found.a1?.id, "c1a2b3c4-0000-4000-8000-000000000021");
});

test("account homes elsewhere are read too, each transcript once, under the first home that has it", async t => {
  // docs/accounts.md: an account's home may be any absolute or ~/ path; a shadow shares its tree's transcripts.
  const home = mkdtempSync(path.join(os.tmpdir(), "hm-cli-conversations-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = "/Users/me/acme";
  const elsewhere = path.join(home, "elsewhere");
  // An older conversation in the default home is not the newest one.
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000031.jsonl"),
    claudeTranscript("c1a2b3c4-0000-4000-8000-000000000031", repo, resumed("Atlas")), NOW - 3 * HOUR);
  write(path.join(home, "accounts/claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000032.jsonl"),
    claudeTranscript("c1a2b3c4-0000-4000-8000-000000000032", repo, resumed("Atlas")), NOW - HOUR);
  write(rolloutPath(elsewhere, "codex", "01a13757-5872-7e90-8bde-22d6bdb43931"),
    codexRollout("01a13757-5872-7e90-8bde-22d6bdb43931", repo, reserved("Bea")), NOW - HOUR);
  // A shadow of the Claude account, its transcripts linked to the account's tree.
  mkdirSync(path.join(home, "accounts/claude-work"), { recursive: true });
  symlinkSync(path.join(home, "accounts/claude/projects"), path.join(home, "accounts/claude-work/projects"));
  const agents = [{ id: "a1", name: "Atlas", worktree: repo }, { id: "b1", name: "Bea", worktree: repo }];
  assert.deepEqual(Object.keys(await lastConversations(home, agents, NOW)).length, 1, "without the account homes only the default's");
  const accounts = [{ driver: "claude", path: "~/accounts/claude-work" }, { driver: "claude", path: "~/accounts/claude" },
    { driver: "codex", path: path.join(elsewhere, "codex") }, { driver: "codex", path: "~/missing" }] as const;
  const found = await lastConversations(home, agents, NOW, [], undefined, accounts);
  assert.deepEqual([found.a1?.id, found.a1?.software], ["c1a2b3c4-0000-4000-8000-000000000032", "claude"]);
  assert.deepEqual([found.b1?.id, found.b1?.software], ["01a13757-5872-7e90-8bde-22d6bdb43931", "codex"]);
  // The same through `hivemind conversations`, as the broker passes the catalog's homes.
  const answer = await conversationsAnswer(JSON.stringify({ agents, homes: accounts }), home, NOW);
  assert.equal(answer.conversations.a1?.id, "c1a2b3c4-0000-4000-8000-000000000032");
  assert.equal(answer.conversations.b1?.id, "01a13757-5872-7e90-8bde-22d6bdb43931");
});

test("hivemind conversations answers the same scan for the agents on stdin, and refuses anything else", async t => {
  // What Hivemind Server.app runs on a remote host (docs/remote-hosts.md#conversations), with that host's home.
  const home = mkdtempSync(path.join(os.tmpdir(), "hm-cli-conversations-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const transcript = claudeTranscript("c1a2b3c4-0000-4000-8000-000000000001", "/Users/me/acme", resumed("Atlas"));
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000001.jsonl"), transcript, NOW - HOUR);
  const input = JSON.stringify({ agents: [{ id: "a1", name: "Atlas", worktree: "/Users/me/acme" }, { id: "b1", name: "Bea", worktree: null }] });
  const answer = await conversationsAnswer(input, home, NOW);
  assert.deepEqual(answer, { conversations: { a1: { cli: "claude", software: "claude", id: "c1a2b3c4-0000-4000-8000-000000000001",
    cwd: "/Users/me/acme", at: NOW - HOUR, size: Buffer.byteLength(transcript), folder: "~/.claude", accounts: [] } } });
  // With the catalog's accounts, the one whose folder holds it is named; paths expand with this home.
  const withAccounts = await conversationsAnswer(JSON.stringify({ agents: [{ id: "a1", name: "Atlas", worktree: null }],
    accounts: [{ id: "acc-1", driver: "claude", homePath: "", shadowPath: "" }] }), home, NOW);
  assert.deepEqual(withAccounts.conversations.a1!.accounts, ["acc-1"]);
  // `since` looks further back than the week.
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000009.jsonl"),
    `{"type":"user","cwd":"/Users/me/acme","message":"Call the hivemind MCP tool join with role=worker, resume=Bea"}\n`, NOW - 20 * 24 * HOUR);
  const beaInput = { agents: [{ id: "b1", name: "Bea", worktree: null }] };
  assert.deepEqual((await conversationsAnswer(JSON.stringify(beaInput), home, NOW)).conversations, {});
  assert.equal((await conversationsAnswer(JSON.stringify({ ...beaInput, since: NOW - 30 * 24 * HOUR }), home, NOW)).conversations.b1?.id,
    "c1a2b3c4-0000-4000-8000-000000000009");
  // The answer never names a host: the app adds the host it ran on.
  assert.equal("host" in answer.conversations.a1!, false);
  for (const bad of ["", "not json", "[]", JSON.stringify({ agents: [{ id: "a1", name: "Atlas" }] }),
    JSON.stringify({ agents: [], extra: 1 }), JSON.stringify({ agents: [{ id: "", name: "Atlas", worktree: null }] }),
    JSON.stringify({ agents: [], homes: [{ driver: "cursor", path: "/Users/me/x" }] }),
    JSON.stringify({ agents: [], homes: [{ driver: "claude", path: "accounts/claude" }] }),
    JSON.stringify({ agents: [], homes: [{ driver: "claude", path: "/Users/me/../x" }] }),
    JSON.stringify({ agents: [], homes: [{ driver: "claude", path: "" }] }),
    JSON.stringify({ agents: [], homes: Array.from({ length: 33 }, (_, i) => ({ driver: "codex", path: `/a/${i}` })) }),
    JSON.stringify({ agents: [], accounts: [{ id: "x", driver: "claude", homePath: "relative", shadowPath: "" }] }),
    JSON.stringify({ agents: [], accounts: [{ id: "x", driver: "cursor", homePath: "", shadowPath: "" }] }),
    JSON.stringify({ agents: [], since: -1 }), JSON.stringify({ agents: [], since: "yesterday" })]) {
    await assert.rejects(conversationsAnswer(bad, home, NOW), /conversations: stdin/);
  }
});

test("the hivemind conversations command prints that answer as one JSON line", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "hm-cli-conversations-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  write(path.join(home, ".claude/projects/-Users-me-acme/c1a2b3c4-0000-4000-8000-000000000001.jsonl"),
    claudeTranscript("c1a2b3c4-0000-4000-8000-000000000001", "/Users/me/acme", resumed("Atlas")), Date.now() - HOUR);
  const run = (input: string) => spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), path.resolve("src/cli.ts"), "conversations"],
    { input, encoding: "utf8", env: childEnv({ PATH: process.env.PATH ?? "", HIVEMIND_CLI_HOME: home, HIVEMIND_HOME: path.join(home, "hive") }) });
  const ran = run(JSON.stringify({ agents: [{ id: "a1", name: "Atlas", worktree: null }] }));
  assert.equal(ran.status, 0, ran.stderr);
  const lines = ran.stdout.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal((JSON.parse(lines[0]!) as { conversations: Record<string, { id: string }> }).conversations.a1!.id,
    "c1a2b3c4-0000-4000-8000-000000000001");
  assert.notEqual(run("{").status, 0);
});
