import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { act } from 'react';
import { Hive } from '../src/server/hive.ts';
import { createApp } from '../src/server/app.ts';
import type { Agent, Channel, Message } from '../src/shared/types.ts';
import { App } from './App.tsx';
import { hasRow } from '../src/server/test-fixtures.ts';

const window = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
  location: window.location, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
after(() => window.happyDOM.close());

// Forwards real Hive bus events into the mounted App, like the server's WebSocket.
class BrowserSocket {
  static current: BrowserSocket;
  /** A socket that never connects (and so never says hello, nor delivers anything). */
  static silent = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  constructor() {
    BrowserSocket.current = this;
    queueMicrotask(() => { if (!this.closed && !BrowserSocket.silent) { this.onopen?.(); this.event('hello', {}); } });
  }
  event(type: string, payload: unknown) {
    if (!this.closed && !BrowserSocket.silent) this.onmessage?.({ data: JSON.stringify({ type, payload }) });
  }
  close() { this.closed = true; this.onclose?.(); }
}

const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

/**
 * The App on `hash` against a real Hive; `requests()` counts the API calls made since the last `mark()`. `seed` posts
 * before the App opens and names more `{placeholders}` of the hash.
 */
async function mount(t: TestContext, hash: string, seed?: (hive: Hive, brain: Agent, room: Channel) => Record<string, string>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'read-refetch-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  const home = hive.projects.listProjects()[0]!;
  const brain = hive.identity.join({ role: 'brain', project: home.slug }).agent;
  const room = hive.channels.getChannel('general', home.id);
  const side = hive.channels.createChannel(brain, { name: 'side-room', type: 'public' });
  const app = createApp(hive);
  const calls: string[] = [];
  let since = 0, receiptsFail = false;
  const names: Record<string, string> = { room: room.id, project: home.slug, ...seed?.(hive, brain, room) };
  window.happyDOM.setURL(`http://localhost/${hash.replace(/\{(\w+)\}/g, (_, name: string) => names[name]!)}`);
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`);
    if (url === '/api/ui/session') return Response.json({ ok: true });
    // A receipt lost before it reaches the server (offline).
    if (receiptsFail && url === '/api/ui/read') throw new TypeError('Failed to fetch');
    return app.request(url, init);
  });
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = BrowserSocket as unknown as typeof WebSocket;
  const events = ['message', 'activity', 'read-state', 'question', 'channel', 'channel-archive'] as const;
  const listeners = events.map(type => {
    const listener = (payload: unknown) => {
      BrowserSocket.current?.event(type, payload);
      // serve.ts publishes the For you entry of every committed message.
      if (type === 'message') hive.reads.publishActivity(payload as Message);
    };
    hive.bus.on(type, listener); return listener;
  });
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    events.forEach((type, i) => hive.bus.off(type, listeners[i]!));
    globalThis.WebSocket = originalSocket; host.remove();
    hive.db.close(); rmSync(dir, { recursive: true, force: true });
  });
  await act(async () => root.render(<App />));
  await wait(300);
  return {
    hive, home, brain, room, side, host, names,
    failReceipts: () => { receiptsFail = true; },
    mark: () => { since = calls.length; },
    requests: (call: string) => calls.slice(since).filter(made => made === call).length,
    all: (call: string) => calls.filter(made => made === call).length,
    post: (body: string, channel = room.id) => act(async () => { hive.messages.postMessage(brain, { channel, body }); }),
  };
}

test('a load fetches the snapshot once: the socket hello loads it (#479)', async t => {
  const f = await mount(t, '#/c/{room}');
  assert.equal(f.all('GET /api/ui/snapshot'), 1);
});

test('without a hello (a socket that cannot connect) the snapshot still loads, once (#479)', async t => {
  BrowserSocket.silent = true;
  t.after(() => { BrowserSocket.silent = false; });
  const f = await mount(t, '#/c/{room}', (hive, brain, room) => {
    hive.messages.postMessage(brain, { channel: room.id, body: 'waiting for Human' });
    return {};
  });
  const unread = () => f.hive.reads.unreadCounts(f.hive.identity.getAgent('human'))[f.room.id];
  assert.equal(f.all('GET /api/ui/snapshot'), 0, 'the snapshot waits for the hello');
  // The channel loads while the hive opens, but Human sees only "Opening the hive…": nothing in it is read yet.
  assert.ok(f.host.textContent?.includes('Opening the hive'));
  assert.equal(f.all('POST /api/ui/read'), 0);
  assert.equal(unread(), 1);
  // Posted after the channel loaded: the silent socket does not deliver it.
  await f.post('posted while the socket is down');
  for (let waited = 0; waited < 7_000 && !f.all('GET /api/ui/snapshot'); waited += 250) await wait(250);
  assert.equal(f.all('GET /api/ui/snapshot'), 1);
  assert.ok(f.host.textContent?.includes('side-room'), 'the hive shows while the socket retries');
  for (let waited = 0; waited < 1_000 && unread(); waited += 50) await wait(50);
  assert.ok(f.host.textContent?.includes('posted while the socket is down'), 'the open channel loads again with the snapshot');
  assert.equal(unread(), 0, 'the channel on screen is read');
});

test('messages into the open channel need no read-state refetch; their receipts wait out the gap and leaving sends them (#479)', async t => {
  const f = await mount(t, '#/c/{room}');
  const human = f.hive.identity.getAgent('human');
  f.mark();
  await f.post('first live');
  await wait(150);
  assert.equal(f.requests('POST /api/ui/read'), 1, 'after a quiet spell the receipt goes at once');
  for (let n = 0; n < 3; n++) await f.post(`live ${n}`);
  await wait(200);
  assert.equal(f.requests('GET /api/ui/read-state'), 0, 'the pane acknowledges them; its receipt answers with the read state');
  assert.equal(f.requests('POST /api/ui/read'), 1, 'the next rows wait for the gap');
  assert.equal(f.hive.reads.unreadCounts(human)[f.room.id], 3);
  // Leaving the channel sends what it showed at once.
  const side = [...f.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('# side-room'))!;
  await act(async () => side.click());
  await wait(200);
  assert.equal(f.requests('POST /api/ui/read'), 2);
  assert.equal(f.hive.reads.unreadCounts(human)[f.room.id], 0, 'the rows Human saw are read');
  assert.equal(f.requests('GET /api/ui/read-state'), 0);
  // A message elsewhere still asks for the read state.
  f.mark();
  await f.post('elsewhere');
  await wait(200);
  assert.equal(f.requests('GET /api/ui/read-state'), 1);
});

test('replies into the open thread need no read-state refetch; replies to a thread that is not open still ask (#479)', async t => {
  const f = await mount(t, '#/c/{room}/t/{root}', (hive, brain, room) => ({
    root: hive.messages.postMessage(brain, { channel: room.id, body: 'open thread' }).id,
    other: hive.messages.postMessage(brain, { channel: room.id, body: 'closed thread' }).id,
  }));
  assert.ok(f.host.textContent?.includes('open thread'));
  f.mark();
  await act(async () => { f.hive.messages.postMessage(f.brain, { channel: f.room.id, threadId: f.names.root!, body: 'reply in view' }); });
  await wait(200);
  assert.ok(f.host.textContent?.includes('reply in view'), 'the open thread shows the reply');
  assert.equal(f.requests('GET /api/ui/read-state'), 0, "the thread's receipt answers with the read state");
  await act(async () => { f.hive.messages.postMessage(f.brain, { channel: f.room.id, threadId: f.names.other!, body: 'reply elsewhere' }); });
  for (let waited = 0; waited < 3_000 && !f.requests('GET /api/ui/read-state'); waited += 100) await wait(100);
  assert.equal(f.requests('GET /api/ui/read-state'), 1);
});

test('a message that comes as the Human leaves its channel, before the pane shows it, still asks for the read state', async t => {
  const f = await mount(t, '#/c/{room}');
  const side = [...f.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('# side-room'))!;
  f.mark();
  await act(async () => { f.hive.messages.postMessage(f.brain, { channel: f.room.id, body: 'just as Human leaves' }); side.click(); });
  for (let waited = 0; waited < 3_000 && !f.requests('GET /api/ui/read-state'); waited += 100) await wait(100);
  assert.equal(f.requests('GET /api/ui/read-state'), 1, 'no pane acknowledged it: the counts are fetched again');
  assert.equal(f.hive.reads.unreadCounts(f.hive.identity.getAgent('human'))[f.room.id], 1);
});

test('a receipt lost before it reaches the server asks for the read state again (#479)', async t => {
  const f = await mount(t, '#/c/{room}');
  f.failReceipts();
  f.mark();
  await f.post('lost receipt');
  for (let waited = 0; waited < 3_000 && !f.requests('GET /api/ui/read-state'); waited += 100) await wait(100);
  assert.equal(f.requests('POST /api/ui/read'), 1, 'the receipt went and failed');
  assert.equal(f.requests('GET /api/ui/read-state'), 1, 'no read-state event says what changed: the counts are fetched again');
  assert.equal(f.hive.reads.unreadCounts(f.hive.identity.getAgent('human'))[f.room.id], 1);
});

test('Mark unread on a row whose receipt waits out the gap keeps it unread, also after leaving (#479)', async t => {
  const f = await mount(t, '#/c/{room}');
  const unread = () => f.hive.reads.unreadCounts(f.hive.identity.getAgent('human'))[f.room.id];
  await f.post('first live');
  await wait(150);
  assert.equal(unread(), 0, 'after a quiet spell the receipt goes at once');
  let seq = 0;
  await act(async () => { seq = f.hive.messages.postMessage(f.brain, { channel: f.room.id, body: 'second live' }).seq; });
  await wait(150);
  assert.equal(unread(), 1, 'its receipt waits out the gap');
  await act(async () => f.host.querySelector<HTMLButtonElement>(`article[data-message-seq="${seq}"] button[aria-label="Mark unread"]`)!.click());
  await wait(150);
  assert.equal(unread(), 1);
  const side = [...f.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('# side-room'))!;
  await act(async () => side.click());
  await wait(200);
  assert.equal(unread(), 1, 'leaving the channel does not acknowledge the row marked unread');
});

test('Mark unread in another window holds the row here too, also while its receipt waits out the gap', async t => {
  const f = await mount(t, '#/c/{room}');
  const human = f.hive.identity.getAgent('human');
  const unread = () => f.hive.reads.unreadCounts(human)[f.room.id];
  await f.post('first live');
  await wait(150);
  assert.equal(unread(), 0, 'after a quiet spell the receipt goes at once');
  let seq = 0;
  await act(async () => { seq = f.hive.messages.postMessage(f.brain, { channel: f.room.id, body: 'second live' }).seq; });
  await wait(150);
  assert.equal(unread(), 1, 'its receipt waits out the gap');
  // Another window reads it and marks it unread again.
  await act(async () => { f.hive.reads.markMessagesRead(human, f.room.id, [seq]); f.hive.reads.markUnreadFrom(human, f.room.id, seq); });
  await wait(150);
  assert.equal(unread(), 1);
  const side = [...f.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('# side-room'))!;
  await act(async () => side.click());
  await wait(200);
  assert.equal(unread(), 1, 'leaving the channel here does not acknowledge the row marked unread there');
});

test("a thread opened on a row marked unread leaves it unread, until new activity in the channel reads past it", async t => {
  const f = await mount(t, '#/c/{room}', (hive, brain, room) => {
    const root = hive.messages.postMessage(brain, { channel: room.id, body: 'needs a second look' });
    hive.messages.postMessage(brain, { channel: room.id, threadId: root.id, body: 'a reply in its thread' });
    return { root: root.id, seq: String(root.seq) };
  });
  const read = () => hasRow(f.hive, "message_reads", { agent_id: "human", message_id: f.names.root });
  for (let waited = 0; waited < 1_000 && !read(); waited += 50) await wait(50);
  assert.equal(read(), true, 'the channel on screen is read');
  const tool = (label: string) =>
    f.host.querySelector<HTMLButtonElement>(`article[data-message-seq="${f.names.seq}"] button[aria-label="${label}"]`)!;
  await act(async () => tool('Mark unread').click());
  await wait(150);
  assert.equal(read(), false);
  await act(async () => tool('Reply in thread').click());
  for (let waited = 0; waited < 1_000 && !f.host.textContent?.includes('a reply in its thread'); waited += 50) await wait(50);
  await wait(200);
  assert.ok(f.host.textContent?.includes('a reply in its thread'), 'the thread shows its root and reply');
  assert.equal(read(), false, "the thread's receipt leaves the root marked unread");
  await f.post('new activity');
  for (let waited = 0; waited < 1_000 && !read(); waited += 50) await wait(50);
  assert.equal(read(), true, 'new activity in the channel reads past the mark');
});

test('answering a question set (here in another window) is a read change: the badges catch up (#479)', async t => {
  const f = await mount(t, '#/inbox/{project}');
  const human = f.hive.identity.getAgent('human');
  let asked = '';
  await act(async () => {
    asked = f.hive.questions.ask(f.brain, { questions: [{ question: 'Which database should the service use?', header: 'Database',
      options: [{ label: 'PostgreSQL', description: 'Relational' }, { label: 'SQLite', description: 'Embedded' }] }] }).id;
  });
  await wait(2_200);
  f.mark();
  await act(async () => { f.hive.questions.answer(human, asked, { answers: [{ selected: ['SQLite'] }] }); });
  for (let waited = 0; waited < 3_000 && !f.requests('GET /api/ui/read-state'); waited += 100) await wait(100);
  assert.equal(f.requests('GET /api/ui/read-state'), 1, "the answer, Human's own message, asks for nothing: the read-state event does");
});

test('For you takes new entries live and does not load its page again for each message (#479)', async t => {
  const f = await mount(t, '#/inbox/{project}');
  const rows = () => f.host.querySelectorAll('.inbox article, .inbox .msg, main article').length;
  const before = rows();
  f.mark();
  for (let n = 0; n < 3; n++) await f.post(`@Human please look ${n}`, f.side.id);
  await wait(300);
  assert.equal(f.requests('GET /api/ui/activity'), 0, 'readSeq alone does not reload For you');
  assert.ok(f.requests('GET /api/ui/read-state') >= 1, 'the badges still follow');
  assert.ok(rows() > before, 'the realtime activity entries are listed');
  // A read change (here from another window) reloads it, once its read state arrived (paced after the last fetch).
  f.mark();
  await act(async () => { f.hive.reads.markMentionsSeen(f.hive.identity.getAgent('human'), f.home.id); });
  for (let waited = 0; waited < 4_000 && !f.requests('GET /api/ui/activity'); waited += 100) await wait(100);
  assert.equal(f.requests('GET /api/ui/read-state'), 1);
  assert.equal(f.requests('GET /api/ui/activity'), 1);
});

test('the sidebar builds archived channel rows only while the Archived section is open (#479)', async t => {
  const f = await mount(t, '#/inbox/{project}');
  await act(async () => { f.hive.archives.setArchived(f.hive.identity.getAgent('human'), f.side.id, true); });
  await wait(100);
  const section = () => f.host.querySelector<HTMLDetailsElement>('.archived-channels');
  const row = () => [...f.host.querySelectorAll('button')].find(button => button.textContent?.includes('# side-room'));
  assert.ok(section(), 'the Archived section is there');
  assert.ok(section()!.textContent?.includes('Archived'), 'with its count');
  assert.equal(row(), undefined, 'closed, it holds no rows');
  await act(async () => {
    section()!.open = true;
    section()!.dispatchEvent(new window.Event('toggle') as unknown as Event);
  });
  assert.ok(row(), 'open, it lists the archived channel');
});
