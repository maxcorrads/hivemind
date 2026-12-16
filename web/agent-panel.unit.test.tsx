import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import type { Agent, Project } from '../src/shared/types.ts';
import type { AgentOverview } from '../src/shared/agent-management.ts';
import type { TerminalState } from './use-terminal.ts';
import type { NativeMessage } from './native-bridge.ts';

const window = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage,
  CustomEvent: window.CustomEvent, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const { AgentPanel } = await import('./AgentPanel.tsx');
const { verifiedStopSession } = await import('./agent-runtime.ts');
const { LaunchSheet } = await import('./LaunchSheet.tsx');
const { api } = await import('./api.ts');
const { TERMINAL_EVENT, BROKER_UNAVAILABLE_HINT } = await import('./native-bridge.ts');
const { resetTerminalHub, terminalHub } = await import('./use-terminal.ts');
const { CONVERSATION_DEADLINE_MS } = await import('./agent-conversation.ts');
after(() => window.happyDOM.close());
beforeEach(() => { document.body.innerHTML = ''; resetTerminalHub(); catalog = [{ id: buildMac, label: 'Build Mac', online: true }]; accounts = [];
  lifecycleGate = null; });

const agent: Agent = { id: 'a1', name: 'Atlas', role: 'brain', seniority: 'senior', focus: 'coord', online: true,
  lastSeenAt: 0, createdAt: 0, projectId: 'p1', project: 'acme', identityRevision: 2 };
const buildMac = '20000000-0000-4000-8000-000000000001';
/** What the server's host catalog answers. */
let catalog = [{ id: buildMac, label: 'Build Mac', online: true }];
/** Holds each lifecycle request (stop_requested, stop_observed) until it settles, when a test sets it. */
let lifecycleGate: ((kind: string) => Promise<void>) | null = null;
/** What the server's account catalog answers (the fields a conversation scan takes). */
let accounts: Array<{ driver: 'claude' | 'codex'; homePath: string; shadowPath: string }> = [];
const overview = (patch: Partial<AgentOverview> = {}): AgentOverview => ({ agent, identityRevision: 2, profile: { type: 'fixed' },
  work: { task: null, assigned: 0, delegated: 0, toReview: 0 }, currentTask: null,
  inbox: { queued: { atLeast: 2, exact: true }, awaitingReceipt: 1, acknowledgedMessages: 5, lastAcknowledgedAt: null },
  traffic: { since: 100, bytes: 2048, calls: 3, routes: {} }, lifecycle: [], ...patch });

async function mount(response: () => AgentOverview = overview, native = false, projects: Project[] = []) {
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  const posted: NativeMessage[] = [];
  if (native) (window as typeof window & { webkit?: unknown }).webkit = { messageHandlers: { hivemind: {
    postMessage: (message: NativeMessage) => posted.push(message) } } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ path, method, body });
    if (path === '/api/ui/session') return Response.json({ ok: true });
    if (path.endsWith('/overview')) return Response.json(response());
    if (path.endsWith('/identity')) return Response.json({ agent: response().agent, identityRevision: 3 });
    if (path.endsWith('/remove-impact')) return Response.json({ agentId: 'a1', name: 'Atlas',
      cancelled: { count: 1, taskIds: ['t1'] }, unreviewed: { count: 2, taskIds: ['t2', 't3'] },
      terminalSession: null, launch: null, pendingLaunch: false, pendingNativeCleanup: false,
      impactToken: 'a'.repeat(64) });
    if (path.endsWith('/remove')) return Response.json({ agent: response().agent });
    if (path.endsWith('/runtime-event')) {
      await lifecycleGate?.((body as { kind: string }).kind);
      return Response.json({ event: { kind: (body as { kind: string }).kind } });
    }
    if (path === '/api/ui/hosts') return Response.json({ hosts: catalog });
    if (path === '/api/ui/accounts') return Response.json({ accounts, policies: { codex: 'sequential', claude: 'sequential' }, usage: [] });
    return Response.json({ error: 'unexpected ' + path }, { status: 404 });
  };
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host as unknown as Element);
  let closed = false;
  let tick = 0;
  const render = () => <AgentPanel agentId="a1" agents={[agent]} projects={projects} tick={tick} onClose={() => { closed = true; }}
    onMessage={() => {}} onClear={() => {}} onResume={() => {}} onOpenTask={() => {}} onOpenThread={() => {}} onChanged={async () => {}} />;
  await act(async () => root.render(render()));
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  await settle();
  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll('button')).find(item => item.textContent?.trim() === label);
    assert.ok(button, label); await act(async () => button.click()); await settle();
  };
  const type = async (label: string, value: string) => {
    const input = Array.from(host.querySelectorAll('label')).find(item => item.firstChild?.textContent?.trim() === label)?.querySelector('input');
    assert.ok(input, label);
    await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event); });
  };
  return { host, calls, posted, click, type, settle, closed: () => closed,
    /** The panel's Conversation line, or null when it shows none. */
    conversation: () => Array.from(host.querySelectorAll('p')).find(item => item.textContent?.startsWith('Conversation:'))?.textContent ?? null,
    /** The conversations-find messages the page posted, in order. */
    finds: () => posted.filter((message): message is Extract<NativeMessage, { type: 'conversations-find' }> => message.type === 'conversations-find'),
    fromApp: async (detail: object) => { await act(async () => window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail }))); },
    refresh: async () => { tick++; await act(async () => root.render(render())); await settle(); },
    cleanup: async () => {
    await act(async () => root.unmount()); host.remove(); globalThis.fetch = originalFetch;
    delete (window as typeof window & { webkit?: unknown }).webkit; resetTerminalHub();
  } };
}

