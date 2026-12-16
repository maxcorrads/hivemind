import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type WebSocketRoute } from "./fixtures.ts";

import type { JobStatus } from "../../src/shared/job-status.ts";
import type { NeedsYouView } from "../../src/shared/needs-you.ts";
import { SUPERVISION_KINDS, type SupervisionMetrics, type SupervisionView } from "../../src/shared/supervision.ts";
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

// An open job (#462): Atlas's, one task accepted, Forge's in review and Quill's new since Human last looked.
const job: JobStatus = { id: "job-1", projectId: hive.id, title: "Release 2.0", state: "active", createdAt: now - 3_600_000,
  brain: { id: atlas.id, name: atlas.name }, counts: { accepted: 1, cancelled: 0, total: 3 }, seq: 40, seenSeq: 30,
  finished: [{ seq: 12, outcome: "accepted" }], tasks: [
    { id: "t2", channelId: room.id, objective: "Write the changelog", worker: { id: forge.id, name: forge.name }, phase: "review",
      since: now - 20 * 60_000, note: "The changelog covers every merged change", seq: 25,
      checkpoint: { nextAction: "Wait for the review", lastStep: "Listed the merged changes", savedAt: now - 30 * 60_000,
        worker: { id: forge.id, name: forge.name }, objective: "Write the changelog", freshness: "current" } },
    { id: "t3", channelId: room.id, objective: "Tag the release", worker: { id: idle.id, name: idle.name }, phase: "launching",
      since: now - 2 * 60_000, note: null, checkpoint: null, seq: 40 }] };
const dm: Channel = { id: "dm-atlas", name: "atlas", type: "dm", topic: null, createdBy: "human", createdAt: 1,
  memberIds: ["human", "atlas"], projectId: hive.id, project: hive.slug };
