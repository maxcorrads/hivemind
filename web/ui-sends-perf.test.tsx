import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import { act, useRef, useState, type ReactElement } from 'react';
import type { Agent, Channel, Message } from '../src/shared/types.ts';
import { api, type ChannelPayload } from './api.ts';
import { ChannelDesk } from './ChannelDesk.tsx';
import { Composer } from './Composer.tsx';
import { renderBody } from './markdown.tsx';
import type { Sel } from './selection.ts';
import type { ChannelPane } from './use-channel-pane.ts';
import { useSearch } from './use-search.ts';
import { useSend } from './use-send.ts';
import type { ThreadPane } from './use-thread-pane.ts';

const window = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window, document: window.document, location: window.location,
  HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
after(() => window.happyDOM.close());

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const channel: Channel = { id: 'a', name: 'Alpha', type: 'dm', topic: null, memberIds: ['human'], projectId: 'p', project: 'alpha',
  createdBy: 'human', createdAt: 1 };
const agent = (name: string, role: Agent['role'] = 'worker'): Agent => ({ id: name.toLowerCase(), name, role, seniority: null,
  focus: null, online: true, lastSeenAt: 1, createdAt: 1, projectId: 'p', project: 'alpha' });
function message(seq: number, extra: Partial<Message> = {}): Message {
  return { id: `m-${seq}`, seq, channelId: channel.id, threadId: null, body: `Message **${seq}**`, authorId: 'human', authorName: 'Human',
    authorRole: 'human', kind: 'chat', control: null, mentions: [], createdAt: seq, reactions: [],
    attachments: [{ id: `f-${seq}`, name: `f-${seq}.png`, mime: 'image/png', bytes: 2048 }], ...extra };
}

function mount(t: TestContext) {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const textarea = () => host.querySelector<HTMLTextAreaElement>('.composer textarea')!;
  const send = () => [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Send')!;
  return {
    host, textarea, send,
    render: (element: ReactElement) => act(async () => root.render(element)),
    async type(value: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea(), value);
        textarea().dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
      });
    },
    async key(key: string, init: { isComposing?: boolean; keyCode?: number; shiftKey?: boolean } = {}) {
      const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
      await act(async () => { textarea().dispatchEvent(event as unknown as Event); });
      return event.defaultPrevented;
    },
    async attach(name: string) {
      const input = host.querySelector<HTMLInputElement>('.composer input[type="file"]')!;
      const file = new File(['x'], name, { type: 'text/plain' });
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      await act(async () => { input.dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event); });
      return file;
    },
    pendingFiles: () => [...host.querySelectorAll('.pending-files li')].map(item => item.textContent!.replace('×', '')),
    hints: () => [...host.querySelectorAll('.hints button')].map(button => ({ text: button.textContent, active: button.classList.contains('active') })),
  };
}

/** useSend wired to a Composer, as ChannelDesk does, with an in-memory channel pane. */
function SendHarness({ errors }: { errors: string[] }) {
  const [pane, setPane] = useState<ChannelPayload | null>({ channel, threadId: null, messages: [], threads: [], replyCounts: {} });
  const sel: Sel = { kind: 'channel', id: channel.id };
  const selRef = useRef<Sel>(sel), threadIdRef = useRef<string | null>(null);
  const channelPane = { pane, setPane, channelStream: useRef(null), channelJournal: useRef(null),
    loadChannel: async () => {} } as unknown as ChannelPane;
  const thread = { threadPane: null, threadStream: useRef(null), onThreadMessage: () => {}, loadThread: async () => {} } as unknown as ThreadPane;
  const { sendChannel } = useSend({ sel, selection: { selRef, threadIdRef }, channel: channelPane, thread,
    setErr: error => errors.push(error) });
  return <>
    <ul className="sent">{pane?.messages.map(m => <li key={m.id}>{m.body}</li>)}</ul>
    <Composer agents={[]} onSend={sendChannel} placeholder="Message" />
  </>;
}

