import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { act } from 'react';
import { Hive } from '../src/server/hive.ts';
import { createApp } from '../src/server/app.ts';
import type { Message } from '../src/shared/types.ts';
import { App } from './App.tsx';

const window = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
  location: window.location, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
after(() => window.happyDOM.close());

// Forwards real Hive bus events into the mounted App, like the server's WebSocket.
class BrowserSocket {
  static current: BrowserSocket;
  /** A socket that never connects (and so never says hello). */
  static silent = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  constructor() {
    BrowserSocket.current = this;
    queueMicrotask(() => { if (!this.closed && !BrowserSocket.silent) { this.onopen?.(); this.event('hello', {}); } });
  }
  event(type: string, payload: unknown) { if (!this.closed) this.onmessage?.({ data: JSON.stringify({ type, payload }) }); }
  close() { this.closed = true; this.onclose?.(); }
}

const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

/** The App on `hash` against a real Hive; `requests()` counts the API calls made since the last `mark()`. */
async function mount(t: TestContext, hash: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'read-refetch-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  const home = hive.projects.listProjects()[0]!;
  const brain = hive.identity.join({ role: 'brain', project: home.slug }).agent;
  const room = hive.channels.getChannel('general', home.id);
  const side = hive.channels.createChannel(brain, { name: 'side-room', type: 'public' });
  const app = createApp(hive);
  const calls: string[] = [];
  let since = 0;
  window.happyDOM.setURL(`http://localhost/${hash.replace('{room}', room.id).replace('{project}', home.slug)}`);
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`);
    if (url === '/api/ui/session') return Response.json({ ok: true });
    return app.request(url, init);
  });
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = BrowserSocket as unknown as typeof WebSocket;
  const events = ['message', 'activity', 'read-state', 'channel', 'channel-archive'] as const;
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
    hive, home, brain, room, side, host,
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
  const f = await mount(t, '#/c/{room}');
  assert.equal(f.all('GET /api/ui/snapshot'), 0, 'the snapshot waits for the hello');
  for (let waited = 0; waited < 7_000 && !f.all('GET /api/ui/snapshot'); waited += 250) await wait(250);
  assert.equal(f.all('GET /api/ui/snapshot'), 1);
  assert.ok(f.host.textContent?.includes('side-room'), 'the hive shows while the socket retries');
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
