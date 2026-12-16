import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, useState } from "react";
import type { Agent, Channel, Message } from "../src/shared/types.ts";
import type { ChannelPayload } from "./api.ts";

// The channel desk on its own, against a stubbed API: where Mark unread puts the "New messages" divider, which shown
// roots it asks about after a task or job event, and a DM header's open-task count.

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  HTMLElement: window.HTMLElement, MutationObserver: window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) });
const { createRoot } = await import("react-dom/client");
const { ChannelDesk } = await import("./ChannelDesk.tsx");
const { api } = await import("./api.ts");
after(() => window.happyDOM.close());

const agent = (name: string, patch: Partial<Agent> = {}): Agent =>
  ({ id: name.toLowerCase(), name, role: "brain", seniority: null, focus: null, online: true, lastSeenAt: 0, createdAt: 0,
    projectId: "p1", project: "acme", ...patch });
const human = agent("Human", { role: "human", projectId: null, project: null }), atlas = agent("Atlas");
const room: Channel = { id: "c1", name: "build", type: "public", topic: null, createdBy: "human", createdAt: 0, memberIds: ["human", "atlas"],
  projectId: "p1", project: "acme" };
const dm: Channel = { ...room, id: "dm1", name: "Atlas", type: "dm" };
const message = (seq: number, channelId = room.id): Message => ({ id: `m${seq}`, seq, channelId, threadId: null, authorId: "atlas",
  authorName: "Atlas", authorRole: "brain", body: `Message ${seq}`, kind: "chat", control: null, mentions: [], createdAt: 1_780_000_000_000 + seq });
const payload = (channel: Channel, count: number): ChannelPayload => ({ channel, threadId: null,
  messages: Array.from({ length: count }, (_, i) => message(i + 1, channel.id)), threads: [], replyCounts: {}, snapshotSeq: count,
  hasOlder: false, hasNewer: false, firstUnreadSeq: null });
const ref = <T,>(current: T) => ({ current });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

const restores: Array<() => void> = [];
/** Replaces one API call for this test. */
function stub<K extends keyof typeof api>(name: K, value: typeof api[K]) {
  const original = api[name];
  api[name] = value;
  restores.push(() => { api[name] = original; });
}
let unmounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of unmounts.reverse()) unmount();
  unmounts = [];
  for (const restore of restores.splice(0).reverse()) restore();
  document.body.innerHTML = "";
});

