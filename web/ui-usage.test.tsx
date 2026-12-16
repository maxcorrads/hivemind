import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { act, type ReactElement } from 'react';
import { Hive } from '../src/server/hive.ts';
import { createApp } from '../src/server/app.ts';
import type { UiUsagePolicy } from '../src/shared/ui-usage.ts';
import { AccountsSheet } from './AccountsSheet.tsx';
import { AgentPanel } from './AgentPanel.tsx';
import { App } from './App.tsx';
import { flushUiUsage, setUiUsagePolicy, startUiUsage } from './ui-usage.ts';

// The local UI usage counter end to end (#477): the mounted app counts routes, sheets and actions by name, the server
// keeps them per day, and Settings turns it off in every window.

const window = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLSelectElement: window.HTMLSelectElement,
  KeyboardEvent: window.KeyboardEvent, location: window.location, history: window.history, localStorage: window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
after(() => window.happyDOM.close());

class SocketFixture {
  static instances: SocketFixture[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    SocketFixture.instances.push(this);
    queueMicrotask(() => { this.onopen?.(); this.emit('hello', {}); });
  }
  close() { this.onclose?.(); }
  emit(type: string, payload: unknown) { this.onmessage?.({ data: JSON.stringify({ type, payload }) }); }
}

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
const fire = (target: EventTarget, event: unknown) => target.dispatchEvent(event as Event);

/** A temporary hive; `empty` leaves out the project the test runner's fixture would create. */
function seed(t: TestContext, empty = false) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ui-usage-'));
  const fixtureProject = process.env.HIVEMIND_FIXTURE_PROJECT;
  if (empty) delete process.env.HIVEMIND_FIXTURE_PROJECT;
  let hive: Hive;
  try { hive = new Hive(path.join(dir, 'hive.db')); }
  finally { if (fixtureProject !== undefined) process.env.HIVEMIND_FIXTURE_PROJECT = fixtureProject; }
  t.after(() => { try { hive.db.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); });
  return hive;
}

/** What the server counted today, by event. */
const counted = (hive: Hive) =>
  Object.fromEntries(hive.uiUsage.report(1).events.filter(row => row.count > 0).map(row => [row.event, row.count]));

/**
 * The whole app on a real hive. `hash` is the route it opens on (the hive's first project's For you by default),
 * `phone` a phone-sized window, and `hold` may delay a response the server has already computed (an old snapshot still
 * on its way). The server's `ui-usage` events reach the page when the test delivers them.
 */
async function mount(t: TestContext, options: { hive?: Hive; hash?: string; phone?: boolean;
  hold?: (url: string) => Promise<void> | null } = {}) {
  const hive = options.hive ?? seed(t);
  const app = createApp(hive);
  const bodies: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/ui/session') return Response.json({ ok: true });
    if (url === '/api/ui/usage') bodies.push(JSON.parse(String(init?.body)));
    const response = await app.request(url, init);
    await options.hold?.(url);
    return response;
  });
  const stop = startUiUsage();
  const originalSocket = globalThis.WebSocket;
  SocketFixture.instances = [];
  globalThis.WebSocket = SocketFixture as unknown as typeof WebSocket;
  if (options.phone) window.happyDOM.setViewport({ width: 390, height: 844 });
  const home = hive.projects.listProjects()[0];
  window.happyDOM.setURL(`http://localhost/${options.hash ?? `#/inbox/${home!.slug}`}`);
  localStorage.clear();
  const pending: UiUsagePolicy[] = [];
  const heard = (policy: UiUsagePolicy) => { pending.push(policy); };
  hive.bus.on('ui-usage', heard);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    hive.bus.off('ui-usage', heard);
    await act(async () => root.unmount());
    stop(); globalThis.WebSocket = originalSocket; host.remove();
    window.happyDOM.setViewport({ width: 1024, height: 768 });
  });
  await act(async () => root.render(<App />));
  await settle();
  const counts = async () => {
    await act(async () => { await flushUiUsage(); });
    return counted(hive);
  };
  const button = (text: RegExp) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => text.test(item.textContent ?? ''));
  const click = async (text: RegExp) => {
    const found = button(text);
    assert.ok(found, String(text));
    await act(async () => found.click());
    await settle();
  };
  /** Delivers the `ui-usage` events the server published since the last delivery. */
  const deliver = async () => {
    await act(async () => { for (const policy of pending.splice(0)) SocketFixture.instances[0]!.emit('ui-usage', policy); });
    await settle();
  };
  const toggle = () => button(/^Count UI usage:/)!;
  return { hive, app, host, counts, bodies, button, click, deliver, toggle };
}