test('fixed overview shows unknown launch config and saves only changed identity with its revision', async () => {
  const f = await mount();
  try {
    assert.match(f.host.textContent!, /Software and model: unknown/);
    assert.match(f.host.textContent!, /2 queued/);
    assert.match(f.host.textContent!, /2.0 KB returned across 3 calls since server start/);
    assert.equal(f.host.querySelector('button')?.getAttribute('aria-label'), 'Close dialog');
    await f.type('Focus', 'planning'); await f.click('Save identity');
    assert.deepEqual(f.calls.find(call => call.path.endsWith('/identity')),
      { path: '/api/ui/agents/a1/identity', method: 'PATCH', body: { expectedRevision: 2, focus: 'planning' } });
  } finally { await f.cleanup(); }
});

test('remove previews exact task impact and sends the preview token on confirmation', async () => {
  const f = await mount();
  try {
    await f.click('Review removal impact…');
    assert.match(f.host.textContent!, /cancel 1 tasks and leave 2 tasks without a reviewer/);
    assert.match(f.host.textContent!, /t1/);
    await f.click('Confirm removal');
    assert.deepEqual(f.calls.find(call => call.path.endsWith('/remove')),
      { path: '/api/ui/agents/a1/remove', method: 'POST', body: { impactToken: 'a'.repeat(64) } });
    assert.equal(f.closed(), true);
  } finally { await f.cleanup(); }
});

test('a realtime identity revision change blocks stale edits until the saved values are reloaded', async () => {
  let latest = overview();
  const f = await mount(() => latest);
  try {
    await f.type('Focus', 'planning');
    latest = overview({ agent: { ...agent, focus: 'review', identityRevision: 3 }, identityRevision: 3 });
    await f.refresh();
    assert.match(f.host.textContent!, /Current saved focus: review/);
    await f.click('Save identity');
    assert.equal(f.calls.some(call => call.path.endsWith('/identity')), false);
    await f.click('Reload saved values');
    await f.type('Focus', 'planning'); await f.click('Save identity');
    assert.deepEqual(f.calls.find(call => call.path.endsWith('/identity'))?.body,
      { expectedRevision: 3, focus: 'planning' });
  } finally { await f.cleanup(); }
});

test('a worker panel offers identity edits only: the capability card went with worker matching', async () => {
  const worker = { ...agent, role: 'worker' as const };
  const f = await mount(() => overview({ agent: worker }));
  try {
    assert.match(f.host.textContent!, /Identity/);
    assert.doesNotMatch(f.host.textContent!, /Capabilit|Enabled for routing/);
    assert.ok(!f.calls.some(call => call.path.endsWith('/capability')));
  } finally { await f.cleanup(); }
});

test('stop requires a connected broker and unique live project/name ownership', () => {
  const session = { name: 'hm-acme-atlas', project: 'acme', agent: 'Atlas', alive: true, attached: 0, createdAt: 0 };
  const state: TerminalState = { native: true, tmux: 'available', broker: 'connected',
    sessions: [session], lastKnownSessions: [session], lastError: null };
  const seat = { ...agent, terminalSession: session.name };
  assert.equal(verifiedStopSession(seat, [seat], state), session.name);
  assert.equal(verifiedStopSession(seat, [seat], { ...state, broker: 'unavailable', sessions: null }), null);
  assert.equal(verifiedStopSession(seat, [seat, { ...seat, id: 'a2' }], state), null);
  assert.equal(verifiedStopSession(seat, [seat], { ...state, sessions: [{ ...session, agent: 'Other' }] }), null);
  assert.equal(verifiedStopSession(seat, [seat], { ...state, sessions: [{ ...session, agent: 'ATLAS' }] }), session.name,
    'the session is matched to the name without case');
});

test('fixed Stop waits for native kill acknowledgement before logging the observation', async () => {
  const withSession = { ...agent, terminalSession: 'hm-acme-atlas' };
  const f = await mount(() => overview({ agent: withSession }), true);
  try {
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connected' });
    await f.fromApp({ type: 'sessions', items: [{ name: 'hm-acme-atlas', project: 'acme', agent: 'Atlas',
      alive: true, attached: 0, createdAt: 0 }] });
    await f.click('Stop session…'); await f.click('Confirm Stop');
    const [kill] = kills(f.posted);
    assert.ok(kill?.id);
    assert.deepEqual(kill.sessions, [{ name: 'hm-acme-atlas', host: null, createdAt: 0 }], 'only the session confirmed, on this Mac');
    assert.equal(f.calls.filter(call => call.path.endsWith('/runtime-event')).length, 1,
      'only stop_requested is logged before the broker ACK');
    await f.fromApp(killed(kill));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    assert.deepEqual(f.calls.filter(call => call.path.endsWith('/runtime-event')).map(call => call.body),
      [{ kind: 'stop_requested', session: 'hm-acme-atlas' }, { kind: 'stop_observed', session: 'hm-acme-atlas' }]);
    assert.match(f.host.textContent!, /closed by the native broker/);
  } finally { await f.cleanup(); }
});

