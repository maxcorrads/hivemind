import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type WebSocketRoute } from "./fixtures.ts";

import type { QuestionChoice, QuestionSetView } from "../../src/shared/questions.ts";
import type { Agent, AttachmentMeta, Channel, Message, Project } from "../../src/shared/types.ts";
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
async function install(page: Page, question: Message = asked(), project: Project = hive) {
  const reads = { readInstance: "questions-fixture", readRevision: 0, readSeq: 2, unread: {}, mentions: [],
    mentionsHasMore: false, mentionCounts: {} };
  const snap: Snapshot = { ...reads, you: human, projects: [project], agents: [human, atlas], channels: [room], queued: {} };
  // `uploaded`: Human's files, by the id their upload answered with (serveFiles).
  const state: { answers: Array<{ answers: QuestionChoice[]; attachmentIds?: string[]; channelId?: string }>; sockets: WebSocketRoute[];
    refuse: string | null; uploaded: Map<string, AttachmentMeta> } = { answers: [], sockets: [], refuse: null, uploaded: new Map() };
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
    const sent = route.request().postDataJSON() as { answers: QuestionChoice[]; attachmentIds?: string[]; channelId?: string };
    state.answers.push(sent);
    if (state.refuse) return json(route, { error: state.refuse }, 409);
    // As the hive answers: the set as asked, files included, with the answer and Human's files.
    const files = (sent.attachmentIds ?? []).map(id => state.uploaded.get(id)!);
    const message: Message = { ...question, questionSet: { ...question.questionSet!, status: "answered", answers: sent.answers,
      answeredAt: Date.now(), answerMessageId: "a1", ...(files.length ? { answerAttachments: files } : {}) } };
    await json(route, { message, answer: { ...plain, id: "a1", seq: 3, threadId: "q1", authorId: "human", authorName: "Human",
      authorRole: "human", body: "Human answered question set #2", attachments: files, questionAnswer: { questionId: "q1", questionSeq: 2,
        answers: sent.answers.map((choice, index) => ({ header: question.questionSet!.questions[index]!.header, ...choice })) } } });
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
  expect(state.answers).toEqual([{ answers: [{ selected: ["SQLite"] }, { selected: ["Sign-in", "Export"], other: "Search can wait" }],
    channelId: "room" }]);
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
  expect(state.answers).toEqual([{ answers: [{ selected: ["PostgreSQL"] }, { selected: ["Search"] }], channelId: "room" }]);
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

// The longest project name a project may have (160 characters), and a choice longer than Submit repeats.
const longName: Project = { ...hive, name: `Northwind ${"payments platform ".repeat(9)}`.slice(0, 160).trimEnd() };
const longChoice = "Rewrite the billing service in Rust with a gradual migration and a feature flag";
const longCards: Array<[string, Message, string]> = [
  ["Question from Atlas", asked({ questions: [{ ...questions[0]!, options: [{ label: longChoice, description: "Slow and safe" },
    questions[0]!.options[1]!] }] }), `^Submit: ${longChoice.slice(0, 20)}`],
  ["Authorization request from Atlas", asked({ authorization: { action: "push_branch", request: "Push the billing branch" },
    questions: [{ question: "Push to a branch other than the default branch: Push the billing branch", header: "Authorize",
      multiSelect: false, options: [{ label: "Approve", description: "Allow" }, { label: "Deny", description: "Do not" }] }] }),
  "^Approve and always allow in Northwind"],
];
for (const [label, question, button] of longCards) {
  test(`${label}: a long choice or project name wraps inside its button, never past the card's edge`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 800 });
    await install(page, question, longName);
    await page.goto("/#/c/room");
    const card = page.getByRole("region", { name: label });
    await expect(card).toBeVisible();
    if (label.startsWith("Question")) await card.getByText(longChoice, { exact: true }).click();
    const target = card.getByRole("button", { name: new RegExp(button) });
    await expect(target).toBeVisible();
    // Every button of the action row stays inside the card, its words included.
    const outside = await card.locator(".card-actions button").evaluateAll((buttons, edge) => buttons.flatMap(item => {
      const box = item.getBoundingClientRect();
      return box.right > edge + 0.5 || item.scrollWidth > item.clientWidth + 1 ? [item.textContent] : [];
    }), await card.evaluate(element => element.getBoundingClientRect().right));
    expect(outside).toEqual([]);
    // The project's name takes more than one line; Submit cuts the choice it repeats, so it fits on one.
    if (label.startsWith("Authorization")) expect((await target.boundingBox())!.height, "the label wraps").toBeGreaterThan(34);
    await page.screenshot({ path: test.info().outputPath("long-label.png") });
  });
}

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

