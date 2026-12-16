import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { act } from 'react';
import { Hive } from '../src/server/hive.ts';
import { createApp } from '../src/server/app.ts';
import type { TestContext } from 'node:test';
import { App } from './App.tsx';
import { NATIVE_EVENT, TERMINAL_EVENT } from './native-bridge.ts';
import { resetTerminalHub } from './use-terminal.ts';

const window = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
  HTMLInputElement: window.HTMLInputElement, location: window.location, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  IS_REACT_ACT_ENVIRONMENT: true });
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

/**
 * A real hive mounted in the App at `hash`: #engineering with a task, the default task DM between the brain and the
 * worker with another, a DM between Human and the brain, and a second project with #elsewhere. `native` makes the page
 * believe it runs in Hivemind.app.
 */
async function mountHive(t: TestContext, hash: (fixture: { room: string; task: string; dm: string; project: string }) => string,
  { native = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'channel-tabs-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  const human = hive.identity.getAgent('human'), brain = hive.identity.join({ role: 'brain' }).agent;
  const worker = hive.identity.join({ role: 'worker', seniority: 'mid' }).agent;
  const room = hive.channels.createChannel(brain, { name: 'engineering', type: 'private', memberNames: [worker.name] });
  const task = hive.tasks.assign(brain, { requestId: 'tab-task', worker: worker.name, channel: room.id,
    contract: { objective: 'Pick the parser boundary', scope: ['src/parser'], nonGoals: [], acceptanceCriteria: ['Decision recorded'],
      dependencies: [], evidenceSeqs: [] } }).task;
  // A real assignment with no channel goes to the task DM between the brain and the worker.
  const taskDm = hive.tasks.assign(brain, { requestId: 'other-task', worker: worker.name,
    contract: { objective: 'Elsewhere in the project', scope: [], nonGoals: [], acceptanceCriteria: ['Done'], dependencies: [], evidenceSeqs: [] } })
    .task.channelId;
  const dm = hive.channels.openDm(human, brain.name);
  const project = room.project;
  const other = hive.projects.createProject(human, { name: 'Other project', slug: 'other', worktree: dir });
  const elsewhere = hive.channels.createChannel(human, { name: 'elsewhere', type: 'public', project: other.slug });
  localStorage.clear();
  window.happyDOM.setURL(`http://localhost/#${hash({ room: room.id, task: task.id, dm: dm.id, project })}`);
  const app = createApp(hive);
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) =>
    url === '/api/ui/session' ? Response.json({ ok: true }) : app.request(url, init));
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = BrowserSocket as unknown as typeof WebSocket;
  const bridged = window as unknown as { webkit?: unknown };
  if (native) bridged.webkit = { messageHandlers: { hivemind: { postMessage() {} } } };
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
    delete bridged.webkit;
    globalThis.WebSocket = originalSocket; host.remove(); hive.db.close(); rmSync(dir, { recursive: true, force: true });
  });
  await act(async () => root.render(<App />));
  const cards = () => [...host.querySelectorAll('.task-view-card h3')].map(item => item.textContent);
  return { host, hive, brain, room, task, taskDm, dm, project, other: other.slug, elsewhere: elsewhere.id, cards };
}

test('a channel has no Tasks tab; its old tasks link opens the project Tasks view filtered to it, and the filter is remembered', async t => {
  // #224: a task thread of #engineering opened next to an unrelated DM.
  const { host, room, task, taskDm, project, cards } = await mountHive(t, ({ dm, task }) => `/c/${dm}/t/${task}`);
  const thread = () => host.querySelector('aside.thread');
  await until(() => window.location.hash === `#/c/${room.id}/t/${task.id}`, 'the link moves to the channel that owns the thread');
  await until(() => Boolean(thread()?.textContent?.includes('Pick the parser boundary')), 'the task thread opens in its own channel');
  assert.equal(thread()!.querySelector('h1')!.textContent, 'Thread · #engineering');
  assert.equal(host.querySelector('main h1')!.textContent, '#engineering');

  const summary = host.querySelector('.member-stack summary')!;
  assert.match(summary.querySelector('.sr-only')!.textContent!, /^3 members: /);
  assert.equal(summary.querySelectorAll('.avatar').length, 3);
  assert.equal(host.querySelectorAll('main [role=tablist]').length, 0, 'no Messages / Tasks control');
  assert.equal(host.querySelectorAll('main [role=tab]').length, 0);
  assert.ok(host.querySelector('main .composer'), 'the channel shows its stream and composer');
  assert.equal(host.querySelector<HTMLElement>('main .channel-messages')!.hidden, false);

  // An old link to the channel's Tasks tab lands on the project's Tasks view filtered to the channel.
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

  // A task DM is between the brain and the worker: its header counts its open tasks and opens them in the Tasks view.
  await act(async () => { window.location.hash = `/c/${encodeURIComponent(taskDm)}`; });
  const count = () => host.querySelector<HTMLButtonElement>('main .dm-title button.dm-tasks');
  await until(() => Boolean(count()), 'the task DM counts its open task');
  assert.equal(count()!.textContent, '1 open task');
  assert.equal(count()!.closest('p'), null, 'the count is not part of the status line that hides on a phone');
  await act(async () => count()!.click());
  await until(() => window.location.hash === `#/tasks/${project}/c/${encodeURIComponent(taskDm)}`, 'the count opens the Tasks view filtered to the DM');
  await until(() => cards().length === 1, 'the DM\'s task is listed');
  assert.deepEqual(cards(), ['Elsewhere in the project']);
});

