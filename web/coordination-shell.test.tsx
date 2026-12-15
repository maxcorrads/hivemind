import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { act } from 'react';
import { Hive } from '../src/server/hive.ts';
import { createApp } from '../src/server/app.ts';
import { App } from './App.tsx';

const window = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
  location: window.location, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
after(() => window.happyDOM.close());

// The actual network WS contract is exercised by the server tests. Here a
// controlled browser socket forwards real Hive events into the mounted App.
class BrowserSocket {
  static current: BrowserSocket;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  constructor() {
    BrowserSocket.current = this;
    queueMicrotask(() => { if (!this.closed) { this.onopen?.(); this.event('hello', {}); } });
  }
  event(type: string, payload: unknown) { if (!this.closed) this.onmessage?.({ data: JSON.stringify({ type, payload }) }); }
  close() { this.closed = true; this.onclose?.(); }
}

test('a channel-archive event archives from its payload without a snapshot refetch and keeps a newer live channel selected', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'archived-navigation-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  const human = hive.identity.getAgent('human'), brain = hive.identity.join({ role: 'brain' }).agent;
  const existing = hive.channels.createChannel(brain, { name: 'existing-channel', type: 'private' });
  window.happyDOM.setURL(`http://localhost/#/c/${existing.id}`);
  const app = createApp(hive);
  let snapshots = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/ui/session') return Response.json({ ok: true });
    if (url === '/api/ui/snapshot') snapshots++;
    return app.request(url, init);
  });
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = BrowserSocket as unknown as typeof WebSocket;
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const events = ['message', 'channel-archive', 'agent', 'channel', 'queued'] as const;
  const listeners = events.map(type => {
    const listener = (payload: unknown) => BrowserSocket.current.event(type, payload);
    hive.bus.on(type, listener); return listener;
  });
  t.after(async () => {
    await act(async () => root.unmount());
    events.forEach((type, i) => hive.bus.off(type, listeners[i]!));
    globalThis.WebSocket = originalSocket; host.remove(); hive.db.close(); rmSync(dir, { recursive: true, force: true });
  });
  await act(async () => root.render(<App />));
  const before = snapshots;
  await act(async () => {
    hive.archives.setArchived(human, existing.id, true);
  });
  assert.equal(snapshots, before, 'the event carries the archive state; no snapshot refetch');
  assert.ok(host.querySelector('.archived-channels'), 'archive metadata updates live');
  let newer!: ReturnType<typeof hive.channels.createChannel>;
  await act(async () => { newer = hive.channels.createChannel(brain, { name: 'new-live-channel', type: 'public' }); });
  const find = () => [...host.querySelectorAll('button')].find(button => button.textContent?.includes('# new-live-channel'));
  assert.ok(find(), 'new channel arrived over WebSocket');
  await act(async () => find()!.click());
  assert.equal(window.location.hash, `#/c/${newer.id}`);
  assert.ok(host.querySelector('.archived-channels'), 'a newer channel does not undo the archive state');
  const archived = () => host.querySelector<HTMLDetailsElement>('.archived-channels')!;
  const archivedButton = [...archived().querySelectorAll('button')].find(button => button.textContent?.includes('# existing-channel'))!;
  await act(async () => archivedButton.click());
  assert.equal(archived().open, true, 'selecting an archived channel reveals the section');
  await act(async () => find()!.click());
  assert.equal(window.location.hash, `#/c/${newer.id}`);
  assert.equal(archived().open, true, 'leaving an archived channel must not collapse the section');
});

