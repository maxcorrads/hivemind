import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Hive } from './hive.ts';
import { retiredNotice } from './retired-notices.ts';
import { inboxCursor, markInboxRead } from './test-fixtures.ts';
import type { Agent, Message, WaitControlItem, WaitMailItem } from '../shared/types.ts';

// The notices as the removed stores wrote them (RoomStore.commit, RoomStore.reportLink, RoutingStore.save and
// IdentityService.editIdentity).
const ROOM = 'Read get_room for the effective rules and task fences.';
const roomBody = (type: string, reason: string) => `Room ${type} · revision 2 / contract 1\n${ROOM} ${reason}`;
const sourceBody = 'Source lifecycle report · sensor · generation 2\nRequested paused; bot reports failed.\n' +
  'Read get_room for status. This is a bot claim, not independent verification or new authority.';
const capabilityBody = (workerId: string) => 'CONTROL capability_changed: Human edited your capability card. Call whoami ' +
  `with orders=true, then get_worker_capabilities with workerId=${workerId} before using the card.`;
const identityBody = 'CONTROL identity_changed: Human updated your Hivemind identity. Call whoami with orders=true now and use ' +
  'the returned focus and seniority.';
const REMOVED_TOOL = /get_room|get_worker_capabilities|clear_context|identity_changed/;

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hive-retired-notices-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent('human');
  const brain = hive.identity.join({ role: 'brain' }).agent, worker = hive.identity.join({ role: 'worker', seniority: 'mid' }).agent;
  // The project bot that wrote a source report: drop_project_bots retired it as a removed worker.
  const bot = hive.identity.join({ role: 'worker', seniority: 'mid' }).agent;
  const channel = hive.channels.createChannel(brain, { name: 'work', type: 'private', memberNames: [worker.name, bot.name] });
  markInboxRead(hive);
  const coordination = (author: Agent, body: string, targets: Agent[]) => {
    const id = crypto.randomUUID(), recipients = JSON.stringify(targets.map(target => target.id));
    hive.messages.insertCoordinationMessage({ id, channelId: channel.id, threadId: null, authorId: author.id, body,
      eventType: 'decision', mentions: recipients, recipients, createdAt: Date.now() });
    return hive.messageQueries.getMessageById(id);
  };
  const capability = () => hive.messages.postMessage(human, { channel: hive.channels.openDm(human, worker.name).id,
    kind: 'control', body: capabilityBody(worker.id) });
  const identity = (agent: Agent) => hive.messages.postMessage(human, { channel: hive.channels.openDm(human, agent.name).id,
    kind: 'control', body: identityBody });
  const reader = (agent: Agent) => {
    const session = hive.delivery.openInboxSession(agent, crypto.randomUUID());
    return { session,
      wait: (compact = true) => hive.delivery.wait(agent, 1, undefined, { sessionId: session, compact }),
      ack: (deliveryId: string) => hive.delivery.acknowledgeInbox(agent, session, deliveryId) };
  };
  return { hive, human, brain, worker, bot, channel, coordination, capability, identity, reader };
}

