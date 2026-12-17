import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createApp } from "../src/server/app.ts";
import { Hive } from "../src/server/hive.ts";
import { markInboxRead } from "../src/server/test-fixtures.ts";
import { App } from "./App.tsx";
import type { NativeMessage } from "./native-bridge.ts";
import { resetTerminalHub } from "./use-terminal.ts";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, location: window.location,
  localStorage: window.localStorage, HTMLElement: window.HTMLElement,
  HTMLSelectElement: window.HTMLSelectElement, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
const { createRoot } = await import("react-dom/client");
after(() => window.happyDOM.close());

class SocketFixture {
  static instances: SocketFixture[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  // Like serve.ts, the server greets every connection with `hello`, which loads the snapshot.
  constructor(readonly url: string) {
    SocketFixture.instances.push(this);
    queueMicrotask(() => { if (!this.closed) { this.onopen?.(); this.emit("hello", null); } });
  }
  close() { this.closed = true; this.onclose?.(); }
  emit(type: string, payload: unknown) { this.onmessage?.({ data: JSON.stringify({ type, payload }) }); }
}

/**
 * The whole Human UI on a real hive, inside Hivemind.app: the server's live events reach the page as serve.ts
 * forwards them (when `deliver` says so), and the page's requests reach the hive's router.
 */
async function mount(t: TestContext, hive: Hive, hash: string, dir: string) {
  window.localStorage.clear(); window.sessionStorage.clear(); SocketFixture.instances = [];
  window.happyDOM.setURL(`http://localhost/${hash}`);
  const app = createApp(hive);
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    return app.request(url, init);
  });
  const nativeSocket = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: SocketFixture });
  const posted: NativeMessage[] = [];
  const page = window as typeof window & { webkit?: unknown };
  page.webkit = { messageHandlers: { hivemind: { postMessage: (message: NativeMessage) => { posted.push(structuredClone(message)); } } } };
  resetTerminalHub();
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  // What serve.ts forwards to every UI socket, delivered when the test says so.
  const pending: Array<[string, unknown]> = [];
  const forward = (["message", "question", "activity"] as const).map(type => [type, (payload: unknown) => { pending.push([type, payload]); }] as const);
  for (const [type, listener] of forward) hive.bus.on(type, listener);
  t.after(async () => {
    for (const [type, listener] of forward) hive.bus.off(type, listener);
    try { await act(async () => root.unmount()); }
    finally {
      host.remove(); delete page.webkit; resetTerminalHub(); hive.db.close(); rmSync(dir, { recursive: true, force: true });
      Object.assign(globalThis, { WebSocket: nativeSocket });
    }
  });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const deliver = async () => {
    await act(async () => { for (const [type, payload] of pending.splice(0)) SocketFixture.instances[0]!.emit(type, payload); });
    await settle();
  };
  /** Lets the page work (timers, requests) until `ready` holds. */
  const until = async (ready: () => boolean, what: string) => {
    for (let i = 0; i < 100 && !ready(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(ready(), what);
  };
  await act(async () => root.render(createElement(App)));
  await settle();
  return { host, posted, pending, settle, deliver, until };
}

const submitForm = (card: Element) => act(async () => {
  card.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
});

test("mounted app: a question set arrives live, Human answers on the card, and the thread shows the answer", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "question-flow-"));
  const hive = new Hive(path.join(dir, "hive.db")), human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" });
  const channel = hive.channels.createChannel(brain.agent, { name: "release", type: "private" });
  markInboxRead(hive);
  const { host, posted, pending, settle, deliver } = await mount(t, hive, `#/c/${channel.id}`, dir);
  const stream = () => host.querySelector("main.desk")!;
  assert.equal(stream().querySelector(".question-card"), null);

  // The brain asks while Human has the channel open: the card appears from the live event. The page raises no notice:
  // Hivemind Server notifies of a question set once, from Needs you (docs/needs-you.md#notifications).
  const asked = hive.questions.ask(brain.agent, { channel: channel.id, questions: [
    { question: "Ship the release today?", header: "Release", options: [
      { label: "Ship", description: "Tag and publish now" }, { label: "Hold", description: "Wait for the fix" }] },
    { question: "Who should be told?", header: "Notify", multiSelect: true, options: [
      { label: "Support", description: "The support channel" }, { label: "Sales", description: "The sales channel" }] }] });
  await deliver();
  const card = () => stream().querySelector("section.question-card")!;
  assert.ok(card(), "the question set is drawn as a card");
  assert.match(card().querySelector(".tone-chip")!.textContent!, /Needs your answer/);
  assert.deepEqual(posted.filter(message => message.type === "notify"), [], "no page notice for a question set");

  // Human picks an option per question and submits.
  const option = (label: string) => {
    const row = Array.from(card().querySelectorAll("label")).find(item => item.querySelector("strong")?.textContent === label);
    assert.ok(row, label);
    return row.querySelector("input") as unknown as HTMLInputElement;
  };
  await act(async () => option("Hold").click());
  await act(async () => option("Support").click());
  await act(async () => option("Sales").click());
  await submitForm(card());
  await settle();
  assert.deepEqual(pending.map(([type]) => type), ["message", "question"], "the hive publishes the answer and the answered set");
  await deliver();

  const stored = hive.messageQueries.getMessageById(asked.id).questionSet!;
  assert.deepEqual([stored.status, stored.answers], ["answered", [{ selected: ["Hold"] }, { selected: ["Support", "Sales"] }]]);
  assert.match(card().querySelector(".tone-chip")!.textContent!, /Answered/);
  assert.equal(card().querySelector("button[type=submit]"), null);
  assert.deepEqual(Array.from(card().querySelectorAll(".answer-grid > div")).map(item => item.textContent), ["ReleaseHold", "NotifySupportSales"],
    "a compact summary of the choices");
  assert.equal(posted.filter(message => message.type === "notify").length, 0, "Human's own answer is not a notice");

  // The answer is a reply in the set's thread: the root counts it, and the thread shows both cards.
  const replies = stream().querySelector<HTMLButtonElement>("button.replies");
  assert.ok(replies, "the answer is counted as a reply");
  assert.equal(replies.textContent, "1 reply");
  await act(async () => replies.click());
  await settle();
  const thread = host.querySelector("aside.thread")!;
  assert.ok(thread, "the thread opens");
  assert.match(thread.querySelector(".question-card .tone-chip")!.textContent!, /Answered/);
  const answer = thread.querySelector("section.question-answer")!;
  assert.ok(answer, "the answer is drawn as a summary");
  assert.equal(answer.querySelector(".card-id"), null, "no internal number");
  assert.equal(answer.textContent!.includes(`#${asked.seq}`), false);
  assert.deepEqual(Array.from(answer.querySelectorAll("dl.answer-grid > div")).map(item => item.textContent), ["ReleaseHold", "NotifySupportSales"]);

  // The asking agent's wait has it; nothing waits for Human any more.
  const session = hive.delivery.openInboxSession(brain.agent, crypto.randomUUID());
  const mail = await hive.delivery.wait(brain.agent, 1, undefined, { sessionId: session, compact: true });
  assert.deepEqual(mail.mail!.map(item => item.questionAnswer?.answers), [[
    { header: "Release", selected: ["Hold"] }, { header: "Notify", selected: ["Support", "Sales"] }]]);
  assert.deepEqual(hive.questions.open(human), { items: [], hasMore: false });
});

