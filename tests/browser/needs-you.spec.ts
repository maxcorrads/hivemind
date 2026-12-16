import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type WebSocketRoute } from "./fixtures.ts";

import type { NeedsYouView } from "../../src/shared/needs-you.ts";
import type { Agent, Channel, Message, Project } from "../../src/shared/types.ts";
import type { ChannelPayload, Snapshot } from "../../web/api.ts";

// Needs you (#423): what waits for Human, per project, in a real browser: the sidebar's live count, each item's
// action, and the accessibility of the view. Finished jobs (#464) are listed apart and not counted.
const agent = (id: string, name: string, role: Agent["role"], extra: Partial<Agent> = {}): Agent => ({ id, name, role,
  seniority: role === "worker" ? "mid" : null, focus: null, online: true, lastSeenAt: 1, createdAt: 1, projectId: "project-alpha",
  project: "alpha", ...extra });
const human = agent("human", "Human", "human", { projectId: null, project: null });
const atlas = agent("atlas", "Atlas", "brain"), forge = agent("forge", "Forge", "worker");
const idle = agent("idle", "Quill", "worker", { online: false, terminalSession: "hm-alpha-quill" });
const hive: Project = { id: "project-alpha", slug: "alpha", name: "Alpha", worktree: null, createdAt: 1 };
const room: Channel = { id: "room", name: "release", type: "private", topic: null, createdBy: "human", createdAt: 1,
  memberIds: ["human", "atlas", "forge"], projectId: hive.id, project: hive.slug };
const now = Date.now();
const question: Message = { id: "q1", seq: 2, channelId: room.id, threadId: null, authorId: atlas.id, authorName: atlas.name,
  authorRole: atlas.role, body: "Questions for Human", kind: "chat", control: null, eventType: "question", mentions: [],
  recipientIds: ["human"], createdAt: now - 60_000, questionSet: { askerId: atlas.id, status: "open", questions: [
    { question: "Ship the release today?", header: "Release", multiSelect: false, options: [
      { label: "Ship", description: "Tag and publish now" }, { label: "Hold", description: "Wait for the fix" }] }] } };

const finished: NeedsYouView["finished"][number] = { kind: "done", id: "done:j1:7", since: now - 120_000,
  project: { id: hive.id, slug: hive.slug, name: hive.name },
  job: { id: "j1", title: "Release 2.0", state: "done", revision: 8, finishedRevision: 7 }, brain: { id: atlas.id, name: atlas.name },
  accepted: [{ id: "t2", channelId: room.id, objective: "Write the changelog", summary: "Changelog merged" }], cancelled: 1, total: 2,
  thread: { channelId: room.id, threadId: "q1" } };
/** The summary names the finished job's thread: once the app shows it, the finish is marked seen. */
const finishedThreads = [{ jobId: "j1", finishedRevision: 7, channelId: room.id, threadId: "q1" }];

