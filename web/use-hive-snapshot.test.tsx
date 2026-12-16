import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { api, type Snapshot } from './api.ts';
import { useHiveSnapshot, type HiveSnapshot } from './use-hive-snapshot.ts';

const window = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
after(() => window.happyDOM.close());

function snapshot(archivedChannelIds?: string[]): Snapshot {
  const you: Snapshot['you'] = { id: 'human', name: 'Human', role: 'human', seniority: null, focus: null,
    online: true, lastSeenAt: 1, createdAt: 1, projectId: null, project: null };
  return { you, agents: [you], channels: [], projects: [], queued: {}, inbox: {}, archivedChannelIds,
    readInstance: 'fixture', readRevision: 1, readSeq: 1, unread: {}, mentions: [], mentionsHasMore: false, mentionCounts: {} };
}

test('agent-work replaces the complete map and a stale snapshot cannot restore a revised worker', async t => {
  const f = await fixture(t);
  const old = { task: { id: 't', channelId: 'c', state: 'accepted' as const, objective: 'Draft API', needed: null },
    assigned: 1, delegated: 0, toReview: 0 };
  const next = { ...old, task: { ...old.task, objective: 'Finish API' } };
  await f.load('refreshSnap').finish({ ...snapshot(), agentWork: { old }, agentTraffic: { old: { since: 1, bytes: 5, calls: 1, routes: {} } } });
  assert.deepEqual(f.hive.snap?.agentWork, { old });
  const delayed = f.load('refreshSnap');
  await act(async () => f.hive.receiveAgentWork({ next }));
  await delayed.finish({ ...snapshot(), agentWork: { old }, agentTraffic: { old: { since: 1, bytes: 6, calls: 2, routes: {} } } });
  assert.deepEqual(f.hive.snap?.agentWork, { next }, 'a revised assignment clears the previous worker');
  assert.deepEqual(f.hive.snap?.agentTraffic, { old: { since: 1, bytes: 6, calls: 2, routes: {} } }, 'unrelated Phase T fields survive');
  await act(async () => f.hive.receiveAgentWork({}));
  assert.deepEqual(f.hive.snap?.agentWork, {}, 'an empty full map clears completed work');
});

async function fixture(t: TestContext) {
  type Request = { signal?: AbortSignal; resolve: (value: Snapshot) => void; reject: (error: Error) => void };
  const requests: Request[] = [];
  // Intentionally allow completion after abort to exercise the logical fence,
  // not just fetch's cancellation behavior.
  t.mock.method(api, 'snapshot', (signal?: AbortSignal) => new Promise<Snapshot>((resolve, reject) => {
    requests.push({ signal, resolve, reject });
  }));
  let current!: HiveSnapshot;
  const errors: string[] = [];
  function Harness() { current = useHiveSnapshot(error => errors.push(error)); return null; }
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  let unmounted = false;
  const unmount = async () => { if (!unmounted) { unmounted = true; await act(async () => root.unmount()); host.remove(); } };
  t.after(unmount);
  await act(async () => root.render(<Harness />));
  return {
    get hive() { return current; }, errors, unmount,
    load(kind: 'refreshSnap' | 'refreshArchivedChannels') {
      const pending = current[kind]();
      const request = requests.at(-1)!;
      return { signal: request.signal,
        finish: async (value: Snapshot) => { await act(async () => { request.resolve(value); await pending; }); },
        fail: async (error: Error) => { await act(async () => { request.reject(error); await assert.rejects(pending, error); }); },
      };
    },
  };
}

test('room-only refresh preserves roster, queues and read state updated while its response is pending', async t => {
  const f = await fixture(t);
  await f.load('refreshSnap').finish(snapshot([]));
  const room = f.load('refreshArchivedChannels');
  await act(async () => f.hive.setSnap(previous => ({ ...previous!,
    agents: [{ ...previous!.you, online: false, lastSeenAt: 2 }], queued: { worker: 7 },
    inbox: { worker: { awaitingReceipt: 3, acknowledgedMessages: 2, lastAcknowledgedAt: 4, queued: { atLeast: 7, exact: true } } },
    readRevision: 4, readSeq: 9, unread: { channel: 5 }, mentionCounts: { channel: 3 },
  })));
  const live = f.hive.snap;
  await room.finish(snapshot(['archived']));
  assert.deepEqual(f.hive.snap, { ...live, archivedChannelIds: ['archived'] });
  assert.deepEqual(f.errors, []);
});