type Props = { channelTick: number; settledTick: number };
/** The desk over a pane it owns, as App's channel pane does; `controls` reads the pane and changes the ticks. */
async function mountDesk(channel: Channel, count: number, onMarkUnread: (channelId: string, seq: number) => Promise<number | null | undefined>) {
  const errors: string[] = [];
  const controls = { pane: null as ChannelPayload | null, set: (_props: Partial<Props>) => {} };
  function Harness() {
    const [pane, setPane] = useState<ChannelPayload | null>(() => payload(channel, count));
    const [props, setProps] = useState<Props>({ channelTick: 0, settledTick: 0 });
    controls.pane = pane;
    controls.set = (next) => setProps(current => ({ ...current, ...next }));
    return <ChannelDesk channelId={channel.id} activeChannel={channel} agents={[human, atlas]} projectAgents={[human, atlas]}
      channel={{ pane, setPane, channelStream: ref(null), channelJournal: ref(null), loadChannel: async () => {} } as never}
      threadPaneId={null} stickBottom={ref(true)} threadOpenAnchor={ref(null)} go={() => {}} {...props}
      onInvite={() => {}} compose={{ sendChannel: async () => true } as never} onMarkUnread={onMarkUnread}
      setErr={error => errors.push(error)} onBack={() => {}} />;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  await act(async () => root.render(createElement(Harness)));
  unmounts.push(() => act(() => root.unmount()));
  return { host: host as unknown as HTMLElement, controls, errors };
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("only the latest Mark unread places the New messages divider; a refused one puts it back", async () => {
  const answers: Array<ReturnType<typeof deferred<number | null | undefined>>> = [];
  const { host, controls, errors } = await mountDesk(room, 4, () => { const answer = deferred<number | null | undefined>(); answers.push(answer); return answer.promise; });
  const markUnread = (seq: number) => act(async () =>
    host.querySelector<HTMLButtonElement>(`article[data-message-seq="${seq}"] button[aria-label="Mark unread"]`)!.click());
  const divider = () => controls.pane?.firstUnreadSeq;

  await markUnread(2);
  await markUnread(3);
  assert.equal(divider(), 3, "the divider moves at once");
  // The later Mark unread is answered first; the earlier one's late answer is obsolete.
  await act(async () => answers[1]!.resolve(4));
  assert.equal(divider(), 4, "where the server puts it");
  await act(async () => answers[0]!.resolve(2));
  assert.equal(divider(), 4, "an earlier Mark unread answered later moves nothing");
  // An answer the read state already passed (undefined) leaves the divider where it is.
  await markUnread(1);
  await act(async () => answers[2]!.resolve(undefined));
  assert.equal(divider(), 1);
  // A refused Mark unread puts the divider back where it was.
  await markUnread(2);
  assert.equal(divider(), 2);
  await act(async () => answers[3]!.reject(new Error("Server unavailable")));
  assert.equal(divider(), 1);
  assert.deepEqual(errors, ["Error: Server unavailable"]);
});

test("a task or job event asks about every shown root, in batches the server takes", async () => {
  const asked: string[][] = [], signals: AbortSignal[] = [];
  stub("settledThreads", async (rootIds, signal) => {
    asked.push(rootIds); signals.push(signal!);
    // The oldest root shown is a settled task thread; one that was is not any more.
    return { settledThreadIds: rootIds.filter(id => id === "m1") };
  });
  const { controls } = await mountDesk(room, 1_001, async () => null);
  await act(async () => controls.set({ settledTick: 1 }));
  await settle();
  assert.deepEqual(asked.map(roots => roots.length), [500, 500, 1]);
  assert.deepEqual(asked.flat(), controls.pane!.messages.map(m => m.id), "every shown root, once");
  assert.deepEqual(controls.pane!.settledThreadIds, ["m1"], "an older root beyond the newest 500 is drawn settled");
  // A newer event cancels every batch of the one before.
  await act(async () => controls.set({ settledTick: 2 }));
  assert.ok(signals.slice(0, 3).every(signal => signal.aborted));
  await settle();
});

test("a DM header drops its open-task count when it cannot be read again, not when a newer request replaced it", async () => {
  let answer: () => Promise<{ items: []; hasMore: false; open: number }> = async () => ({ items: [], hasMore: false, open: 1 });
  stub("channelTasks", (async () => answer()) as unknown as typeof api.channelTasks);
  const { host, controls } = await mountDesk(dm, 1, async () => null);
  const count = () => host.querySelector("button.dm-tasks")?.textContent ?? null;
  await settle();
  assert.equal(count(), "1 open task");
  // The last task closed, and the refresh fails: the header must not keep advertising it.
  answer = async () => { throw new Error("Server unavailable"); };
  await act(async () => controls.set({ channelTick: 1 }));
  await settle();
  assert.equal(count(), null);
  // A request a newer one replaced (aborted) leaves the newer answer alone.
  const slow = deferred<{ items: []; hasMore: false; open: number }>();
  answer = () => slow.promise;
  await act(async () => controls.set({ channelTick: 2 }));
  answer = async () => ({ items: [], hasMore: false, open: 2 });
  await act(async () => controls.set({ channelTick: 3 }));
  await settle();
  assert.equal(count(), "2 open tasks");
  await act(async () => slow.reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  await settle();
  assert.equal(count(), "2 open tasks");
});
