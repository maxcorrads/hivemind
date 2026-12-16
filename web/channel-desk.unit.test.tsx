import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, useState } from "react";
import type { Agent, Channel, Message } from "../src/shared/types.ts";
import type { ChannelPayload } from "./api.ts";

// The channel desk on its own, against a stubbed API: where Mark unread puts the "New messages" divider.

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  HTMLElement: window.HTMLElement, MutationObserver: window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) });
const { createRoot } = await import("react-dom/client");
const { ChannelDesk } = await import("./ChannelDesk.tsx");
after(() => window.happyDOM.close());

const agent = (name: string, patch: Partial<Agent> = {}): Agent =>
  ({ id: name.toLowerCase(), name, role: "brain", seniority: null, focus: null, online: true, lastSeenAt: 0, createdAt: 0,
    projectId: "p1", project: "acme", ...patch });
const human = agent("Human", { role: "human", projectId: null, project: null }), atlas = agent("Atlas");
const room: Channel = { id: "c1", name: "build", type: "public", topic: null, createdBy: "human", createdAt: 0, memberIds: ["human", "atlas"],
  projectId: "p1", project: "acme" };
const message = (seq: number, channelId = room.id): Message => ({ id: `m${seq}`, seq, channelId, threadId: null, authorId: "atlas",
  authorName: "Atlas", authorRole: "brain", body: `Message ${seq}`, kind: "chat", control: null, mentions: [], createdAt: 1_780_000_000_000 + seq });
const payload = (channel: Channel, count: number): ChannelPayload => ({ channel, threadId: null,
  messages: Array.from({ length: count }, (_, i) => message(i + 1, channel.id)), threads: [], replyCounts: {}, snapshotSeq: count,
  hasOlder: false, hasNewer: false, firstUnreadSeq: null });
const ref = <T,>(current: T) => ({ current });

let unmounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of unmounts.reverse()) unmount();
  unmounts = [];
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