// Files on a question set (#457): thumbnails in the question and its options, the large viewer and its arrows.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");
const file = (id: string, name: string, mime: string): AttachmentMeta => ({ id, name, mime, bytes: 48_213 });
const filed: QuestionSetView["questions"] = [
  { ...questions[0]!, attachments: [file("f-error", "error.png", "image/png")], options: [
    { ...questions[0]!.options[0]!, attachments: [file("f-cards", "cards.png", "image/png"), file("f-spec", "spec.zip", "application/zip")] },
    { ...questions[0]!.options[1]!, attachments: [file("f-list", "list.png", "image/png")] }] },
  questions[1]!,
];

/** Serves every file as the PNG above, and a plain-text file as text; takes Human's uploads and answers with an id. */
async function serveFiles(page: Page, uploaded: Map<string, AttachmentMeta> = new Map()) {
  const uploads: string[] = [];
  await page.route("**/api/ui/files/*", route => route.request().url().includes("f-notes")
    ? route.fulfill({ status: 200, contentType: "text/plain", body: "Spacing notes" })
    : route.fulfill({ status: 200, contentType: "image/png", body: PNG }));
  await page.route("**/api/ui/files", route => {
    const name = route.request().headers()["x-file-name"]!;
    uploads.push(name);
    // Its id says it is text, so the file route serves it as such.
    const file = { id: `up-${uploads.length}-f-notes`, name, mime: "text/plain", bytes: 13 };
    uploaded.set(file.id, file);
    return json(route, { file });
  });
  return uploads;
}

