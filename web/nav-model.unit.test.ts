import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentWork } from "../src/shared/tasks.ts";
import type { Agent, Channel, Message, Project } from "../src/shared/types.ts";
import { noticeFor } from "./desktop-notifications.ts";
import { agentStatusLine, attentionTotal, dmPeerStatus, documentTitle, projectAttention, projectInitials, projectLanding, switcherItems,
  unreadWaiting } from "./nav-model.ts";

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
  // As the server counts them: For you (mentionCounts) holds the 3 unread messages of Human's DM with Ada and 1 mention.
  unread: { gen: 2, old: 9, "dm-ada": 3, "dm-agents": 5, release: 1 }, mentionCounts: { alpha: 4, beta: 0 } };

test("project attention counts mentions and Human DMs once, ignores archived rooms and agent-only DMs", () => {
  assert.deepEqual(projectAttention(snap, "alpha"), { alerts: 4, unread: true });
  assert.deepEqual(projectAttention(snap, "beta"), { alerts: 0, unread: true });
  const quiet = { ...snap, unread: { old: 9, "dm-agents": 5 }, mentionCounts: {} };
  assert.deepEqual(projectAttention(quiet, "alpha"), { alerts: 0, unread: false });
  assert.equal(attentionTotal(snap), 4);
  assert.equal(documentTitle(0), "hivemind");
  assert.equal(documentTitle(4), "(4) hivemind");
  assert.equal(documentTitle(120), "(99+) hivemind");
  // What waits in Needs you counts too, and is named.
  assert.equal(documentTitle(2, 3), "(5) hivemind · 3 need you");
  assert.equal(documentTitle(0, 1), "(1) hivemind · 1 needs you");
  assert.equal(documentTitle(0, 0), "hivemind");
  // An unread question set that waits in Needs you is counted there: the alerts leave it out.
  assert.equal(unreadWaiting({ ...snap, questionUnread: { alpha: 1 } }), 1);
  assert.equal(unreadWaiting({ ...snap, questionUnread: { alpha: 1 } }, "beta"), 0);
  assert.equal(unreadWaiting(snap), 0, "an older server sends none");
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

test("picking a project lands on Needs you while something of it waits there, else on For you", () => {
  // No storage in this runner: no remembered view, so a project without anything waiting opens For you.
  const needsYou = { count: 3, revision: "r.1", projects: { "p-beta": 2 } };
  assert.deepEqual(projectLanding("beta", { channels, projects, needsYou }), { kind: "needs-you", project: null });
  assert.deepEqual(projectLanding("alpha", { channels, projects, needsYou }), { kind: "inbox", project: "alpha" },
    "what waits elsewhere (another project, a host) does not hold this one back");
  assert.deepEqual(projectLanding("beta", { channels, projects, needsYou: { count: 0, revision: "r.2", projects: {} } }),
    { kind: "inbox", project: "beta" });
  assert.deepEqual(projectLanding("beta", { channels }), { kind: "inbox", project: "beta" }, "before the summary is known");
});

test("a DM's header says what its peer does and when it was last active, or when it was last seen", () => {
  const now = 1_800_000_000_000;
  const work: AgentWork = { assigned: 1, delegated: 0, toReview: 0,
    task: { id: "t1", channelId: "c1", state: "accepted", objective: "Ship the settings page", needed: null } };
  const forge = { ...agent("forge", "worker", "alpha"), activity: { state: "working" as const, since: now - 600_000, lastActiveAt: now - 4 * 60_000 } };
  assert.equal(dmPeerStatus(forge, work, now), "working: Ship the settings page · active 4m ago");
  assert.equal(dmPeerStatus({ ...forge, activity: { state: "ready", since: now } }, undefined, now), "ready",
    "no action seen since the server started: no time to tell");
  const away = { ...agent("quill", "worker", "alpha", false), lastSeenAt: now - 3 * 3_600_000 };
  assert.equal(dmPeerStatus(away, undefined, now), "offline · last seen 3h ago");
  assert.equal(dmPeerStatus({ ...away, removedAt: now }, undefined, now), "removed");
});