test('a session on a remote host shows its host, and Stop ends it through the same native kill', async () => {
  const withSession = { ...agent, terminalSession: 'hm-acme-atlas' };
  const f = await mount(() => overview({ agent: withSession }), true);
  try {
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connected' });
    await f.fromApp({ type: 'sessions', items: [{ name: 'hm-acme-atlas', project: 'acme', agent: 'Atlas',
      alive: true, attached: 0, createdAt: 0 }] });
    assert.match(f.host.textContent!, /Session: running · hm-acme-atlas(?! on)/);
    assert.equal(f.calls.some(call => call.path === '/api/ui/hosts'), false, 'no host, no catalog asked for, as before hosts');
    await f.fromApp({ type: 'sessions', items: [{ name: 'hm-acme-atlas', project: 'acme', agent: 'Atlas',
      alive: true, attached: 0, createdAt: 0, host: buildMac }] });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    assert.match(f.host.textContent!, /Session: running · hm-acme-atlas on Build Mac/);
    await f.click('Stop session…');
    assert.match(f.host.textContent!, /Stop hm-acme-atlas on Build Mac\? The native broker will end this session/);
    await f.click('Confirm Stop');
    const [kill] = kills(f.posted);
    assert.deepEqual(kill?.sessions, [{ name: 'hm-acme-atlas', host: buildMac, createdAt: 0 }], 'the broker kills it on its host');
  } finally { await f.cleanup(); }
});

/** The exact kills the page asked of the app, in order; never a kill by name. */
const kills = (posted: NativeMessage[]) => {
  assert.ok(!posted.some(message => (message.type as string) === 'terminal-kill'), 'nothing is killed by name');
  return posted.filter((message): message is Extract<NativeMessage, { type: 'terminal-kill-exact' }> => message.type === 'terminal-kill-exact');
};
/** The app's answer that every session of `kill` ended. */
const killed = (kill: Extract<NativeMessage, { type: 'terminal-kill-exact' }>) =>
  ({ type: 'terminal-killed', id: kill.id, sessions: kill.sessions.map(item => item.name), errors: [] });
/** The broker's list: Atlas's session, created at each of `createdAt`. */
const atlasListed = (...createdAt: number[]) => ({ type: 'sessions', items: createdAt.map(created => ({ name: 'hm-acme-atlas', project: 'acme',
  agent: 'Atlas', alive: true, attached: 0, createdAt: created })) });
/** The lifecycle requests the panel made, by kind. */
const logged = (calls: Array<{ path: string; body: unknown }>) =>
  calls.filter(call => call.path.endsWith('/runtime-event')).map(call => (call.body as { kind: string }).kind);
const WITHDRAWN = /The session changed while you were asked, so the Stop is withdrawn/;

test('a Stop confirmation is withdrawn when another session takes the name, and stops only the session confirmed', async () => {
  const withSession = { ...agent, terminalSession: 'hm-acme-atlas' };
  const f = await mount(() => overview({ agent: withSession }), true);
  const confirmation = () => f.host.querySelector('[aria-label="Confirm session stop"]');
  try {
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connected' });
    await f.fromApp(atlasListed(1_000));
    await f.click('Stop session…');
    assert.ok(confirmation());
    // The session was relaunched under the same name while Human was asked: the question no longer stands.
    await f.fromApp(atlasListed(5_000)); await f.settle();
    assert.equal(confirmation(), null);
    assert.match(f.host.textContent!, WITHDRAWN);
    assert.equal(f.host.querySelector('.err'), null, 'a withdrawal is not an outcome');
    assert.deepEqual(kills(f.posted), [], 'nothing was sent');
    assert.deepEqual(logged(f.calls), [], 'nothing was logged');

    // Asked again, the confirmation names the session running now.
    await f.click('Stop session…');
    assert.doesNotMatch(f.host.textContent!, WITHDRAWN, 'a new question clears the old notice');
    await f.click('Confirm Stop');
    assert.deepEqual(kills(f.posted).map(kill => kill.sessions), [[{ name: 'hm-acme-atlas', host: null, createdAt: 5_000 }]]);
  } finally { await f.cleanup(); }
});

test('a session just started on its host cannot be stopped until the broker lists its creation time', async () => {
  const withSession = { ...agent, terminalSession: 'hm-acme-atlas' };
  const f = await mount(() => overview({ agent: withSession }), true);
  const stopButton = () => Array.from(f.host.querySelectorAll('button')).find(item => item.textContent?.trim() === 'Stop session…')!;
  try {
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connected' });
    await f.fromApp({ type: 'sessions', items: [{ name: 'hm-acme-atlas', project: 'acme', agent: 'Atlas', alive: true, attached: 0,
      createdAt: 1_700_000_000_123, host: buildMac, provisional: true }] });
    assert.match(f.host.textContent!, /Session: running · hm-acme-atlas/);
    assert.equal(stopButton().disabled, true);
    assert.match(stopButton().title, /just started on its host/);
    await f.fromApp({ type: 'sessions', items: [{ name: 'hm-acme-atlas', project: 'acme', agent: 'Atlas', alive: true, attached: 0,
      createdAt: 1_700_000_000_000, host: buildMac }] });
    assert.equal(stopButton().disabled, false, 'listed with tmux\'s time');
  } finally { await f.cleanup(); }
});

test('a Stop the broker refuses for a replaced session is reported, with what was sent and nothing logged as stopped', async () => {
  const withSession = { ...agent, terminalSession: 'hm-acme-atlas' };
  const f = await mount(() => overview({ agent: withSession }), true);
  try {
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connected' });
    await f.fromApp(atlasListed(1_000));
    await f.click('Stop session…'); await f.click('Confirm Stop');
    const [kill] = kills(f.posted);
    assert.deepEqual(kill?.sessions, [{ name: 'hm-acme-atlas', host: null, createdAt: 1_000 }], 'the identity the broker checks');
    assert.deepEqual(logged(f.calls), ['stop_requested'], 'nothing more before the broker answers');
    await f.fromApp({ type: 'terminal-killed', id: kill!.id, sessions: [], errors: [{ session: 'hm-acme-atlas', code: 'no-such-session',
      message: 'hm-acme-atlas is no longer the session you confirmed; nothing was stopped' }] });
    await f.settle();
    assert.match(f.host.textContent!, /Session stop failed: hm-acme-atlas is no longer the session you confirmed/);
    assert.deepEqual(logged(f.calls), ['stop_requested'], 'no stop observed');
    assert.doesNotMatch(f.host.textContent!, /closed by the native broker/);
  } finally { await f.cleanup(); }
});