test('later room requests supersede delayed archive/reopen responses', async t => {
  const f = await fixture(t);
  await f.load('refreshSnap').finish(snapshot([]));
  const archive = f.load('refreshArchivedChannels');
  const reopen = f.load('refreshArchivedChannels');
  assert.equal(archive.signal?.aborted, true);
  await reopen.finish(snapshot([]));
  await archive.finish(snapshot(['room']));
  assert.deepEqual(f.hive.snap?.archivedChannelIds, []);
});

for (const roomFirst of [true, false]) {
  test(`room metadata survives an overlapping initial snapshot (room finishes ${roomFirst ? 'first' : 'last'})`, async t => {
    const f = await fixture(t);
    const full = f.load('refreshSnap');
    const room = f.load('refreshArchivedChannels');
    if (roomFirst) {
      await room.finish(snapshot(['room']));
      assert.equal(f.hive.snap, null, 'a partial refresh cannot initialize the hive');
      await full.finish(snapshot([]));
    } else {
      await full.finish(snapshot([]));
      await room.finish(snapshot(['room']));
    }
    assert.deepEqual(f.hive.snap?.archivedChannelIds, ['room']);
  });

  test(`a reconnect supersedes old room responses (old room finishes ${roomFirst ? 'first' : 'last'})`, async t => {
    const f = await fixture(t);
    await f.load('refreshSnap').finish(snapshot(['room']));
    const room = f.load('refreshArchivedChannels');
    f.hive.readFence.current.reset();
    const reconnect = f.load('refreshSnap');
    if (roomFirst) await room.finish(snapshot(['room']));
    await reconnect.finish(snapshot([]));
    assert.equal(room.signal?.aborted, true);
    if (!roomFirst) await room.finish(snapshot(['room']));
    assert.deepEqual(f.hive.snap?.archivedChannelIds, []);
  });
}

test('failed and aborted room loads preserve state; a later refresh and old servers remain supported', async t => {
  const f = await fixture(t);
  await f.load('refreshSnap').finish(snapshot(['room']));
  const before = f.hive.snap;
  await f.load('refreshArchivedChannels').fail(new Error('Fixture offline'));
  assert.deepEqual(f.hive.snap, before);
  await f.load('refreshArchivedChannels').finish(snapshot([]));
  assert.deepEqual(f.hive.snap?.archivedChannelIds, []);
  await f.load('refreshArchivedChannels').finish(snapshot());
  assert.equal(f.hive.snap?.archivedChannelIds, undefined);
  const pending = f.load('refreshArchivedChannels');
  const final = f.hive.snap;
  await f.unmount();
  assert.equal(pending.signal?.aborted, true);
  await pending.finish(snapshot(['room']));
  assert.deepEqual(f.hive.snap, final);
});

for (const initialized of [false, true]) {
  for (const failureFirst of [false, true]) {
    test(`failed room refresh retains successful ${initialized ? 'replacement' : 'initial'} archive metadata (failure first: ${failureFirst})`, async t => {
      const f = await fixture(t);
      if (initialized) await f.load('refreshSnap').finish(snapshot(['old-archive']));
      const full = f.load('refreshSnap');
      const room = f.load('refreshArchivedChannels');
      if (failureFirst) await room.fail(new Error('Fixture offline'));
      await full.finish(snapshot(['current-archive']));
      if (!failureFirst) await room.fail(new Error('Fixture offline'));
      assert.deepEqual(f.hive.snap?.archivedChannelIds, ['current-archive']);
    });
  }
}

for (const ids of [[], undefined]) {
  test(`a failed later request cannot roll back successfully received ${ids ? 'empty' : 'missing'} archive metadata`, async t => {
    const f = await fixture(t);
    const full = f.load('refreshSnap');
    await f.load('refreshArchivedChannels').finish(snapshot(ids));
    await f.load('refreshArchivedChannels').fail(new Error('Fixture offline'));
    await full.finish(snapshot(['stale-archive']));
    assert.equal(f.hive.snap?.archivedChannelIds, ids);
  });
}

test('a failed full refresh does not abort a pending room refresh', async t => {
  const f = await fixture(t);
  await f.load('refreshSnap').finish(snapshot([]));
  const room = f.load('refreshArchivedChannels');
  await f.load('refreshSnap').fail(new Error('Fixture offline'));
  assert.equal(room.signal?.aborted, false);
  await room.finish(snapshot(['room']));
  assert.deepEqual(f.hive.snap?.archivedChannelIds, ['room']);
});