/** A message of Atlas in its DM with Human. */
const said = (seq: number, body: string): Message => ({ id: `dm-${seq}`, seq, channelId: dm.id, threadId: null, authorId: atlas.id,
  authorName: atlas.name, authorRole: atlas.role, body, kind: "chat", control: null, mentions: [], recipientIds: ["human"],
  createdAt: now - (100 - seq) * 60_000 });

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
  projects: [{ project: { id: hive.id, slug: hive.slug, name: hive.name }, moreQuestions: 0, moreAuthorizations: 0, jobs: [job],
    rules: { revision: 1, count: 2 },
    running: { tasks: 1, brains: 1, workers: 1, checkpoint: { taskId: "t1", channelId: room.id, workerName: "Forge",
      objective: "Ship the settings page", nextAction: "Wire the form", savedAt: now - 300_000, stale: true,
      task: "Ship the settings page" } },
    items: [
      { kind: "blocked", id: "blocked:t1:4", since: now - 900_000, needed: "Which settings backend should I use?",
        task: { id: "t1", channelId: room.id, objective: "Ship the settings page", revision: 5 },
        worker: { id: forge.id, name: forge.name }, brain: { id: atlas.id, name: atlas.name } },
      ...(withQuestion ? [{ kind: "question" as const, id: "question:q1", since: question.createdAt, message: question }] : []),
      { kind: "disconnected", id: "disconnected:idle:1", since: now - 8 * 3_600_000, agent: idle,
        session: { name: "hm-alpha-quill", host: null, createdAt: 1 }, tasks: [], moreTasks: 0, queued: { atLeast: 0, exact: true } },
      { kind: "stalled", id: "stalled:atlas:1", since: now - 15 * 60_000, agent: atlas, queued: 2,
        session: { name: "hm-alpha-atlas", host: null, createdAt: 1 } }] }],
});

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function install(page: Page, dmMessages: Message[] = []) {
  const reads = { readInstance: "needs-you-fixture", readRevision: 0, readSeq: 2, unread: {}, mentions: [],
    mentionsHasMore: false, mentionCounts: {} };
  const snap: Snapshot = { ...reads, you: human, projects: [hive], agents: [human, atlas, forge, idle], channels: [room, dm], queued: {},
    needsYou: { count: 5, revision: "r.1", finishedThreads } };
  const state: { current: NeedsYouView; sockets: WebSocketRoute[]; settings: unknown[]; seen: unknown[]; jobs: Array<[string, unknown]>;
    answers: unknown[] } = { current: view("r.1"), sockets: [], settings: [], seen: [], jobs: [], answers: [] };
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
  await page.route("**/api/ui/jobs/status?brain=atlas", route => json(route, { jobs: [job] }));
  await page.route("**/api/ui/jobs/seen", route => {
    state.seen.push(route.request().postDataJSON());
    return json(route, { ok: true });
  });
  await page.route("**/api/ui/channels/*/tasks", route => json(route, { items: [], hasMore: false }));
  await page.route("**/api/ui/channels/*/messages*", route => json(route, {
    ...(route.request().url().includes("/channels/dm-atlas/") ? { channel: dm, messages: dmMessages } : { channel: room, messages: [] }),
    threadId: null,
    hasOlder: false, hasNewer: false, replyCounts: {}, snapshotSeq: 0, firstUnreadSeq: null, cursors: {} } satisfies ChannelPayload));
  await page.route("**/api/ui/questions/*/answer", route => {
    state.answers.push(route.request().postDataJSON());
    return json(route, { message: { ...question, questionSet: { ...question.questionSet!, status: "answered", answers: [{ selected: ["Hold"] }],
      answeredAt: Date.now(), answerMessageId: "a1" } }, answer: { ...question, id: "a1", seq: 3 } });
  });
  await page.route("**/api/ui/channels/*/tasks", route => json(route, { items: [], hasMore: false }));
  await page.route("**/api/ui/channels/*/messages*", route => {
    const threadId = new URL(route.request().url()).searchParams.get("threadId");
    return json(route, { channel: room, threadId, messages: threadId === "q1" ? [question] : [], hasOlder: false, hasNewer: false,
      replyCounts: {}, snapshotSeq: 2, firstUnreadSeq: null, cursors: {} } satisfies ChannelPayload);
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
  await expect(page.getByRole("listitem", { name: "Host Build Mac" })).toContainText("cannot be reached");
  await expect(page.getByRole("article", { name: "Disconnected: Quill" })).toContainText("hm-alpha-quill");
  await expect(page.locator(".needs-you-checkpoint")).toContainText("saved before the task was revised or reassigned");
  // In a browser there is no broker to vouch for the session, and no Hivemind Server to ask for a retry.
  await expect(page.getByRole("article", { name: "Disconnected: Quill" }).getByRole("button", { name: "Stop session…" })).toBeDisabled();
  await expect(page.getByRole("article", { name: "Hosts" }).getByRole("button", { name: "Retry" })).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Hosts" }).getByRole("button", { name: "Show host log" })).toHaveCount(0);
  // An agent that is not listening: its mail and session; Wake up, Resume and Open terminal need Hivemind.app's broker.
  const stalled = page.getByRole("article", { name: "Not listening: Atlas" });
  await expect(stalled).toContainText("2 messages queued for Atlas, and no wait in flight.");
  await expect(stalled).toContainText("Session hm-alpha-atlas");
  for (const name of ["Wake up", "Resume…", "Open terminal", "Stop session…"]) await expect(stalled.getByRole("button", { name })).toBeDisabled();
  // Why, in words under the buttons, not only in a tooltip.
  await expect(stalled.locator(".agent-action-reasons")).toHaveText(
    "Wake up, Open terminal, Resume, Stop session: only in Hivemind.app, which has the terminal broker.");
  // Each card: its time beside the kind ("Blocked for 15m"), one primary action, the embedded question with Open thread.
  await expect(page.getByRole("article", { name: /Blocked task/ }).locator(".needs-you-card-top")).toHaveText(/^Blockedfor 1\dm$/);
  await expect(page.getByRole("article", { name: "Question from Atlas" }).getByRole("button", { name: "Open thread" })).toBeVisible();
  // Each open job: its progress and each open task's phase, next action and last step; what changed since it was seen.
  const release = page.getByRole("listitem", { name: "Job: Release 2.0" });
  await expect(release).toContainText("1 of 3 accepted · Atlas");
  await expect(release.locator("li.job-status-task").first()).toContainText("Result: The changelog covers every merged change");
  await expect(release.locator("li.job-status-task").first()).toContainText("Last: Listed the merged changes");
  await expect(release.locator("li.job-status-task.changed")).toContainText("waiting for launch");
  await expect.poll(() => state.seen).toEqual([{ jobs: [{ id: "job-1", seq: 40 }] }]);
  // A finished job is listed apart, under Finished, and the count (5) leaves it out.
  const done = page.getByRole("region", { name: "Finished" }).getByRole("article", { name: "Finished job: Release 2.0" });
  await expect(done.locator(".needs-you-card-top")).toContainText("Alpha");
  await expect(done).toContainText("Job Release 2.0 finished");
  await expect(done).toContainText("1 of 2 tasks accepted: Write the changelog · 1 cancelled");
  await expectNoAxeViolations(page, "needs you");

  // The question is answered on its card; the stream's new revision reloads the view without it.
  const card = page.getByRole("region", { name: "Question from Atlas" });
  await card.getByRole("radio", { name: /Hold/ }).check();
  await card.getByRole("button", { name: "Submit" }).click();
  // With the channel the card showed it in, so a set whose thread moved since is refused rather than answered there.
  await expect.poll(() => state.answers).toEqual([{ answers: [{ selected: ["Hold"] }], channelId: question.channelId }]);
  state.current = view("r.2", false);
  for (const socket of state.sockets) socket.send(JSON.stringify({ type: "needs-you", payload: { count: 4, revision: "r.2", finishedThreads },
    streamId: "needs-you", sequence: 2 }));
  await expect(page.getByRole("region", { name: "Question from Atlas" })).toHaveCount(0);
  await expect(entry).toContainText("4");

  await page.getByRole("combobox", { name: /disconnected agent's session/ }).selectOption("12");
  await expect.poll(() => state.settings).toEqual([{ disconnectedAfterMs: 12 * 3_600_000 }]);
  await expect(page.getByRole("region", { name: "Needs you settings" }).getByRole("status")).toHaveText("Saved.");
  // The view reloaded after the save still says 6 hours here; the select keeps the value the server took.
  await expect(page.getByRole("combobox", { name: /disconnected agent's session/ })).toHaveValue("12");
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
  await expect(page.getByRole("listitem", { name: "Host Build Mac" })).toContainText("cannot be reached");
  await expect(page.getByRole("button", { name: /Needs you/ })).toContainText("1");
  await expectNoAxeViolations(page, "needs you without projects");
});

test("Needs you is a keyboard queue: j and k move between cards, a approves the focused request in one key, and the focus moves on", async ({ page }) => {
  const state = await install(page);
  const request = (id: string, seq: number, text: string): Message => ({ ...question, id, seq, authorId: forge.id, authorName: forge.name,
    authorRole: forge.role, body: "Authorization request for Human", threadId: "t1", questionSet: { askerId: forge.id, status: "open",
      authorization: { action: "merge_pull_request", request: text }, ruleState: { revision: 0, decision: "none" },
      questions: [{ header: "Authorize", multiSelect: false, question: `Merge a pull request: ${text}`,
        options: [{ label: "Approve", description: "Allow this once, exactly as requested" }, { label: "Deny", description: "Do not do it" }] }] } });
  const first = request("q2", 3, "Merge pull request 12 into main"), second = request("q3", 4, "Merge pull request 13 into main");
  const base = view("r.1", false);
  const task = { id: "t1", channelId: room.id, objective: "Ship the settings page", brain: { id: atlas.id, name: atlas.name } };
  state.current = { ...base, count: base.count + 2, projects: [{ ...base.projects[0]!, rules: { revision: 0, count: 0 }, items: [...base.projects[0]!.items,
    { kind: "question", id: "question:q2", since: now - 50_000, message: first, task },
    { kind: "question", id: "question:q3", since: now - 40_000, message: second, task }] }] };
  const answered: Array<{ id: string; answers: unknown }> = [];
  await page.route("**/api/ui/questions/*/answer", route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2)!;
    const answers = (route.request().postDataJSON() as { answers: unknown }).answers;
    answered.push({ id, answers });
    const asked = id === first.id ? first : second;
    return json(route, { message: { ...asked, questionSet: { ...asked.questionSet!, status: "answered", answers, answeredAt: Date.now(),
      answerMessageId: `a-${id}` } }, answer: { ...asked, id: `a-${id}`, seq: 9 } });
  });
  await page.goto("/#/needs-you");
  const requests = page.getByRole("article", { name: `Authorization from ${forge.name}` });
  await expect(requests).toHaveCount(2);
  await expect(page.getByRole("group", { name: "2 merge requests" })).toContainText("Approve all");
  await expect(page.locator(".needs-you-rules-hint")).toHaveText("Alpha asks you for every merge, push and PR · Set up rules");
  await expect(requests.first()).toContainText("No rule for merges in Alpha");
  await expect(requests.first()).toContainText(`Task Ship the settings page · task from ${atlas.name}`);
  await expectNoAxeViolations(page, "needs you with authorization requests");

  // j from nowhere focuses the first card of the queue.
  await page.keyboard.press("j");
  await expect(page.locator("[data-card]").first()).toBeFocused();
  await requests.first().focus();
  await page.keyboard.press("a");
  await expect.poll(() => answered).toEqual([{ id: first.id, answers: [{ selected: ["Approve"] }] }]);
  await expect(requests.last()).toBeFocused();
  await page.keyboard.press("k");
  await expect(requests.first()).toBeFocused();
  // Deny is one click too.
  await requests.last().getByRole("button", { name: "Deny" }).click();
  await expect.poll(() => answered.at(-1)).toEqual({ id: second.id, answers: [{ selected: ["Deny"] }] });
});

/** Supervision statistics (#470) with a few counts: one answered question, one block, one status check. */
const none = { count: 0, medianMs: null, p90Ms: null };
const metrics = (): SupervisionMetrics => ({
  resolution: Object.fromEntries(SUPERVISION_KINDS.map(kind => [kind, kind === "question"
    ? { appeared: 2, waiting: 1, byYou: { count: 1, medianMs: 3_600_000, p90Ms: 3_600_000 }, otherwise: none, untimed: 0 }
    : { appeared: 0, waiting: 0, byYou: none, otherwise: none, untimed: 0 }])) as SupervisionMetrics["resolution"],
  authorizations: { asked: 2, approved: 1, denied: 0, inWords: 0, waiting: 0, closed: 0,
    brain: { asked: 1, approved: 1, denied: 0, waiting: 0, escalated: 0 } },
  questions: { asked: 2, answered: 1, waiting: 1, closed: 0 },
  statusChecks: { messages: 4, statusChecks: 1, share: 0.25 },
  tasks: { tasks: 3, reviewed: 2, reworked: 1, reworkShare: 1 / 3,
    blocks: { total: 1, estimated: 0, byReason: { authorization: 0, permission: 1, environment: 0, decision: 0, other: 0 } } },
  notListening: { episodes: 1, wokenEpisodes: 1, endedAfterWakeUp: 1, wakeUps: { total: 1, sent: 1, "not-sent": 0, unknown: 0, refused: 0 } },
});
const stats = () => ({ "7d": metrics(), "30d": metrics(), "90d": metrics() });
const supervision: SupervisionView = { computedAt: now, overall: stats(), episodesSince: now - 86_400_000,
  projects: [{ project: { id: hive.id, slug: hive.slug, name: hive.name }, stats: stats() }],
  unavailable: { allowedByRule: "Not recorded: an agent that a rule allows goes ahead without asking." } };

test("Statistics opens supervision statistics, over all projects or one, and they pass accessibility checks", async ({ page }) => {
  await install(page);
  await page.route("**/api/ui/supervision", route => json(route, supervision));
  await page.goto("/#/needs-you");
  await page.getByRole("button", { name: "Statistics" }).click();
  await expect(page).toHaveURL(/#\/supervision$/);
  await expect(page.getByRole("heading", { level: 1, name: "Supervision" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Questions" })).toContainText("Answered by you");
  await expect(page.getByRole("region", { name: "Resolved by you" })).toContainText("1 h · p90 1 h");
  await expect(page.getByRole("region", { name: "Left Needs you otherwise" })).toContainText("Host problems");
  await expect(page.getByRole("region", { name: "Authorization requests" })).toContainText("Not recorded");
  await expect(page.getByRole("region", { name: "Authorization requests" })).toContainText("Decided by a brain");
  await expectNoAxeViolations(page, "supervision");
  await page.getByRole("combobox", { name: /Projects/ }).selectOption({ label: "Alpha" });
  await expect(page.getByRole("region", { name: "Left Needs you otherwise" })).not.toContainText("Host problems");
  // The project's worker templates open, their statistics per template with them.
  await page.route(`**/api/ui/projects/${hive.id}/worker-templates`, route => json(route, { templates: [] }));
  await page.route(`**/api/ui/projects/${hive.id}/worker-templates/stats?*`, route => json(route, { projectId: hive.id, window: "30d",
    since: 1, computedAt: now, accountUsage: { available: false, reason: "Not available." }, templates: [] }));
  await page.getByRole("button", { name: "Statistics per worker template in Alpha" }).click();
  const templates = page.getByRole("dialog", { name: "Worker templates for Alpha" });
  await expect(templates).toBeVisible();
  await templates.getByRole("button", { name: "Close", exact: true }).click();
  await expect(templates).toHaveCount(0);
  await page.getByRole("button", { name: "Needs you", exact: true }).first().click();
  await expect(page).toHaveURL(/#\/needs-you$/);
});

test("an agent waiting at a prompt in its terminal shows the prompt's words, its actions need Hivemind.app, and passes accessibility checks", async ({ page }) => {
  const state = await install(page);
  const base = view("r.1", false);
  const words = "Bash command\nnpm publish\nDo you want to proceed?\n❯ 1. Yes\n2. Yes, and don't ask again for npm commands";
  state.current = { ...base, count: base.count + 1, projects: base.projects.map(group => ({ ...group, items: [...group.items,
    { kind: "prompt" as const, id: "prompt:forge:1", since: now - 4 * 60_000, agent: forge, text: words, source: "screen" as const,
      queued: 1, session: { name: "hm-alpha-forge", host: null, createdAt: 1 } }] })) };
  await page.goto("/#/needs-you");
  const card = page.getByRole("article", { name: "Waiting at its terminal: Forge" });
  await expect(card).toContainText("Forge is waiting at a prompt in its terminal");
  await expect(card.locator(".needs-you-prompt")).toHaveText(words);
  await expect(card).toContainText("1 message queued for Forge meanwhile.");
  await expect(card).toContainText("Read on its screen · Session hm-alpha-forge");
  // Nothing is typed into a prompt from Hivemind; in a browser there is no broker to open or stop the session.
  await expect(card.getByRole("button", { name: "Wake up" })).toHaveCount(0);
  for (const name of ["Open terminal", "Resume…"]) await expect(card.getByRole("button", { name })).toBeDisabled();
  await expect(card.getByRole("button", { name: "Open terminal" })).toHaveAttribute("title", /Hivemind\.app/);
  await expectNoAxeViolations(page, "needs you with a prompt");
});

test("a brain's DM starts with its open jobs on one line, which opens their status and marks them seen", async ({ page }) => {
  const state = await install(page);
  await page.goto("/#/c/dm-atlas");
  const line = page.getByRole("region", { name: "Open jobs of this brain" }).getByRole("button", { expanded: false });
  await expect(line).toContainText("Release 2.0 · 1 of 3 accepted · 1 in review · 1 waiting for launch");
  await expect(line).toContainText("Updated");
  expect(state.seen).toEqual([]);
  await expectNoAxeViolations(page, "brain DM, closed summary");
  await line.click();
  const summary = page.getByRole("region", { name: "Open jobs of this brain" });
  await expect(summary.getByRole("button", { expanded: true })).toBeVisible();
  await expect(summary.getByRole("listitem", { name: "Job: Release 2.0" })).toContainText("Tag the release");
  await expect.poll(() => state.seen).toEqual([{ jobs: [{ id: "job-1", seq: 40 }] }]);
  await expectNoAxeViolations(page, "brain DM, open summary");
});

test("a live DM stays at its newest message while the summary opens above it, so the next message shows live", async ({ page }) => {
  // A long conversation: the stream overflows, and the DM opens on its newest message.
  const messages = Array.from({ length: 40 }, (_, index) => said(index + 10,
    `Progress note ${index}. ${"The release checklist moves on, one item at a time. ".repeat(4)}`));
  const state = await install(page, messages);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/#/c/dm-atlas");
  const stream = page.locator("main .stream[role=log]");
  await expect(stream.getByText(messages.at(-1)!.body, { exact: true })).toBeVisible();
  const gap = () => stream.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect.poll(gap).toBeLessThan(3);
  expect(await stream.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);

  // The summary opens and takes height from the stream: the stream stays on its newest message.
  await page.getByRole("region", { name: "Open jobs of this brain" }).getByRole("button", { expanded: false }).click();
  await expect(page.getByRole("listitem", { name: "Job: Release 2.0" })).toBeVisible();
  await expect.poll(gap).toBeLessThan(3);

  // The next message arrives live: shown at once, no "Jump to recent", still at the bottom.
  const live = said(60, "The release is tagged.");
  state.sockets[0]!.send(JSON.stringify({ type: "message", payload: live, streamId: "needs-you", sequence: 2 }));
  await expect(stream.getByText(live.body, { exact: true })).toBeVisible();
  await expect(page.locator("main").getByRole("button", { name: /Jump to recent/ })).toHaveCount(0);
  await expect.poll(gap).toBeLessThan(3);
});
