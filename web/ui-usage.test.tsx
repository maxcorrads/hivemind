import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { act } from 'react';
import { Hive } from '../src/server/hive.ts';
import { createApp } from '../src/server/app.ts';
import { App } from './App.tsx';
import { flushUiUsage, startUiUsage } from './ui-usage.ts';

// The local UI usage counter end to end (#477): the mounted app counts routes, sheets and actions by name, the server
// keeps them per day, and Settings turns it off.

const window = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLSelectElement: window.HTMLSelectElement,
  KeyboardEvent: window.KeyboardEvent, location: window.location, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
after(() => window.happyDOM.close());

class QuietSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() { queueMicrotask(() => { this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ type: 'hello', payload: {} }) }); }); }
  close() { this.onclose?.(); }
}

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
const fire = (target: EventTarget, event: unknown) => target.dispatchEvent(event as Event);

async function mount(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ui-usage-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  const home = hive.projects.listProjects()[0]!;
  const app = createApp(hive);
  const bodies: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/ui/session') return Response.json({ ok: true });
    if (url === '/api/ui/usage') bodies.push(JSON.parse(String(init?.body)));
    return app.request(url, init);
  });
  const stop = startUiUsage();
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = QuietSocket as unknown as typeof WebSocket;
  window.happyDOM.setURL(`http://localhost/#/inbox/${home.slug}`);
  localStorage.clear();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    stop(); globalThis.WebSocket = originalSocket; host.remove();
    hive.db.close(); rmSync(dir, { recursive: true, force: true });
  });
  await act(async () => root.render(<App />));
  await settle();
  const counts = async () => {
    await act(async () => { await flushUiUsage(); });
    return Object.fromEntries(hive.uiUsage.report(1).events.filter(row => row.count > 0).map(row => [row.event, row.count]));
  };
  const button = (text: RegExp) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => text.test(item.textContent ?? ''));
  return { hive, home, host, counts, bodies, button };
}

test('the app counts the screens it opens and the actions Human takes, by name only', async t => {
  const view = await mount(t);
  assert.deepEqual(await view.counts(), { 'screen.for-you.unread': 1 });

  await act(async () => view.button(/^Activity$/)!.click());
  await act(async () => view.button(/^Mentions$/)!.click());
  await act(async () => view.button(/Needs you/)!.click());
  await settle();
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
  assert.ok(view.bodies.every(body => JSON.stringify(body).match(/"counts":\{("[a-z.-]+":\d+,?)+\}/)),
    'a batch is event names and numbers only');
});

test('turned off in Settings, the app counts nothing more and the server keeps what it had', async t => {
  const view = await mount(t);
  const before = await view.counts();
  assert.deepEqual(before, { 'screen.for-you.unread': 1 });
  const toggle = () => view.button(/^Count UI usage:/)!;
  assert.equal(toggle().textContent, 'Count UI usage: on');
  assert.equal(toggle().getAttribute('aria-pressed'), 'true');
  await act(async () => toggle().click());
  await settle();
  assert.equal(toggle().textContent, 'Count UI usage: off');
  assert.equal(view.hive.uiUsage.enabled(), false);
  await act(async () => view.button(/Needs you/)!.click());
  await settle();
  assert.deepEqual(await view.counts(), before, 'nothing is counted while off');
  await act(async () => toggle().click());
  await settle();
  assert.equal(view.hive.uiUsage.enabled(), true);
  await act(async () => view.button(/^For you/)!.click());
  await settle();
  assert.deepEqual(await view.counts(), { ...before, 'screen.for-you.unread': 2 }, 'on again, it counts again');
});