test("mounted app: a set answered in another window turns read-only on an older page of For you", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "question-flow-"));
  const hive = new Hive(path.join(dir, "hive.db")), human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" });
  markInboxRead(hive);
  const asked = hive.questions.ask(brain.agent, { questions: [{ question: "Ship the release today?", header: "Release",
    options: [{ label: "Ship", description: "Tag and publish now" }, { label: "Hold", description: "Wait for the fix" }] }] });
  // More than a page of newer activity: the set's entry is on the second page of Activity.
  for (let i = 0; i < 35; i++) hive.messages.postMessage(brain.agent, { channel: asked.channelId, body: `Status ${i}` });
  const { host, deliver, until } = await mount(t, hive, "#/inbox/acme/all", dir);
  const card = () => host.querySelector("section.question-card");
  const row = () => host.querySelector(`article.inbox-ask[aria-label="${brain.agent.name} asks you a question"]`);
  const older = () => Array.from(host.querySelectorAll("button.older")).find(button => button.textContent === "Load older activity");
  await until(() => Boolean(older()), "the first page of Activity is shown, with an older page");
  assert.equal(row(), null, "the set is not on the first page");
  await act(async () => (older() as unknown as HTMLButtonElement).click());
  // Open, the set is one line in For you: its card is answered in Needs you, or in its thread.
  await until(() => Boolean(row()), "the set's line is on the older page");
  assert.equal(card(), null);
  assert.match(row()!.textContent!, new RegExp(`^${brain.agent.name} asks you a question · Answer in Needs you · Mark read`));
  assert.ok(row()!.classList.contains("unread"));

  // Another window answers it; this one receives the live events as serve.ts forwards them.
  hive.questions.answer(human, asked.id, { answers: [{ selected: ["Hold"] }] });
  await deliver();
  await until(() => Boolean(card()), "answered, the set shows its card with the answer");
  assert.equal(row(), null);
  assert.match(card()!.querySelector(".tone-chip")!.textContent!, /Answered/, "the loaded older page takes the answered set");
  assert.equal(card()!.querySelector("button[type=submit]"), null);
  assert.deepEqual(Array.from(card()!.querySelectorAll(".answer-grid > div")).map(item => item.textContent), ["ReleaseHold"]);
  assert.equal(card()!.querySelector("input"), null, "nothing left to choose");
  // Answering read the set (the answer's receipt): the older page takes its read state too, not only the newest page.
  const entry = () => card()!.closest("article.inbox-item")!;
  await until(() => entry().classList.contains("read"), "the answered entry on the older page reads as read");
  assert.equal(entry().querySelector(".inbox-unread"), null, "no Unread mark");
  assert.equal(Array.from(entry().querySelectorAll("button")).some(button => button.textContent === "Mark read"), false, "no Mark read");
});