const view = (revision: string, withQuestion = true, withFinished = true): NeedsYouView => ({
  count: withQuestion ? 5 : 4, revision, at: now, sessionsKnown: true, finished: withFinished ? [finished] : [],
  settings: { disconnectedAfterMs: 6 * 3_600_000, stalledAfterMs: 10 * 60_000 },
  hosts: [{ kind: "host", id: "host:h:unreachable:1", since: now - 600_000, host: { id: "h", label: "Build Mac" },
    problem: { kind: "unreachable", message: "The SSH connection timed out." } }],
  projects: [{ project: { id: hive.id, slug: hive.slug, name: hive.name }, moreQuestions: 0,
    running: { tasks: 1, paused: 0, brains: 1, workers: 1, checkpoint: { taskId: "t1", channelId: room.id, workerName: "Forge",
      objective: "Ship the settings page", nextAction: "Wire the form", savedAt: now - 300_000, stale: true } },
    items: [
      { kind: "blocked", id: "blocked:t1:4", since: now - 900_000, needed: "Which settings backend should I use?",
        task: { id: "t1", channelId: room.id, objective: "Ship the settings page", revision: 5 },
        worker: { id: forge.id, name: forge.name }, brain: { id: atlas.id, name: atlas.name } },
      ...(withQuestion ? [{ kind: "question" as const, id: "question:q1", since: question.createdAt, message: question }] : []),
      { kind: "disconnected", id: "disconnected:idle:1", since: now - 8 * 3_600_000, agent: idle,
        session: { name: "hm-alpha-quill", host: null, createdAt: 1 } },
      { kind: "stalled", id: "stalled:atlas:1", since: now - 15 * 60_000, agent: atlas, queued: 2,
        session: { name: "hm-alpha-atlas", host: null, createdAt: 1 } }] }],
});

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function install(page: Page) {
  const reads = { readInstance: "needs-you-fixture", readRevision: 0, readSeq: 2, unread: {}, mentions: [],
    mentionsHasMore: false, mentionCounts: {} };
  const snap: Snapshot = { ...reads, you: human, projects: [hive], agents: [human, atlas, forge, idle], channels: [room], queued: {},
    needsYou: { count: 5, revision: "r.1", finishedThreads } };
  const state: { current: NeedsYouView; sockets: WebSocketRoute[]; settings: unknown[]; jobs: Array<[string, unknown]> } =
    { current: view("r.1"), sockets: [], settings: [], jobs: [] };
  await page.route("**/api/**", route => json(route, { error: "Unmocked browser fixture request" }, 501));
  await page.route("**/api/ui/session", route => json(route, { ok: true }));
  await page.route("**/api/ui/snapshot", route => json(route, snap));
  await page.route("**/api/ui/read-state", route => json(route, reads));
  await page.route("**/api/ui/read", route => json(route, reads));
  await page.route("**/api/ui/nav-status", route => json(route, { agentWork: {} }));
  await page.route("**/api/ui/needs-you", route => json(route, state.current));
  await page.route("**/api/ui/needs-you/settings", route => {
    state.settings.push(route.request().postDataJSON());
    return json(route, { settings: route.request().postDataJSON() });
  });
  await page.route("**/api/ui/questions/*/answer", route => json(route, { message: { ...question,
    questionSet: { ...question.questionSet!, status: "answered", answers: [{ selected: ["Hold"] }], answeredAt: Date.now(), answerMessageId: "a1" } },
  answer: { ...question, id: "a1", seq: 3 } }));
  await page.route("**/api/ui/channels/*/tasks", route => json(route, { items: [], hasMore: false }));
  await page.route("**/api/ui/channels/*/messages*", route => {
    const threadId = new URL(route.request().url()).searchParams.get("threadId");
    return json(route, { channel: room, threadId, messages: threadId === "q1" ? [question] : [], hasOlder: false, hasNewer: false,
      threads: [], replyCounts: {}, snapshotSeq: 2, firstUnreadSeq: null, cursors: {} } satisfies ChannelPayload);
  });
  await page.route("**/api/ui/jobs/*/*", route => {
    state.jobs.push([new URL(route.request().url()).pathname, route.request().postDataJSON()]);
    return json(route, { job: { id: "j1" } });
  });
  await page.routeWebSocket("**/ws", socket => {
    state.sockets.push(socket);
    socket.send(JSON.stringify({ type: "hello", payload: null, streamId: "needs-you", sequence: 1 }));
  });
  return state;
}

async function expectNoAxeViolations(page: Page, label: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(violations.map(v => `${label}: ${v.id} (${v.nodes.length}) ${v.nodes.map(n => n.target.join(" ")).slice(0, 3).join(", ")}`))
    .toEqual([]);
}