test('the app counts the screens it opens and the actions Human takes, by name only', async t => {
  const view = await mount(t);
  assert.deepEqual(await view.counts(), { 'screen.for-you.unread': 1 });

  await view.click(/^Activity$/);
  await view.click(/^Mentions$/);
  await view.click(/Needs you/);
  await act(async () => fire(window as unknown as EventTarget, new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })));
  const option = view.host.querySelector<HTMLElement>('[role="dialog"][aria-label="Jump to"] [role="option"]')!;
  await act(async () => option.click());
  await settle();
  assert.deepEqual(await view.counts(), {
    'screen.for-you.unread': 1, 'screen.for-you.activity': 1, 'action.for-you.filter.mention': 1, 'screen.needs-you': 1,
    'screen.quick-switcher': 1, 'action.quick-switcher.pick': 1,
    // The switcher's first option is a channel.
    'screen.channel': 1,
  });
  assert.ok(view.bodies.every(body => JSON.stringify(body).match(/^\{"counts":\{("[a-z.-]+":\d+,?)+\},"revision":0\}$/)),
    'a batch is event names and numbers only');
});

test('only the route the desk shows is counted, once, after any repair', async t => {
  // An empty hive opened without a route shows "No projects": no channel, no For you.
  const empty = seed(t, true);
  const first = await mount(t, { hive: empty, hash: '' });
  assert.ok(first.host.textContent?.includes('No projects'));
  assert.deepEqual(await first.counts(), {});
  // The first project brings For you, counted once.
  empty.projects.createProject(empty.identity.getAgent('human'), { name: 'Acme', slug: 'acme' });
  await act(async () => SocketFixture.instances[0]!.emit('project', { deleted: 'other' }));
  await settle();
  assert.equal(window.location.hash, '#/inbox/acme');
  assert.deepEqual(await first.counts(), { 'screen.for-you.unread': 1 });
});

test('a route without its project or to a missing channel counts the screen it lands on, once', async t => {
  const view = await mount(t, { hash: '#/inbox' });
  assert.equal(window.location.hash, '#/inbox/acme');
  assert.deepEqual(await view.counts(), { 'screen.for-you.unread': 1 }, 'For you of no project is repaired, not counted twice');
  window.location.hash = '#/tasks/acme';
  await settle();
  window.location.hash = '#/c/no-such-channel';
  await settle();
  assert.equal(window.location.hash, '#/inbox/acme');
  assert.deepEqual(await view.counts(), { 'screen.for-you.unread': 2, 'screen.tasks': 1 },
    'a deleted channel is never counted as a channel');
});

test('a link to a missing channel counts the For you it opens, and nothing else', async t => {
  const view = await mount(t, { hash: '#/c/no-such-channel' });
  assert.equal(window.location.hash, '#/inbox/acme');
  assert.deepEqual(await view.counts(), { 'screen.for-you.unread': 1 });
});

