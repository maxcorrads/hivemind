import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { act } from 'react';
import { Hive } from '../src/server/hive.ts';
import { createApp } from '../src/server/app.ts';
import type { Agent, Channel } from '../src/shared/types.ts';
import { api } from './api.ts';
import { App } from './App.tsx';
import { ChannelDesk } from './ChannelDesk.tsx';
import type { Sel } from './selection.ts';

const window = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
  HTMLInputElement: window.HTMLInputElement, location: window.location, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
after(() => window.happyDOM.close());

// Real Hive events reach the mounted App through this controlled socket (see coordination-shell.test.tsx).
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

async function until(check: () => boolean, message: string) {
  for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.ok(check(), message);
}

test('a channel has no Tasks tab; its old tasks link opens the project Tasks view filtered to it, and the filter is remembered', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'channel-tabs-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  const human = hive.identity.getAgent('human'), brain = hive.identity.join({ role: 'brain' }).agent;
  const worker = hive.identity.join({ role: 'worker', seniority: 'mid' }).agent;
  const room = hive.channels.createChannel(brain, { name: 'engineering', type: 'private', memberNames: [worker.name] });
  const task = hive.tasks.assign(brain, { requestId: 'tab-task', worker: worker.name, channel: room.id,
    contract: { objective: 'Pick the parser boundary', scope: ['src/parser'], nonGoals: [], acceptanceCriteria: ['Decision recorded'],
      dependencies: [], evidenceSeqs: [] } }).task;
  hive.tasks.assign(brain, { requestId: 'other-task', worker: worker.name,
    contract: { objective: 'Elsewhere in the project', scope: [], nonGoals: [], acceptanceCriteria: ['Done'], dependencies: [], evidenceSeqs: [] } });
  const dm = hive.channels.openDm(human, brain.name);
  const project = room.project;
  localStorage.clear();
  // #224: a task thread of #engineering opened next to an unrelated DM.
  window.happyDOM.setURL(`http://localhost/#/c/${dm.id}/t/${task.id}`);
  const app = createApp(hive);
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) =>
    url === '/api/ui/session' ? Response.json({ ok: true }) : app.request(url, init));
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = BrowserSocket as unknown as typeof WebSocket;
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const events = ['message', 'task', 'channel-archive', 'thread', 'channel'] as const;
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
  await until(() => window.location.hash === `#/c/${room.id}/t/${task.id}`, 'the link moves to the channel that owns the thread');
  await until(() => Boolean(thread()?.textContent?.includes('Pick the parser boundary')), 'the task thread opens in its own channel');
  assert.equal(thread()!.querySelector('h1')!.textContent, 'Thread · #engineering');
  assert.equal(host.querySelector('main h1')!.textContent, '#engineering');

  const summary = host.querySelector('.member-stack summary')!;
  assert.match(summary.querySelector('.sr-only')!.textContent!, /^3 members: /);
  assert.equal(summary.querySelectorAll('.avatar').length, 3);
  assert.equal(host.querySelector('main [role=tablist]'), null, 'no Messages / Tasks control');
  assert.equal(host.querySelectorAll('main [role=tab]').length, 0);
  assert.ok(host.querySelector('main .composer'), 'the channel shows its stream and composer');
  assert.equal(host.querySelector<HTMLElement>('main .channel-messages')!.hidden, false);

  // An old link to the channel's Tasks tab lands on the project's Tasks view filtered to the channel.
  const cards = () => [...host.querySelectorAll('.task-view-card h3')].map(item => item.textContent);
  const filter = () => host.querySelector<HTMLSelectElement>('.task-channel-filter select')!;
  const entries = window.history.length;
  await act(async () => { window.location.hash = `/c/${room.id}/tasks`; });
  await until(() => window.location.hash === `#/tasks/${project}/c/${room.id}`, 'the old route redirects to the filtered view');
  assert.equal(window.history.length, entries + 1, 'the redirect replaces the old route, so Back skips it');
  await until(() => cards().length === 1, 'the filtered view loads');
  assert.deepEqual(cards(), ['Pick the parser boundary']);
  assert.equal(filter().value, room.id);
  assert.match(host.querySelector('main header p')!.textContent!, /in #engineering/);

  // All channels lists the project's other tasks too.
  await act(async () => { filter().value = ''; filter().dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event); });
  await until(() => window.location.hash === `#/tasks/${project}`, 'All channels drops the filter from the route');
  await until(() => cards().length === 2, 'every task of the project is listed');

  // The project's Tasks entry opens the filter last shown in this project's Tasks view.
  const tasksEntry = () => [...host.querySelectorAll<HTMLButtonElement>('aside.rail button.nav')].find(item => item.textContent === 'Tasks')!;
  await act(async () => { filter().value = room.id; filter().dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event); });
  await until(() => window.location.hash === `#/tasks/${project}/c/${room.id}`, 'picking a channel filters the route');
  await act(async () => { window.location.hash = `/c/${room.id}`; });
  await until(() => host.querySelector('main h1')?.textContent === '#engineering', 'the channel opens');
  await act(async () => tasksEntry().click());
  await until(() => window.location.hash === `#/tasks/${project}/c/${room.id}`, 'the remembered channel filter is applied');
  await until(() => cards().length === 1, 'the filtered list shows');

  // Opening a task row still opens its thread in the channel.
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>('.task-view-card button')].find(item => item.textContent === 'Open thread')!.click());
  await until(() => window.location.hash === `#/c/${room.id}/t/${task.id}`, 'Open thread opens the task thread in its channel');
});

