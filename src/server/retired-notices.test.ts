import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Hive } from './hive.ts';
import { retiredNotice } from './retired-notices.ts';
import { inboxCursor, insertRow, markInboxRead, updateRows } from './test-fixtures.ts';
import type { Agent, Message, WaitControlItem, WaitMailItem } from '../shared/types.ts';

// The notices as the removed stores wrote them (RoomStore.commit, RoomStore.reportLink, RoutingStore.save and
// IdentityService.editIdentity).
const ROOM = 'Read get_room for the effective rules and task fences.';
const roomBody = (type: string, reason: string) => `Room ${type} · revision 2 / contract 1\n${ROOM} ${reason}`;
const sourceBody = 'Source lifecycle report · sensor · generation 2\nRequested paused; bot reports failed.\n' +
  'Read get_room for status. This is a bot claim, not independent verification or new authority.';
const capabilityBody = (workerId: string) => 'CONTROL capability_changed: Human edited your capability card. Call whoami ' +
  `with orders=true, then get_worker_capabilities with workerId=${workerId} before using the card.`;
// What MessageService.clearContext wrote before #473 removed it, in its first and its last form.
const clearBody = (name: string) => 'CONTROL clear_context: before following this request, use get_handoffs and save a checkpoint ' +
  'for relevant active tasks where possible (task_event checkpoint with the current revision). Then discard prior task memory, ' +
  `keeping your Hivemind identity (${name}) and standing orders, and wait. This is an instruction only: Hivemind has not erased ` +
  'host context or stopped execution. Do not clear automatically after every result.';
const firstClearBody = (name: string) =>
  `CONTROL clear_context: discard all prior task memory. Keep only your Hivemind identity (${name}) and standing orders. Then wait.`;
