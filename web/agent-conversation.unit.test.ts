import assert from "node:assert/strict";
import { test } from "node:test";
import type { CliConversation } from "../src/shared/cli-conversations.ts";
import { conversationSize, newestConversation } from "./agent-conversation.ts";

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
  const asked: Array<{ place: string | null; agents: unknown }> = [];
  return { asked, async findConversations(place: string | null, agents: Array<{ id: string }>) {
    asked.push({ place, agents });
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
