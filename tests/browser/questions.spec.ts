import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type WebSocketRoute } from "./fixtures.ts";

import type { QuestionChoice, QuestionSetView } from "../../src/shared/questions.ts";
import type { Agent, Channel, Message, Project } from "../../src/shared/types.ts";
import type { ChannelPayload, Snapshot } from "../../web/api.ts";

// Multiple-choice questions from an agent (#424): the card Human answers in the stream, in a real browser.
const agent = (id: string, name: string, role: Agent["role"]): Agent => ({ id, name, role, seniority: null, focus: null,
  online: true, lastSeenAt: 1, createdAt: 1, projectId: null, project: null });
const human = agent("human", "Human", "human"), atlas = agent("atlas", "Atlas", "brain");
const hive: Project = { id: "project-alpha", slug: "alpha", name: "Alpha", worktree: null, createdAt: 1 };
const room: Channel = { id: "room", name: "release", type: "private", topic: null, createdBy: "human", createdAt: 1,
  memberIds: ["human", "atlas"], projectId: hive.id, project: hive.slug };
const now = Date.now();
const questions: QuestionSetView["questions"] = [
  { question: "Which database should the service use?", header: "Database", multiSelect: false, options: [
    { label: "PostgreSQL", description: "Relational, already used by the team" },
    { label: "SQLite", description: "Embedded, nothing to operate" }] },
  { question: "Which parts ship in the first release?", header: "Scope", multiSelect: true, options: [
    { label: "Sign-in", description: "Accounts and sessions" },
    { label: "Search", description: "Full-text search" },
    { label: "Export", description: "CSV export" }] },
];
const asked = (set: Partial<QuestionSetView> = {}): Message => ({ id: "q1", seq: 2, channelId: room.id, threadId: null,
  authorId: atlas.id, authorName: atlas.name, authorRole: atlas.role, body: "Questions for Human", kind: "chat", control: null,
  eventType: "question", mentions: [], recipientIds: ["human"], createdAt: now - 60_000,
  questionSet: { askerId: atlas.id, status: "open", questions, ...set } });
const plain: Message = { id: "m1", seq: 1, channelId: room.id, threadId: null, authorId: atlas.id, authorName: atlas.name,
  authorRole: atlas.role, body: "Two things need your call before I go on.", kind: "chat", control: null, mentions: [], createdAt: now - 120_000 };

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** The app on a channel that holds one question set; `answers` collects what the card posts. */
async function install(page: Page, question: Message = asked()) {
  const reads = { readInstance: "questions-fixture", readRevision: 0, readSeq: 2, unread: {}, mentions: [],
    mentionsHasMore: false, mentionCounts: {} };
  const snap: Snapshot = { ...reads, you: human, projects: [hive], agents: [human, atlas], channels: [room], queued: {} };
  const state: { answers: Array<{ answers: QuestionChoice[] }>; sockets: WebSocketRoute[]; refuse: string | null } =
    { answers: [], sockets: [], refuse: null };
  await page.route("**/api/**", route => json(route, { error: "Unmocked browser fixture request" }, 501));
  await page.route("**/api/ui/session", route => json(route, { ok: true }));
  await page.route("**/api/ui/snapshot", route => json(route, snap));
  await page.route("**/api/ui/read-state", route => json(route, reads));
  await page.route("**/api/ui/nav-status", route => json(route, { agentWork: {} }));
  await page.route("**/api/ui/read", route => json(route, reads));
  await page.route("**/api/ui/channels/*/tasks", route => json(route, { items: [], hasMore: false }));
  await page.route("**/api/ui/channels/*/messages*", route => json(route, { channel: room, threadId: null, messages: [plain, question],
    hasOlder: false, hasNewer: false, threads: [], replyCounts: {}, snapshotSeq: 2, firstUnreadSeq: null,
    cursors: { before: 1, after: 2 } } satisfies ChannelPayload));
  await page.route("**/api/ui/questions/*/answer", async route => {
    const sent = route.request().postDataJSON() as { answers: QuestionChoice[] };
    state.answers.push(sent);
    if (state.refuse) return json(route, { error: state.refuse }, 409);
    const message = asked({ status: "answered", answers: sent.answers, answeredAt: Date.now(), answerMessageId: "a1" });
    await json(route, { message, answer: { ...plain, id: "a1", seq: 3, threadId: "q1", authorId: "human", authorName: "Human",
      authorRole: "human", body: "Human answered question set #2", questionAnswer: { questionId: "q1", questionSeq: 2,
        answers: sent.answers.map((choice, index) => ({ header: questions[index]!.header, ...choice })) } } });
  });
  await page.routeWebSocket("**/ws", socket => {
    state.sockets.push(socket);
    socket.send(JSON.stringify({ type: "hello", payload: null, streamId: "questions", sequence: 1 }));
  });
  return state;
}