test('a project tile never lands on a channel of another project, and an old link from the app keeps All tasks in the history', async t => {
  const { host, room, project, other, elsewhere, cards } = await mountHive(t, () => '/tasks', { native: true });
  await until(() => host.querySelector('main h1')?.textContent === 'All tasks', 'All tasks opens');

  // Hivemind.app opens an old channel tasks link: it is a new history entry, and the redirect replaces only that one.
  const entries = window.history.length;
  await act(async () => { window.dispatchEvent(new window.CustomEvent(NATIVE_EVENT,
    { detail: { command: 'navigate', hash: `#/c/${room.id}/tasks` } })); });
  await until(() => window.location.hash === `#/tasks/${project}/c/${room.id}`, 'the old link redirects to the filtered view');
  assert.equal(window.history.length, entries + 1);
  await until(() => cards().length === 1, 'the filtered view loads');

  // A route naming another project's channel moves to that project and is never remembered as this project's view.
  await act(async () => { window.location.hash = `/c/${room.id}`; });
  await until(() => host.querySelector('main h1')?.textContent === '#engineering', 'back in the project');
  await act(async () => { window.location.hash = `/tasks/${project}/c/${elsewhere}`; });
  await until(() => window.location.hash === `#/tasks/${other}/c/${elsewhere}`, 'the route moves to the channel\'s project');
  const views = JSON.parse(localStorage.getItem('hivemind-project-views') ?? '{}') as Record<string, string>;
  assert.equal(views[project], `/c/${room.id}`, 'the project keeps its last settled view');
  const filters = JSON.parse(localStorage.getItem('hivemind-task-channels') ?? '{}') as Record<string, string>;
  assert.equal(filters[project], room.id, 'and its own channel filter');
});

test('a DM behind its Terminal tab acknowledges nothing; showing Messages again reads what arrived meanwhile', async t => {
  resetTerminalHub();
  t.after(() => resetTerminalHub());
  const { host, hive, brain, dm, project } = await mountHive(t, ({ dm }) => `/c/${dm}`, { native: true });
  const human = hive.identity.getAgent('human');
  const forYou = () => hive.reads.readSnapshot(human).forYou?.[dm.id] ?? 0;
  const fromApp = (detail: object) => act(async () => { window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail })); });
  // Hivemind.app started with this window: receipts may flow.
  await act(async () => { window.dispatchEvent(new window.CustomEvent(NATIVE_EVENT, { detail: { command: 'start' } })); });
  // The brain runs in a tmux session the broker lists: the DM has Messages and Terminal tabs.
  await fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connected' });
  await fromApp({ type: 'sessions', items: [{ name: `hm-${project}-${brain.name.toLowerCase()}`, project, agent: brain.name, alive: true,
    attached: 0, createdAt: 1 }] });
  const tab = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('main [role=tab]')].find(item => item.textContent === name);
  await until(() => Boolean(tab('Terminal')), 'the DM offers its Terminal tab');
  const text = () => host.querySelector('main .channel-messages .stream')?.textContent ?? '';

  // Read while shown.
  await act(async () => { hive.messages.postMessage(brain, { channel: dm.id, body: 'Seen on screen' }); });
  await until(() => text().includes('Seen on screen'), 'the message shows');
  await until(() => forYou() === 0, 'a message on screen is read');

  // Behind the Terminal tab the stream stays mounted and takes new messages, but none is read.
  await act(async () => tab('Terminal')!.click());
  await until(() => host.querySelector<HTMLElement>('main .channel-messages')!.hidden === true, 'Terminal hides the messages');
  await act(async () => { hive.messages.postMessage(brain, { channel: dm.id, body: 'Posted while the terminal shows' }); });
  await until(() => text().includes('Posted while the terminal shows'), 'the hidden stream takes the message');
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.equal(forYou(), 1, 'a message behind the Terminal tab stays For you');

  // Messages again: what arrived meanwhile is on screen now, and read.
  await act(async () => tab('Messages')!.click());
  await until(() => forYou() === 0, 'showing Messages reads it');
});
