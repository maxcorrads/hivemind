import assert from "node:assert/strict";
import { test } from "node:test";
import type { CliConversation } from "../src/shared/cli-conversations.ts";
import { accountHomes, conversationSession, conversationSize, newestConversation } from "./agent-conversation.ts";
import type { TerminalSessionInfo } from "./native-bridge.ts";

// The agent panel's conversation size (docs/terminal-broker.md#conversation-size): its number, and which place's
// conversation is the agent's. The panel itself is in agent-panel.unit.test.tsx.

test("a conversation's size reads in bytes, KB, MB or GB of 1024", () => {
  assert.equal(conversationSize(0), "0 B");
  assert.equal(conversationSize(1023), "1023 B");
  assert.equal(conversationSize(1024), "1.0 KB");
  assert.equal(conversationSize(1536), "1.5 KB");
  assert.equal(conversationSize(1024 ** 2 - 1), "1024.0 KB");
  assert.equal(conversationSize(1024 ** 2), "1.0 MB");
  assert.equal(conversationSize(12_345_678), "11.8 MB");
  assert.equal(conversationSize(1024 ** 3), "1.0 GB");
  assert.equal(conversationSize(3.25 * 1024 ** 3), "3.3 GB");
});

const host = "20000000-0000-4000-8000-000000000001";
const agent = { id: "a1", name: "Atlas", worktree: "/Users/me/acme" };
const conversation = (at: number, where?: string): CliConversation =>
  ({ cli: "claude", software: "claude", id: `c1a2b3c4-0000-4000-8000-00000000000${at}`, cwd: null, at, size: at * 1000,
    ...(where ? { host: where } : {}) });

/** A hub whose places answer from `answers`: a conversation, nothing, or a failure. */
function hub(answers: Map<string | null, CliConversation | null | Error>) {
  const asked: Array<{ place: string | null; agents: unknown; homes?: unknown }> = [];
  return { asked, async findConversations(place: string | null, agents: Array<{ id: string }>, { homes = [] }: { homes?: readonly unknown[] } = {}) {
    asked.push({ place, agents, ...(homes.length ? { homes } : {}) });
    const answer = answers.get(place);
    if (answer instanceof Error) throw answer;
    return answer ? { [agents[0]!.id]: answer } : {};
  } };
}

test("the newest conversation among the places asked is the agent's, wherever it is", async () => {
  const everywhere = hub(new Map<string | null, CliConversation | null | Error>([[null, conversation(3)], [host, conversation(7, host)]]));
  assert.deepEqual(await newestConversation(everywhere, agent, [null, host]), conversation(7, host));
  assert.deepEqual(everywhere.asked, [{ place: null, agents: [agent] }, { place: host, agents: [agent] }], "each place once, for this agent only");
  const here = hub(new Map<string | null, CliConversation | null | Error>([[null, conversation(9)], [host, conversation(7, host)]]));
  assert.deepEqual(await newestConversation(here, agent, [null, host]), conversation(9));
  assert.equal(await newestConversation(hub(new Map([[null, null]])), agent, [null]), null, "no conversation is not a failure");
  assert.equal(await newestConversation(hub(new Map()), agent, []), null);
});

test("a place that cannot be asked is skipped, and when none answers the failure is the caller's", async () => {
  const offline = new Error("Build Mac is offline");
  const partly = hub(new Map<string | null, CliConversation | null | Error>([[null, conversation(3)], [host, offline]]));
  assert.deepEqual(await newestConversation(partly, agent, [null, host]), conversation(3));
  // This Mac has none and the host could not say: unknown, not a failure.
  assert.equal(await newestConversation(hub(new Map<string | null, CliConversation | null | Error>([[null, null], [host, offline]])),
    agent, [null, host]), null);
  await assert.rejects(newestConversation(hub(new Map<string | null, CliConversation | null | Error>([[host, offline]])), agent, [host]), offline);
  await assert.rejects(newestConversation(hub(new Map<string | null, CliConversation | null | Error>([[null, new Error("no scan")], [host, offline]])),
    agent, [null, host]), /no scan/);
});

test("the account homes of every place's scan go along", async () => {
  const homes = [{ driver: "claude", path: "~/accounts/claude" }] as const;
  const both = hub(new Map<string | null, CliConversation | null | Error>([[null, null], [host, null]]));
  await newestConversation(both, agent, [null, host], homes);
  assert.deepEqual(both.asked.map(item => item.homes), [homes, homes]);
});

