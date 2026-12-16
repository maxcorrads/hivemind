import { expect, test, type Page, type Route } from "./fixtures.ts";

import type { ReadSnapshot } from "../../src/shared/read-state.ts";
import type { Agent, Channel, Project } from "../../src/shared/types.ts";
import type { Snapshot } from "../../web/api.ts";

// Unread badges that mean something (#461): a number only for For you, bold with a dot for other unread messages,
// and a muted channel with neither, in a real browser.
const agent = (id: string, name: string, role: Agent["role"], extra: Partial<Agent> = {}): Agent => ({ id, name, role,
  seniority: role === "worker" ? "mid" : null, focus: null, online: true, lastSeenAt: 1, createdAt: 1, projectId: "project-alpha",
  project: "alpha", ...extra });
const human = agent("human", "Human", "human", { projectId: null, project: null });
const atlas = agent("atlas", "Atlas", "brain");
const alpha: Project = { id: "project-alpha", slug: "alpha", name: "Alpha", worktree: null, createdAt: 1 };
const channel = (id: string, type: Channel["type"] = "public", memberIds = ["human", "atlas"]): Channel => ({ id, name: id, type,
  topic: null, createdBy: "human", createdAt: 1, memberIds, projectId: alpha.id, project: alpha.slug });
const general = channel("general"), build = channel("build"), noisy = channel("noisy"), dm = { ...channel("dm-atlas", "dm"), name: "Atlas" };

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function install(page: Page) {
  let revision = 0, muted = [noisy.id];
  const reads = (): ReadSnapshot => ({ readInstance: "badges-fixture", readRevision: revision, readSeq: 9,
    unread: { general: 3, build: 2, noisy: 5, "dm-atlas": 1 }, forYou: { general: 1, "dm-atlas": 1 }, mutedChannelIds: muted,
    mentions: [], mentionsHasMore: false, mentionCounts: { alpha: 2 } });
  const state = { mutes: [] as string[], jumps: [] as string[] };
  await page.route("**/api/**", route => json(route, { error: "Unmocked browser fixture request" }, 501));
  await page.route("**/api/ui/session", route => json(route, { ok: true }));
  await page.route("**/api/ui/snapshot", route => json(route, { ...reads(), you: human, projects: [alpha], agents: [human, atlas],
    channels: [general, build, noisy, dm], queued: {} } satisfies Snapshot));
  await page.route("**/api/ui/read-state", route => json(route, reads()));
  await page.route("**/api/ui/nav-status", route => json(route, { agentWork: {} }));
  await page.route("**/api/ui/channels/*/mute", route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-2)!), on = route.request().method() === "POST";
    state.mutes.push(`${on ? "mute" : "unmute"} ${id}`);
    muted = on ? [...new Set([...muted, id])] : muted.filter(other => other !== id);
    revision++;
    return json(route, { ...reads(), muted: on });
  });
  await page.route("**/api/ui/channels/*/last-unread*", route => {
    state.jumps.push(new URL(route.request().url()).pathname.split("/").at(-2)! + new URL(route.request().url()).search);
    return json(route, { target: null });
  });
  await page.routeWebSocket("**/ws", socket => {
    socket.send(JSON.stringify({ type: "hello", payload: null, streamId: "badges", sequence: 1 }));
  });
  return state;
}

test("sidebar rows number only For you, dot other unread messages, and a muted channel shows neither", async ({ page }) => {
  const state = await install(page);
  await page.goto("/#/inbox/alpha");
  const sidebar = page.locator("aside.rail");
  const row = (name: string) => sidebar.locator(".nav").filter({ has: page.getByRole("button", { name: new RegExp(`^# ${name}`) }) });

  await expect(row("general")).toHaveClass(/\bunread\b/);
  await expect(sidebar.getByRole("button", { name: "Jump to the latest message for you in general (1 for you)" })).toHaveText("1");
  await expect(row("build")).toHaveClass(/\bunread\b/);
  const dot = sidebar.getByRole("button", { name: "Jump to last unread message in build (2 unread)" });
  await expect(dot.locator(".unread-dot")).toBeVisible();
  await expect(dot).not.toContainText(/\d/);
  await expect(row("noisy")).not.toHaveClass(/\bunread\b/);
  await expect(sidebar.getByRole("button", { name: "# noisy, muted" })).toBeVisible();
  await expect(row("noisy").locator(".unread-jump")).toHaveCount(0);
  await expect(sidebar.getByRole("button", { name: "Jump to the latest message for you in Atlas (1 for you)" })).toHaveText("1");
  await expect(sidebar.getByRole("button", { name: /^For you/ })).toContainText("2");

  // The number jumps to what is For you; the dot to the newest unread message.
  await sidebar.getByRole("button", { name: "Jump to the latest message for you in general (1 for you)" }).click();
  await dot.click();
  await expect.poll(() => state.jumps).toEqual(["general?forYou=1", "build"]);

  // Muting from the channel's ··· menu drops its bold and dot at once; unmuting brings them back.
  await sidebar.getByRole("button", { name: "Channel actions for build" }).click();
  await page.getByRole("menuitem", { name: "Mute channel" }).click();
  await expect(row("build")).not.toHaveClass(/\bunread\b/);
  await expect(dot).toHaveCount(0);
  await sidebar.getByRole("button", { name: "Channel actions for noisy" }).click();
  await page.getByRole("menuitem", { name: "Unmute channel" }).click();
  await expect(row("noisy")).toHaveClass(/\bunread\b/);
  await expect(sidebar.getByRole("button", { name: "Jump to last unread message in noisy (5 unread)" })).toBeVisible();
  expect(state.mutes).toEqual(["mute build", "unmute noisy"]);
});