test('a failed upload keeps the draft and files, shows the error, and the retry sends once', async t => {
  let uploads = 0;
  const sends: string[] = [];
  t.mock.method(api, 'upload', async (file: File) => {
    if (++uploads === 1) throw new Error('upload offline');
    return { id: `upload-${file.name}` };
  });
  t.mock.method(api, 'send', async (channelId: string, body: string, _root: string | null, ids: string[], requestId: string) => {
    sends.push(`${body}|${ids.join(',')}|${requestId}`);
    return { message: { ...message(1), channelId, body, attachments: [] } };
  });
  const errors: string[] = [];
  const f = mount(t);
  await f.render(<SendHarness errors={errors} />);
  await f.type('With a file');
  await f.attach('notes.txt');
  await act(async () => f.send().click());
  assert.deepEqual(errors, ['Message not sent: upload offline']);
  assert.equal(f.textarea().value, 'With a file', 'the draft survives the failure');
  assert.deepEqual(f.pendingFiles(), ['notes.txt'], 'the attachment survives the failure');
  assert.equal(sends.length, 0);
  await act(async () => f.send().click());
  assert.equal(sends.length, 1);
  assert.match(sends[0]!, /^With a file\|upload-notes\.txt\|/);
  assert.equal(f.textarea().value, '');
  assert.deepEqual(f.pendingFiles(), []);
  assert.match(f.host.querySelector('.sent')!.textContent!, /With a file/);
});

test('a failed send keeps the draft; Send is disabled while a send is in flight', async t => {
  const attempts: Array<ReturnType<typeof deferred<{ message: Message }>>> = [];
  t.mock.method(api, 'send', () => { const next = deferred<{ message: Message }>(); attempts.push(next); return next.promise; });
  const errors: string[] = [];
  const f = mount(t);
  await f.render(<SendHarness errors={errors} />);
  await f.type('Hello');
  await f.key('Enter');
  assert.equal(f.send().disabled, true, 'no second send while the first is in flight');
  await f.key('Enter');
  assert.equal(attempts.length, 1);
  await act(async () => { attempts[0]!.reject(new Error('HTTP 503')); });
  assert.deepEqual(errors, ['Message not sent: HTTP 503']);
  assert.equal(f.textarea().value, 'Hello');
  assert.equal(f.send().disabled, false);
  await f.key('Enter');
  // Text typed while the retry is in flight is not discarded by its success.
  await f.type('Hello again');
  await act(async () => { attempts[1]!.resolve({ message: { ...message(2), body: 'Hello', attachments: [] } }); });
  assert.equal(f.textarea().value, 'Hello again');
});

test('mention autocomplete: arrows move, Enter/Tab insert, Escape closes, Enter sends only when closed and not composing', async t => {
  const sent: string[] = [];
  const f = mount(t);
  const agents = [agent('Ada'), agent('Adrian', 'brain'), agent('Bob')];
  await f.render(<Composer agents={agents} placeholder="Message" onSend={async body => { sent.push(body); return true; }} />);
  await f.type('Hi @');
  assert.deepEqual(f.hints().map(h => h.text), ['@Adaworker', '@Adrianbrain', '@Bobworker'], 'a bare @ offers everyone');
  await f.type('Hi @Ad');
  assert.deepEqual(f.hints(), [{ text: '@Adaworker', active: true }, { text: '@Adrianbrain', active: false }]);
  assert.equal(f.textarea().getAttribute('aria-activedescendant'), f.host.querySelector('[role="option"][aria-selected="true"]')!.id);
  assert.equal(await f.key('ArrowDown'), true);
  assert.deepEqual(f.hints().map(h => h.active), [false, true]);
  await f.key('ArrowDown');
  assert.deepEqual(f.hints().map(h => h.active), [true, false], 'the selection wraps');
  await f.key('ArrowUp');
  assert.deepEqual(f.hints().map(h => h.active), [false, true]);
  assert.equal(await f.key('Enter', { isComposing: true }), false, 'an IME confirmation is left to the IME');
  assert.equal(f.textarea().value, 'Hi @Ad');
  assert.equal(await f.key('Enter'), true);
  assert.equal(f.textarea().value, 'Hi @Adrian ');
  assert.deepEqual(f.hints(), []);
  assert.deepEqual(sent, [], 'Enter picked the mention instead of sending');

  await f.type('Hi @Adrian and @a');
  assert.equal(await f.key('Tab'), true, 'Tab inserts instead of moving focus');
  assert.equal(f.textarea().value, 'Hi @Adrian and @Ada ');

  await f.type('Hi @Adrian and @Ada, @B');
  assert.equal(f.hints().length, 1);
  await f.key('Escape');
  assert.deepEqual(f.hints(), []);
  await f.key('Enter', { keyCode: 229 });
  assert.deepEqual(sent, [], 'keyCode 229 (composition in progress) never sends');
  await f.key('Enter', { shiftKey: true });
  assert.deepEqual(sent, [], 'Shift+Enter is a newline');
  await f.key('Enter');
  assert.deepEqual(sent, ['Hi @Adrian and @Ada, @B']);
  assert.equal(f.textarea().value, '');

  // Picking a name that is already typed out changes nothing, and leaves no stale caret for the next keystroke.
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(f.textarea(), 'Hi @Ada there');
    f.textarea().setSelectionRange(7, 7);
    f.textarea().dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
  });
  assert.deepEqual(f.hints().map(h => h.text), ['@Adaworker']);
  await f.key('Enter');
  assert.equal(f.textarea().value, 'Hi @Ada there');
  assert.equal(f.textarea().selectionStart, 7, 'the caret sits after the name');
  await f.type('Hi @Ada there!');
  assert.equal(f.textarea().selectionStart, 14, 'the next keystroke keeps its own caret');
});