async function expectNoAxeViolations(page: Page, label: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(violations.map(v => `${label}: ${v.id} (${v.nodes.length}) ${v.nodes.map(n => n.target.join(" ")).slice(0, 3).join(", ")}`))
    .toEqual([]);
}

test("Human answers a question set with the keyboard alone, and the card keeps the choices", async ({ page }) => {
  const state = await install(page);
  await page.goto("/#/c/room");
  const card = page.getByRole("region", { name: "Questions from Atlas" });
  await expect(card).toBeVisible();
  await expect(card.locator(".tone-chip")).toHaveText("Needs your answer");
  const database = card.getByRole("group", { name: /Which database should the service use\?/ });
  const scope = card.getByRole("group", { name: /Which parts ship in the first release\?/ });
  await expect(database.getByRole("radio")).toHaveCount(3);
  await expect(scope.getByRole("checkbox")).toHaveCount(4);
  const submit = card.getByRole("button", { name: "Submit answers" });
  await expect(submit).toBeDisabled();
  await expect(card).toContainText("Answer every question to submit.");

  // A single selection is one tab stop: Space picks, the arrow keys move the choice.
  const postgres = database.getByRole("radio", { name: /^PostgreSQL/ });
  await postgres.focus();
  await page.keyboard.press("Space");
  await expect(postgres).toBeChecked();
  expect(await postgres.evaluate(el => getComputedStyle(el).outlineStyle)).toBe("solid");
  await page.keyboard.press("ArrowDown");
  await expect(database.getByRole("radio", { name: /^SQLite/ })).toBeChecked();
  await expect(postgres).not.toBeChecked();
  await expect(submit).toBeDisabled();

  // Tab leaves the group for its written answer, then reaches the next question's checkboxes.
  await page.keyboard.press("Tab");
  await expect(database.getByRole("textbox", { name: "Other: your own answer for Database" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(scope.getByRole("checkbox", { name: /^Sign-in/ })).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(scope.getByRole("checkbox", { name: /^Export/ })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(submit).toBeEnabled();

  // Writing an answer ticks Other; Enter in the field submits the card.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const other = scope.getByRole("textbox", { name: "Other: your own answer for Scope" });
  await expect(other).toBeFocused();
  await page.keyboard.type("Search can wait");
  await expect(scope.getByRole("checkbox", { name: "Other" })).toBeChecked();
  await page.keyboard.press("Enter");

  await expect(card.locator(".tone-chip")).toHaveText("Answered");
  expect(state.answers).toEqual([{ answers: [{ selected: ["SQLite"] }, { selected: ["Sign-in", "Export"], other: "Search can wait" }] }]);
  await expect(card.getByRole("button", { name: "Submit answers" })).toHaveCount(0);
  await expect(card.getByRole("textbox")).toHaveCount(0);
  // A compact summary: each header beside its choices; Show options opens every row, read-only, the chosen ones checked.
  await expect(card.locator(".answer-grid > div")).toHaveText(["DatabaseSQLite", "ScopeSign-inExportOther: Search can wait"]);
  await card.getByRole("button", { name: "Show options" }).click();
  await expect(card.locator(".question-option.chosen strong")).toHaveText(["SQLite", "Sign-in", "Export", "Other"]);
  await expect(card.getByRole("radio")).toHaveCount(0);
  await expect(card.getByRole("checkbox")).toHaveCount(0);
  await expect(scope.locator(".question-other-text")).toHaveText("Search can wait");
  await page.screenshot({ path: test.info().outputPath("answered.png") });
});

test("a pointer answers too, a refusal is shown on the card, and the live event brings the answer given elsewhere", async ({ page }) => {
  const state = await install(page);
  state.refuse = "This question set was already answered";
  await page.goto("/#/c/room");
  const card = page.getByRole("region", { name: "Questions from Atlas" });
  await card.getByText("PostgreSQL", { exact: true }).click();
  await card.getByText("Search", { exact: true }).click();
  await card.getByRole("button", { name: "Submit answers" }).click();
  await expect(card.getByRole("alert")).toHaveText("This question set was already answered");
  expect(state.answers).toEqual([{ answers: [{ selected: ["PostgreSQL"] }, { selected: ["Search"] }] }]);
  // The other window's answer arrives on the stream: the card follows it.
  const answered = asked({ status: "answered", answers: [{ selected: ["SQLite"] }, { selected: [], other: "Nothing yet" }],
    answeredAt: Date.now(), answerMessageId: "a1" });
  state.sockets[0]!.send(JSON.stringify({ type: "question", payload: { seq: 2, message: answered }, streamId: "questions", sequence: 2 }));
  await expect(card.locator(".tone-chip")).toHaveText("Answered");
  await expect(card.locator(".answer-grid > div")).toHaveText(["DatabaseSQLite", "ScopeOther: Nothing yet"]);
  await expect(card.getByRole("alert")).toHaveCount(0);
});

test("a selection that holds the live bottom moves a question set's hint clear of the jump pill", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 560 });
  const state = await install(page);
  await page.goto("/#/c/room");
  const hint = page.getByRole("region", { name: "Questions from Atlas" }).getByText("Answer every question to submit.", { exact: true });
  await expect(hint).toBeVisible();
  const stream = page.locator(".channel-messages > .stream");
  await expect.poll(() => stream.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
  // Selecting text is reading: the next message holds the pane where it is and brings the pill.
  await hint.evaluate(element => {
    const range = document.createRange(); range.selectNodeContents(element);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  });
  state.sockets[0]!.send(JSON.stringify({ type: "message", streamId: "questions", sequence: 2,
    payload: { ...plain, id: "m3", seq: 3, body: "One more thing", createdAt: Date.now() } }));
  const pill = page.getByRole("button", { name: "New messages — jump to recent", exact: true });
  await expect(pill).toBeVisible();
  await expect(page.getByText("One more thing", { exact: true })).toHaveCount(0);
  const pillTop = (await pill.boundingBox())!.y;
  await expect.poll(async () => { const box = (await hint.boundingBox())!; return box.y + box.height; }).toBeLessThanOrEqual(pillTop);
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("Answer every question to submit.");
});

const states: Array<[string, Message]> = [
  ["open", asked()],
  ["answered", asked({ status: "answered", answers: [{ selected: ["PostgreSQL"] }, { selected: ["Search"], other: "Export later" }],
    answeredAt: now - 30_000, answerMessageId: "a1" })],
  ["closed", asked({ status: "closed" })],
];
for (const [name, question] of states) {
  test(`the ${name} question card has no WCAG A/AA axe violations in light and dark`, async ({ page }) => {
    await install(page, question);
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto("/#/c/room");
      await expect(page.locator("html")).toHaveClass(scheme === "dark" ? /dark/ : /^(?!.*dark)/);
      await expect(page.getByRole("region", { name: "Questions from Atlas" })).toBeVisible();
      await expectNoAxeViolations(page, `${scheme} ${name} question card`);
      if (name !== "open") {
        // The read-only rows behind Show options: a check and a heavier label for the chosen ones.
        const card = page.getByRole("region", { name: "Questions from Atlas" });
        await card.getByRole("button", { name: "Show options" }).click();
        await expectNoAxeViolations(page, `${scheme} ${name} question card, options shown`);
        await page.screenshot({ path: test.info().outputPath(`${name}-${scheme}.png`) });
        // The same page carries on to the next scheme: the card closes its options again.
        await card.getByRole("button", { name: "Hide options" }).click();
      } else await page.screenshot({ path: test.info().outputPath(`${name}-${scheme}.png`) });
    }
  });
}