test("mounted app: For you lists an open authorization request in one line that leads to Needs you", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "question-flow-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const brain = hive.identity.join({ role: "brain" }).agent, worker = hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  const room = hive.channels.createChannel(brain, { name: "release", type: "public", memberNames: [worker.name] });
  markInboxRead(hive);
  hive.questions.ask(worker, { authorization: { action: "push_branch", request: "Push the importer branch" }, channel: room.id });
  const { host, until } = await mount(t, hive, "#/inbox/acme", dir);
  const row = () => host.querySelector(`article.inbox-ask[aria-label="${worker.name} asks for authorization"]`);
  await until(() => Boolean(row()), "the request is one line in For you");
  assert.match(row()!.textContent!, new RegExp(`^${worker.name} asks for authorization in #release · Answer in Needs you`));
  assert.equal(host.querySelector("main.desk section.question-card"), null, "its card is in Needs you and in the thread");
  const answer = Array.from(row()!.querySelectorAll("button")).find(button => button.textContent === "Answer in Needs you")!;
  await act(async () => (answer as unknown as HTMLButtonElement).click());
  await until(() => location.hash === "#/needs-you", "Needs you opens");
  await until(() => Boolean(host.querySelector(`main.desk article[aria-label="Authorization from ${worker.name}"]`)), "with the request");
});

test("mounted app: For you names the brain a request is still with and opens its thread; it counts with Needs you once it escalates", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "question-flow-"));
  const hive = new Hive(path.join(dir, "hive.db")), human = hive.identity.getAgent("human");
  const atlas = hive.identity.join({ role: "brain" }).agent, vega = hive.identity.join({ role: "brain" }).agent;
  const project = hive.projects.getProjectBySlug("acme");
  hive.authorization.update(human, project.id, { expectedRevision: 0, rules: [{ action: "push_branch", decision: "brain" }] });
  const general = hive.channels.getChannel("general", project.id);
  // Human starts a thread in #general; Atlas asks there, and Vega, who reads #general, decides (#542).
  const root = hive.messages.postMessage(human, { channel: general.id, body: "Ship the importer today" });
  markInboxRead(hive);
  const asked = hive.questions.ask(atlas, { authorization: { action: "push_branch", request: "Push the importer branch" },
    channel: general.id, threadId: root.id });
  assert.equal(asked.approver, vega.name);
  // Needs you does not hold it yet, so the badge has nothing to count once instead of twice.
  assert.equal(hive.reads.readSnapshot(human).questionUnread?.acme, 0);
  const { host, until } = await mount(t, hive, "#/inbox/acme", dir);
  const row = () => host.querySelector(`article.inbox-ask[aria-label="${atlas.name} asks for authorization"]`);
  await until(() => Boolean(row()), "the request is one line in For you");
  assert.match(row()!.textContent!, new RegExp(`^${atlas.name} asks for authorization in #general · Waiting for ${vega.name} · Open thread`));
  const buttons = () => Array.from(row()!.querySelectorAll("button")).map(button => button.textContent);
  assert.ok(!buttons().includes("Answer in Needs you"), "Needs you does not list it");
  const open = Array.from(row()!.querySelectorAll("button")).find(button => button.textContent === "Open thread")!;
  await act(async () => (open as unknown as HTMLButtonElement).click());
  await until(() => location.hash === `#/c/${encodeURIComponent(general.id)}/t/${encodeURIComponent(root.id)}`, "its thread opens");
  // Vega goes offline: the request escalates to Needs you, and counts once there.
  hive.identity.setOffline(vega.id);
  assert.equal(hive.questions.escalate(), 1);
  assert.equal(hive.reads.readSnapshot(human).questionUnread?.acme, 1);
});
