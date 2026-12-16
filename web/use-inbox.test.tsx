import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import { act, useRef } from 'react';
import { createReadFence, type createReadRefresh } from '../src/shared/read-client.ts';
import type { ActivityItem, ActivityPage } from '../src/shared/read-state.ts';
import type { Message, Project } from '../src/shared/types.ts';
import { api } from './api.ts';
import type { Sel } from './selection.ts';
import { useInbox } from './use-inbox.ts';

const window = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
after(() => window.happyDOM.close());

const stamp = (readSeq: number) => ({ readInstance: 'fixture', readRevision: 1, readSeq });
const entry = (seq: number): ActivityItem => ({ message: { id: `m${seq}`, seq, channelId: 'general', threadId: null } as Message,
  project: 'acme', reason: 'mention', read: false });
/** `count` entries newest first, from `top` down. */
const entries = (top: number, count: number) => Array.from({ length: count }, (_, i) => entry(top - i));
const project: Project = { id: 'p', slug: 'acme', name: 'Acme', worktree: null, createdAt: 0 };
const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

/** The Unread view of `acme` with a real read fence; `api.activity` answers only when the test says so. */
async function mount(t: TestContext) {
  type Request = { view: Parameters<typeof api.activity>[0]; resolve: (page: ActivityPage) => void };
  const requests: Request[] = [];
  t.mock.method(api, 'activity', (view: Request['view']) => new Promise<ActivityPage>(resolve => { requests.push({ view, resolve }); }));
  const fence = createReadFence();
  fence.accept(stamp(10), fence.ticket());
  const sel: Sel = { kind: 'inbox', project: 'acme', box: 'unread' };
  let current!: ReturnType<typeof useInbox>;
  const errors: string[] = [];
  function Harness() {
    const selRef = useRef(sel);
    const readFence = useRef(fence);
    const readRefresh = useRef<ReturnType<typeof createReadRefresh> | null>(null);
    current = useInbox({ sel, selRef, projects: [project], setErr: error => errors.push(error),
      hive: { readFence, readRefresh, acceptRead: () => true, readTick: 0, reconnectTick: 0 } });
    return null;
  }
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<Harness />));
  await wait(30);
  return {
    get inbox() { return current; }, requests, fence, errors,
    answer: (index: number, page: ActivityPage) => act(async () => { requests[index]!.resolve(page); }),
    /** A message the realtime handler saw: it raises the fence's seq, then its `activity` entry arrives. */
    arrive: (...items: ActivityItem[]) => act(async () => {
      for (const item of items) { fence.observe(item.message.seq); current.receive(item); }
    }),
  };
}
const seqs = (items: ActivityItem[]) => items.map(item => item.message.seq);

test('a message landing during the first For you request does not leave it loading (#479)', async t => {
  const f = await mount(t);
  assert.equal(f.requests.length, 1);
  assert.equal(f.inbox.inboxLoading, true);
  // 11 was read before the server read the page (so it is not there); 12 came after.
  await f.arrive(entry(11), entry(12));
  await f.answer(0, { items: [entry(9), entry(4)], hasMore: false, ...stamp(11) });
  assert.equal(f.inbox.inboxLoading, false, 'a page older than the newest message is still this read state');
  assert.deepEqual(seqs(f.inbox.inboxItems), [12, 9, 4], 'with what came live while it loaded');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.errors, []);
});

test('sustained traffic keeps Unread to what it loaded; Load older brings back what fell off (#479)', async t => {
  const f = await mount(t);
  await f.answer(0, { items: entries(100, 30), hasMore: true, ...stamp(100) });
  await f.arrive(...entries(600, 500).reverse());
  assert.equal(f.inbox.inboxItems.length, 30, 'not 530');
  assert.deepEqual([f.inbox.inboxItems[0]!.message.seq, f.inbox.inboxItems.at(-1)!.message.seq], [600, 571]);
  assert.equal(f.inbox.inboxPage?.hasMore, true);
  // Load older goes on from the oldest entry shown, and lands while messages keep coming.
  await act(async () => f.inbox.loadOlder());
  assert.equal(f.requests[1]!.view.beforeSeq, 571);
  await f.arrive(entry(601));
  await f.answer(1, { items: entries(570, 30), hasMore: true, ...stamp(600) });
  assert.equal(f.inbox.inboxItems.length, 61, 'what the Human loaded stays');
  assert.deepEqual([f.inbox.inboxItems[0]!.message.seq, f.inbox.inboxItems.at(-1)!.message.seq], [601, 541]);
  await f.arrive(...entries(700, 99).reverse());
  assert.equal(f.inbox.inboxItems.length, 61, 'live entries push the oldest out only past it');
  assert.equal(f.inbox.inboxItems[0]!.message.seq, 700);
  assert.deepEqual(f.errors, []);
});

test('a short Unread list grows live up to one page before anything falls off (#479)', async t => {
  const f = await mount(t);
  await f.answer(0, { items: entries(9, 3), hasMore: false, ...stamp(10) });
  await f.arrive(...entries(37, 27).reverse());
  assert.equal(f.inbox.inboxItems.length, 30);
  assert.equal(f.inbox.inboxPage?.hasMore, false, 'nothing fell off yet');
  await f.arrive(entry(38));
  assert.equal(f.inbox.inboxItems.length, 30);
  assert.equal(f.inbox.inboxItems.at(-1)!.message.seq, 8);
  assert.equal(f.inbox.inboxPage?.hasMore, true, 'Load older brings the oldest back');
});
