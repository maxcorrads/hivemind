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
  const state: { saved: AuthorizationRules; puts: Array<{ expectedRevision: number; rules: AuthorizationRule[] }> } =
    { saved: { projectId: hive.id, revision: 0, updatedAt: null, rules: [] }, puts: [] };
  await page.route("**/api/**", route => json(route, { error: "Unmocked browser fixture request" }, 501));
  await page.route("**/api/ui/session", route => json(route, { ok: true }));
  await page.route("**/api/ui/snapshot", route => json(route, snap));
  await page.route("**/api/ui/read-state", route => json(route, reads));
  await page.route("**/api/ui/nav-status", route => json(route, { agentWork: {} }));
  await page.route("**/api/ui/channels/*/tasks", route => json(route, { items: [], hasMore: false }));
  await page.route("**/api/ui/channels/*/messages*", route => json(route, { channel: room, threadId: null, messages: [],
    hasOlder: false, hasNewer: false, threads: [], replyCounts: {}, snapshotSeq: 0, firstUnreadSeq: null, cursors: {} } satisfies ChannelPayload));
  // The sheet reads and saves by the project's id, never its slug (a new project could take the slug).
  await page.route(`**/api/ui/projects/${hive.id}/authorization-rules`, async route => {
    if (route.request().method() === "GET") return json(route, { rules: state.saved });
    const body = route.request().postDataJSON() as { expectedRevision: number; rules: AuthorizationRule[] };
    state.puts.push(body);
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

test("Human adds authorization rules from Project settings, saves them, and the sheet passes accessibility checks", async ({ page }) => {
  const state = await install(page);
  await page.goto("/#/c/room");
  await page.getByRole("button", { name: "Settings for Alpha" }).first().click();
  await page.getByRole("button", { name: "Authorization rules…" }).click();
  const sheet = page.getByRole("dialog", { name: "Authorization rules for Alpha" });
  await expect(sheet).toContainText("Nothing is allowed by default");
  await expect(sheet).toContainText("No rules: agents ask you before they merge");
  await expectNoAxeViolations(page, "authorization rules, empty");

  await sheet.getByRole("button", { name: "Add rule" }).click();
  const merge = sheet.getByRole("region", { name: "Rule 1: Merge a pull request" });
  await merge.getByRole("checkbox", { name: "Only when its CI checks are green" }).check();
  await sheet.getByRole("button", { name: "Add rule" }).click();
  const push = sheet.getByRole("region", { name: "Rule 2: Push to a branch other than the default branch" });
  await push.getByText("Ask me").click();
  await sheet.getByRole("button", { name: "Add rule" }).click();
  // The third decision (#467): the brain that assigned the task approves in Human's place.
  const pullRequest = sheet.getByRole("region", { name: "Rule 3: Open or update a pull request" });
  await pullRequest.getByText("Brain approves").click();
  await expect(pullRequest.getByRole("radio", { name: "Brain approves" })).toBeChecked();
  await expect(sheet).toContainText("Brain approves: a worker asks the brain that assigned its task");
  await sheet.getByRole("button", { name: "Add rule" }).click();
  const fourth = sheet.getByRole("region", { name: /^Rule 4/ });
  await fourth.getByRole("combobox", { name: "Action" }).selectOption("custom");
  await expect(sheet.getByRole("button", { name: "Save rules" })).toBeDisabled();
  await fourth.getByRole("textbox", { name: "Rule, in your words" }).fill("Rerun a flaky CI job");
  await expectNoAxeViolations(page, "authorization rules, editing");
  await sheet.getByRole("button", { name: "Save rules" }).click();

  await expect.poll(() => state.puts).toEqual([{ expectedRevision: 0, rules: [
    { action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: false },
    { action: "push_branch", decision: "ask" },
    { action: "open_pull_request", decision: "brain" },
    { action: "custom", decision: "allow", text: "Rerun a flaky CI job" },
  ] }]);
  await expect(sheet.getByRole("status")).toContainText("the next time they read their standing orders");
});
