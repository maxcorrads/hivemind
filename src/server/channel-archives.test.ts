import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hive } from './hive.ts';
import { createApp } from './app.ts';
import { countRows, failWrites } from './test-fixtures.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hive-archives-')), file = path.join(dir, 'hive.db');
  let hive = new Hive(file), n = 0;
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent('human'), brain = hive.identity.join({ role: 'brain' }), worker = hive.identity.join({ role: 'worker', seniority: 'mid' });
  const channel = hive.channels.createChannel(brain.agent, { name: 'fixture-sensors', type: 'private', memberNames: [worker.agent.name] });
  const contract = { objective: 'Check synthetic sensor input', scope: ['fixture only'], nonGoals: ['No devices'],
    acceptanceCriteria: ['Report the known value'], dependencies: [], evidenceSeqs: [] };
  const assign = (id = channel.id) => hive.tasks.assign(brain.agent, { requestId: `assign-${++n}`, channel: id, worker: worker.agent.name, contract }).task;
  const taskEvent = (id: string, action: unknown, actor = worker.agent) => hive.tasks.event(actor, id, { requestId: `task-${++n}`,
    expectedRevision: hive.tasks.get(actor, id).revision, action });
  const archive = (archived = true, actor = human, id = channel.id) => hive.archives.setArchived(actor, id, archived);
  const archivedIds = () => hive.archives.archivedChannelIds(hive.channels.listChannels(human));
  return { get hive() { return hive; }, human, brain, worker, channel, contract, assign, taskEvent, archive, archivedIds,
    reopen() { hive.db.close(); hive = new Hive(file); } };
}

test('sidebar archive metadata is read-only, visibility-scoped and survives restart without removing history', async t => {
  const f = fixture(t);
  f.hive.messages.postMessage(f.human, { channel: f.channel.id, body: 'Kept in history' });
  const plain = f.hive.channels.createChannel(f.brain.agent, { name: 'not-archived', type: 'public' });
  const snap = async () => {
    const response = await createApp(f.hive).request('/api/ui/snapshot');
    assert.equal(response.status, 200);
    return await response.json() as { archivedChannelIds: string[]; channels: { id: string }[] };
  };
  assert.deepEqual((await snap()).archivedChannelIds, []);
  f.archive();
  const before = { read: f.hive.reads.readSnapshot(f.human), inbox: f.hive.delivery.inboxStatuses(), channels: f.hive.channels.listChannels(f.human) };
  const archived = await snap();
  assert.deepEqual(archived.archivedChannelIds, [f.channel.id]);
  assert.ok(archived.channels.some(ch => ch.id === f.channel.id));
  assert.ok(archived.channels.some(ch => ch.id === plain.id));
  assert.deepEqual(f.hive.archives.archivedChannelIds([plain]), [], 'do not expose archives outside supplied visible channels');
  assert.deepEqual(f.hive.archives.archivedChannelIds([]), []);
  const response = await createApp(f.hive).request(`/api/ui/channels/${f.channel.id}/messages`);
  assert.equal(response.status, 200);
  assert.ok((await response.json() as { messages: unknown[] }).messages.length > 0, 'archived history remains accessible');
  assert.deepEqual(f.hive.reads.readSnapshot(f.human), before.read, 'snapshot/history reads do not mark messages read');
  assert.deepEqual(f.hive.delivery.inboxStatuses(), before.inbox, 'no agent ACKs');
  assert.deepEqual(f.hive.channels.listChannels(f.human), before.channels);
  f.reopen();
  assert.deepEqual((await snap()).archivedChannelIds, [f.channel.id]);
  f.archive(false);
  assert.deepEqual((await snap()).archivedChannelIds, []);
});

test('channel-archive events carry the archive state so the sidebar needs no snapshot refetch', t => {
  const f = fixture(t);
  const events: { channelId: string; archived: boolean }[] = [];
  const listener = (event: { channelId: string; archived: boolean }) => events.push(event);
  f.hive.bus.on('channel-archive', listener);
  t.after(() => f.hive.bus.off('channel-archive', listener));
  f.archive(); f.archive(false);
  const plain = f.hive.channels.createChannel(f.brain.agent, { name: 'plain-archive', type: 'public' });
  f.archive(true, f.human, plain.id);
  assert.deepEqual(events, [{ channelId: f.channel.id, archived: true }, { channelId: f.channel.id, archived: false },
    { channelId: plain.id, archived: true }]);
});