const CLEAR_NOTICE = 'Clear-context orders were removed; this old order needs no action.';
// What taskBody wrote for the task actions #474 removed, under the header every task event has.
const taskHeader = (type: string, taskId: string, revision: number) => `Task ${type} · ${taskId} · revision ${revision} / contract 1`;
const RETIRED_TASK_LINES: Record<string, string> = {
  pause: 'Human paused this task (soft). Save a checkpoint and stop work.',
  resume: 'Human resumed this task. Re-read the current contract and saved handoff before continuing.',
  hard_stop_requested: 'The hard-pause grace period ended; the worker session is being closed.',
  hard_stopped: 'The worker session was closed after the hard-pause grace period.',
};
const TASK_PAUSE_REMOVED = "Task pause was removed; get_task has the task's state.";
const STOP_ORDER = /stop work|resumed|being closed|was closed/;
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
  // An order of the removed clear_context tool, stored as it wrote it.
  const clearOrder = (from: Agent = brain) => {
    const order = hive.messages.postMessage(from, { channel: hive.channels.openDm(from, worker.name).id, kind: 'control', body: 'x' });
    updateRows(hive, 'messages', { control: 'clear_context', body: clearBody(worker.name) }, { id: order.id });
    return hive.messageQueries.getMessageById(order.id);
  };
  /** A task of the brain's, with an event of a task action #474 removed as TaskStore.write stored it, to both participants. */
  const task = hive.tasks.assign(brain, { requestId: 'notice-task', worker: worker.name, channel: channel.id, contract: {
    objective: 'Build a view', scope: [], nonGoals: [], acceptanceCriteria: ['View works'], evidenceSeqs: [] } }).task;
  markInboxRead(hive);
  let revision = 1;
  const retiredTaskEvent = (type: keyof typeof RETIRED_TASK_LINES) => {
    const id = crypto.randomUUID(), recipients = JSON.stringify([brain.id, worker.id]);
    hive.messages.insertCoordinationMessage({ id, channelId: channel.id, threadId: task.id, authorId: human.id,
      body: `${taskHeader(type, task.id, ++revision)}\n${RETIRED_TASK_LINES[type]}`, eventType: 'progress', mentions: recipients, recipients,
      createdAt: Date.now() });
    insertRow(hive, 'task_events', { message_id: id, task_id: task.id, actor_id: human.id, request_id: `legacy-${id}`, request_hash: 'h',
      envelope: JSON.stringify({ taskId: task.id, channelId: channel.id, revision, contractVersion: 1, actorId: human.id, actorRole: 'human',
        assignerId: brain.id, workerId: worker.id, action: type === 'pause' ? { type, mode: 'soft' } : { type } }) });
    return hive.messageQueries.getMessageById(id);
  };
  const identity = (agent: Agent) => hive.messages.postMessage(human, { channel: hive.channels.openDm(human, agent.name).id,
    kind: 'control', body: identityBody });
  const reader = (agent: Agent) => {
    const session = hive.delivery.openInboxSession(agent, crypto.randomUUID());
    return { session,
      wait: (compact = true) => hive.delivery.wait(agent, 1, undefined, { sessionId: session, compact }),
      ack: (deliveryId: string) => hive.delivery.acknowledgeInbox(agent, session, deliveryId) };
  };
  return { hive, human, brain, worker, bot, channel, coordination, capability, clearOrder, task, retiredTaskEvent, identity, reader };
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
    // A clear_context order is recognized by its stored action, whoever sent it and whatever it said.
    ...[clearBody('Forge'), firstClearBody('Forge'), capabilityBody(worker), identityBody].flatMap(body => (['brain', 'human'] as const).map(authorRole =>
      [message({ authorRole, kind: 'control', control: 'clear_context', eventType: undefined, body }),
        { kind: 'system', control: null, body: CLEAR_NOTICE }] as [Message, Partial<Message>])),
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
    message({ kind: 'control', eventType: undefined, body: capabilityBody(worker) }),
    message({ authorRole: 'human', kind: 'control', eventType: undefined, body: clearBody('Forge') }),
    message({ authorRole: 'human', kind: 'control', eventType: undefined, body: 'CONTROL identity_changed: Human updated your Hivemind identity.' }),
    message({ authorRole: 'human', kind: 'control', eventType: undefined, body: 'Stop and wait for get_worker_capabilities' }),
    message({ authorRole: 'brain', kind: 'control', eventType: undefined, body: identityBody }),
    message({ authorRole: 'human', kind: 'control', eventType: undefined, body: `${identityBody} Then stop.` }),
    message({ authorRole: 'human', eventType: undefined, body: identityBody }),
    message({ body: roomBody('configure', 'In a task thread'), taskEvent: { taskId: 't', channelId: 'c', revision: 1, contractVersion: 1,
      actorId: 'a', actorRole: 'brain', assignerId: 'a', workerId: 'w', action: { type: 'accept' } } }),
  ];
  for (const stored of kept) assert.equal(retiredNotice(stored), stored, stored.body);

  // Task pause, resume and the hard stop (#474): the header stays, the order goes, and so does the task event.
  const envelope = (action: NonNullable<Message['taskEvent']>['action']) => ({ taskId: 't', channelId: 'c',
    revision: 3, contractVersion: 1, actorId: 'human', actorRole: 'human', assignerId: 'a', workerId: 'w', action }) as NonNullable<Message['taskEvent']>;
  for (const [type, line] of Object.entries(RETIRED_TASK_LINES)) {
    const action = (type === 'pause' ? { type, mode: 'hard' } : { type }) as NonNullable<Message['taskEvent']>['action'];
    const stored = message({ authorRole: 'human', eventType: 'progress', body: `${taskHeader(type, 't', 3)}\n${line}`, taskEvent: envelope(action),
      recipientIds: ['a', 'w'] });
    const { taskEvent: _event, ...rest } = stored;
    const delivered = retiredNotice(stored);
    assert.deepEqual(delivered, { ...rest, body: `${taskHeader(type, 't', 3)}\n${TASK_PAUSE_REMOVED}` }, type);
    assert.doesNotMatch(delivered.body, STOP_ORDER);
    assert.ok(delivered.body.length <= stored.body.length, type);
  }
  for (const action of [{ type: 'reject', reason: 'Not mine' }, { type: 'cancel', reason: 'Not needed' }, { type: 'accept' },
    { type: 'launch', state: 'launched', requestId: 'r' }] as NonNullable<Message['taskEvent']>['action'][]) {
    const stored = message({ eventType: 'progress', body: `${taskHeader(action.type, 't', 3)}\nStill current.`, taskEvent: envelope(action) });
    assert.equal(retiredNotice(stored), stored, action.type);
  }
});

test('an unread notice of a removed feature arrives as history in both wait formats; the stored message is unchanged', async t => {
  const f = fixture(t);
  const control = f.capability(), room = f.coordination(f.brain, roomBody('reconcile', 'stop'), [f.brain, f.worker]);
  const source = f.coordination(f.bot, sourceBody, [f.brain]);
  const order = f.clearOrder(f.human);
  const worker = f.reader(f.worker);
  const compact = await worker.wait();
  assert.deepEqual(compact.delivery!.messageSeqs, [control.seq, room.seq, order.seq]);
  assert.deepEqual(compact.control, [], 'neither the capability notice nor the old order is control');
  assert.deepEqual((compact.mail as WaitMailItem[]).map(item => [item.seq, item.kind, item.body]), [
    [control.seq, 'system', 'Capability cards were removed; this old notice needs no action.'],
    [room.seq, 'chat', "Room reconcile · revision 2 / contract 1\nRooms were removed; get_task has each task's state. stop"],
    [order.seq, 'system', CLEAR_NOTICE]]);
  assert.doesNotMatch(JSON.stringify(compact), REMOVED_TOOL);
  // The same pending batch, read by a client that asks for the full format.
  const full = await worker.wait(false);
  assert.equal(full.delivery!.id, compact.delivery!.id);
  assert.deepEqual(full.control, []);
  assert.deepEqual([...full.mentions, ...full.messages].sort((a, b) => a.seq - b.seq).map(message => [message.seq, message.kind]),
    [[control.seq, 'system'], [room.seq, 'chat'], [order.seq, 'system']]);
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
  assert.deepEqual(stored(order.id), { kind: 'control', body: clearBody(f.worker.name) });
  assert.equal(f.hive.messageQueries.getMessageById(order.id).control, 'clear_context');
  const history = f.hive.messageQueries.listMessages(f.worker, f.channel.id).messages;
  assert.equal(history.find(message => message.id === room.id)!.body, roomBody('reconcile', 'stop'));
});