test('a replacement that appears while the stop request is logged is never killed: the panel checks again right before the kill', async () => {
  const withSession = { ...agent, terminalSession: 'hm-acme-atlas' };
  const f = await mount(() => overview({ agent: withSession }), true);
  let release!: () => void;
  try {
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connected' });
    await f.fromApp(atlasListed(1_000));
    await f.click('Stop session…');
    lifecycleGate = kind => kind === 'stop_requested' ? new Promise(resolve => { release = resolve; }) : Promise.resolve();
    await f.click('Confirm Stop');
    assert.deepEqual(logged(f.calls), ['stop_requested']);
    // The session ends and a relaunch takes its name while that request is on its way.
    await f.fromApp(atlasListed(5_000));
    await act(async () => { release(); await new Promise(resolve => setTimeout(resolve, 5)); });
    await f.settle();
    assert.deepEqual(kills(f.posted), [], 'the relaunch is not killed');
    assert.match(f.host.textContent!, /Session stop failed: hm-acme-atlas is no longer the session you confirmed.*Nothing was stopped/);
    assert.deepEqual(logged(f.calls), ['stop_requested']);
  } finally { await f.cleanup(); }
});

test('a late acknowledgement takes off only the stopped session, and an outcome the broker cannot give is not called a withdrawal', async () => {
  const withSession = { ...agent, terminalSession: 'hm-acme-atlas' };
  const f = await mount(() => overview({ agent: withSession }), true);
  try {
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connected' });
    await f.fromApp(atlasListed(1_000));
    await f.click('Stop session…'); await f.click('Confirm Stop');
    const [kill] = kills(f.posted);
    // The broker lists the relaunch before its answer to the kill arrives.
    await f.fromApp(atlasListed(5_000));
    await f.fromApp(killed(kill!)); await f.settle();
    assert.match(f.host.textContent!, /Session hm-acme-atlas closed by the native broker/);
    assert.deepEqual(terminalHub()!.state.sessions?.map(item => item.createdAt), [5_000], 'the relaunch stays listed');
    assert.match(f.host.textContent!, /Session: running · hm-acme-atlas/);
    assert.doesNotMatch(f.host.textContent!, WITHDRAWN);

    // A broker lost while the kill is on its way: the outcome is unknown, and that is what the panel says.
    await f.click('Stop session…'); await f.click('Confirm Stop');
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'unavailable' }); await f.settle();
    assert.equal(f.host.querySelector('.err')?.textContent, `Session stop failed: ${BROKER_UNAVAILABLE_HINT}`);
    assert.doesNotMatch(f.host.textContent!, /nothing was stopped/i);
  } finally { await f.cleanup(); }
});

test('Stop before removal stops only the session checked; a replacement withdraws the whole removal, never removing without its Stop', async () => {
  const withSession = { ...agent, terminalSession: 'hm-acme-atlas' };
  const f = await mount(() => overview({ agent: withSession }), true);
  const checkbox = () => f.host.querySelector<HTMLInputElement>('label.check input');
  const removed = () => f.calls.some(call => call.path.endsWith('/remove'));
  const confirmRemoval = () => Array.from(f.host.querySelectorAll('button')).find(item => item.textContent?.trim() === 'Confirm removal');
  try {
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connected' });
    await f.fromApp(atlasListed(1_000));
    await f.click('Review removal impact…');
    await act(async () => checkbox()!.click()); await f.settle();
    assert.equal(checkbox()!.checked, true);
    await f.fromApp(atlasListed(5_000)); await f.settle();
    assert.equal(confirmRemoval(), undefined, 'the removal confirmed with that Stop no longer stands');
    assert.match(f.host.textContent!, /the removal is withdrawn and nothing was removed/);
    assert.deepEqual(kills(f.posted), []);
    assert.equal(removed(), false);

    // The click lands before the panel caught up with the broker's latest list: the panel checks that list itself.
    await f.click('Review removal impact…');
    await act(async () => checkbox()!.click()); await f.settle();
    const confirm = confirmRemoval()!;
    await act(async () => {
      window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT, { detail: atlasListed(9_000) }));
      confirm.click();
    });
    await f.settle();
    assert.deepEqual(kills(f.posted), [], 'nothing was sent');
    assert.equal(removed(), false, 'nothing was removed');
    assert.equal(confirmRemoval(), undefined, 'and it is not offered without its Stop');
    assert.match(f.host.querySelector('.err')?.textContent ?? '', /Removal did not complete: hm-acme-atlas is no longer the session you confirmed/);
    assert.deepEqual(logged(f.calls), []);

    // Checked against the session running now, the broker is asked to stop exactly that one before the removal.
    await f.click('Review removal impact…');
    await act(async () => checkbox()!.click()); await f.settle();
    await f.click('Confirm removal');
    const [kill] = kills(f.posted);
    assert.deepEqual(kill?.sessions, [{ name: 'hm-acme-atlas', host: null, createdAt: 9_000 }]);
    assert.equal(removed(), false, 'removal waits for the stop');
    await f.fromApp(killed(kill!));
    await f.settle();
    assert.equal(removed(), true);
  } finally { await f.cleanup(); }
});