test('the @ and emoji buttons type at the caret: @ opens the mention list, emoji comes from the reaction picker', async t => {
  const f = mount(t);
  const agents = [agent('Ada'), agent('Bob', 'brain')];
  await f.render(<Composer agents={agents} placeholder="Message" onSend={async () => true} />);
  const click = (label: string) => act(async () => f.host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
  await click('Mention someone');
  assert.equal(f.textarea().value, '@');
  assert.deepEqual(f.hints().map(h => h.text), ['@Adaworker', '@Bobbrain'], 'a bare @ offers everyone');
  assert.equal(document.activeElement, f.textarea(), 'typing goes on in the draft');
  await f.key('Escape');

  await f.type('Hello world');
  f.textarea().setSelectionRange(5, 5);
  await click('Mention someone');
  assert.equal(f.textarea().value, 'Hello @ world', 'a mention starts its own word');
  assert.equal(f.textarea().selectionStart, 7);
  assert.equal(f.hints().length, 2);
  await f.key('Enter');
  assert.equal(f.textarea().value, 'Hello @Ada world', 'the name replaces the fragment before the caret');
  assert.equal(f.textarea().selectionStart, 10);

  const toggle = f.host.querySelector<HTMLButtonElement>('button[aria-label="Insert emoji"]')!;
  await click('Insert emoji');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  const picker = () => f.host.querySelector('[role="group"][aria-label="Emoji"]');
  assert.equal(picker()!.querySelectorAll('button').length, 18, 'every reaction emoji');
  assert.equal(document.activeElement, picker()!.querySelector('button'), 'the picker takes focus');
  await act(async () => { picker()!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event); });
  assert.equal(picker(), null);
  assert.equal(document.activeElement, toggle, 'Escape returns to the button');
  f.textarea().setSelectionRange(5, 5);
  await click('Insert emoji');
  await act(async () => picker()!.querySelector<HTMLButtonElement>('button[title="🎉"]')!.click());
  assert.equal(f.textarea().value, 'Hello🎉 @Ada world');
  assert.equal(picker(), null, 'picking closes the picker');
});

