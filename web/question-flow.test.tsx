import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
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
  constructor(readonly url: string) { SocketFixture.instances.push(this); }
  close() { this.closed = true; this.onclose?.(); }
  emit(type: string, payload: unknown) { this.onmessage?.({ data: JSON.stringify({ type, payload }) }); }
}

// The whole Human UI on a real hive, inside Hivemind.app: the server's live events reach the page as serve.ts
// forwards them, and the page's requests reach the hive's router.
test("mounted app: a question set arrives live with a notification, Human answers on the card, and the thread shows the answer", async t => {
  window.localStorage.clear(); window.sessionStorage.clear(); SocketFixture.instances = [];
  const dir = mkdtempSync(path.join(os.tmpdir(), "question-flow-"));
  const hive = new Hive(path.join(dir, "hive.db")), human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" });
  const channel = hive.channels.createChannel(brain.agent, { name: "release", type: "private" });
  markInboxRead(hive);
  window.happyDOM.setURL(`http://localhost/#/c/${channel.id}`);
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
  const forward = (["message", "question"] as const).map(type => [type, (payload: unknown) => { pending.push([type, payload]); }] as const);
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
  await act(async () => root.render(createElement(App)));
  await settle();
  const stream = () => host.querySelector("main.desk")!;
  assert.equal(stream().querySelector(".question-card"), null);

  // The brain asks while Human has the channel open: the card appears from the live event, with a macOS notice.
  const asked = hive.questions.ask(brain.agent, { channel: channel.id, questions: [
    { question: "Ship the release today?", header: "Release", options: [
      { label: "Ship", description: "Tag and publish now" }, { label: "Hold", description: "Wait for the fix" }] },
    { question: "Who should be told?", header: "Notify", multiSelect: true, options: [
      { label: "Support", description: "The support channel" }, { label: "Sales", description: "The sales channel" }] }] });
  await deliver();
  const card = () => stream().querySelector("section.question-card")!;
  assert.ok(card(), "the question set is drawn as a card");
  assert.match(card().querySelector(".tone-chip")!.textContent!, /Needs your answer/);
  assert.deepEqual(posted.filter(message => message.type === "notify"), [{ type: "notify", tag: asked.id,
    title: `${brain.agent.name} asks in #release`, body: "Ship the release today? (+1 more)", target: `#/c/${channel.id}` }]);

  // Human picks an option per question and submits.
  const option = (label: string) => {
    const row = Array.from(card().querySelectorAll("label")).find(item => item.querySelector("strong")?.textContent === label);
    assert.ok(row, label);
    return row.querySelector("input") as unknown as HTMLInputElement;
  };
  await act(async () => option("Hold").click());
  await act(async () => option("Support").click());
  await act(async () => option("Sales").click());
  await act(async () => { card().querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
  await settle();
  assert.deepEqual(pending.map(([type]) => type), ["message", "question"], "the hive publishes the answer and the answered set");
  await deliver();

  const stored = hive.messageQueries.getMessageById(asked.id).questionSet!;
  assert.deepEqual([stored.status, stored.answers], ["answered", [{ selected: ["Hold"] }, { selected: ["Support", "Sales"] }]]);
  assert.match(card().querySelector(".tone-chip")!.textContent!, /Answered/);
  assert.equal(card().querySelector("button[type=submit]"), null);
  assert.deepEqual(Array.from(card().querySelectorAll(".question-option.chosen strong")).map(item => item.textContent), ["Hold", "Support", "Sales"]);
  assert.equal(posted.filter(message => message.type === "notify").length, 1, "Human's own answer is not a notice");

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
  assert.equal(answer.querySelector(".card-id")!.textContent, `to #${asked.seq}`);
  assert.deepEqual(Array.from(answer.querySelectorAll("dl > div")).map(item => item.textContent), ["ReleaseHold", "NotifySupportSales"]);

  // The asking agent's wait has it; nothing waits for Human any more.
  const session = hive.delivery.openInboxSession(brain.agent, crypto.randomUUID());
  const mail = await hive.delivery.wait(brain.agent, 1, undefined, { sessionId: session, compact: true });
  assert.deepEqual(mail.mail!.map(item => item.questionAnswer?.answers), [[
    { header: "Release", selected: ["Hold"] }, { header: "Notify", selected: ["Support", "Sales"] }]]);
  assert.deepEqual(hive.questions.open(human), { items: [], hasMore: false });
});
