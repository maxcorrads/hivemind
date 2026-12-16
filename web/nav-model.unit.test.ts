import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentWork } from "../src/shared/tasks.ts";
import type { Agent, Channel, Message, Project } from "../src/shared/types.ts";
import { noticeFor } from "./desktop-notifications.ts";
import { agentStatusLine, attentionTotal, documentTitle, projectAttention, projectInitials, projectLanding, projectTasks, saveProjectView, saveTaskChannel,
  switcherItems } from "./nav-model.ts";

const project = (slug: string, name = slug): Project => ({ id: `p-${slug}`, slug, name, worktree: null, createdAt: 0 });
const channel = (id: string, name: string, slug: string, type: Channel["type"] = "public", memberIds: string[] = []): Channel =>
  ({ id, name, type, topic: null, createdBy: "human", createdAt: 0, memberIds, projectId: `p-${slug}`, project: slug });
const agent = (id: string, role: Agent["role"], slug: string | null, online = true): Agent =>
  ({ id, name: id, role, seniority: role === "worker" ? "mid" : null, focus: null, online, lastSeenAt: 0, createdAt: 0, projectId: slug && `p-${slug}`, project: slug });

const projects = [project("alpha", "Alpha Hive"), project("beta", "Beta")];
const channels = [
  channel("gen", "general", "alpha"), channel("old", "old-room", "alpha"),
  channel("dm-ada", "Ada", "alpha", "dm", ["human", "ada"]), channel("dm-agents", "Ada, Bo", "alpha", "dm", ["ada", "bo"]),
  channel("beta-gen", "general", "beta"), channel("release", "release", "beta"),
];
const snap = { projects, channels, archivedChannelIds: ["old"], agents: [agent("human", "human", null), agent("ada", "brain", "alpha"),
  agent("bo", "worker", "alpha"), agent("cy", "worker", "beta")],
  unread: { gen: 2, old: 9, "dm-ada": 3, "dm-agents": 5, release: 1 }, mentionCounts: { alpha: 1, beta: 0 } };

test("project attention counts mentions and Human DMs, ignores archived rooms and agent-only DMs", () => {
  assert.deepEqual(projectAttention(snap, "alpha"), { alerts: 4, unread: true });
  assert.deepEqual(projectAttention(snap, "beta"), { alerts: 0, unread: true });
  const quiet = { ...snap, unread: { old: 9, "dm-agents": 5 }, mentionCounts: {} };
  assert.deepEqual(projectAttention(quiet, "alpha"), { alerts: 0, unread: false });
  assert.equal(attentionTotal(snap), 4);
  assert.equal(documentTitle(0), "hivemind");
  assert.equal(documentTitle(4), "(4) hivemind");
  assert.equal(documentTitle(120), "(99+) hivemind");
});

test("project initials", () => {
  assert.equal(projectInitials("Alpha Hive"), "AH");
  assert.equal(projectInitials("acme"), "AC");
  assert.equal(projectInitials("my-app"), "MA");
});

test("agent status line names the current task and state", () => {
  const work = (extra: Partial<AgentWork>): AgentWork => ({ task: null, assigned: 0, delegated: 0, toReview: 0, ...extra });
  const task = (state: NonNullable<AgentWork["task"]>["state"], needed: string | null = null) =>
    ({ id: "t", channelId: "c", state, objective: "Draft the API", needed });
  const bo = agent("bo", "worker", "alpha");
  assert.equal(agentStatusLine(bo, work({ task: task("blocked", "API contract"), assigned: 1 })), "blocked: API contract");
  assert.equal(agentStatusLine(bo, work({ task: task("accepted"), assigned: 3 })), "working: Draft the API (+2 more)");
  assert.equal(agentStatusLine(bo, work({ task: task("sent"), assigned: 1 })), "assigned: Draft the API");
  assert.equal(agentStatusLine(agent("ada", "brain", "alpha"), work({ delegated: 3, toReview: 1 })), "reviewing 1 result");
  assert.equal(agentStatusLine(agent("ada", "brain", "alpha"), work({ delegated: 2 })), "coordinating 2 tasks");
  assert.equal(agentStatusLine(bo), "idle");
  assert.equal(agentStatusLine(agent("bo", "worker", "alpha", false)), "offline");
  assert.equal(agentStatusLine(agent("human", "human", null)), null);
});