test('typing re-renders only the composer; a live update re-renders only the changed message', async t => {
  let rendered = 0;
  t.mock.method(api, 'fileUrl', (id: string) => { rendered++; return `/files/${id}`; });
  t.mock.method(api, 'channelTasks', async () => ({ items: [], hasMore: false }));
  const f = mount(t);
  const go = () => {};
  const compose = { sendChannel: async () => true, sendThread: async () => true };
  let update!: (fn: (pane: ChannelPayload | null) => ChannelPayload | null) => void;
  const messages = Array.from({ length: 50 }, (_, i) => message(i + 1));
  function Desk() {
    const [pane, setPane] = useState<ChannelPayload | null>({ channel, threadId: null, messages,
      threads: [{ id: 'm-3', channelId: channel.id, status: 'blocked' }], replyCounts: { 'm-3': 2 } });
    update = setPane;
    const channelPane = { pane, setPane, channelStream: useRef(null), channelJournal: useRef(null),
      loadChannel: async () => {} } as unknown as ChannelPane;
    return <ChannelDesk channelId={channel.id} activeChannel={channel} agents={[]} projectAgents={[]} channel={channelPane}
      threadPaneId={null} stickBottom={useRef(true)} threadOpenAnchor={useRef(null)} go={go} channelTick={0}
      onInvite={go} onBack={go} compose={compose} setErr={go} onMarkUnread={async () => {}} />;
  }
  await f.render(<Desk />);
  assert.equal(f.host.querySelectorAll('article.msg').length, 50);
  assert.match(f.host.querySelector('article.msg:nth-of-type(3)')!.textContent!, /blocked/);
  const perRender = rendered / 50;
  assert.equal(perRender, 2, 'each image attachment resolves its URL twice per render');
  rendered = 0;
  for (const text of ['H', 'He', 'Hel', 'Hell', 'Hello']) await f.type(text);
  assert.equal(f.textarea().value, 'Hello');
  assert.equal(rendered, 0, 'no message re-rendered while typing');
  await act(async () => update(pane => pane && ({ ...pane,
    messages: pane.messages.map(m => m.id === 'm-7' ? { ...m, reactions: [{ emoji: '👍', count: 1, mine: true }] } : m) })));
  assert.equal(rendered, perRender, 'only the reacted message re-rendered');
});

test('rendered markdown is parsed once per body', () => {
  const body = 'A **bold** `code` @Ada ' + 'x'.repeat(20_000);
  assert.equal(renderBody(body), renderBody(body));
  assert.notEqual(renderBody(body), renderBody(body + '!'));
});