test('a phone opened without a route counts Home once', async t => {
  const view = await mount(t, { hash: '', phone: true });
  assert.match(window.location.hash, /^#\/home\//);
  assert.deepEqual(await view.counts(), { 'screen.home': 1 });
});

test('turned off in Settings, the app counts nothing more and the server keeps what it had', async t => {
  const view = await mount(t);
  const before = await view.counts();
  assert.deepEqual(before, { 'screen.for-you.unread': 1 });
  assert.equal(view.toggle().textContent, 'Count UI usage: on');
  assert.equal(view.toggle().getAttribute('aria-pressed'), 'true');
  await act(async () => view.toggle().click());
  await settle();
  assert.equal(view.toggle().textContent, 'Count UI usage: off');
  assert.equal(view.hive.uiUsage.policy().enabled, false);
  await view.click(/Needs you/);
  assert.deepEqual(await view.counts(), before, 'nothing is counted while off');
  await act(async () => view.toggle().click());
  await settle();
  assert.equal(view.hive.uiUsage.policy().enabled, true);
  await view.click(/^For you/);
  assert.deepEqual(await view.counts(), { ...before, 'screen.for-you.unread': 2 }, 'on again, it counts again');
});

test('a change made in another window reaches this one, and an older snapshot never undoes it', async t => {
  let held: Promise<void> | null = null;
  let release = () => {};
  const view = await mount(t, { hold: url => url === '/api/ui/snapshot' ? held : null });
  const before = await view.counts();
  // Another window turns the counter off: this one hears it, drops what waits and counts nothing more.
  await view.click(/^Activity$/);
  await view.app.request('/api/ui/settings/ui-usage', { method: 'DELETE' });
  await view.deliver();
  assert.equal(view.toggle().textContent, 'Count UI usage: off');
  await view.click(/Needs you/);
  assert.deepEqual(await view.counts(), before);
  // On again there: this window counts again.
  await view.app.request('/api/ui/settings/ui-usage', { method: 'POST' });
  await view.deliver();
  assert.equal(view.toggle().textContent, 'Count UI usage: on');
  await view.click(/^For you/);
  assert.deepEqual(await view.counts(), { ...before, 'screen.for-you.unread': 2 });

  // A snapshot computed while the counter was on arrives after Human turned it off here.
  held = new Promise(resolve => { release = resolve; });
  await act(async () => SocketFixture.instances[0]!.emit('hello', {}));
  await act(async () => view.toggle().click());
  await view.deliver();
  assert.equal(view.toggle().textContent, 'Count UI usage: off');
  release();
  held = null;
  await settle();
  assert.equal(view.toggle().textContent, 'Count UI usage: off', 'the older snapshot does not turn it back on');
  await view.click(/Needs you/);
  assert.deepEqual(await view.counts(), { ...before, 'screen.for-you.unread': 2 });
});

test('what another window counts while the counter is off is never stored, even once it is on again', async t => {
  const view = await mount(t);
  // A second window: its own counter (module instance), sending to the same server.
  const other = await import(`${new URL('./ui-usage.ts', import.meta.url).href}?window=other`) as typeof import('./ui-usage.ts');
  const sent: number[] = [];
  const stopOther = other.startUiUsage(async batch => {
    sent.push(batch.revision);
    await view.app.request('/api/ui/usage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch) });
  });
  t.after(stopOther);
  other.setUiUsagePolicy(view.hive.uiUsage.policy());
  const before = await view.counts();
  // This window turns the counter off and on again; the other one has not heard and counts meanwhile.
  await act(async () => view.toggle().click());
  await settle();
  other.trackUi('screen.search');
  other.trackUi('action.dm.close');
  await act(async () => view.toggle().click());
  await settle();
  await other.flushUiUsage();
  assert.deepEqual(sent, [0], 'it sent what it counted under the setting it knew');
  assert.deepEqual(counted(view.hive), before, 'the server dropped all of it');
  // Once it hears the current setting, it counts again.
  other.setUiUsagePolicy(view.hive.uiUsage.policy());
  other.trackUi('screen.search');
  await other.flushUiUsage();
  assert.deepEqual(counted(view.hive), { ...before, 'screen.search': 1 });
  // Hearing each change as it happens, it drops what waited when the counter goes off and counts nothing while off.
  view.hive.bus.on('ui-usage', other.setUiUsagePolicy);
  t.after(() => view.hive.bus.off('ui-usage', other.setUiUsagePolicy));
  other.trackUi('screen.search');
  await act(async () => view.toggle().click());
  await settle();
  other.trackUi('screen.search');
  await other.flushUiUsage();
  await act(async () => view.toggle().click());
  await settle();
  await other.flushUiUsage();
  assert.deepEqual(counted(view.hive), { ...before, 'screen.search': 1 });
});

/** IntersectionObserver as a test drives it: `show` brings the observed elements into view. */
class ObserverFixture {
  static instances: ObserverFixture[] = [];
  readonly targets = new Set<Element>();
  constructor(readonly callback: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void) { ObserverFixture.instances.push(this); }
  observe(target: Element) { this.targets.add(target); }
  unobserve(target: Element) { this.targets.delete(target); }
  disconnect() { this.targets.clear(); }
  static observed() { return ObserverFixture.instances.flatMap(observer => [...observer.targets]); }
  static show() {
    for (const observer of ObserverFixture.instances)
      if (observer.targets.size) observer.callback([...observer.targets].map(target => ({ isIntersecting: true, target })));
  }
}

/** A sheet alone on a real hive, opened and closed by the test, with the counter on. */
function sheetFixture(t: TestContext, hive: Hive) {
  const app = createApp(hive);
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) =>
    url === '/api/ui/session' ? Response.json({ ok: true }) : app.request(url, init));
  const stop = startUiUsage(async batch => { await app.request('/api/ui/usage', { method: 'POST', body: JSON.stringify(batch),
    headers: { 'content-type': 'application/json' } }); });
  setUiUsagePolicy(hive.uiUsage.policy());
  ObserverFixture.instances = [];
  Object.assign(globalThis, { IntersectionObserver: ObserverFixture });
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    stop(); host.remove();
    delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  });
  const render = async (sheet: ReactElement | null) => { await act(async () => root.render(sheet)); await settle(); };
  const counts = async () => { await act(async () => { await flushUiUsage(); }); return counted(hive); };
  return { host, render, counts };
}