test("the catalog's account homes are each account's tree and shadow as stored, the defaults left out", () => {
  assert.deepEqual(accountHomes([
    { driver: "claude", homePath: "", shadowPath: "" },
    { driver: "claude", homePath: "~/accounts/claude", shadowPath: "~/accounts/claude-work" },
    { driver: "claude", homePath: "~/accounts/claude", shadowPath: "" },
    { driver: "codex", homePath: "", shadowPath: "/Volumes/Work/codex-shadow" },
    { driver: "codex", homePath: "~/accounts/claude", shadowPath: "" },
  ]), [{ driver: "claude", path: "~/accounts/claude" }, { driver: "claude", path: "~/accounts/claude-work" },
    { driver: "codex", path: "/Volumes/Work/codex-shadow" }, { driver: "codex", path: "~/accounts/claude" }]);
  const many = Array.from({ length: 20 }, (_, i) => ({ driver: "codex" as const, homePath: `/a/${i}`, shadowPath: `/b/${i}` }));
  assert.equal(accountHomes(many).length, 32, "no more than a scan takes");
});

// Which session's conversation is the agent's: its own report only when the session is its own.
const atlas = { id: "a1", name: "Atlas", project: "acme", terminalSession: "hm-acme-atlas" };
const session = (patch: Partial<TerminalSessionInfo>): TerminalSessionInfo =>
  ({ name: "hm-acme-atlas", project: "acme", agent: "Atlas", alive: true, attached: 0, createdAt: 1000, ...patch });

test("the session the agent reported is its own only when launched for its project, for it or for a new agent", () => {
  const own = session({});
  assert.deepEqual(conversationSession(atlas, [atlas], [own]), { session: own, listed: true });
  // A fresh launch records no agent name: the agent's report is all there is.
  const fresh = session({ agent: null, host });
  assert.deepEqual(conversationSession(atlas, [atlas], [fresh]), { session: fresh, listed: true });
  // Another agent's session, in another project, on a host: not Atlas's, whatever it says; its own recorded session is.
  const spoof = { ...atlas, terminalSession: "hm-other-bea" };
  const bea = session({ name: "hm-other-bea", project: "other", agent: "Bea", host });
  assert.deepEqual(conversationSession(spoof, [spoof], [bea, own]), { session: own, listed: true });
  assert.equal(conversationSession(spoof, [spoof], [bea]), null);
  assert.equal(conversationSession(spoof, [spoof], [session({ name: "hm-other-bea", project: "acme", agent: "Bea" })]), null,
    "the same project, another agent's name");
  assert.equal(conversationSession(spoof, [spoof], [session({ name: "hm-other-bea", project: "other", agent: null })]), null,
    "another project, no name");
  // A session another agent of the project holds is not this one's.
  const holder = { id: "b1", name: "Bea", project: "acme", terminalSession: "hm-acme-atlas" };
  assert.equal(conversationSession(atlas, [atlas, holder], [session({ agent: null })]), null);
  assert.equal(conversationSession({ ...atlas, project: null }, [], [own]), null, "an agent with no project has none");
});

test("with no report of its own, the one live session recorded for the agent's name; an ended report yields to a live one", () => {
  const unnamed = { ...atlas, terminalSession: undefined };
  const live = session({ name: "hm-acme-atlas-2" });
  assert.deepEqual(conversationSession(unnamed, [unnamed], [live]), { session: live, listed: true });
  assert.equal(conversationSession(unnamed, [unnamed], [live, session({ name: "hm-acme-atlas-3" })]), null, "two: none can be told");
  assert.equal(conversationSession(unnamed, [unnamed], [session({ alive: false })]), null, "an ended one is no recorded session");
  // The reported session ended and the agent runs anew in another one it has not reported yet.
  const ended = session({ alive: false });
  assert.deepEqual(conversationSession(atlas, [atlas], [ended, live]), { session: live, listed: true });
  assert.deepEqual(conversationSession(atlas, [atlas], [ended]), { session: ended, listed: true });
});

test("a reported session no longer listed counts where it was last seen, if it was the agent's", () => {
  const offline = session({ host, createdAt: 5000 });
  const seen = (name: string) => name === offline.name ? offline : undefined;
  assert.deepEqual(conversationSession(atlas, [atlas], [], seen), { session: offline, listed: false });
  assert.equal(conversationSession(atlas, [atlas], [], () => undefined), null, "never seen: none");
  assert.equal(conversationSession(atlas, [atlas], [], () => session({ project: "other" })), null);
  // A live recorded session of the agent comes first.
  const here = session({ name: "hm-acme-atlas-2" });
  assert.deepEqual(conversationSession(atlas, [atlas], [here], seen), { session: here, listed: true });
});