test("switcher lists the current project's live conversations when empty and ranks matches", () => {
  const empty = switcherItems(snap, "", "alpha").map(item => item.label);
  assert.deepEqual(empty, ["# general", "Ada", "Beta"], "unread first, no archived rooms or agent-only DMs, other projects last");
  assert.deepEqual(switcherItems(snap, "gen", "beta").map(item => `${item.label} ${item.hint}`), ["# general Beta", "# general Alpha Hive"]);
  assert.deepEqual(switcherItems(snap, "#old", "alpha").map(item => item.hint), ["Alpha Hive · archived"]);
  assert.ok(switcherItems(snap, "bo", "alpha").some(item => item.kind === "agent" && item.agent.id === "bo"), "agents without a Human DM are listed");
  assert.ok(!switcherItems(snap, "ada", "alpha").some(item => item.kind === "agent"), "the Human DM stands for Ada");
  assert.deepEqual(switcherItems(snap, "beta", "alpha").map(item => item.kind), ["project"]);
  assert.deepEqual(switcherItems(snap, "(", "alpha"), [], "regex characters are literal");
});

test("desktop notices cover mentions and Human DMs only, and leave question sets to Needs you", () => {
  const message = (extra: Partial<Message>): Message => ({ id: "m", seq: 1, channelId: "gen", threadId: null, authorId: "ada",
    authorName: "Ada", authorRole: "brain", body: "hello", kind: "chat", control: null, mentions: [], createdAt: 0, ...extra });
  const notice = (type: string, payload: unknown) => noticeFor({ type, payload }, channels);
  assert.equal(notice("message", message({})), null, "plain channel chatter is not notified");
  assert.deepEqual(notice("message", message({ mentions: ["human"], threadId: "root" })),
    { title: "Ada in #general", body: "hello", tag: "m", target: { kind: "channel", id: "gen", thread: "root" } });
  assert.equal(notice("message", message({ channelId: "dm-ada" }))?.title, "Ada");
  assert.equal(notice("message", message({ channelId: "dm-agents" })), null);
  assert.equal(notice("message", message({ authorId: "human", mentions: ["human"] })), null);
  assert.equal(notice("message", message({ kind: "system", mentions: ["human"] })), null);
  assert.equal(notice("agent", {}), null);
  // A question set (ask_human) is addressed to Human, but it waits in Needs you, which Hivemind Server notifies of:
  // the page raises no second notice for it, in a DM or a channel.
  const option = (label: string) => ({ label, description: `About ${label}` });
  const question = (text: string, header: string) => ({ question: text, header, multiSelect: false, options: [option("Yes"), option("No")] });
  const asked = (extra: Partial<Message> = {}) => notice("message", message({ recipientIds: ["human"],
    body: "Questions for Human\n1. [Ship] Ship today? (choose one)", ...extra,
    questionSet: { askerId: "ada", status: "open", questions: [question("Ship today?", "Ship")] } }));
  assert.equal(asked(), null);
  assert.equal(asked({ channelId: "dm-ada" }), null);
  assert.equal(notice("message", message({ recipientIds: ["human"], body: "Answer when you can" }))?.title, "Ada in #general",
    "a plain message to Human is still a notice");
});

test("a project's Tasks entry opens the channel filter last shown there, per project", t => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } } });
  t.after(() => { Reflect.deleteProperty(globalThis, "localStorage"); });
  assert.deepEqual(projectTasks("alpha"), { kind: "tasks", project: "alpha" }, "All channels until a channel is picked");
  saveTaskChannel("alpha", "ops");
  saveTaskChannel("beta", "general");
  assert.deepEqual(projectTasks("alpha"), { kind: "tasks", project: "alpha", channel: "ops" });
  assert.deepEqual(projectTasks("beta"), { kind: "tasks", project: "beta", channel: "general" });
  saveTaskChannel("alpha", null);
  assert.deepEqual(projectTasks("alpha"), { kind: "tasks", project: "alpha" });
  assert.deepEqual(projectTasks("beta"), { kind: "tasks", project: "beta", channel: "general" });
  store.set("hivemind-task-channels", "{broken");
  assert.deepEqual(projectTasks("beta"), { kind: "tasks", project: "beta" });
  // A project's last view keeps its filter too, while the channel is still in that project.
  saveProjectView("alpha", { kind: "tasks", project: "alpha", channel: "ops" });
  assert.deepEqual(projectLanding("alpha", { channels: [channel("ops", "ops", "alpha")] }), { kind: "tasks", project: "alpha", channel: "ops" });
  assert.deepEqual(projectLanding("alpha", { channels: [channel("ops", "ops", "beta")] }), { kind: "tasks", project: "alpha" },
    "a channel of another project never sends the project's tile elsewhere");
  assert.deepEqual(projectLanding("alpha", { channels: [] }), { kind: "tasks", project: "alpha" });
});