test('a session that starts while the stop before removal is logged keeps the agent: nothing is removed', async () => {
  const withSession = { ...agent, terminalSession: 'hm-acme-atlas' };
  const f = await mount(() => overview({ agent: withSession }), true);
  let release!: () => void;
  try {
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connected' });
    await f.fromApp(atlasListed(1_000));
    await f.click('Review removal impact…');
    await act(async () => f.host.querySelector<HTMLInputElement>('label.check input')!.click()); await f.settle();
    lifecycleGate = kind => kind === 'stop_observed' ? new Promise(resolve => { release = resolve; }) : Promise.resolve();
    await f.click('Confirm removal');
    const [kill] = kills(f.posted);
    await f.fromApp(killed(kill!));
    // The session ended; a relaunch of the agent starts while the observation is logged.
    await f.fromApp(atlasListed(5_000));
    await act(async () => { release(); await new Promise(resolve => setTimeout(resolve, 5)); });
    await f.settle();
    assert.equal(f.calls.some(call => call.path.endsWith('/remove')), false, 'nothing was removed');
    assert.match(f.host.querySelector('.err')?.textContent ?? '',
      /Removal did not complete: hm-acme-atlas was stopped, but another session of the agent started meanwhile/);
    assert.deepEqual(kills(f.posted).length, 1, 'the relaunch is not killed');
  } finally { await f.cleanup(); }
});

test('a Stop of the session already checked for removal fulfils that choice without calling it withdrawn', async () => {
  const withSession = { ...agent, terminalSession: 'hm-acme-atlas' };
  const f = await mount(() => overview({ agent: withSession }), true);
  try {
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connected' });
    await f.fromApp(atlasListed(1_000));
    await f.click('Review removal impact…');
    await act(async () => f.host.querySelector<HTMLInputElement>('label.check input')!.click()); await f.settle();
    await f.click('Stop session…'); await f.click('Confirm Stop');
    await f.fromApp(killed(kills(f.posted)[0]!)); await f.settle();
    assert.match(f.host.textContent!, /Session hm-acme-atlas closed by the native broker/);
    assert.doesNotMatch(f.host.textContent!, /withdrawn/);
    assert.ok(Array.from(f.host.querySelectorAll('button')).some(item => item.textContent?.trim() === 'Confirm removal'),
      'the removal stands, its Stop done');
  } finally { await f.cleanup(); }
});

test('targeted fixed resume selects exactly one agent and requires an explicit software choice', async () => {
  const originalContext = api.launchContext, originalAccounts = api.accounts;
  api.launchContext = async () => ({ project: { id: 'p1', slug: 'acme' },
    hivemindMcp: { command: 'hivemind', args: ['mcp'], env: {} } });
  // A loaded catalog without accounts: a launch of codex waits for the catalog, then runs as before accounts.
  api.accounts = async () => ({ accounts: [], policies: { codex: 'sequential', claude: 'sequential' }, usage: [] });
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host as unknown as Element);
  // Launching is the apps': the sheet's form exists only there.
  (window as typeof window & { webkit?: unknown }).webkit = { messageHandlers: { hivemind: { postMessage: () => {} } } };
  try {
    await act(async () => root.render(<LaunchSheet projects={[{ id: 'p1', slug: 'acme', name: 'Acme',
      worktree: '/tmp/acme', createdAt: 0 }]} agents={[agent, { ...agent, id: 'a2', name: 'Bea' }]}
      defaultProject="acme" resumeAgentId="a1" onClose={() => {}} />));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    const software = Array.from(host.querySelectorAll('label')).find(label => label.firstChild?.textContent?.trim() === 'Software')?.querySelector('input');
    assert.ok(software);
    assert.equal(software.value, '');
    assert.match(host.textContent!, /Resume Atlas only/);
    assert.doesNotMatch(host.textContent!, /From a template/);
    assert.equal(host.querySelectorAll('.launch-card').length, 1);
    await act(async () => window.dispatchEvent(new window.CustomEvent(TERMINAL_EVENT,
      { detail: { type: 'terminal-status', tmux: 'available', broker: 'connected' } })));
    const start = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Open in Terminal');
    assert.ok(start?.disabled, 'nothing launches before a software is chosen');
    assert.equal(host.querySelector('.launch-card button'), null, 'a card has no action of its own');
    assert.equal(host.querySelector('.launch-pre'), null);
    await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(software, 'codex');
      software.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event); });
    assert.equal(start.disabled, false);
    assert.match(host.querySelector('.launch-pre')?.textContent ?? '', /codex [^]*resume=Atlas/);
  } finally {
    await act(async () => root.unmount()); host.remove(); api.launchContext = originalContext; api.accounts = originalAccounts;
    delete (window as typeof window & { webkit?: unknown }).webkit; resetTerminalHub();
  }
});