test('search is single flight, latest wins, and keeps the previous hits until the new page arrives', async t => {
  type Page = { hits: never[]; hasMore: boolean };
  const calls: Array<{ q: string; page: ReturnType<typeof deferred<Page>> }> = [];
  const hit = (seq: number) => ({ seq, channelId: 'a', threadId: null, body: 'review', authorName: 'Ada', createdAt: seq }) as never;
  t.mock.method(api, 'search', (q: string) => {
    const page = deferred<Page>(); calls.push({ q, page }); return page.promise;
  });
  let search!: ReturnType<typeof useSearch>;
  function Harness() {
    search = useSearch({ selectedProject: 'alpha', projects: [{ slug: 'alpha' } as never], setErr: () => {} });
    return null;
  }
  const f = mount(t);
  await f.render(<Harness />);
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  const submit = async (q: string) => {
    await act(async () => { search.setQuery(q); });
    await act(async () => { search.searchNow(); });
    await settle();
  };
  await submit('rev');
  await act(async () => { calls[0]!.page.resolve({ hits: [hit(9)], hasMore: false }); });
  assert.deepEqual(search.hits.map(h => (h as { seq: number }).seq), [9]);

  const type = async (q: string) => {
    await act(async () => { search.setQuery(q); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
  };
  await type('revi');
  assert.equal(calls.length, 2);
  await type('revie');
  await type('review');
  assert.deepEqual(calls.map(call => call.q), ['rev', 'revi'], 'nothing more is sent while a request runs');
  assert.equal(search.hitsBusy, true);
  assert.deepEqual(search.hits.map(h => (h as { seq: number }).seq), [9], 'the previous hits stay while the refined query loads');
  await act(async () => { calls[1]!.page.resolve({ hits: [hit(7)], hasMore: false }); });
  await settle();
  assert.deepEqual(search.hits.map(h => (h as { seq: number }).seq), [9], 'the answer to an older query is dropped');
  assert.deepEqual(calls.map(call => call.q), ['rev', 'revi', 'review'], 'then only the newest query is sent');
  await act(async () => { calls[2]!.page.resolve({ hits: [hit(5), hit(4)], hasMore: true }); });
  assert.deepEqual(search.hits.map(h => (h as { seq: number }).seq), [5, 4]);
  assert.equal(search.hitsBusy, false);
  assert.equal(search.hitsMore, true);
});

test('Enter aborts a running search instead of waiting for it, and a request that hangs is cut off', async t => {
  const calls: Array<{ q: string; signal: AbortSignal; resolve: (page: { hits: never[]; hasMore: boolean }) => void }> = [];
  t.mock.method(api, 'search', (q: string, _p: string, _before?: number, _limit?: number, signal?: AbortSignal) =>
    new Promise((resolve, reject) => {
      calls.push({ q, signal: signal!, resolve });
      signal!.addEventListener('abort', () => reject(signal!.reason));
    }));
  const errors: string[] = [];
  let search!: ReturnType<typeof useSearch>;
  function Harness() {
    search = useSearch({ selectedProject: 'alpha', projects: [{ slug: 'alpha' } as never], setErr: e => errors.push(e), deadlineMs: 80 });
    return null;
  }
  const f = mount(t);
  await f.render(<Harness />);
  const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
  await act(async () => { search.setQuery('rev'); });
  await act(async () => { search.searchNow(); });
  await wait(5);
  await act(async () => { search.setQuery('revi'); });
  await wait(30);
  assert.equal(calls.length, 1, 'typing waits for the running request');
  await act(async () => { search.searchNow(); });
  await wait(5);
  assert.equal(calls[0]!.signal.aborted, true, 'Enter aborts it');
  assert.deepEqual(calls.map(call => call.q), ['rev', 'revi']);
  assert.deepEqual(errors, [], 'an aborted stale request reports nothing');
  await wait(120);
  assert.equal(calls[1]!.signal.aborted, true, 'the deadline aborts a request that hangs');
  assert.deepEqual(errors, ['Search took too long']);
  assert.equal(search.hitsBusy, false);
  await act(async () => { search.setQuery('review'); });
  await wait(200);
  assert.deepEqual(calls.map(call => call.q), ['rev', 'revi', 'review'], 'and the next search goes out');
  await act(async () => { search.setQuery(''); });
  assert.equal(calls[2]!.signal.aborted, true, 'clearing the query aborts its request');
});

test('a live search starts at three characters; Enter searches a shorter query', async t => {
  const queries: string[] = [];
  t.mock.method(api, 'search', (q: string) => { queries.push(q); return Promise.resolve({ hits: [], hasMore: false }); });
  let search!: ReturnType<typeof useSearch>;
  function Harness() {
    search = useSearch({ selectedProject: 'alpha', projects: [{ slug: 'alpha' } as never], setErr: () => {} });
    return null;
  }
  const f = mount(t);
  await f.render(<Harness />);
  await act(async () => { search.setQuery('ok'); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
  assert.equal(search.searching, false, 'two letters only filter the sidebar');
  assert.deepEqual(queries, []);
  await act(async () => { search.searchNow(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  assert.equal(search.searching, true);
  assert.deepEqual(queries, ['ok']);
  await act(async () => { search.setQuery('oka'); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
  assert.deepEqual(queries, ['ok', 'oka'], 'the third character starts a live search');
  await act(async () => { search.setQuery('ok'); });
  assert.equal(search.searching, false, 'back to two letters, the search needs Enter again');
});

test('older search hits load one page at a time', async t => {
  const pages: Array<ReturnType<typeof deferred<{ hits: never[]; hasMore: boolean }>>> = [];
  const hit = (seq: number) => ({ seq, channelId: 'a', threadId: null, body: 'review', authorName: 'Ada', createdAt: seq }) as never;
  t.mock.method(api, 'search', (_q: string, _p: string, before?: number) => {
    if (before === undefined) return Promise.resolve({ hits: [hit(9)], hasMore: true });
    const next = deferred<{ hits: never[]; hasMore: boolean }>(); pages.push(next); return next.promise;
  });
  let search!: ReturnType<typeof useSearch>;
  function Harness() {
    search = useSearch({ selectedProject: 'alpha', projects: [{ slug: 'alpha' } as never], setErr: () => {} });
    return null;
  }
  const f = mount(t);
  await f.render(<Harness />);
  await act(async () => { search.setQuery('review'); });
  await act(async () => { search.searchNow(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  assert.equal(search.hits.length, 1);
  search.loadOlderHits();
  search.loadOlderHits();
  assert.equal(pages.length, 1, 'a second click while loading does not start another request');
  await act(async () => { pages[0]!.resolve({ hits: [hit(5)], hasMore: false }); });
  assert.deepEqual(search.hits.map(h => (h as { seq: number }).seq), [9, 5]);
});
