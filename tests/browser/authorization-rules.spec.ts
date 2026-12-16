import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "./fixtures.ts";

import type { AuthorizationRule, AuthorizationRules } from "../../src/shared/authorization.ts";
import type { Agent, Channel, Project } from "../../src/shared/types.ts";
import type { ChannelPayload, Snapshot } from "../../web/api.ts";

// Per-project authorization rules (#425), with the brain approves decision (#467): the settings sheet in a real browser.
const human: Agent = { id: "human", name: "Human", role: "human", seniority: null, focus: null, online: true, lastSeenAt: 1,
  createdAt: 1, projectId: null, project: null };
const hive: Project = { id: "project-alpha", slug: "alpha", name: "Alpha", worktree: null, createdAt: 1 };
const room: Channel = { id: "room", name: "release", type: "private", topic: null, createdBy: "human", createdAt: 1,
  memberIds: ["human"], projectId: hive.id, project: hive.slug };

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function install(page: Page) {
  const reads = { readInstance: "authorization-fixture", readRevision: 0, readSeq: 0, unread: {}, mentions: [],
    mentionsHasMore: false, mentionCounts: {} };
  const snap: Snapshot = { ...reads, you: human, projects: [hive], agents: [human], channels: [room], queued: {} };
  const state: { saved: AuthorizationRules; puts: Array<{ expectedRevision: number; rules: AuthorizationRule[] }>; refuse: boolean } =
    { saved: { projectId: hive.id, revision: 0, updatedAt: null, rules: [] }, puts: [], refuse: false };
  await page.route("**/api/**", route => json(route, { error: "Unmocked browser fixture request" }, 501));
  await page.route("**/api/ui/session", route => json(route, { ok: true }));
  await page.route("**/api/ui/snapshot", route => json(route, snap));
  await page.route("**/api/ui/read-state", route => json(route, reads));
  await page.route("**/api/ui/nav-status", route => json(route, { agentWork: {} }));
  await page.route("**/api/ui/channels/*/tasks", route => json(route, { items: [], hasMore: false }));
  await page.route("**/api/ui/channels/*/messages*", route => json(route, { channel: room, threadId: null, messages: [],
    hasOlder: false, hasNewer: false, replyCounts: {}, snapshotSeq: 0, firstUnreadSeq: null, cursors: {} } satisfies ChannelPayload));
  // The sheet reads and saves by the project's id, never its slug (a new project could take the slug).
  await page.route(`**/api/ui/projects/${hive.id}/authorization-rules`, async route => {
    if (route.request().method() === "GET") return json(route, { rules: state.saved });
    const body = route.request().postDataJSON() as { expectedRevision: number; rules: AuthorizationRule[] };
    state.puts.push(body);
    if (state.refuse) return json(route, { error: "The authorization rules changed since you opened them; reload them and try again" }, 409);
    state.saved = { projectId: hive.id, revision: body.expectedRevision + 1, updatedAt: Date.now(), rules: body.rules };
    return json(route, { rules: state.saved });
  });
  await page.routeWebSocket("**/ws", socket => {
    socket.send(JSON.stringify({ type: "hello", payload: null, streamId: "authorization", sequence: 1 }));
  });
  return state;
}

async function expectNoAxeViolations(page: Page, label: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(violations.map(v => `${label}: ${v.id} (${v.nodes.length}) ${v.nodes.map(n => n.target.join(" ")).slice(0, 3).join(", ")}`))
    .toEqual([]);
}