test('a task-bound worker without a running session offers Resume too', async () => {
  const panel = await mount(() => overview({ profile: { type: 'task_bound', templateId: 't1', label: 'Builder', software: 'claude',
    model: 'claude-opus-5-5', effort: 'xhigh', configurationSource: 'current_template' } }));
  try {
    assert.match(panel.host.textContent!, /Task-bound worker/);
    const resume = Array.from(panel.host.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Resume…');
    assert.ok(resume, 'Resume… is shown for a task-bound worker');
    assert.equal(resume.disabled, false);
    assert.equal(Array.from(panel.host.querySelectorAll('button')).some(button => button.textContent?.trim() === 'Stop session…'), false,
      'Stop session stays for fixed agents');
  } finally { await panel.cleanup(); }
});

// The conversation line (docs/terminal-broker.md#conversation-size): information only, read through the terminal broker.
const acme: Project = { id: 'p1', slug: 'acme', name: 'Acme', worktree: '/Users/me/acme', createdAt: 0 };
const transcript = { cli: 'claude', software: 'claude2', id: 'c1a2b3c4-0000-4000-8000-000000000001', cwd: '/Users/me/acme',
  at: 1_700_000_000_000, size: 12_345_678 };
const seated = { ...agent, terminalSession: 'hm-acme-atlas' };
const session = { name: 'hm-acme-atlas', project: 'acme', agent: 'Atlas', alive: true, attached: 0, createdAt: 0 };
const connected = { type: 'terminal-status', tmux: 'available', broker: 'connected' };

test('in a browser the panel shows no conversation line: only the apps reach the broker', async () => {
  const f = await mount(() => overview({ agent: seated }), false, [acme]);
  try {
    assert.equal(f.conversation(), null);
    assert.match(f.host.textContent!, /Session: unknown/);
    assert.equal(f.calls.some(call => call.path.includes('conversations')), false, 'nor is the server asked');
  } finally { await f.cleanup(); }
});

test('the panel shows the conversation and its size, asked once on this Mac where the session runs', async () => {
  const f = await mount(() => overview({ agent: seated }), true, [acme]);
  try {
    assert.equal(f.conversation(), 'Conversation: looking…');
    assert.equal(f.finds().length, 0, 'nothing is asked before the broker says where the session runs');
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [session] });
    assert.deepEqual(f.finds(), [{ type: 'conversations-find', id: f.finds()[0]!.id,
      agents: [{ id: 'a1', name: 'Atlas', worktree: '/Users/me/acme' }] }], 'this Mac: no host, and only this agent');
    assert.equal(f.conversation(), 'Conversation: looking…');
    await f.fromApp({ type: 'conversations-found', id: f.finds()[0]!.id, conversations: { a1: transcript } });
    assert.equal(f.conversation(), 'Conversation: c1a2b3c4-0000-4000-8000-000000000001 · 11.8 MB · claude2');
    assert.equal(f.host.querySelector('code')?.textContent, transcript.id, 'the id stands out, to copy into Resume');
    assert.equal(f.calls.some(call => call.path === '/api/ui/hosts'), false, 'no host, no catalog asked for');
    // Information only: no control comes with it, and a realtime refresh of the panel does not scan again.
    assert.deepEqual(Array.from(f.host.querySelectorAll('section[aria-label="Agent status"] button')).map(button => button.textContent), []);
    await f.refresh(); await f.refresh();
    assert.equal(f.finds().length, 1);
    assert.equal(f.conversation(), 'Conversation: c1a2b3c4-0000-4000-8000-000000000001 · 11.8 MB · claude2');
  } finally { await f.cleanup(); }
});

test('a session on a remote host is asked there, and the line names the host', async () => {
  const f = await mount(() => overview({ agent: seated }), true, [acme]);
  try {
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [{ ...session, host: buildMac }] });
    assert.deepEqual(f.finds().map(find => find.host), [buildMac], 'the host that runs the session, and not this Mac');
    await f.fromApp({ type: 'conversations-found', id: f.finds()[0]!.id, conversations: { a1: { ...transcript, host: buildMac, size: 5 * 1024 ** 3 } } });
    await f.settle();
    assert.equal(f.conversation(), 'Conversation: c1a2b3c4-0000-4000-8000-000000000001 · 5.0 GB · claude2 on Build Mac');
    // The session moved to this Mac: its conversation is looked for again, here.
    await f.fromApp({ type: 'sessions', items: [session] });
    assert.deepEqual(f.finds().map(find => find.host), [buildMac, undefined]);
    assert.equal(f.conversation(), 'Conversation: looking…');
    await f.fromApp({ type: 'conversations-found', id: f.finds()[1]!.id, conversations: { a1: { ...transcript, size: 900 } } });
    assert.equal(f.conversation(), 'Conversation: c1a2b3c4-0000-4000-8000-000000000001 · 900 B · claude2');
  } finally { await f.cleanup(); }
});

test('an agent with no session is looked for on this Mac and every online host, and its newest conversation wins', async () => {
  const offline = '20000000-0000-4000-8000-000000000002';
  catalog = [{ id: buildMac, label: 'Build Mac', online: true }, { id: offline, label: 'Old Mac', online: false }];
  const f = await mount(overview, true, [acme]);
  try {
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [] });
    await f.settle();
    assert.deepEqual(f.finds().map(find => find.host), [undefined, buildMac], 'an offline host is not asked');
    const [here, there] = f.finds();
    await f.fromApp({ type: 'conversations-found', id: here!.id, conversations: { a1: {
      cli: 'codex', software: 'codex', id: '01a13757-5872-7e90-8bde-22d6bdb43926', cwd: null, at: transcript.at - 1, size: 2048 } } });
    assert.equal(f.conversation(), 'Conversation: looking…', 'every place answers first');
    await f.fromApp({ type: 'conversations-found', id: there!.id, conversations: { a1: { ...transcript, host: buildMac } } });
    await f.settle();
    assert.equal(f.conversation(), 'Conversation: c1a2b3c4-0000-4000-8000-000000000001 · 11.8 MB · claude2 on Build Mac');
  } finally { await f.cleanup(); }
});

test('a host that cannot be asked is skipped, and this Mac\'s conversation is shown', async () => {
  const f = await mount(overview, true, [acme]);
  try {
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [] });
    await f.settle();
    const [here, there] = f.finds();
    await f.fromApp({ type: 'terminal-error', id: there!.id, code: 'internal', message: 'Build Mac is offline', stream: null });
    await f.fromApp({ type: 'conversations-found', id: here!.id, conversations: { a1: { ...transcript, size: 2048 } } });
    assert.equal(f.conversation(), 'Conversation: c1a2b3c4-0000-4000-8000-000000000001 · 2.0 KB · claude2');
  } finally { await f.cleanup(); }
});

