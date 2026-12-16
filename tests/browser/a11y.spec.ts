import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type WebSocketRoute } from "./fixtures.ts";

import type { Agent, Channel, Message, Project } from "../../src/shared/types.ts";
import type { TemplateStatsMetrics, TemplateStatsView } from "../../src/shared/template-stats.ts";
import type { WorkerTemplate } from "../../src/shared/worker-templates.ts";
import type { ChannelPayload, Snapshot } from "../../web/api.ts";

const human: Agent = { id: "human", name: "Human", role: "human", seniority: null, focus: null, online: true, lastSeenAt: 1,
  createdAt: 1, projectId: null, project: null };
const brain: Agent = { ...human, id: "brain-1", name: "Atlas", role: "brain", projectId: "project-alpha", project: "alpha" };
const alpha: Project = { id: "project-alpha", slug: "alpha", name: "Alpha Hive", worktree: null, createdAt: 1 };
const general: Channel = { id: "general", name: "general", type: "public", topic: "Team room", createdBy: "human", createdAt: 1,
  memberIds: ["human", "brain-1"], projectId: alpha.id, project: alpha.slug };
const dm: Channel = { ...general, id: "dm-atlas", name: "Atlas", type: "dm", topic: null };
const quiet: Channel = { ...general, id: "quiet", name: "quiet", topic: null };

const message = (id: string, seq: number, channelId: string, body: string, patch: Partial<Message> = {}): Message => ({
  id, seq, channelId, threadId: null, authorId: "brain-1", authorName: "Atlas", authorRole: "brain", body, kind: "chat",
  control: null, mentions: [], createdAt: 1_780_000_000_000 + seq, ...patch,
});
const messages: Record<string, Message[]> = {
  general: [message("m1", 1, "general", "Plan is ready", { reactions: [{ emoji: "👍", count: 1 }] }),
    message("m2", 2, "general", "Starting the worker")],
  "dm-atlas": [message("d1", 3, "dm-atlas", "Hi")],
  quiet: [],
};

const snapshot = (): Snapshot => ({
  readInstance: "a11y-fixture", readRevision: 0, readSeq: 3, mentionCounts: {}, you: human, projects: [alpha],
  agents: [human, brain], channels: [general, quiet, dm], unread: {}, mentions: [], mentionsHasMore: false, queued: {},
});

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

type Fixture = { sockets: WebSocketRoute[]; failMessages: boolean; refuseSockets: boolean; holdMentions: Promise<void> | null };

async function install(page: Page, fixture: Partial<Fixture> = {}): Promise<Fixture> {
  const state: Fixture = { sockets: [], failMessages: false, refuseSockets: false, holdMentions: null, ...fixture };
  await page.route("**/api/**", route => json(route, { error: "Unmocked browser fixture request" }, 501));
  await page.route("**/api/ui/session", route => json(route, { ok: true }));
  await page.route("**/api/ui/snapshot", route => json(route, snapshot()));
  await page.route("**/api/ui/read-state", route => json(route, snapshot()));
  await page.route("**/api/ui/nav-status", route => json(route, { agentWork: {} }));
  await page.route("**/api/ui/read", route => json(route, snapshot()));
  await page.route("**/api/ui/activity?*", async route => {
    if (state.holdMentions) await state.holdMentions;
    await json(route, { readInstance: "a11y-fixture", readRevision: 0, readSeq: 3, items: [], hasMore: false })
      .catch(() => undefined);
  });
  await page.route("**/api/ui/channels/*/tasks", route => json(route, { items: [], hasMore: false }));
  await page.route("**/api/ui/channels/*/messages*", async route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-2) ?? "");
    if (state.failMessages) return json(route, { error: "Fixture load failure" }, 500);
    const ch = [general, quiet, dm].find(item => item.id === id)!;
    const list = messages[id] ?? [];
    const body: ChannelPayload = { channel: ch, threadId: null, messages: list, hasOlder: false, hasNewer: false,
      replyCounts: {}, snapshotSeq: 3, cursors: { before: list[0]?.seq, after: list.at(-1)?.seq } };
    await json(route, body);
  });
  let sequence = 0;
  await page.routeWebSocket("**/ws", socket => {
    if (state.refuseSockets) return void socket.close({ code: 1013, reason: "fixture offline" });
    state.sockets.push(socket);
    socket.send(JSON.stringify({ type: "hello", payload: null, streamId: "a11y", sequence: ++sequence }));
  });
  return state;
}

async function expectNoAxeViolations(page: Page, label: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(violations.map(v => `${label}: ${v.id} (${v.nodes.length}) ${v.nodes.map(n => n.target.join(" ")).slice(0, 3).join(", ")}`))
    .toEqual([]);
}