test("Needs you lists what waits for Human with its actions, follows the live count, and passes accessibility checks", async ({ page }) => {
  const state = await install(page);
  await page.goto("/#/c/room");
  const entry = page.getByRole("button", { name: /Needs you/ });
  await expect(entry).toContainText("5");
  await entry.click();
  await expect(page).toHaveURL(/#\/needs-you$/);
  await expect(page.getByRole("heading", { level: 1, name: "Needs you" })).toBeVisible();
  await expect(page.getByRole("article", { name: /Blocked task: Ship the settings page/ })).toContainText("Forge needs: Which settings backend");
  await expect(page.getByRole("article", { name: "Host Build Mac" })).toContainText("cannot be reached");
  await expect(page.getByRole("article", { name: "Disconnected: Quill" })).toContainText("hm-alpha-quill");
  await expect(page.locator(".needs-you-checkpoint")).toContainText("saved before the task was revised or reassigned");
  // In a browser there is no broker to vouch for the session, and no Hivemind Server to ask for a retry.
  await expect(page.getByRole("article", { name: "Disconnected: Quill" }).getByRole("button", { name: "Stop…" })).toBeDisabled();
  await expect(page.getByRole("article", { name: "Host Build Mac" }).getByRole("button", { name: "Retry" })).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Host Build Mac" }).getByRole("button", { name: "Show Hosts Log" })).toHaveCount(0);
  // An agent that is not listening: its mail and session; Wake up, Resume and Open terminal need Hivemind.app's broker.
  const stalled = page.getByRole("article", { name: "Not listening: Atlas" });
  await expect(stalled).toContainText("2 messages queued for Atlas, and no wait in flight.");
  await expect(stalled).toContainText("Session hm-alpha-atlas");
  for (const name of ["Wake up", "Resume…", "Open terminal"]) await expect(stalled.getByRole("button", { name })).toBeDisabled();
  await expect(stalled.getByRole("button", { name: "Wake up", exact: true })).toHaveAttribute("title", "Wake up needs Hivemind.app");
  // A finished job is listed apart, under Finished, and the count (5) leaves it out.
  const done = page.getByRole("region", { name: "Finished" }).getByRole("article", { name: "Finished job: Release 2.0" });
  await expect(done).toContainText("Job Release 2.0 finished · Alpha");
  await expect(done).toContainText("1 of 2 tasks accepted: Write the changelog · 1 cancelled");
  await expectNoAxeViolations(page, "needs you");

  // The question is answered on its card; the stream's new revision reloads the view without it.
  const card = page.getByRole("region", { name: "Question from Atlas" });
  await card.getByRole("radio", { name: /Hold/ }).check();
  await card.getByRole("button", { name: "Submit" }).click();
  state.current = view("r.2", false);
  for (const socket of state.sockets) socket.send(JSON.stringify({ type: "needs-you", payload: { count: 4, revision: "r.2", finishedThreads },
    streamId: "needs-you", sequence: 2 }));
  await expect(page.getByRole("region", { name: "Question from Atlas" })).toHaveCount(0);
  await expect(entry).toContainText("4");

  await page.getByRole("combobox", { name: /disconnected for/ }).selectOption("12");
  await expect.poll(() => state.settings).toEqual([{ disconnectedAfterMs: 12 * 3_600_000 }]);
  // Each threshold is saved alone.
  await page.getByRole("combobox", { name: /not listening/ }).selectOption("30");
  await expect.poll(() => state.settings).toEqual([{ disconnectedAfterMs: 12 * 3_600_000 }, { stalledAfterMs: 30 * 60_000 }]);

  // Close job closes it at the revision the card shows; Open thread opens the request's thread, and once it is shown the
  // finish is marked seen, at the revision it finished at.
  await done.getByRole("button", { name: "Close job" }).click();
  await expect.poll(() => state.jobs).toEqual([["/api/ui/jobs/j1/close", { expectedRevision: 8 }]]);
  await done.getByRole("button", { name: "Open thread" }).click();
  await expect(page).toHaveURL(/#\/c\/room\/t\/q1$/);
  await expect(page.getByRole("log", { name: "Thread replies" })).toBeVisible();
  await expect.poll(() => state.jobs.at(-1)).toEqual(["/api/ui/jobs/j1/seen", { finishedRevision: 7 }]);
});

test("Needs you is reachable with no project, for a host problem", async ({ page }) => {
  const state = await install(page);
  state.current = { ...view("r.1", false), count: 1, projects: [] };
  await page.route("**/api/ui/snapshot", route => json(route, { readInstance: "needs-you-fixture", readRevision: 0, readSeq: 0, unread: {},
    mentions: [], mentionsHasMore: false, mentionCounts: {}, you: human, projects: [], agents: [human], channels: [], queued: {},
    needsYou: { count: 1, revision: "r.1" } } satisfies Snapshot));
  await page.goto("/#/needs-you");
  await expect(page.getByRole("article", { name: "Host Build Mac" })).toContainText("cannot be reached");
  await expect(page.getByRole("button", { name: /Needs you/ })).toContainText("1");
  await expectNoAxeViolations(page, "needs you without projects");
});