test('no conversation, a chat with no transcript file and a failed lookup each read as unknown', async () => {
  const answer = async (detail: (id: string) => object) => {
    const f = await mount(() => overview({ agent: seated }), true, [acme]);
    try {
      await f.fromApp(connected);
      await f.fromApp({ type: 'sessions', items: [session] });
      await f.fromApp(detail(f.finds()[0]!.id));
      return f.conversation();
    } finally { await f.cleanup(); }
  };
  assert.equal(await answer(id => ({ type: 'conversations-found', id, conversations: {} })), 'Conversation: unknown');
  // Another agent's conversation is not this one's.
  assert.equal(await answer(id => ({ type: 'conversations-found', id, conversations: { b1: transcript } })), 'Conversation: unknown');
  // Cursor keeps a chat in a database: the conversation is known, its size is not.
  assert.equal(await answer(id => ({ type: 'conversations-found', id, conversations: { a1: {
    cli: 'cursor', software: 'agent', id: 'b14326cc-7c9d-455d-8960-ada07cb85589', cwd: null, at: 5 } } })),
    'Conversation: b14326cc-7c9d-455d-8960-ada07cb85589 · size unknown · agent');
  assert.equal(await answer(id => ({ type: 'terminal-error', id, code: 'internal',
    message: 'This Hivemind Server cannot read this Mac\'s conversations', stream: null })),
    'Conversation: unknown · This Hivemind Server cannot read this Mac\'s conversations');
});

test('without a broker connection the conversation is unknown and nothing is asked; a removed agent has no line', async () => {
  const f = await mount(() => overview({ agent: seated }), true, [acme]);
  try {
    await f.fromApp({ type: 'terminal-status', tmux: 'unknown', broker: 'unavailable' });
    assert.equal(f.conversation(), 'Conversation: unknown');
    await f.fromApp({ type: 'terminal-status', tmux: 'unknown', broker: 'unverified' });
    assert.equal(f.conversation(), null, 'a page that may not use terminals is shown nothing');
    assert.equal(f.finds().length, 0);
    // Hivemind Server is back: now it is asked.
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [session] });
    assert.equal(f.finds().length, 1);
  } finally { await f.cleanup(); }
  const removed = await mount(() => overview({ agent: { ...seated, removedAt: 1 } }), true, [acme]);
  try {
    await removed.fromApp(connected);
    await removed.fromApp({ type: 'sessions', items: [session] });
    assert.equal(removed.conversation(), null);
    assert.equal(removed.finds().length, 0);
  } finally { await removed.cleanup(); }
});

test('the catalog\'s account homes go with the lookup, read where the conversation is', async () => {
  accounts = [{ driver: 'claude', homePath: '~/accounts/claude', shadowPath: '~/accounts/claude-work' }, { driver: 'codex', homePath: '', shadowPath: '' }];
  const f = await mount(() => overview({ agent: seated }), true, [acme]);
  try {
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [{ ...session, host: buildMac }] });
    await f.settle();
    assert.deepEqual(f.finds().map(find => [find.host, find.homes]), [[buildMac, [{ driver: 'claude', path: '~/accounts/claude' },
      { driver: 'claude', path: '~/accounts/claude-work' }]]]);
  } finally { await f.cleanup(); }
});

test('a conversation older than the agent\'s session is not that session\'s', async () => {
  const f = await mount(() => overview({ agent: seated }), true, [acme]);
  try {
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [{ ...session, createdAt: transcript.at + 1 }] });
    await f.settle();
    await f.fromApp({ type: 'conversations-found', id: f.finds()[0]!.id, conversations: { a1: transcript } });
    assert.equal(f.conversation(), 'Conversation: unknown · nothing written since its session started');
  } finally { await f.cleanup(); }
});

test('when the host of the agent\'s session goes offline its conversation stays unknown there, not another Mac\'s', async () => {
  const f = await mount(() => overview({ agent: seated }), true, [acme]);
  try {
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [{ ...session, host: buildMac }] });
    await f.settle();
    await f.fromApp({ type: 'conversations-found', id: f.finds()[0]!.id, conversations: { a1: { ...transcript, host: buildMac } } });
    await f.settle();
    assert.equal(f.conversation(), 'Conversation: c1a2b3c4-0000-4000-8000-000000000001 · 11.8 MB · claude2 on Build Mac');
    // The broker lists no session of an offline host: the session's host is still the one asked, and says so.
    await f.fromApp({ type: 'sessions', items: [] });
    await f.settle();
    assert.deepEqual(f.finds().map(find => find.host), [buildMac, buildMac], 'neither this Mac nor anywhere else');
    assert.equal(f.conversation(), 'Conversation: looking…');
    await f.fromApp({ type: 'terminal-error', id: f.finds()[1]!.id, code: 'internal', message: 'Build Mac is offline', stream: null });
    assert.equal(f.conversation(), 'Conversation: unknown · Build Mac is offline');
    // Back online: listed again, and looked for there again.
    await f.fromApp({ type: 'sessions', items: [{ ...session, host: buildMac }] });
    await f.settle();
    assert.deepEqual(f.finds().map(find => find.host), [buildMac, buildMac, buildMac]);
    await f.fromApp({ type: 'conversations-found', id: f.finds()[2]!.id, conversations: { a1: { ...transcript, host: buildMac } } });
    await f.settle();
    assert.match(f.conversation()!, / on Build Mac$/);
  } finally { await f.cleanup(); }
});

