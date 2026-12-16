import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "./fixtures.ts";

import { pullRequestBody, type PullRequestEvent } from "../../src/shared/pull-requests.ts";
import type { Agent, Channel, Message, Project } from "../../src/shared/types.ts";
import type { ChannelPayload, Snapshot } from "../../web/api.ts";

// A watched pull request's reports (#466, docs/pull-requests.md): the system lines in a task's channel, in a real browser.
const agent = (id: string, name: string, role: Agent["role"]): Agent => ({ id, name, role, seniority: null, focus: null,
  online: true, lastSeenAt: 1, createdAt: 1, projectId: null, project: null });
const human = agent("human", "Human", "human"), atlas = agent("atlas", "Atlas", "brain"), forge = agent("forge", "Forge", "worker");
const hive: Project = { id: "project-alpha", slug: "alpha", name: "Alpha", worktree: null, createdAt: 1 };
const room: Channel = { id: "room", name: "importer", type: "private", topic: null, createdBy: "atlas", createdAt: 1,
  memberIds: ["human", "atlas", "forge"], projectId: hive.id, project: hive.slug };
const now = Date.now();
const base = { watchId: "w1", repo: "Alpha/atlas", number: 12, url: "https://github.com/Alpha/atlas/pull/12", watching: true };
const events: PullRequestEvent[] = [
  { ...base, kind: "checks_failed", head: "0123456", checks: { total: 3, failed: 1, failedNames: ["lint"] } },
  { ...base, kind: "review", reviews: [{ author: "octocat", state: "CHANGES_REQUESTED" }] },
  { ...base, kind: "merged", watching: false },
];
const plain: Message = { id: "m1", seq: 1, channelId: room.id, threadId: null, authorId: forge.id, authorName: forge.name,
  authorRole: forge.role, body: "Pushed the importer; waiting for CI with watch_pr.", kind: "chat", control: null, mentions: [],
  createdAt: now - 300_000 };
const notices: Message[] = events.map((event, index) => ({ id: `n${index}`, seq: index + 2, channelId: room.id, threadId: null,
  authorId: "human", authorName: "Human", authorRole: "human", body: pullRequestBody(event), kind: "system", control: null,
  eventType: event.kind === "merged" ? "progress" : "action_required", mentions: [], recipientIds: ["forge", "atlas"],
  createdAt: now - 200_000 + index * 60_000, pullRequest: event }));

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function install(page: Page) {
  const reads = { readInstance: "pull-requests-fixture", readRevision: 0, readSeq: 4, unread: {}, mentions: [],
    mentionsHasMore: false, mentionCounts: {} };
  const snap: Snapshot = { ...reads, you: human, projects: [hive], agents: [human, atlas, forge], channels: [room], queued: {} };
  await page.route("**/api/**", route => json(route, { error: "Unmocked browser fixture request" }, 501));
  await page.route("**/api/ui/session", route => json(route, { ok: true }));
  await page.route("**/api/ui/snapshot", route => json(route, snap));
  await page.route("**/api/ui/read-state", route => json(route, reads));
  await page.route("**/api/ui/nav-status", route => json(route, { agentWork: {} }));
  await page.route("**/api/ui/read", route => json(route, reads));
  await page.route("**/api/ui/channels/*/tasks", route => json(route, { items: [], hasMore: false }));
  await page.route("**/api/ui/channels/*/messages*", route => json(route, { channel: room, threadId: null, messages: [plain, ...notices],
    hasOlder: false, hasNewer: false, threads: [], replyCounts: {}, snapshotSeq: 4, firstUnreadSeq: null,
    cursors: { before: 1, after: 4 } } satisfies ChannelPayload));
  await page.routeWebSocket("**/ws", socket => {
    socket.send(JSON.stringify({ type: "hello", payload: null, streamId: "pull-requests", sequence: 1 }));
  });
}

test("each report of a watched pull request is a system line with its tone and a link that opens the pull request", async ({ page }) => {
  await install(page);
  await page.goto("/#/c/room");
  const lines = page.locator("article.msg.sys");
  await expect(lines).toHaveCount(3);
  await expect(lines.nth(0)).toContainText("Pull request Alpha/atlas#12: checks failed (1 of 3) on 0123456: lint.");
  await expect(lines.nth(1)).toContainText("octocat requested changes");
  await expect(lines.nth(2)).toContainText("was merged. Hivemind no longer watches it.");
  await expect(lines.nth(0).locator(".pr-icon")).toHaveClass(/tone-bad/);
  await expect(lines.nth(1).locator(".pr-icon")).toHaveClass(/tone-warn/);
  await expect(lines.nth(2).locator(".pr-icon")).toHaveClass(/tone-ok/);
  const link = lines.nth(0).getByRole("link", { name: "Open pull request Alpha/atlas#12" });
  await expect(link).toHaveAttribute("href", "https://github.com/Alpha/atlas/pull/12");
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noreferrer noopener");
  // A report is no chat: no reactions, no thread button.
  await expect(lines.nth(0).getByRole("toolbar")).toHaveCount(0);

  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(violations.map(v => `${v.id} (${v.nodes.length}) ${v.nodes.map(n => n.target.join(" ")).slice(0, 3).join(", ")}`)).toEqual([]);
});