test("a set's files: thumbnails open the viewer and never choose, the arrows cross the set, and the keyboard does it all", async ({ page }) => {
  const state = await install(page, asked({ questions: filed }));
  const uploads = await serveFiles(page, state.uploaded);
  await page.goto("/#/c/room");
  const card = page.getByRole("region", { name: "Questions from Atlas" });
  const database = card.getByRole("group", { name: /Which database should the service use\?/ });
  await expect(database.getByRole("list", { name: "Files for Database" }).getByRole("button")).toHaveAccessibleName("error.png");
  await expect(database.getByRole("list", { name: "Files for PostgreSQL" }).getByRole("button")).toHaveAccessibleName("cards.png");
  // A file the viewer does not show is a chip that saves it.
  await expect(database.getByRole("link", { name: /spec\.zip/ })).toHaveAttribute("download", "spec.zip");
  // The option's control is named by its label alone, apart from the files beside it.
  const postgres = database.getByRole("radio", { name: "PostgreSQL", exact: true });
  await expect(postgres).toHaveAccessibleDescription("Relational, already used by the team");

  // A click opens the viewer and chooses nothing; the arrows go through the set's files, round.
  await database.getByRole("button", { name: "cards.png" }).click();
  await expect(page.getByRole("dialog", { name: "cards.png" })).toBeVisible();
  await expect(postgres).not.toBeChecked();
  await expect(page.getByRole("dialog").locator(".att-viewer-steps small")).toHaveText("2 / 3");
  await page.getByRole("dialog").getByRole("button", { name: "Next file" }).click();
  await expect(page.getByRole("dialog", { name: "list.png" })).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("dialog", { name: "error.png" })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("dialog", { name: "list.png" })).toBeVisible();
  await expectNoAxeViolations(page, "viewer over a question set");
  await page.screenshot({ path: test.info().outputPath("files-viewer.png") });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(database.getByRole("button", { name: "cards.png" })).toBeFocused();
  await expect(postgres).not.toBeChecked();

  // The keyboard alone: Enter and Space open a thumbnail as any button.
  await database.getByRole("button", { name: "error.png" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "error.png" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Space");
  await expect(page.getByRole("dialog", { name: "error.png" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expectNoAxeViolations(page, "open card with files");
  await page.screenshot({ path: test.info().outputPath("files-open.png") });

  // Human answers with a file, as in the composer.
  await card.locator(".card-actions input[type=file]").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Spacing notes") });
  await expect(card.getByRole("list", { name: "Files for your answer" })).toHaveText("notes.txt");
  await database.getByText("SQLite", { exact: true }).click();
  await card.getByRole("group", { name: /Which parts ship/ }).getByText("Search", { exact: true }).click();
  await card.getByRole("button", { name: "Submit answers" }).click();
  await expect(card.locator(".tone-chip")).toHaveText("Answered");
  expect(uploads).toEqual(["notes.txt"]);
  expect(state.answers).toEqual([{ answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }], attachmentIds: ["up-1-f-notes"],
    channelId: "room" }]);
  // Right after the answer, from the hive's reply alone: Human's files show in the summary, the set's with Show options
  // (#454), and all of them open, in one round.
  await expect(card.getByRole("list", { name: "Files for your answer" })).toHaveCount(0);
  await expect(card.getByRole("list", { name: "Files in your answer" }).getByRole("button")).toHaveAccessibleName("notes.txt");
  await card.getByRole("button", { name: "Show options" }).click();
  await database.getByRole("button", { name: "list.png" }).click();
  await expect(page.getByRole("dialog", { name: "list.png" })).toBeVisible();
  await expect(page.getByRole("dialog").locator(".att-viewer-steps small")).toHaveText("3 / 4");
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("dialog", { name: "notes.txt" })).toContainText("Spacing notes");
  await page.keyboard.press("Escape");
  await expect(database.locator(".question-option.chosen")).toHaveCount(1);
  await expect(database.locator(".question-option.chosen")).toContainText("SQLite");
});

test("the answered card keeps its files usable, with Human's own, and has no WCAG A/AA axe violations", async ({ page }) => {
  await install(page, asked({ questions: filed, status: "answered", answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }],
    answeredAt: now - 30_000, answerMessageId: "a1", answerAttachments: [file("f-notes", "notes.txt", "text/plain")] }));
  await serveFiles(page);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/#/c/room");
    const card = page.getByRole("region", { name: "Questions from Atlas" });
    await expect(card.getByRole("list", { name: "Files in your answer" }).getByRole("button")).toHaveAccessibleName("notes.txt");
    await expectNoAxeViolations(page, `${scheme} answered card with files`);
    await page.screenshot({ path: test.info().outputPath(`files-answered-${scheme}.png`) });
  }
  const card = page.getByRole("region", { name: "Questions from Atlas" });
  // The answered card has no controls; Show options shows the set's files, and they open.
  await card.getByRole("button", { name: "Show options" }).click();
  await card.getByRole("button", { name: "cards.png" }).click();
  await expect(page.getByRole("dialog", { name: "cards.png" })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Next file" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Next file" }).click();
  // Human's text file closes the set's round: the viewer shows its text.
  await expect(page.getByRole("dialog", { name: "notes.txt" })).toContainText("Spacing notes");
  await page.keyboard.press("Escape");
  await expect(card.getByRole("radio")).toHaveCount(0);
  await expect(card.locator(".question-option.chosen").first()).toContainText("SQLite");
});
