import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { UI_EVENTS, UI_USAGE_MAX_BATCH_COUNT, type UiEvent } from "../src/shared/ui-usage.ts";
import type { Sel } from "./selection.ts";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document });
after(() => window.happyDOM.close());
const { countCalls, flushUiUsage, routeEvents, setUiUsagePolicy, startUiUsage, trackUi, UI_USAGE_FLUSH_MS } = await import("./ui-usage.ts");
const { api } = await import("./api.ts");

// The page's side of the local UI usage counter (#477): counts by name, batched, nothing sent before it starts.

type Sent = { counts: Record<string, number>; keepalive: boolean };
let stop: (() => void) | null = null;
/** Starts sending; with a revision, as a page that has its snapshot (on at that revision). */
function start(revision: number | null = 0, revisions: number[] = []) {
  const sent: Sent[] = [];
  stop = startUiUsage(async ({ counts, revision }, { keepalive }) => { sent.push({ counts, keepalive }); revisions.push(revision); });
  if (revision !== null) setUiUsagePolicy({ enabled: true, revision });
  return sent;
}
afterEach(async () => {
  stop?.(); stop = null;
  // Drain what a test left, so the next one starts empty.
  const drain = startUiUsage(async () => {});
  setUiUsagePolicy({ enabled: true, revision: 0 });
  await flushUiUsage();
  drain();
});

test("counts wait in the page and go together; nothing is sent before the counter starts and knows the setting", async () => {
  trackUi("screen.search");
  trackUi("screen.search");
  await flushUiUsage();
  const revisions: number[] = [];
  const sent = start(null, revisions);
  trackUi("action.dm.close");
  await flushUiUsage();
  assert.equal(sent.length, 0, "nothing goes before the snapshot names the setting");
  setUiUsagePolicy({ enabled: true, revision: 4 });
  assert.equal(sent.length, 0, "starting sends nothing by itself");
  await flushUiUsage();
  assert.deepEqual(sent, [{ counts: { "screen.search": 2, "action.dm.close": 1 }, keepalive: false }],
    "what was counted before goes with the first batch");
  assert.deepEqual(revisions, [4], "a batch names the revision it was counted under");
  await flushUiUsage();
  assert.equal(sent.length, 1, "an empty batch is never sent");
  for (let i = 0; i < UI_USAGE_MAX_BATCH_COUNT + 5; i += 1) trackUi("screen.channel");
  await flushUiUsage();
  assert.deepEqual(sent[1]!.counts, { "screen.channel": UI_USAGE_MAX_BATCH_COUNT }, "one batch carries at most the server's cap");
});

test("a batch goes a few seconds after the first count, and at once when the page is hidden or left", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = start();
  trackUi("screen.needs-you");
  trackUi("screen.tasks");
  t.mock.timers.tick(UI_USAGE_FLUSH_MS - 1);
  await Promise.resolve();
  assert.deepEqual(sent, []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(sent, [{ counts: { "screen.needs-you": 1, "screen.tasks": 1 }, keepalive: false }]);
  trackUi("screen.settings");
  window.dispatchEvent(new window.Event("pagehide"));
  await Promise.resolve();
  assert.deepEqual(sent.at(-1), { counts: { "screen.settings": 1 }, keepalive: true }, "a page being left sends with keepalive");
  trackUi("screen.help");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  document.dispatchEvent(new window.Event("visibilitychange") as unknown as Event);
  await Promise.resolve();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  assert.deepEqual(sent.at(-1), { counts: { "screen.help": 1 }, keepalive: true });
  t.mock.timers.tick(UI_USAGE_FLUSH_MS);
  await Promise.resolve();
  assert.equal(sent.length, 3, "no timer is left behind");
});

test("off, the page counts nothing and drops what waited", async () => {
  const revisions: number[] = [];
  const sent = start(0, revisions);
  trackUi("screen.search");
  setUiUsagePolicy({ enabled: false, revision: 1 });
  trackUi("screen.channel");
  await flushUiUsage();
  assert.deepEqual(sent, []);
  setUiUsagePolicy({ enabled: true, revision: 2 });
  trackUi("screen.channel");
  await flushUiUsage();
  assert.deepEqual(sent, [{ counts: { "screen.channel": 1 }, keepalive: false }]);
  assert.deepEqual(revisions, [2]);
});

test("a change this page did not hear of drops what it counted under the older setting", async () => {
  const revisions: number[] = [];
  const sent = start(0, revisions);
  // Another window turned the counter off (revision 1) and on again (2); this one only hears the last of them.
  trackUi("screen.search");
  setUiUsagePolicy({ enabled: true, revision: 2 });
  await flushUiUsage();
  assert.deepEqual(sent, [], "it may have been counted while the counter was off");
  trackUi("screen.search");
  setUiUsagePolicy({ enabled: true, revision: 2 });
  await flushUiUsage();
  assert.deepEqual([sent, revisions], [[{ counts: { "screen.search": 1 }, keepalive: false }], [2]], "the same setting again keeps it");
});