test("channel, thread-less DM and For you views have no WCAG A/AA axe violations in light and dark", async ({ page }) => {
  await install(page);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/#/c/general");
    await expect(page.getByText("Starting the worker")).toBeVisible();
    await expect(page.locator("html")).toHaveClass(scheme === "dark" ? /dark/ : /^(?!.*dark)/);
    await expectNoAxeViolations(page, `${scheme} channel`);
    await page.getByRole("button", { name: "Conversation actions for Atlas" }).click();
    await expectNoAxeViolations(page, `${scheme} DM menu`);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "For you" }).click();
    await expect(page.getByText("You're all caught up.")).toBeVisible();
    await expectNoAxeViolations(page, `${scheme} For you`);
  }
});

test("keyboard only: visible focus, sidebar menu with arrows and Escape, current page and composer label", async ({ page }) => {
  await install(page);
  await page.goto("/#/c/general");
  await expect(page.getByText("Starting the worker")).toBeVisible();
  const search = page.getByRole("textbox", { name: "Search messages" });
  await search.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(search).toBeFocused();
  expect(await search.evaluate(el => getComputedStyle(el).outlineStyle)).toBe("solid");

  await expect(page.getByRole("button", { name: "# general" })).toHaveAttribute("aria-current", "page");
  const kebab = page.getByRole("button", { name: "Conversation actions for Atlas" });
  await kebab.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "Conversation actions for Atlas" });
  await expect(menu.getByRole("menuitem", { name: "Close" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(kebab).toBeFocused();

  await page.getByRole("button", { name: "Atlas", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#\/c\/dm-atlas$/);
  await expect(page.getByRole("log", { name: "Messages" })).toContainText("Hi");
  const composer = page.getByRole("textbox", { name: "Message Atlas" });
  await composer.focus();
  await expect(page.locator(".composer-box")).toHaveCSS("outline-style", "solid");
  await expect(page.getByRole("button", { name: "Attach files" })).toBeVisible();
});

test("keyboard only: Tab reaches the actions of a message with only reactions, and Enter runs one (#476)", async ({ page }) => {
  await install(page);
  const unread: unknown[] = [];
  await page.route("**/api/ui/unread", route => { unread.push(route.request().postDataJSON()); return json(route, snapshot()); });
  await page.goto("/#/c/general");
  // "Plan is ready" has a reaction but no link, attachment or reply: the row itself must be the tab stop.
  const row = page.locator("article.msg", { hasText: "Plan is ready" });
  const tools = row.getByRole("toolbar", { name: "Message actions" });
  await expect(row.locator(".react")).toHaveText("👍1");
  await expect(tools).toBeHidden();
  // A channel has no Messages / Tasks tabs any more: start from the header's last action, just before the stream.
  await page.locator("main").getByRole("button", { name: "Archive" }).focus();
  for (let presses = 0; presses < 10 && !await row.evaluate(el => el === document.activeElement); presses++)
    await page.keyboard.press("Tab");
  await expect(row).toBeFocused();
  await expect(tools).toBeVisible();
  for (const name of ["Reply in thread", "Copy link", "Mark unread"]) {
    await page.keyboard.press("Tab");
    await expect(tools.getByRole("button", { name })).toBeFocused();
  }
  await page.keyboard.press("Enter");
  await expect.poll(() => unread).toEqual([{ channelId: "general", fromSeq: 1 }]);
});

test("the channel shows loading, then an explicit empty state", async ({ page }) => {
  await install(page);
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  await page.route("**/api/ui/channels/quiet/messages*", async route => {
    await held;
    await route.fallback();
  });
  await page.goto("/#/c/quiet");
  await expect(page.getByRole("status").filter({ hasText: "Loading messages…" })).toBeVisible();
  release();
  await expect(page.getByText("No messages yet.")).toBeVisible();
  await expect(page.getByText("Loading messages…")).toHaveCount(0);
});

test("For you says it is loading instead of all caught up while the unread page is pending", async ({ page }) => {
  let release!: () => void;
  await install(page, { holdMentions: new Promise<void>(done => { release = done; }) });
  await page.goto("/#/inbox/alpha");
  await expect(page.getByText("Loading unread messages…")).toBeVisible();
  await expect(page.getByText("You're all caught up.")).toHaveCount(0);
  release();
  await expect(page.getByText("You're all caught up.")).toBeVisible();
});

test("a load error is an alert with keyboard Retry and Dismiss", async ({ page }) => {
  const state = await install(page, { failMessages: true });
  await page.goto("/#/c/general");
  const alert = page.getByRole("alert").filter({ hasText: "Fixture load failure" });
  await expect(alert).toBeVisible();
  state.failMessages = false;
  await alert.getByRole("button", { name: "Retry" }).focus();
  await page.keyboard.press("Enter");
  await expect(alert).toHaveCount(0);
  await expect(page.getByText("Starting the worker")).toBeVisible();

  state.failMessages = true;
  await page.getByRole("button", { name: "# quiet" }).click();
  await expect(alert).toBeVisible();
  await alert.getByRole("button", { name: "Dismiss error" }).press("Enter");
  await expect(alert).toHaveCount(0);
});

test("a dropped connection shows a Reconnecting banner until the socket is back", async ({ page }) => {
  const state = await install(page);
  await page.goto("/#/c/general");
  await expect(page.getByText("Starting the worker")).toBeVisible();
  await expect(page.getByRole("img", { name: "Connected" })).toBeVisible();
  await expect(page.getByText(/Reconnecting/)).toHaveCount(0);
  await expect.poll(() => state.sockets.length).toBe(1);
  state.refuseSockets = true;
  await state.sockets[0]!.close({ code: 1013, reason: "fixture drop" });
  await expect(page.getByRole("status").filter({ hasText: "Reconnecting…" })).toBeVisible();
  await expect(page.getByRole("img", { name: "Not connected" })).toBeVisible();
  state.refuseSockets = false;
  await expect.poll(() => state.sockets.length, { timeout: 6_000 }).toBe(2);
  await expect(page.getByText(/Reconnecting/)).toHaveCount(0);
  await expect(page.getByRole("img", { name: "Connected" })).toBeVisible();
});

const template: WorkerTemplate = { id: "tpl-codex", projectId: alpha.id, slug: "codex", revision: 2, createdAt: 1, updatedAt: 1,
  spec: { label: "Codex", description: "Backend tasks.", software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "",
    seniority: "senior", focus: "", maxConcurrent: 2, enabled: true } };
/** A second template, so the list compares them; it has no tasks yet, and a profile. */
const other: WorkerTemplate = { ...template, id: "tpl-claude", slug: "claude", spec: { ...template.spec, label: "Claude",
  description: "Reviews.", software: "claude", model: "", effort: "", permissionProfile: "development" } };
const metrics = (tasks: number): TemplateStatsMetrics => ({ tasks, accepted: tasks - 1, open: 1, closed: 0, reviewed: tasks - 1,
  reworked: 1, reworkShare: 1 / tasks, reviewRounds: 1.5, medianAcceptMs: 5_400_000,
  blocks: { total: 1, perTask: 1 / tasks, estimated: 1, byReason: { authorization: 0, permission: 0, environment: 1, decision: 0, other: 0 } } });

test("worker template statistics: the list's figures, chips and comparison, the editor's table and the window select have no axe violations", async ({ page }) => {
  await install(page);
  const windows: string[] = [];
  await page.route(`**/api/ui/projects/${alpha.id}/worker-templates`, route => json(route, { templates: [template, other] }));
  await page.route(`**/api/ui/projects/${alpha.id}/worker-templates/stats?*`, route => {
    const window = new URL(route.request().url()).searchParams.get("window") as TemplateStatsView["window"];
    windows.push(window);
    const view: TemplateStatsView = { projectId: alpha.id, window, since: window === "all" ? null : 1, computedAt: 2,
      accountUsage: { available: false, reason: "Not available: Hivemind keeps only the latest usage reading of each account." },
      templates: [{ templateId: template.id, ...metrics(3), revisions: [
        { ...metrics(2), revision: 2, recorded: true, software: "codex", model: "gpt-6-sol", effort: "high" },
        { ...metrics(2), tasks: 1, revision: null, recorded: false, software: "codex", model: "gpt-6-sol", effort: "high" },
      ], mixed: { ...metrics(2), tasks: 1 } }] };
    return json(route, view);
  });
  await page.route("**/api/ui/accounts", route => json(route, { accounts: [], policies: { codex: "sequential", claude: "sequential" }, usage: [] }));
  await page.route("**/api/ui/hosts", route => json(route, { hosts: [] }));
  await page.goto("/#/c/general");
  await expect(page.getByText("Starting the worker")).toBeVisible();
  await page.getByRole("button", { name: "Settings for Alpha Hive" }).first().click();
  await page.getByRole("button", { name: /^Worker templates/ }).click();
  const sheet = page.getByRole("dialog", { name: "Worker templates for Alpha Hive" });
  // Figures in tabular numbers, each with its label; on 3 tasks rework is a count.
  await expect(sheet.locator(".template-figures > div")).toHaveText(["tasks3", "accepted2", "rework1 of 3", "median to accept1 h 30 min",
    "blocks per task0.3"]);
  // Saved before profiles: Unmanaged, which warns and offers a profile.
  await expect(sheet.getByText("Unmanaged · brains cannot widen")).toBeVisible();
  // Only the statistics are checked here; the rest of the sheet is older UI.
  const axe = async (label: string, selectors: string[]) => {
    const builder = selectors.reduce((scan, selector) => scan.include(selector), new AxeBuilder({ page }))
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
    expect((await builder.analyze()).violations.map(v => `${label}: ${v.id} ${v.nodes.map(n => n.target.join(" ")).join(", ")}`)).toEqual([]);
  };
  await axe("template list statistics", [".template-stats-window", ".template-stats-line", ".template-card-title"]);
  // The comparison scrolls sideways in a narrow window: its region takes the keyboard focus.
  const compared = sheet.getByRole("region", { name: "Templates compared" });
  await expect(compared.getByRole("row", { name: /Claude/ })).toBeVisible();
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 360, height: size.height });
  await expect.poll(() => compared.evaluate(el => el.scrollWidth > el.clientWidth), { message: "wider than the sheet" }).toBe(true);
  await axe("template comparison, narrow", [".template-comparison-block"]);
  await compared.focus();
  await expect(compared).toBeFocused();
  await page.setViewportSize(size);
  await sheet.getByRole("combobox", { name: /^Statistics/ }).selectOption("all");
  await expect.poll(() => windows.at(-1)).toBe("all");
  await sheet.getByRole("button", { name: "Edit Codex" }).click();
  const stats = sheet.getByRole("region", { name: "Statistics", exact: true });
  await expect(stats.getByRole("row", { name: /Revision 2 \(current\)/ })).toBeVisible();
  await expect(stats.getByRole("row", { name: /Earlier launches · current settings/ })).toBeVisible();
  await expect(stats.getByRole("row", { name: /Several revisions/ })).toBeVisible();
  await expect(stats).toContainText("Environment 1 (1 estimated from their text).");
  await axe("template editor statistics", [".template-stats"]);
});

test("a template save refused from the top of the editor shows why beside Save, in view", async ({ page }) => {
  await install(page);
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.route(`**/api/ui/projects/${alpha.id}/worker-templates`, route => json(route, { templates: [template] }));
  await page.route(`**/api/ui/projects/${alpha.id}/worker-templates/stats?*`, route => json(route, { projectId: alpha.id, window: "30d",
    since: 1, computedAt: 2, accountUsage: { available: false, reason: "Not available." }, templates: [] } satisfies TemplateStatsView));
  await page.route("**/api/ui/worker-templates/tpl-codex", route =>
    json(route, { error: "The template changed since you opened it; reload it and try again" }, 409));
  await page.route("**/api/ui/accounts", route => json(route, { accounts: [], policies: { codex: "sequential", claude: "sequential" }, usage: [] }));
  await page.route("**/api/ui/hosts", route => json(route, { hosts: [] }));
  await page.goto("/#/c/general");
  await expect(page.getByText("Starting the worker")).toBeVisible();
  await page.getByRole("button", { name: "Settings for Alpha Hive" }).first().click();
  await page.getByRole("button", { name: /^Worker templates/ }).click();
  const sheet = page.getByRole("dialog", { name: "Worker templates for Alpha Hive" });
  await sheet.getByRole("button", { name: "Edit Codex" }).click();
  await expect(sheet.getByRole("textbox", { name: "Name", exact: true })).toBeInViewport();
  await expect(sheet.getByRole("region", { name: "Command preview" })).not.toBeInViewport();
  await sheet.getByRole("button", { name: "Save template" }).click();
  const alert = sheet.getByRole("alert");
  await expect(alert).toContainText("The template changed since you opened it");
  await expect(alert).toBeInViewport();
  await expect(sheet.getByRole("button", { name: "Save template" })).toBeInViewport();
});

test("project settings: the Permission maximum is a labelled select with its explanation, without axe violations", async ({ page }) => {
  await install(page);
  await page.goto("/#/c/general");
  await expect(page.getByText("Starting the worker")).toBeVisible();
  await page.getByRole("button", { name: "Settings for Alpha Hive" }).first().click();
  const maximum = page.getByRole("combobox", { name: "Permission maximum" });
  await expect(maximum).toHaveValue("read-only");
  await expect(page.locator("#project-permission-help")).toContainText("its brain asks you");
  // It limits brains only: Launch agent offers Human every profile (#468).
  await expect(page.locator("#project-permission-help")).toContainText("It limits brains only: in Launch agent you may pick any profile.");
  await maximum.selectOption("full");
  await expect(page.locator("#project-permission-help")).toContainText("Full included, without asking you");
  await expectNoAxeViolations(page, "project settings");
});