test('only the notices the removed features wrote are shown as history, never longer than they were', () => {
  const message = (overrides: Partial<Message>): Message => ({ id: 'm', seq: 1, channelId: 'c', threadId: null, authorId: 'a',
    authorName: 'Author', authorRole: 'brain', body: '', kind: 'chat', control: null, eventType: 'decision', mentions: [],
    createdAt: 1, ...overrides });
  const worker = '00000000-0000-4000-8000-000000000001';
  const retired: Array<[Message, Partial<Message>]> = [
    [message({ body: roomBody('configure', 'Scope changed') }),
      { body: "Room configure · revision 2 / contract 1\nRooms were removed; get_task has each task's state. Scope changed" }],
    [message({ authorRole: 'worker', body: roomBody('stopped', 'stopped') }),
      { body: "Room stopped · revision 2 / contract 1\nRooms were removed; get_task has each task's state. stopped" }],
    [message({ authorRole: 'human', body: roomBody('reopen', 'Channel unarchived by Human') }),
      { body: "Room reopen · revision 2 / contract 1\nRooms were removed; get_task has each task's state. Channel unarchived by Human" }],
    [message({ authorRole: 'worker', body: sourceBody }), { body: 'Source lifecycle report · sensor · generation 2\n' +
      'Requested paused; bot reports failed.\nSource links were removed; this old report needs no action.' }],
    [message({ authorRole: 'human', kind: 'control', eventType: undefined, body: capabilityBody(worker) }),
      { kind: 'system', body: 'Capability cards were removed; this old notice needs no action.' }],
    [message({ authorRole: 'human', kind: 'control', eventType: undefined, body: identityBody }),
      { kind: 'system', body: 'Identity edits were removed; this old notice needs no action.' }],
  ];
  for (const [stored, shown] of retired) {
    const delivered = retiredNotice(stored);
    assert.deepEqual(delivered, { ...stored, ...shown });
    assert.doesNotMatch(delivered.body, REMOVED_TOOL);
    assert.ok(delivered.body.length <= stored.body.length, stored.body);
  }
  const kept = [
    message({ authorRole: 'human', eventType: undefined, body: 'Why did the old notices say "Read get_room for the effective rules and task fences."?' }),
    message({ eventType: 'progress', body: roomBody('configure', 'Quoted by a brain as progress') }),
    message({ body: 'Room archive · revision 3 / contract 1\nChannel archived: open tasks are cancelled and the contract accepts no new work.' }),
    message({ body: sourceBody }),
    message({ authorRole: 'human', kind: 'control', control: 'clear_context', eventType: undefined, body: capabilityBody(worker) }),
    message({ kind: 'control', eventType: undefined, body: capabilityBody(worker) }),
    message({ authorRole: 'human', kind: 'control', eventType: undefined, body: 'Stop and wait for get_worker_capabilities' }),
    message({ authorRole: 'human', kind: 'control', control: 'clear_context', eventType: undefined, body: identityBody }),
    message({ authorRole: 'brain', kind: 'control', eventType: undefined, body: identityBody }),
    message({ authorRole: 'human', kind: 'control', eventType: undefined, body: `${identityBody} Then stop.` }),
    message({ authorRole: 'human', eventType: undefined, body: identityBody }),
    message({ body: roomBody('configure', 'In a task thread'), taskEvent: { taskId: 't', channelId: 'c', revision: 1, contractVersion: 1,
      actorId: 'a', actorRole: 'brain', assignerId: 'a', workerId: 'w', action: { type: 'accept' } } }),
  ];
  for (const stored of kept) assert.equal(retiredNotice(stored), stored, stored.body);
});

test('an unread notice of a removed feature arrives as history in both wait formats; the stored message is unchanged', async t => {
  const f = fixture(t);
  const control = f.capability(), room = f.coordination(f.brain, roomBody('reconcile', 'stop'), [f.brain, f.worker]);
  const source = f.coordination(f.bot, sourceBody, [f.brain]);
  const worker = f.reader(f.worker);
  const compact = await worker.wait();
  assert.deepEqual(compact.delivery!.messageSeqs, [control.seq, room.seq]);
  assert.deepEqual(compact.control, [], 'the capability notice is no clear_context order');
  assert.deepEqual((compact.mail as WaitMailItem[]).map(item => [item.seq, item.kind, item.body]), [
    [control.seq, 'system', 'Capability cards were removed; this old notice needs no action.'],
    [room.seq, 'chat', "Room reconcile · revision 2 / contract 1\nRooms were removed; get_task has each task's state. stop"]]);
  assert.doesNotMatch(JSON.stringify(compact), REMOVED_TOOL);
  // The same pending batch, read by a client that asks for the full format.
  const full = await worker.wait(false);
  assert.equal(full.delivery!.id, compact.delivery!.id);
  assert.deepEqual(full.control, []);
  assert.deepEqual([...full.mentions, ...full.messages].sort((a, b) => a.seq - b.seq).map(message => [message.seq, message.kind]),
    [[control.seq, 'system'], [room.seq, 'chat']]);
  assert.doesNotMatch(JSON.stringify(full), REMOVED_TOOL);
  worker.ack(full.delivery!.id);

  const coordinator = f.reader(f.brain), mail = await coordinator.wait();
  assert.deepEqual(mail.delivery!.messageSeqs, [source.seq], 'its own room notice is not mail for its author');
  assert.equal((mail.mail as WaitMailItem[])[0]!.body, 'Source lifecycle report · sensor · generation 2\n' +
    'Requested paused; bot reports failed.\nSource links were removed; this old report needs no action.');

  // History, and so the Human UI, keep what was written.
  const stored = (id: string) => { const { kind, body } = f.hive.messageQueries.getMessageById(id); return { kind, body }; };
  assert.deepEqual(stored(control.id), { kind: 'control', body: capabilityBody(f.worker.id) });
  assert.deepEqual(stored(room.id), { kind: 'chat', body: roomBody('reconcile', 'stop') });
  assert.deepEqual(stored(source.id), { kind: 'chat', body: sourceBody });
  const history = f.hive.messageQueries.listMessages(f.worker, f.channel.id).messages;
  assert.equal(history.find(message => message.id === room.id)!.body, roomBody('reconcile', 'stop'));
});