test('a session the agent reports is used only when it is the agent\'s own', async () => {
  // Atlas reports Bea's session, in another project on a host: its own recorded session on this Mac is asked instead.
  const spoof = { ...agent, terminalSession: 'hm-other-bea' };
  const bea = { name: 'hm-other-bea', project: 'other', agent: 'Bea', alive: true, attached: 0, createdAt: 0, host: buildMac };
  const f = await mount(() => overview({ agent: spoof }), true, [acme]);
  try {
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [bea, session] });
    await f.settle();
    assert.deepEqual(f.finds().map(find => [find.host, find.agents]), [[undefined, [{ id: 'a1', name: 'Atlas', worktree: '/Users/me/acme' }]]]);
  } finally { await f.cleanup(); }
  // A fresh launch records no agent name: the agent's report of a session launched for its project is taken.
  const fresh = await mount(() => overview({ agent: seated }), true, [acme]);
  try {
    await fresh.fromApp(connected);
    await fresh.fromApp({ type: 'sessions', items: [{ ...session, agent: null, host: buildMac }] });
    await fresh.settle();
    assert.deepEqual(fresh.finds().map(find => find.host), [buildMac]);
  } finally { await fresh.cleanup(); }
});

test('each change of the agent\'s session looks again, and a lookup no longer current leaves nothing behind', async () => {
  let current: Agent = seated;
  const f = await mount(() => overview({ agent: current }), true, [acme]);
  const answer = async (at: number) => {
    await f.settle();
    await f.fromApp({ type: 'conversations-found', id: f.finds().at(-1)!.id, conversations: { a1: { ...transcript, at } } });
  };
  try {
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [session] });
    await answer(10);
    assert.match(f.conversation()!, /^Conversation: c1a2b3c4-/);
    // The same name, created anew.
    await f.fromApp({ type: 'sessions', items: [{ ...session, createdAt: 50 }] });
    await f.settle();
    assert.equal(f.finds().length, 2);
    assert.equal(f.conversation(), 'Conversation: looking…');
    await answer(60);
    // Another session on this Mac, recorded for Atlas; then the agent joins from it and reports it.
    await f.fromApp({ type: 'sessions', items: [{ ...session, name: 'hm-acme-atlas-2', createdAt: 70 }] });
    await f.settle();
    assert.equal(f.finds().length, 3);
    current = { ...seated, terminalSession: 'hm-acme-atlas-2' };
    await f.refresh();
    assert.equal(f.finds().length, 4);
    await answer(80);
    // It ends.
    await f.fromApp({ type: 'sessions', items: [{ ...session, name: 'hm-acme-atlas-2', createdAt: 70, alive: false }] });
    await f.settle();
    assert.equal(f.finds().length, 5);
    await answer(90);
    assert.match(f.conversation()!, /^Conversation: c1a2b3c4-/);
    // Hivemind Server reconnects: the old answer is not shown while the new one is pending.
    await f.fromApp({ type: 'terminal-status', tmux: 'available', broker: 'connecting' });
    assert.equal(f.conversation(), 'Conversation: unknown');
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [{ ...session, name: 'hm-acme-atlas-2', createdAt: 70, alive: false }] });
    await f.settle();
    assert.equal(f.finds().length, 6);
    assert.equal(f.conversation(), 'Conversation: looking…');
    // A realtime refresh that changes nothing of it does not look again.
    await f.refresh();
    assert.equal(f.finds().length, 6);
  } finally { await f.cleanup(); }
});

test('a reserved worker found unknown is looked for again once its session starts and it joins', async () => {
  let current: Agent = { ...agent, role: 'worker', online: false };
  const f = await mount(() => overview({ agent: current }), true, [acme]);
  try {
    await f.fromApp(connected);
    await f.fromApp({ type: 'sessions', items: [] });
    await f.settle();
    for (const find of f.finds()) await f.fromApp({ type: 'conversations-found', id: find.id, conversations: {} });
    assert.equal(f.conversation(), 'Conversation: unknown');
    const asked = f.finds().length;
    // Its launch records its name on the session; then it joins and reports the session.
    await f.fromApp({ type: 'sessions', items: [session] });
    await f.settle();
    assert.deepEqual(f.finds().slice(asked).map(find => find.host), [undefined]);
    current = { ...current, online: true, terminalSession: 'hm-acme-atlas' };
    await f.refresh();
    assert.equal(f.finds().length, asked + 2);
    await f.fromApp({ type: 'conversations-found', id: f.finds().at(-1)!.id, conversations: { a1: transcript } });
    assert.match(f.conversation()!, /^Conversation: c1a2b3c4-/);
  } finally { await f.cleanup(); }
});

test('a broker that never lists its sessions leaves the line unknown after a while, until a list comes', async t => {
  const f = await mount(() => overview({ agent: seated }), true, [acme]);
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await f.fromApp(connected);
    assert.equal(f.conversation(), 'Conversation: looking…');
    await act(async () => { t.mock.timers.tick(CONVERSATION_DEADLINE_MS - 1); });
    assert.equal(f.conversation(), 'Conversation: looking…');
    await act(async () => { t.mock.timers.tick(1); });
    assert.equal(f.conversation(), 'Conversation: unknown · Hivemind Server did not list its sessions');
    assert.equal(f.finds().length, 0);
    t.mock.timers.reset();
    await f.fromApp({ type: 'sessions', items: [session] });
    await f.settle();
    assert.equal(f.finds().length, 1);
    assert.equal(f.conversation(), 'Conversation: looking…');
  } finally { t.mock.timers.reset(); await f.cleanup(); }
});