test("Human sets authorization rules from Project settings, saves them, and the sheet passes accessibility checks", async ({ page }) => {
  const state = await install(page);
  await page.goto("/#/c/room");
  await page.getByRole("button", { name: "Settings for Alpha" }).first().click();
  await page.getByRole("button", { name: /^Authorization rules/ }).click();
  const sheet = page.getByRole("dialog", { name: "Authorization rules for Alpha" });
  await expect(sheet).toContainText("Nothing is allowed by default");
  // One row per catalog action, Ask me until allowed; Save waits for a change.
  const decision = (label: string) => sheet.getByRole("radiogroup", { name: label, exact: true });
  await expect(decision("Merge a pull request").getByRole("radio", { name: "Ask me" })).toBeChecked();
  await expect(sheet.getByRole("button", { name: "Save rules" })).toBeDisabled();
  await expectNoAxeViolations(page, "authorization rules, empty");

  await decision("Merge a pull request").getByText("Allowed").click();
  await sheet.getByRole("checkbox", { name: "Only when its CI checks are green" }).check();
  // The third decision (#467): the brain that assigned the task approves in Human's place.
  await decision("Open or update a pull request").getByText("Brain approves").click();
  await expect(decision("Open or update a pull request").getByRole("radio", { name: "Brain approves" })).toBeChecked();
  await expect(sheet).toContainText("Brain approves: a worker asks the brain that assigned its task");
  await sheet.getByRole("button", { name: "Add custom rule" }).click();
  await expect(sheet.getByRole("button", { name: "Save rules" })).toBeDisabled();
  // A new custom rule asks first; Human allows this one.
  await expect(decision("Custom rule 1").getByRole("radio", { name: "Ask me" })).toBeChecked();
  await sheet.getByRole("textbox", { name: "Custom rule 1, in your words" }).fill("Rerun a flaky CI job");
  await decision("Custom rule 1").getByText("Allowed").click();
  await sheet.getByRole("button", { name: "Add custom rule" }).click();
  await sheet.getByRole("textbox", { name: "Custom rule 2, in your words" }).fill("Change a database migration");
  await expectNoAxeViolations(page, "authorization rules, editing");

  // Closing with unsaved changes asks first.
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  const discard = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  await expect(discard).toBeVisible();
  await discard.getByRole("button", { name: "Keep editing" }).click();
  await expect(discard).toHaveCount(0);

  // Save stays in the sheet's footer, in view however long the list.
  const save = sheet.getByRole("button", { name: "Save rules" });
  await expect(save).toBeInViewport();
  await save.click();
  // Every action's row is saved, Ask me as Ask first; the rule typed as an action alone asks.
  await expect.poll(() => state.puts).toEqual([{ expectedRevision: 0, rules: [
    { action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: false },
    { action: "push_branch", decision: "ask" },
    { action: "open_pull_request", decision: "brain" },
    { action: "deploy_non_production", decision: "ask" },
    { action: "custom", decision: "allow", text: "Rerun a flaky CI job" },
    { action: "custom", decision: "ask", text: "Change a database migration" },
  ] }]);
  await expect(sheet.getByRole("status")).toContainText("Saved. Running agents read the new rules the next time they read their standing orders");
  await expect(save).toBeDisabled();
  await expectNoAxeViolations(page, "authorization rules, saved");
  // Nothing unsaved: Close closes at once.
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(sheet).toHaveCount(0);
});

test("a save refused from the bottom of the rules shows why beside Save, with Reload the rules in view", async ({ page }) => {
  const state = await install(page);
  await page.setViewportSize({ width: 1280, height: 560 });
  await page.goto("/#/c/room");
  await page.getByRole("button", { name: "Settings for Alpha" }).first().click();
  await page.getByRole("button", { name: /^Authorization rules/ }).click();
  const sheet = page.getByRole("dialog", { name: "Authorization rules for Alpha" });
  for (const index of [1, 2, 3, 4]) {
    await sheet.getByRole("button", { name: "Add custom rule" }).click();
    await sheet.getByRole("textbox", { name: `Custom rule ${index}, in your words` }).fill(`Change migration ${index}`);
  }
  await expect(sheet.getByRole("heading", { name: "Actions" })).not.toBeInViewport();
  state.refuse = true;
  await sheet.getByRole("button", { name: "Save rules" }).click();
  const alert = sheet.getByRole("alert");
  await expect(alert).toContainText("changed since you opened them");
  await expect(alert).toBeInViewport();
  await expect(alert.getByRole("button", { name: "Reload the rules" })).toBeInViewport();
  await expectNoAxeViolations(page, "authorization rules, refused");
});