test('a notice offered before the upgrade replays as history under the receipt it was offered with', async t => {
  const f = fixture(t);
  const control = f.capability(), room = f.coordination(f.brain, roomBody('configure', 'New rules'), [f.brain, f.worker]);
  const worker = f.reader(f.worker);
  // The receipt the earlier release left: the batch was offered and the agent stopped before acknowledging it.
  const offered = f.hive.inbox.offer(f.worker.id, worker.session, [control.seq, room.seq], room.seq);
  const before = inboxCursor(f.hive, f.worker.id);
  const replay = await worker.wait();
  assert.equal(replay.delivery!.id, offered.id);
  assert.deepEqual(replay.delivery!.messageSeqs, [control.seq, room.seq]);
  assert.equal(replay.delivery!.redelivered, true);
  assert.deepEqual(replay.control as WaitControlItem[], []);
  assert.doesNotMatch(JSON.stringify(replay), REMOVED_TOOL);
  assert.equal(inboxCursor(f.hive, f.worker.id), before, 'nothing is acknowledged for the agent');
  assert.equal(worker.ack(offered.id).duplicate, false);
  assert.equal(inboxCursor(f.hive, f.worker.id), room.seq);
  assert.equal((await worker.wait()).idle, true);
});

test('an unread identity notice of a removed identity edit arrives as history, never as clear_context', async t => {
  const f = fixture(t);
  const toWorker = f.identity(f.worker), toBrain = f.identity(f.brain);
  for (const [agent, notice] of [[f.worker, toWorker], [f.brain, toBrain]] as const) {
    const reader = f.reader(agent);
    const compact = await reader.wait();
    assert.deepEqual(compact.delivery!.messageSeqs, [notice.seq]);
    assert.deepEqual(compact.control, [], 'no clear_context order');
    assert.deepEqual((compact.mail as WaitMailItem[]).map(item => [item.seq, item.kind, item.body]),
      [[notice.seq, 'system', 'Identity edits were removed; this old notice needs no action.']]);
    assert.doesNotMatch(JSON.stringify(compact), REMOVED_TOOL);
    // Read again, in the full format, before it is acknowledged: the same batch, still history.
    const full = await reader.wait(false);
    assert.equal(full.delivery!.id, compact.delivery!.id);
    assert.equal(full.delivery!.redelivered, true);
    assert.deepEqual(full.control, []);
    assert.deepEqual([...full.mentions, ...full.messages].map(message => [message.seq, message.kind]), [[notice.seq, 'system']]);
    assert.doesNotMatch(JSON.stringify(full), REMOVED_TOOL);
    assert.ok(inboxCursor(f.hive, agent.id) < notice.seq, 'nothing is acknowledged for the agent');
    assert.equal(reader.ack(full.delivery!.id).duplicate, false);
    assert.ok(inboxCursor(f.hive, agent.id) >= notice.seq);
    assert.equal((await reader.wait()).idle, true);
  }
  // History, and so the Human UI, keep what was written.
  const stored = f.hive.messageQueries.getMessageById(toWorker.id);
  assert.deepEqual({ kind: stored.kind, control: stored.control, body: stored.body }, { kind: 'control', control: null, body: identityBody });
});