test('a DM header\'s open-task count opens the project Tasks view filtered to the DM', async t => {
  const agent = (id: string, name: string, role: Agent['role']): Agent => ({ id, name, role, projectId: 'p1', project: 'acme',
    seniority: role === 'worker' ? 'mid' : null, focus: null, online: true, lastSeenAt: 1, createdAt: 1 });
  const human = agent('human', 'Human', 'human'), forge = agent('w1', 'Forge', 'worker');
  const dm: Channel = { id: 'dm1', name: 'Forge', type: 'dm', topic: null, createdBy: 'human', createdAt: 0, memberIds: ['human', 'w1'],
    projectId: 'p1', project: 'acme' };
  const item = (id: string, state: 'accepted' | 'accepted_complete') => ({ id, channelId: dm.id, state, workerName: 'Forge',
    assignerName: 'Human', revision: 1, updatedAt: 1, objective: id });
  t.mock.method(api, 'channelTasks', async () => ({ items: [item('a', 'accepted'), item('b', 'accepted_complete')], hasMore: false }));
  const went: Sel[] = [];
  const ref = <T,>(current: T) => ({ current });
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<ChannelDesk channelId={dm.id} activeChannel={dm} agents={[human, forge]} projectAgents={[human, forge]}
    channel={{ pane: null, setPane() {}, channelStream: ref(null), channelJournal: ref(new Map()), loadChannel: async () => {} } as never}
    threadPaneId={null} stickBottom={ref(true)} threadOpenAnchor={ref(null)} go={next => went.push(next)} channelTick={0} onInvite={() => {}}
    compose={{ sendChannel: async () => true } as never} onMarkUnread={async () => {}} setErr={() => {}} onBack={() => {}} />));
  const count = () => host.querySelector<HTMLButtonElement>('.dm-title button.dm-tasks');
  await until(() => Boolean(count()), 'the open-task count shows');
  assert.equal(count()!.textContent, '1 open task');
  assert.match(host.querySelector('.dm-title p')!.textContent!, /^mid · online · 1 open task$/);
  assert.equal(host.querySelector('[role=tab]'), null, 'no tabs without a running session');
  await act(async () => count()!.click());
  assert.deepEqual(went, [{ kind: 'tasks', project: 'acme', channel: dm.id }]);
});