test("the agent panel's Lifecycle counts once per opening, when it comes into view", async t => {
  const hive = seed(t);
  const brain = hive.identity.join({ role: 'brain' }).agent;
  const sheet = sheetFixture(t, hive);
  const panel = (tick: number) => <AgentPanel agentId={brain.id} agents={hive.identity.listAgents()} projects={hive.projects.listProjects()}
    tick={tick} onClose={() => {}} onMessage={() => {}} onClear={() => {}} onResume={() => {}} onOpenTask={() => {}}
    onOpenThread={() => {}} onChanged={async () => {}} />;
  await sheet.render(panel(0));
  assert.ok(sheet.host.querySelector('section[aria-label="Lifecycle"]'));
  assert.deepEqual(await sheet.counts(), { 'screen.agent': 1 }, 'below the fold, the Lifecycle is not counted');
  await act(async () => ObserverFixture.show());
  await sheet.render(panel(1));
  await act(async () => ObserverFixture.show());
  assert.deepEqual(await sheet.counts(), { 'screen.agent': 1, 'screen.agent.lifecycle': 1 }, 'a refresh counts it no more');
  await sheet.render(null);
  await sheet.render(panel(2));
  await act(async () => ObserverFixture.show());
  assert.deepEqual(await sheet.counts(), { 'screen.agent': 2, 'screen.agent.lifecycle': 2 }, 'opened again, it counts again');
});

test("the Accounts sheet counts its usage figures once per opening, and only when an account shows some", async t => {
  const hive = seed(t);
  const human = hive.identity.getAgent('human');
  const sheet = sheetFixture(t, hive);
  await sheet.render(<AccountsSheet tick={0} onClose={() => {}} />);
  await act(async () => ObserverFixture.show());
  assert.deepEqual(await sheet.counts(), { 'screen.accounts': 1 }, 'no account: no usage shown');
  const work = hive.accounts.create(human, { driver: 'codex', label: 'Codex work', homePath: '', shadowPath: '' });
  const home = hive.accounts.create(human, { driver: 'codex', label: 'Codex home', homePath: '~/.codex-home', shadowPath: '' });
  await sheet.render(<AccountsSheet tick={1} onClose={() => {}} />);
  await act(async () => ObserverFixture.show());
  assert.deepEqual(ObserverFixture.observed(), [], 'accounts with no usage yet are not usage figures');
  assert.deepEqual(await sheet.counts(), { 'screen.accounts': 1 });
  for (const account of [work, home]) hive.accountUsage.record({ accountId: account.id, capturedAt: Date.now(), source: 'codex',
    plan: 'subscription', windows: [], error: null, limitErrorAt: null });
  await sheet.render(<AccountsSheet tick={2} onClose={() => {}} />);
  assert.equal(ObserverFixture.observed().length, 2);
  await act(async () => ObserverFixture.show());
  await sheet.render(<AccountsSheet tick={3} onClose={() => {}} />);
  await act(async () => ObserverFixture.show());
  assert.deepEqual(await sheet.counts(), { 'screen.accounts': 1, 'screen.accounts.usage': 1 }, 'two rows and a refresh: once');
  await sheet.render(null);
  // Without IntersectionObserver, figures shown are figures seen.
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  await sheet.render(<AccountsSheet tick={3} onClose={() => {}} />);
  assert.deepEqual(await sheet.counts(), { 'screen.accounts': 2, 'screen.accounts.usage': 2 });
});