test("a failed batch is dropped, never retried", async () => {
  let calls = 0;
  stop = startUiUsage(async () => { calls += 1; throw new Error("server restarting"); });
  setUiUsagePolicy({ enabled: true, revision: 0 });
  trackUi("screen.search");
  await flushUiUsage();
  await flushUiUsage();
  assert.equal(calls, 1);
});

const at = (sel: Sel, searching = false, channelType?: "dm" | "public"): { sel: Sel; searching: boolean; channelType?: "dm" | "public" } =>
  ({ sel, searching, channelType });

test("route changes open the screen of the new place, a thread opened in it and the search results", () => {
  const forYou = at({ kind: "inbox", project: "alpha" });
  assert.deepEqual(routeEvents(null, forYou), ["screen.for-you.unread"]);
  assert.deepEqual(routeEvents(forYou, at({ kind: "inbox", project: "alpha", box: "unread" })), [], "the same place again opens nothing");
  assert.deepEqual(routeEvents(forYou, at({ kind: "inbox", project: "alpha", box: "all" })), ["screen.for-you.activity"]);
  assert.deepEqual(routeEvents(forYou, at({ kind: "inbox", project: "beta" })), ["screen.for-you.unread"], "another project's");
  assert.deepEqual(routeEvents(forYou, at({ kind: "tasks", project: "alpha" })), ["screen.tasks"]);
  assert.deepEqual(routeEvents(forYou, at({ kind: "tasks", project: null })), ["screen.tasks.all"]);
  assert.deepEqual(routeEvents(forYou, at({ kind: "needs-you", project: null })), ["screen.needs-you"]);
  assert.deepEqual(routeEvents(forYou, at({ kind: "home", project: "alpha" })), ["screen.home"]);
  assert.deepEqual(routeEvents(forYou, at({ kind: "dms", project: "alpha" })), ["screen.dms"]);
  const general = at({ kind: "channel", id: "general" }, false, "public");
  assert.deepEqual(routeEvents(forYou, general), ["screen.channel"]);
  assert.deepEqual(routeEvents(general, at({ kind: "channel", id: "dm-1" }, false, "dm")), ["screen.dm"]);
  const thread = at({ kind: "channel", id: "general", thread: "t1" }, false, "public");
  assert.deepEqual(routeEvents(general, thread), ["screen.thread"], "a thread opened in the channel on screen");
  assert.deepEqual(routeEvents(thread, at({ kind: "channel", id: "general", thread: "t2" }, false, "public")), ["screen.thread"]);
  assert.deepEqual(routeEvents(thread, general), [], "closing the thread opens nothing");
  assert.deepEqual(routeEvents(forYou, thread), ["screen.channel", "screen.thread"], "a link to a thread opens both");
  assert.deepEqual(routeEvents(general, at({ kind: "channel", id: "general" }, true, "public")), ["screen.search"]);
  assert.deepEqual(routeEvents(at({ kind: "channel", id: "general" }, true, "public"), general), [], "closing the search opens nothing");
  for (const events of [routeEvents(null, thread), routeEvents(null, at({ kind: "dms", project: "x" }, true))])
    for (const event of events) assert.ok((UI_EVENTS as readonly string[]).includes(event), event);
});

test("countCalls counts each listed call by its arguments and makes it unchanged", async () => {
  const sent = start();
  const target = {
    archive: async (channel: string, archived: boolean) => `${channel}:${archived}`,
    load: async (channel: string) => channel,
  };
  countCalls(target, { archive: (_channel, archived) => archived ? "action.channel.archive" : null });
  assert.equal(await target.archive("general", true), "general:true");
  assert.equal(await target.archive("general", false), "general:false");
  assert.equal(await target.load("general"), "general");
  await flushUiUsage();
  assert.deepEqual(sent.map(batch => batch.counts), [{ "action.channel.archive": 1 }]);
});

test("the API counts Human's primary actions by name only, never what they carry", async t => {
  const sent = start();
  t.mock.method(globalThis, "fetch", async () => Response.json({}));
  await api.send("general", "a private message", null);
  await api.send("general", "a reply", "11111111-1111-4111-8111-111111111111");
  await api.controlTask("task", { requestId: crypto.randomUUID(), expectedRevision: 1, action: { type: "pause", mode: "hard" } });
  await api.controlTask("task", { requestId: crypto.randomUUID(), expectedRevision: 2, action: { type: "cancel", reason: "done" } });
  await api.setChannelArchived("general", false);
  await api.setAutoArchiveTaskChannels(true);
  await api.snapshot();
  await api.markMessagesSeen("general", null, [1]);
  await flushUiUsage();
  const counts: Partial<Record<UiEvent, number>> = { "action.message.send": 1, "action.thread.reply": 1, "action.task.pause.hard": 1,
    "action.task.cancel": 1, "action.channel.unarchive": 1, "action.settings.auto-archive.on": 1 };
  assert.deepEqual(sent.map(batch => batch.counts), [counts], "loads and read marks are not actions");
  assert.ok(!JSON.stringify(sent).includes("private"));
});