test('archive cancels every unfinished task and keeps finished work; unarchive opens the channel again', t => {
  const f = fixture(t);
  const sent = f.assign(), accepted = f.assign(), done = f.assign();
  for (const task of [accepted, done]) f.taskEvent(task.id, { type: 'accept' });
  f.taskEvent(done.id, { type: 'result', result: { summary: 'Done', artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
  f.taskEvent(done.id, { type: 'review', decision: 'accepted', summary: 'Checked', evidenceSeqs: [] }, f.brain.agent);
  const messages = countRows(f.hive, 'messages');
  assert.equal(f.archive().archived, true);
  for (const task of [sent, accepted]) {
    const closed = f.hive.tasks.get(f.worker.agent, task.id);
    assert.equal(closed.state, 'cancelled'); assert.equal(closed.cancellation!.reason, 'Channel archived by Human');
  }
  assert.equal(f.hive.tasks.get(f.worker.agent, done.id).state, 'accepted_complete', 'finished work stays historical');
  assert.equal(countRows(f.hive, 'messages'), messages + 2, 'one cancellation event per open task, nothing else is posted');
  assert.throws(() => f.assign(), /archived/);
  assert.throws(() => f.taskEvent(accepted.id, { type: 'revise', reason: 'More work', worker: f.worker.agent.name, contract: f.contract }, f.brain.agent), /archived/);
  assert.throws(() => f.hive.messages.postMessage(f.brain.agent, { channel: f.channel.id, body: 'New root work' }), /Archived channel/);
  assert.ok(f.hive.messages.postMessage(f.brain.agent, { channel: f.channel.id, threadId: accepted.id, body: 'Closing note in the task thread' }).seq);
  assert.ok(f.hive.messages.postMessage(f.human, { channel: f.channel.id, body: 'Human may still post' }).seq);
  const bot = f.hive.bots.createBot(f.human, f.channel.projectId, { name: 'FixtureFeed' }).bot;
  f.hive.channels.invite(f.human, f.channel.id, [bot.name]);
  assert.throws(() => f.hive.bots.postBotMessage(bot, f.channel.id, { eventId: 'late', body: 'Late observation' }), /archived/);
  f.reopen(); assert.deepEqual(f.archivedIds(), [f.channel.id]);
  f.archive(false);
  assert.deepEqual(f.archivedIds(), []);
  assert.equal(f.hive.tasks.get(f.worker.agent, accepted.id).state, 'cancelled', 'cancelled tasks stay cancelled');
  assert.equal(f.assign().state, 'sent', 'new work starts again');
  assert.equal(f.hive.bots.postBotMessage(bot, f.channel.id, { eventId: 'late', body: 'Late observation' }).duplicate, false);
});

test('archive and unarchive are Human-only and idempotent', async t => {
  const f = fixture(t);
  for (const actor of [f.brain.agent, f.worker.agent]) assert.throws(() => f.archive(true, actor), /Only Human/);
  const dm = f.hive.channels.openDm(f.brain.agent, f.worker.agent.name);
  assert.throws(() => f.archive(true, f.human, dm.id), /public and private/);
  const task = f.assign();
  f.archive();
  const revision = f.hive.tasks.get(f.human, task.id).revision, messages = countRows(f.hive, 'messages');
  assert.equal(f.archive().archived, true);
  assert.equal(f.hive.tasks.get(f.human, task.id).revision, revision, 'a repeated archive is a no-op');
  assert.equal(countRows(f.hive, 'messages'), messages);
  assert.equal(countRows(f.hive, 'channel_archives'), 1);
  f.reopen(); f.archive(false);
  assert.equal(f.archive(false).archived, false);
  const app = createApp(f.hive), url = `/api/ui/channels/${f.channel.id}/archive`;
  const post = await app.request(url, { method: 'POST' });
  assert.equal(post.status, 200); assert.deepEqual(await post.json(), { archived: true });
  const del = await app.request(url, { method: 'DELETE' });
  assert.equal(del.status, 200); assert.deepEqual(await del.json(), { archived: false });
  assert.equal((await app.request(`/api/ui/channels/${dm.id}/archive`, { method: 'POST' })).status, 400);
  // Agents have no archive route: the one that existed went with rooms.
  const agent = await app.request(`/api/agent/channels/${f.channel.id}/room`, { method: 'POST',
    headers: { authorization: `Bearer ${f.brain.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'archive', expectedRevision: 0, action: { type: 'archive' } }) });
  assert.equal(agent.status, 404);
  assert.deepEqual(f.archivedIds(), []);
});

test('a failed archive keeps the channel and its tasks unchanged and publishes nothing', t => {
  const f = fixture(t), task = f.assign(), seen: unknown[] = [];
  f.hive.bus.on('message', m => seen.push(m)); f.hive.bus.on('channel-archive', event => seen.push(event));
  const restore = failWrites(f.hive, 'task_events', { message: 'fixture failure', persistent: true });
  assert.throws(() => f.archive(), /fixture failure/);
  assert.equal(f.hive.tasks.get(f.worker.agent, task.id).state, 'sent');
  assert.deepEqual(f.archivedIds(), []);
  assert.deepEqual(seen, []);
  restore(); f.archive();
  assert.equal(f.hive.tasks.get(f.worker.agent, task.id).state, 'cancelled');
  assert.deepEqual(f.archivedIds(), [f.channel.id]);
});