test('an accepted full refresh aborts and supersedes an older pending room refresh', async t => {
  const f = await fixture(t);
  await f.load('refreshSnap').finish(snapshot([]));
  const room = f.load('refreshArchivedChannels');
  const full = f.load('refreshSnap');
  assert.equal(room.signal?.aborted, false);
  await full.finish(snapshot(['current']));
  assert.equal(room.signal?.aborted, true);
  await room.finish(snapshot(['stale']));
  assert.deepEqual(f.hive.snap?.archivedChannelIds, ['current']);
});

test('a room event patches archive metadata locally and supersedes older in-flight snapshot and room reads', async t => {
  const f = await fixture(t);
  const initial = f.load('refreshSnap');
  let applied = false;
  await act(async () => { applied = f.hive.setArchivedChannel('early', true); });
  assert.equal(applied, false, 'before the first snapshot the caller falls back to a refetch');
  await initial.finish(snapshot(['old']));
  const staleFull = f.load('refreshSnap');
  const staleRoom = f.load('refreshArchivedChannels');
  await act(async () => { applied = f.hive.setArchivedChannel('room', true); });
  assert.equal(applied, true);
  assert.deepEqual(f.hive.snap?.archivedChannelIds, ['old', 'room']);
  assert.equal(staleRoom.signal?.aborted, true);
  await staleRoom.finish(snapshot(['old']));
  await staleFull.finish(snapshot(['old']));
  assert.deepEqual(f.hive.snap?.archivedChannelIds, ['old', 'room'], 'responses requested before the event cannot undo it');
  await act(async () => { f.hive.setArchivedChannel('old', false); f.hive.setArchivedChannel('room', true); });
  assert.deepEqual(f.hive.snap?.archivedChannelIds, ['room'], 'reopen removes; a repeated archive is idempotent');
  await f.load('refreshSnap').finish(snapshot(['later']));
  assert.deepEqual(f.hive.snap?.archivedChannelIds, ['later'], 'a snapshot requested after the event wins');
});

test('a channel received while an older snapshot loads survives it, where the server lists it (#479)', async t => {
  const f = await fixture(t);
  const channel = (id: string, name = id): Snapshot['channels'][number] => ({ id, name, type: 'public', topic: null,
    createdBy: 'human', createdAt: 1, memberIds: ['human'], projectId: 'p', project: 'acme' });
  const names = () => f.hive.snap?.channels.map(each => each.name);
  await f.load('refreshSnap').finish({ ...snapshot(), channels: [channel('general'), channel('zeta')] });
  const older = f.load('refreshSnap');
  // Opened, created or invited to (the server's answer or its `channel` event) while that snapshot is on its way.
  await act(async () => f.hive.receiveChannel(channel('aaa')));
  await act(async () => f.hive.receiveChannel({ ...channel('general'), topic: 'standup' }));
  assert.deepEqual(names(), ['aaa', 'general', 'zeta'], 'in the server order, not last');
  await older.finish({ ...snapshot(), channels: [channel('general'), channel('zeta')] });
  assert.deepEqual(names(), ['aaa', 'general', 'zeta'], 'the older snapshot does not take it away');
  assert.equal(f.hive.snap?.channels.find(each => each.id === 'general')?.topic, 'standup', 'nor undoes an update');
  // Nothing outlives the loads it raced: a snapshot asked for afterwards is the server's word.
  await f.load('refreshSnap').finish({ ...snapshot(), channels: [channel('general')] });
  assert.deepEqual(names(), ['general']);
  assert.deepEqual(f.errors, []);
});

test("an invite's answer that a newer channel event overtook does not undo it", async t => {
  const f = await fixture(t);
  const room = (memberIds: string[]): Snapshot['channels'][number] => ({ id: 'room', name: 'room', type: 'public', topic: null,
    createdBy: 'human', createdAt: 1, memberIds, projectId: 'p', project: 'acme' });
  const members = () => f.hive.snap?.channels.find(each => each.id === 'room')?.memberIds.length;
  await f.load('refreshSnap').finish({ ...snapshot(), channels: [room(['human', 'a'])] });
  // The invite starts; another window invites too, and its event comes before this invite's answer.
  const answer = f.hive.channelAnswer('room');
  await act(async () => f.hive.receiveChannelEvent(room(['human', 'a', 'b', 'c'])));
  await act(async () => answer(room(['human', 'a', 'b'])));
  assert.equal(members(), 4, 'the older answer is dropped');
  // Without an event meanwhile (a socket that is down), the answer is taken in at once.
  const next = f.hive.channelAnswer('room');
  await act(async () => next(room(['human', 'a', 'b', 'c', 'd'])));
  assert.equal(members(), 5);
});