test('mounted Human App follows task review without offering generic task status edits', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coordination-app-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  const human = hive.identity.getAgent('human'), brain = hive.identity.join({ role: 'brain' }).agent;
  const worker = hive.identity.join({ role: 'worker', seniority: 'mid' }).agent;
  const channel = hive.channels.createChannel(brain, { name: 'mounted-coordination', type: 'private', memberNames: [worker.name] });
  const initial = hive.tasks.assign(brain, { requestId: 'app-task', worker: worker.name, channel: channel.id,
    contract: { objective: 'Review the mounted fixture', scope: ['Fixture'],
      nonGoals: [], acceptanceCriteria: ['Reviewed result'], dependencies: [], evidenceSeqs: [] } }).task;
  window.happyDOM.setURL(`http://localhost/#/c/${channel.id}/t/${initial.id}`);
  const app = createApp(hive);
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/ui/session') return Response.json({ ok: true });
    return app.request(url, init);
  });
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = BrowserSocket as unknown as typeof WebSocket;
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const events = ['message', 'task', 'channel-archive', 'agent', 'queued', 'thread', 'channel'] as const;
  const listeners = events.map(type => {
    const listener = (payload: unknown) => BrowserSocket.current?.event(type, payload);
    hive.bus.on(type, listener); return listener;
  });
  t.after(async () => {
    await act(async () => root.unmount());
    events.forEach((type, i) => hive.bus.off(type, listeners[i]!));
    globalThis.WebSocket = originalSocket; host.remove(); hive.db.close(); rmSync(dir, { recursive: true, force: true });
  });
  await act(async () => root.render(<App />));
  const thread = () => host.querySelector('aside.thread');
  assert.ok(thread(), 'the URL opens the persisted task thread');
  assert.match(thread()!.textContent!, /Review the mounted fixture/);
  assert.deepEqual([...host.querySelectorAll<HTMLButtonElement>('[role=tab]')].map(tab => tab.textContent?.replace(/\d+$/, '')), ['Messages', 'Tasks']);
  assert.equal(thread()!.querySelector('.thread-tools [data-thread-status]'), null, 'Human cannot use generic status to accept-complete a task');
  const event = async (requestId: string, action: unknown, actor = worker) => {
    await act(async () => { hive.tasks.event(actor, initial.id, { requestId,
      expectedRevision: hive.tasks.get(actor, initial.id).revision, action }); });
  };
  await event('app-accept', { type: 'accept' });
  assert.match(thread()!.querySelector('.thread-tools .task-chip')!.textContent!, /^accepted$/);
  await event('app-result', { type: 'result', result: { summary: 'Fixture inspected', artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
  assert.match(thread()!.querySelector('.thread-tools .task-chip')!.textContent!, /result submitted/);
  await event('app-review', { type: 'review', decision: 'accepted', summary: 'Independent brain review', evidenceSeqs: [] }, brain);
  assert.match(thread()!.querySelector('.thread-tools .task-chip')!.textContent!, /accepted complete/);
  assert.match(thread()!.textContent!, /Independent brain review/);
  // A hello/reconnect must reconcile from current HTTP state, not reset review.
  await act(async () => BrowserSocket.current.event('hello', {}));
  assert.match(thread()!.querySelector('.thread-tools .task-chip')!.textContent!, /accepted complete/);

  // Completing a structured task must not break normal Human replies/reactions,
  // nor may those operations silently create another task transition.
  const type = async (selector: string, value: string) => {
    const element = host.querySelector(selector);
    assert.ok(element);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(element, value);
      element.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
    });
    await act(async () => element.dispatchEvent(new window.KeyboardEvent('keydown',
      { key: 'Enter', bubbles: true, cancelable: true }) as unknown as Event));
  };
  await type('aside.thread textarea', 'A plain reply after review.');
  assert.ok(hive.messageQueries.listMessages(human, channel.id, { threadId: initial.id }).messages.some(message =>
    message.body === 'A plain reply after review.' && message.authorId === 'human'));
  assert.equal(hive.tasks.get(brain, initial.id).revision, 4);
  const reaction = thread()!.querySelector<HTMLButtonElement>('.react-pick button[title="👍"]');
  assert.ok(reaction);
  await act(async () => reaction.click());
  assert.ok(hive.messageQueries.getMessageById(initial.id).reactions!.some(value => value.emoji === '👍' && value.count === 1));
  const close = thread()!.querySelector<HTMLButtonElement>('.thread-tools button');
  assert.ok(close);
  await act(async () => close.click());
  assert.equal(thread(), null);
  const messagesTab = [...host.querySelectorAll<HTMLButtonElement>('[role=tab]')].find(tab => tab.textContent === 'Messages')!;
  await act(async () => messagesTab.click());
  await type('main.desk textarea', 'Ordinary channel chat still works.');
  const ordinary = hive.messageQueries.listMessages(human, channel.id).messages.find(message => message.body === 'Ordinary channel chat still works.');
  assert.ok(ordinary); assert.equal(hive.tasks.has(ordinary.id), false);
  const rootMessage = [...host.querySelectorAll('main.desk article.msg')].find(element => element.textContent?.includes('Review the mounted fixture'));
  const reopen = rootMessage?.querySelector<HTMLButtonElement>('button.replies');
  assert.ok(reopen);
  await act(async () => reopen.click());
  assert.match(thread()!.querySelector('.thread-tools .task-chip')!.textContent!, /accepted complete/);
  assert.equal(thread()!.querySelector('.thread-tools [data-thread-status]'), null);
});