test('a notice offered before the upgrade replays as history under the receipt it was offered with', async t => {
  const f = fixture(t);
  const control = f.capability(), room = f.coordination(f.brain, roomBody('configure', 'New rules'), [f.brain, f.worker]);
  const order = f.clearOrder();
  const worker = f.reader(f.worker);
  // The receipt the earlier release left: the batch was offered and the agent stopped before acknowledging it.
  const offered = f.hive.inbox.offer(f.worker.id, worker.session, [control.seq, room.seq, order.seq], order.seq);
  const before = inboxCursor(f.hive, f.worker.id);
  const replay = await worker.wait();
  assert.equal(replay.delivery!.id, offered.id);
  assert.deepEqual(replay.delivery!.messageSeqs, [control.seq, room.seq, order.seq]);
  assert.equal(replay.delivery!.redelivered, true);
  assert.deepEqual(replay.control as WaitControlItem[], []);
  assert.doesNotMatch(JSON.stringify(replay), REMOVED_TOOL);
  assert.equal(inboxCursor(f.hive, f.worker.id), before, 'nothing is acknowledged for the agent');
  assert.equal((replay.mail as WaitMailItem[]).find(item => item.seq === order.seq)!.body, CLEAR_NOTICE);
  assert.equal(worker.ack(offered.id).duplicate, false);
  assert.equal(inboxCursor(f.hive, f.worker.id), order.seq);
  assert.equal((await worker.wait()).idle, true);
});

test('an unread pause, resume or hard stop of a task arrives as history in both wait formats, also when offered before the upgrade', async t => {
  const f = fixture(t);
  const pause = f.retiredTaskEvent('pause'), stopping = f.retiredTaskEvent('hard_stop_requested');
  const worker = f.reader(f.worker);
  // The receipt the earlier release left for the first two: offered, and not acknowledged.
  const offered = f.hive.inbox.offer(f.worker.id, worker.session, [pause.seq, stopping.seq], stopping.seq);
  const shown = (message: Message) => `${message.body.split('\n', 1)[0]}\n${TASK_PAUSE_REMOVED}`;
  const replay = await worker.wait();
  assert.equal(replay.delivery!.id, offered.id);
  assert.equal(replay.delivery!.redelivered, true);
  assert.deepEqual((replay.mail as WaitMailItem[]).map(item => [item.seq, item.body, item.taskEvent]),
    [[pause.seq, shown(pause), undefined], [stopping.seq, shown(stopping), undefined]]);
  assert.doesNotMatch(JSON.stringify(replay), STOP_ORDER);
  worker.ack(offered.id);

  const stopped = f.retiredTaskEvent('hard_stopped'), resumed = f.retiredTaskEvent('resume');
  const compact = await worker.wait();
  assert.deepEqual(compact.delivery!.messageSeqs, [stopped.seq, resumed.seq]);
  assert.deepEqual((compact.mail as WaitMailItem[]).map(item => [item.seq, item.body, item.taskEvent]),
    [[stopped.seq, shown(stopped), undefined], [resumed.seq, shown(resumed), undefined]]);
  const full = await worker.wait(false);
  assert.equal(full.delivery!.id, compact.delivery!.id);
  assert.deepEqual([...full.mentions, ...full.messages].sort((a, b) => a.seq - b.seq).map(message => [message.seq, message.body, message.taskEvent]),
    [[stopped.seq, shown(stopped), undefined], [resumed.seq, shown(resumed), undefined]]);
  assert.doesNotMatch(JSON.stringify([compact, full]), STOP_ORDER);
  worker.ack(full.delivery!.id);
  assert.equal((await worker.wait()).idle, true);
  // The brain was told too, and is told the same.
  const brain = await f.reader(f.brain).wait();
  assert.deepEqual((brain.mail as WaitMailItem[]).map(item => item.body), [pause, stopping, stopped, resumed].map(shown));

  // History, and so the Human UI, keep the events as they were written.
  const thread = f.hive.messageQueries.listMessages(f.worker, f.channel.id, { threadId: f.task.id }).messages;
  assert.deepEqual(thread.slice(1).map(message => [message.body, message.taskEvent!.action.type]),
    [pause, stopping, stopped, resumed].map(message => [message.body, message.taskEvent!.action.type]));
  assert.match(thread[1]!.body, /Save a checkpoint and stop work/);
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
