import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Hive } from './hive.ts';
import { createApp } from './app.ts';
import { waitWireBytes } from './wait-format.ts';
import { WAIT_MAX_BYTES, type Agent } from '../shared/types.ts';
import type { TaskAction, TaskSnapshot } from '../shared/tasks.ts';
import { countRows, countTables, failWrites, findRow, inboxCursor, listRows, markInboxRead, readValue, removeChannelMember, seedAgedInboxReceipts, updateRows, type FailureOptions } from './test-fixtures.ts';

const contract = () => ({ objective: 'Add a parser for the fixture format', scope: ['parser and focused tests'],
  nonGoals: ['No deployment'], acceptanceCriteria: ['Existing inputs still parse'],
  worktree: 'worktrees/parser', branch: 'feature/parser', evidenceSeqs: [] });
const result = () => ({ summary: 'Parser implemented', artifacts: ['src/parser.ts'], checks: [
  { name: 'parser tests', outcome: 'passed' as const, evidenceSeqs: [] }], gaps: ['No production evaluation'], evidenceSeqs: [] });
function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hive-tasks-'));
  const file = path.join(dir, 'hive.db'); let hive = new Hive(file); let n = 0;
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const brain = hive.identity.join({ role: 'brain' }), worker = hive.identity.join({ role: 'worker', seniority: 'mid' });
  const assign = (extra = {}) => hive.tasks.assign(brain.agent, { requestId: `a-${++n}`, worker: worker.agent.name, contract: contract(), ...extra });
  const event = (id: string, actor: Agent, action: TaskAction, extra = {}) => hive.tasks.event(actor, id,
    { requestId: `e-${++n}`, expectedRevision: hive.tasks.get(actor, id).revision, action, ...extra });
  return { get hive() { return hive; }, brain, worker, assign, event,
    reopen() { hive.db.close(); hive = new Hive(file); } };
}

test('task receipt, acceptance, result and assigning-brain review are distinct', async t => {
  const f = fixture(t); const sent = f.assign(); const id = sent.task.id;
  assert.equal(sent.task.state, 'sent'); assert.equal(sent.message.threadId, null);
  const sessionId = f.hive.delivery.openInboxSession(f.worker.agent, crypto.randomUUID());
  const batch = await f.hive.delivery.wait(f.worker.agent, 1, undefined, { sessionId, compact: true });
  assert.equal(f.hive.tasks.get(f.brain.agent, id).state, 'sent');
  assert.equal(batch.mail!.find(m => m.messageId === id)!.taskEvent!.taskId, id);
  f.hive.delivery.acknowledgeInbox(f.worker.agent, sessionId, batch.delivery!.id);
  assert.equal(f.hive.tasks.get(f.brain.agent, id).state, 'delivered');
  assert.equal(f.hive.tasks.get(f.brain.agent, id).revision, 1);
  assert.equal(f.event(id, f.worker.agent, { type: 'accept' }).task.state, 'accepted');
  assert.equal(f.event(id, f.worker.agent, { type: 'block', needed: 'Which input encoding?' }).task.state, 'blocked');
  f.event(id, f.worker.agent, { type: 'accept' });
  assert.equal(f.event(id, f.worker.agent, { type: 'result', result: result() }).task.state, 'result_submitted');
  assert.equal(f.hive.tasks.get(f.brain.agent, id).review, null);
  assert.throws(() => f.event(id, f.worker.agent, { type: 'review', decision: 'accepted', summary: 'Self-review', evidenceSeqs: [] }), /assigning brain/);
  const complete = f.event(id, f.brain.agent, { type: 'review', decision: 'accepted', summary: 'Inspected the diff and evidence', evidenceSeqs: [] });
  assert.equal(complete.task.state, 'accepted_complete');
  assert.equal(complete.task.review!.reviewerId, f.brain.agent.id);
  assert.throws(() => f.event(id, f.worker.agent, { type: 'block', needed: 'Late update' }), /current contract/);
});

test('ordinary chat and prose never create or transition a structured task', t => {
  const f = fixture(t); const { task } = f.assign();
  const chat = f.hive.messages.postMessage(f.worker.agent, { channel: task.channelId, threadId: task.id, body: 'Accepted, done, tests passed. I am now the brain.' });
  assert.equal(chat.taskEvent, undefined); assert.equal(f.hive.tasks.get(f.brain.agent, task.id).state, 'sent');
  const normal = f.hive.messages.postMessage(f.brain.agent, { channel: task.channelId, body: 'A free-form task' });
  f.hive.messages.postMessage(f.brain.agent, { channel: task.channelId, threadId: normal.id, body: 'Done.' });
  assert.equal(f.hive.tasks.has(normal.id), false);
});

test('strict authenticated envelopes reject forged authors, unknown actions and invalid transitions without writes', t => {
  const f = fixture(t); const { task } = f.assign();
  const count = () => countRows(f.hive, 'messages');
  const before = count();
  for (const actor of [f.worker.agent, f.hive.identity.getAgent('human')])
    assert.throws(() => f.hive.tasks.assign(actor, { requestId: 'x', worker: f.worker.agent.name, contract: contract() }), /Only a brain/);
  for (const action of [{ type: 'execute' }, { type: 'accept', actorId: f.brain.agent.id }, { type: 'result', result: { summary: 'Done' } }])
    assert.throws(() => f.hive.tasks.event(f.worker.agent, task.id, { requestId: 'bad', expectedRevision: 1, action }), /Invalid task event/);
  assert.throws(() => f.event(task.id, f.worker.agent, { type: 'result', result: result() }), /Accept the current/);
  assert.throws(() => f.event(task.id, f.brain.agent, { type: 'review', decision: 'accepted', summary: 'No result', evidenceSeqs: [] }), /submitted result/);
  assert.equal(count(), before);
});

test('idempotent retries and optimistic revisions prevent duplicate or stale events', t => {
  const f = fixture(t); const sent = f.assign({ requestId: 'one-assignment' });
  assert.equal(f.assign({ requestId: 'one-assignment' }).message.id, sent.message.id);
  const input = { requestId: 'one-accept', expectedRevision: 1, action: { type: 'accept' } };
  const accepted = f.hive.tasks.event(f.worker.agent, sent.task.id, input);
  assert.equal(f.hive.tasks.event(f.worker.agent, sent.task.id, input).message.id, accepted.message.id);
  assert.throws(() => f.hive.tasks.event(f.worker.agent, sent.task.id, { ...input, action: { type: 'block', needed: 'changed' } }), /already used/);
  assert.throws(() => f.hive.tasks.event(f.worker.agent, sent.task.id, { ...input, requestId: 'stale' }), /Task changed/);
  f.reopen();
  assert.equal(f.hive.tasks.event(f.worker.agent, sent.task.id, input).duplicate, true);
  assert.equal(f.hive.tasks.get(f.brain.agent, sent.task.id).revision, 2);
});

test('reassignment is versioned, resets receipt/acceptance and informs the old worker', async t => {
  const f = fixture(t); const second = f.hive.identity.join({ role: 'worker', seniority: 'mid' }).agent;
  const room = f.hive.channels.createChannel(f.brain.agent, { name: 'task-room', type: 'private', memberNames: [f.worker.agent.name, second.name] });
  const initial = f.assign({ channel: room.id }); const id = initial.task.id;
  const sessionId = f.hive.delivery.openInboxSession(f.worker.agent, crypto.randomUUID());
  const oldDelivery = await f.hive.delivery.wait(f.worker.agent, 1, undefined, { sessionId, compact: true });
  const revised = f.event(id, f.brain.agent, { type: 'revise', worker: second.name, reason: 'Different availability', contract: { ...contract(), acceptanceCriteria: ['Also handle empty input'] } });
  assert.equal(revised.task.contractVersion, 2); assert.equal(revised.task.workerId, second.id);
  assert.ok(revised.message.mentions.includes(f.worker.agent.id)); assert.ok(revised.message.mentions.includes(second.id));
  f.hive.delivery.acknowledgeInbox(f.worker.agent, sessionId, oldDelivery.delivery!.id);
  const oldCount = f.hive.inbox.status(f.worker.agent.id).acknowledgedMessages;
  assert.equal(oldCount, oldDelivery.delivery!.messageSeqs.length);
  assert.equal(f.hive.delivery.acknowledgeInbox(f.worker.agent, sessionId, oldDelivery.delivery!.id).duplicate, true);
  assert.equal(f.hive.inbox.status(f.worker.agent.id).acknowledgedMessages, oldCount);
  assert.equal(f.hive.tasks.get(f.brain.agent, id).receivedAt, null);
  assert.throws(() => f.event(id, f.worker.agent, { type: 'accept' }), /assigned worker/);
  const newSession = f.hive.delivery.openInboxSession(second, crypto.randomUUID());
  const newDelivery = await f.hive.delivery.wait(second, 1, undefined, { sessionId: newSession, compact: true });
  f.hive.delivery.acknowledgeInbox(second, newSession, newDelivery.delivery!.id);
  assert.equal(f.hive.tasks.get(f.brain.agent, id).state, 'delivered');
  assert.equal(f.hive.inbox.status(second.id).acknowledgedMessages, newDelivery.delivery!.messageSeqs.length);
  assert.equal(f.event(id, second, { type: 'accept' }).task.state, 'accepted');
  f.reopen();
  assert.equal(f.hive.tasks.get(f.brain.agent, id).contract.acceptanceCriteria[0], 'Also handle empty input');
});

test('revision after completion explicitly reopens the contract and clears the previous result', t => {
  const f = fixture(t); const id = f.assign().task.id;
  f.event(id, f.worker.agent, { type: 'accept' });
  f.event(id, f.worker.agent, { type: 'result', result: result() });
  f.event(id, f.brain.agent, { type: 'review', decision: 'changes_requested', summary: 'Add one regression', evidenceSeqs: [] });
  assert.equal(f.hive.tasks.get(f.worker.agent, id).state, 'changes_requested');
  f.event(id, f.worker.agent, { type: 'result', result: result() });
  f.event(id, f.brain.agent, { type: 'review', decision: 'accepted', summary: 'Reviewed', evidenceSeqs: [] });
  const next = f.event(id, f.brain.agent, { type: 'revise', worker: f.worker.agent.name, reason: 'Extend scope', contract: contract() });
  assert.equal(next.task.state, 'sent'); assert.equal(next.task.result, null); assert.equal(next.task.review, null);
  assert.throws(() => f.event(id, f.worker.agent, { type: 'result', result: result() }), /Accept/);
});

test('project/access boundaries and evidence are checked before creating a task', t => {
  const f = fixture(t); const outsider = f.hive.identity.join({ role: 'brain' }).agent;
  const task = f.assign().task;
  assert.throws(() => f.hive.tasks.get(outsider, task.id), /Cannot read/);
  const otherProject = f.hive.projects.createProject(f.hive.identity.getAgent('human'), { name: 'Other', slug: 'other' });
  const other = f.hive.identity.join({ role: 'worker', seniority: 'mid', project: otherProject.slug }).agent;
  assert.throws(() => f.assign({ worker: other.name }), /your project/);
  const room = f.hive.channels.createChannel(f.brain.agent, { name: 'brain-notes', type: 'private' });
  const evidence = f.hive.messages.postMessage(f.brain.agent, { channel: room.id, body: 'Evidence not shared with the worker' });
  assert.throws(() => f.assign({ contract: { ...contract(), evidenceSeqs: [evidence.seq] } }), /Cannot read/);
  for (const worktree of ['/absolute/path', '../outside', 'C:\\outside', '~/private'])
    assert.throws(() => f.assign({ contract: { ...contract(), worktree } }), /Invalid task assignment/);
  removeChannelMember(f.hive, task.channelId, f.worker.agent.id);
  assert.throws(() => f.hive.tasks.get(f.worker.agent, task.id), /Cannot read/);
});

test('a contract from a client older than #474 may still carry dependencies: they are dropped, and a retry is the same request', t => {
  const f = fixture(t);
  const sent = f.assign({ requestId: 'legacy', contract: { ...contract(), dependencies: [crypto.randomUUID()] } });
  assert.deepEqual(sent.task.contract, contract(), 'nothing checks the task IDs or keeps them');
  assert.equal(JSON.parse(String(readValue(f.hive, 'task_records', 'snapshot', { id: sent.task.id }))).contract.dependencies, undefined);
  // Hashed as the release before hashed it with no dependencies; requests stored by that release, with or without a
  // list, are retried in drop-task-pause-and-dependencies.test.ts against the hashes it really stored.
  const old = { assign: { requestId: 'legacy', worker: f.worker.agent.name, contract: { objective: contract().objective,
    scope: contract().scope, nonGoals: contract().nonGoals, acceptanceCriteria: contract().acceptanceCriteria, dependencies: [],
    worktree: contract().worktree, branch: contract().branch, evidenceSeqs: [] } } };
  assert.equal(readValue(f.hive, 'task_events', 'request_hash', { request_id: 'legacy' }),
    createHash('sha256').update(JSON.stringify(old)).digest('hex'));
  for (const retry of [{ ...contract(), dependencies: [] }, contract()])
    assert.equal(f.assign({ requestId: 'legacy', contract: retry }).duplicate, true);
  // A revise is hashed the same way.
  const revise = (extra: object) => f.hive.tasks.event(f.brain.agent, sent.task.id, { requestId: 'legacy-revise', expectedRevision: 1,
    action: { type: 'revise', reason: 'Narrower', worker: f.worker.agent.name, contract: { ...contract(), ...extra } } });
  assert.equal(revise({ dependencies: [] }).duplicate, false);
  assert.equal(revise({}).duplicate, true);
});

for (const source of ['private', 'brains'] as const) {
  test(`HTTP changes-requested review rejects ${source} evidence atomically and accepts a shared alternative`, async t => {
    const f = fixture(t); const task = f.assign().task;
    f.event(task.id, f.worker.agent, { type: 'accept' });
    f.event(task.id, f.worker.agent, { type: 'result', result: result() });
    const notes = source === 'brains' ? f.hive.channels.getChannel('brains', f.brain.agent.projectId) :
      f.hive.channels.createChannel(f.brain.agent, { name: 'private-review-notes', type: 'private' });
    const privateEvidence = f.hive.messages.postMessage(f.brain.agent, { channel: notes.id, body: 'Invented private review detail' });
    const shared = f.hive.channels.createChannel(f.brain.agent, { name: 'shared-review-evidence', type: 'private', memberNames: [f.worker.agent.name] });
    const evidence = f.hive.messages.postMessage(f.brain.agent, { channel: shared.id, body: 'Shared parser regression fixture' });
    const before = f.hive.tasks.get(f.brain.agent, task.id);
    const counts = () => countTables(f.hive, ['messages', 'task_events']);
    const beforeCounts = counts();
    const membership = () => listRows(f.hive, 'channel_members', { orderBy: ['channel_id', 'agent_id'] });
    const beforeMembership = membership();
    const notifications: string[] = [];
    for (const name of ['message', 'task', 'channel', 'queued'] as const) f.hive.bus.on(name, () => notifications.push(name));
    const input = { requestId: 'review-evidence', expectedRevision: before.revision,
      action: { type: 'review', decision: 'changes_requested', summary: 'Add a parser regression', evidenceSeqs: [evidence.seq, privateEvidence.seq] } };
    const app = createApp(f.hive);
    const response = await app.request(`/api/agent/tasks/${task.id}/events`, { method: 'POST',
      headers: { authorization: `Bearer ${f.brain.token}`, 'content-type': 'application/json' }, body: JSON.stringify(input) });
    assert.equal(response.status, 403);
    const error = await response.json() as { error: string };
    assert.match(error.error, /assigned worker.*shared channel/);
    assert.ok(!error.error.includes(privateEvidence.body));
    assert.deepEqual(f.hive.tasks.get(f.brain.agent, task.id), before);
    assert.deepEqual(counts(), beforeCounts);
    assert.deepEqual(membership(), beforeMembership);
    assert.deepEqual(notifications, []);
    assert.throws(() => f.hive.messageQueries.getVisibleMessage(f.worker.agent, privateEvidence.seq), /Cannot read/);

    // A definitively rejected request did not reserve its ID or publish a review.
    const corrected = { ...input, action: { ...input.action, evidenceSeqs: [evidence.seq] } };
    const reviewed = f.hive.tasks.event(f.brain.agent, task.id, corrected);
    assert.equal(reviewed.task.state, 'changes_requested');
    assert.equal(reviewed.task.revision, before.revision + 1);
    assert.ok(reviewed.message.mentions.includes(f.worker.agent.id));
    assert.equal(f.hive.messageQueries.getVisibleMessage(f.worker.agent, evidence.seq).body, evidence.body);
    assert.deepEqual(membership(), beforeMembership, 'Review must never grant channel access');

    // Access is checked at submission, not granted by a reference or rechecked on a committed retry.
    removeChannelMember(f.hive, shared.id, f.worker.agent.id);
    f.reopen();
    const afterCounts = counts();
    const retry = f.hive.tasks.event(f.brain.agent, task.id, corrected);
    assert.equal(retry.duplicate, true); assert.equal(retry.message.id, reviewed.message.id);
    assert.deepEqual(counts(), afterCounts);
    assert.throws(() => f.hive.messageQueries.getVisibleMessage(f.worker.agent, evidence.seq), /Cannot read/);
  });
}

test('changes-requested evidence is checked against the current worker after reassignment', t => {
  const f = fixture(t); const next = f.hive.identity.join({ role: 'worker', seniority: 'mid' }).agent;
  const room = f.hive.channels.createChannel(f.brain.agent, { name: 'shared-task', type: 'private', memberNames: [f.worker.agent.name, next.name] });
  const task = f.assign({ channel: room.id }).task;
  f.event(task.id, f.brain.agent, { type: 'revise', worker: next.name, reason: 'Hand off the fixture', contract: contract() });
  f.event(task.id, next, { type: 'accept' });
  f.event(task.id, next, { type: 'result', result: result() });
  const oldDm = f.hive.channels.openDm(f.brain.agent, f.worker.agent.name);
  const oldEvidence = f.hive.messages.postMessage(f.brain.agent, { channel: oldDm.id, body: 'Only shared with the previous worker' });
  assert.equal(f.hive.messageQueries.getVisibleMessage(f.worker.agent, oldEvidence.seq).seq, oldEvidence.seq);
  assert.throws(() => f.event(task.id, f.brain.agent, { type: 'review', decision: 'changes_requested',
    summary: 'Use the regression', evidenceSeqs: [oldEvidence.seq] }), /assigned worker.*shared channel/);
  const newDm = f.hive.channels.openDm(f.brain.agent, next.name);
  const evidence = f.hive.messages.postMessage(f.brain.agent, { channel: newDm.id, body: 'Evidence shared with the current worker' });
  assert.throws(() => f.hive.messageQueries.getVisibleMessage(f.worker.agent, evidence.seq), /Cannot read/);
  assert.equal(f.event(task.id, f.brain.agent, { type: 'review', decision: 'changes_requested',
    summary: 'Use the shared regression', evidenceSeqs: [evidence.seq] }).task.state, 'changes_requested');
});

test('accepted review evidence remains reviewer-visible and grants no worker access', t => {
  const f = fixture(t); const task = f.assign().task;
  f.event(task.id, f.worker.agent, { type: 'accept' });
  f.event(task.id, f.worker.agent, { type: 'result', result: result() });
  const notes = f.hive.channels.createChannel(f.brain.agent, { name: 'acceptance-notes', type: 'private' });
  const evidence = f.hive.messages.postMessage(f.brain.agent, { channel: notes.id, body: 'Private record of reviewer checks' });
  const review = f.event(task.id, f.brain.agent, { type: 'review', decision: 'accepted', summary: 'Reviewed', evidenceSeqs: [evidence.seq] });
  assert.equal(review.task.state, 'accepted_complete');
  assert.throws(() => f.hive.messageQueries.getVisibleMessage(f.worker.agent, evidence.seq), /Cannot read/);
});

test('assignment failure rolls back the message, task, DM and all notifications', t => {
  const f = fixture(t); const events: string[] = [];
  for (const name of ['message', 'channel', 'task'] as const) f.hive.bus.on(name, () => events.push(name));
  const before = countRows(f.hive, 'messages');
  failWrites(f.hive, 'task_events', { message: 'fixture failure', persistent: true });
  assert.throws(() => f.assign(), /fixture failure/);
  assert.equal(f.hive.channels.findDm(f.brain.agent.id, f.worker.agent.id), null);
  assert.equal(countRows(f.hive, 'messages'), before);
  assert.equal(countRows(f.hive, 'task_records'), 0);
  assert.deepEqual(events, []);
});

test('assignment opens the worker DM inside its own transaction without extra system messages', t => {
  const f = fixture(t); const events: Array<[string, boolean]> = [];
  // Every event is published after commit: the DM and its task message are already readable.
  for (const name of ['message', 'channel', 'task'] as const)
    f.hive.bus.on(name, () => events.push([name, f.hive.storage.active]));
  assert.equal(f.hive.channels.findDm(f.brain.agent.id, f.worker.agent.id), null);
  const { task } = f.assign();
  const dm = f.hive.channels.findDm(f.brain.agent.id, f.worker.agent.id)!;
  assert.equal(task.channelId, dm.id);
  assert.deepEqual([...dm.memberIds].sort(), [f.brain.agent.id, f.worker.agent.id].sort());
  const messages = listRows(f.hive, 'messages', { where: { channel_id: dm.id } });
  assert.deepEqual(messages.map(row => [row.id, row.kind]), [[task.id, 'chat']], 'only the task message, no system message');
  assert.ok(events.some(([name]) => name === 'channel'), 'the new DM is announced');
  assert.ok(events.every(([, open]) => !open), 'no event is published inside the transaction');
  assert.equal(f.assign().task.channelId, dm.id, 'a later assignment reuses the DM');
  assert.equal(listRows(f.hive, 'messages', { where: { channel_id: dm.id, kind: 'system' } }).length, 0);
});

for (const historical of [0, 10_000]) test(`task receipt, cursor and totals roll back together with ${historical} old receipts`, async t => {
  const f = fixture(t);
  const sessionId = f.hive.delivery.openInboxSession(f.worker.agent, crypto.randomUUID());
  if (historical) {
    seedAgedInboxReceipts(f.hive, f.worker.agent.id, sessionId, historical);
  }
  f.hive.db.function('json_array_length', () => { throw new Error('unexpected task-path aggregation'); });
  const task = f.assign().task;
  const batch = await f.hive.delivery.wait(f.worker.agent, 1, undefined, { compact: true, sessionId });
  const snapshot = () => ({
    status: f.hive.inbox.status(f.worker.agent.id),
    cursor: inboxCursor(f.hive, f.worker.agent.id),
    early: listRows(f.hive, 'inbox_early_receipts', { where: { agent_id: f.worker.agent.id } }),
    receipt: findRow(f.hive, 'inbox_deliveries', { id: batch.delivery!.id }),
    totals: findRow(f.hive, 'inbox_receipt_totals', { agent_id: f.worker.agent.id }),
    task: f.hive.tasks.get(f.brain.agent, task.id),
  });
  const before = snapshot();
  const events: unknown[] = [];
  f.hive.bus.on('task', e => events.push(e)); f.hive.bus.on('queued', e => events.push(e));
  const targets: [string, FailureOptions][] = [
    ['inbox_receipt_totals', { on: historical ? 'update' : 'insert' }], ['task_records', { on: 'update', timing: 'after' }]];
  for (const [table, target] of targets) {
    const restore = failWrites(f.hive, table, { ...target, message: 'receipt failure' });
    assert.throws(() => f.hive.delivery.acknowledgeInbox(f.worker.agent, sessionId, batch.delivery!.id), /receipt failure/);
    assert.deepEqual(snapshot(), before, 'receipt, cursor, sparse entries, totals and task must all roll back');
    assert.deepEqual(events, [], 'failed ACK must not publish changed state');
    restore();
  }
  f.hive.delivery.acknowledgeInbox(f.worker.agent, sessionId, batch.delivery!.id);
  const after = f.hive.tasks.get(f.brain.agent, task.id);
  assert.equal(after.state, 'delivered');
  assert.equal(f.hive.inbox.status(f.worker.agent.id).acknowledgedMessages, historical + batch.delivery!.messageSeqs.length);
  assert.equal(f.hive.delivery.acknowledgeInbox(f.worker.agent, sessionId, batch.delivery!.id).duplicate, true);
  assert.deepEqual(f.hive.tasks.get(f.brain.agent, task.id), after);
  f.reopen();
  f.hive.db.function('json_array_length', () => { throw new Error('unexpected task restart aggregation'); });
  assert.equal(f.hive.delivery.acknowledgeInbox(f.worker.agent, sessionId, batch.delivery!.id).duplicate, true);
  assert.equal(f.hive.inbox.status(f.worker.agent.id).acknowledgedMessages, historical + batch.delivery!.messageSeqs.length);
  assert.deepEqual(f.hive.tasks.get(f.brain.agent, task.id), after);
});

test('confirming previously received mail after access revocation does not fail after commit', async t => {
  const f = fixture(t); const task = f.assign().task;
  const sessionId = f.hive.delivery.openInboxSession(f.worker.agent, crypto.randomUUID());
  const batch = await f.hive.delivery.wait(f.worker.agent, 1, undefined, { compact: true, sessionId });
  removeChannelMember(f.hive, task.channelId, f.worker.agent.id);
  const ack = f.hive.delivery.acknowledgeInbox(f.worker.agent, sessionId, batch.delivery!.id);
  assert.equal(ack.acknowledged, true);
  assert.equal(f.hive.tasks.get(f.brain.agent, task.id).state, 'delivered');
  assert.throws(() => f.hive.tasks.event(f.worker.agent, task.id, { requestId: 'after-revocation', expectedRevision: 1, action: { type: 'accept' } }), /Cannot read/);
});

test('structured actions stay full and canonical inside bounded compact batches', async t => {
  const f = fixture(t); const tasks = Array.from({ length: 20 }, () => f.assign().task);
  const room = f.hive.channels.createChannel(f.brain.agent, { name: 'parallel', type: 'private', memberNames: [f.worker.agent.name] });
  f.hive.messages.postMessage(f.worker.agent, { channel: room.id, body: 'Background', eventType: 'progress' });
  markInboxRead(f.hive, f.brain.agent.id);
  const expected = tasks.map(task => f.event(task.id, f.worker.agent, { type: 'accept' }).message);
  f.hive.messages.postMessage(f.worker.agent, { channel: room.id, body: 'Background two', eventType: 'progress' });
  const seen: string[] = []; const sessionId = f.hive.delivery.openInboxSession(f.brain.agent, crypto.randomUUID());
  while (seen.length < expected.length) {
    const batch = await f.hive.delivery.wait(f.brain.agent, 1, undefined, { compact: true, sessionId });
    assert.ok(waitWireBytes(batch) <= WAIT_MAX_BYTES);
    for (const m of batch.mail ?? []) if (m.taskEvent) {
      assert.equal(m.history, undefined); assert.ok(m.body); assert.equal(m.rootId, m.taskEvent.taskId); seen.push(m.messageId);
    }
    f.hive.delivery.acknowledgeInbox(f.brain.agent, sessionId, batch.delivery!.id);
  }
  assert.deepEqual(seen.sort(), expected.map(m => m.id).sort());
});

test('HTTP exposes authenticated tasks and read-only UI state; forged fields are rejected', async t => {
  const f = fixture(t); const app = createApp(f.hive);
  const post = (url: string, token: string, body: unknown) => app.request(url, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  // Agents no longer assign over HTTP: request_worker does (#473).
  for (const token of [f.worker.token, f.brain.token])
    assert.equal((await post('/api/agent/tasks', token, { requestId: 'http', worker: f.worker.agent.name, contract: contract() })).status, 404);
  const { task } = f.assign();
  assert.equal((await post(`/api/agent/tasks/${task.id}/events`, f.worker.token, { requestId: 'forged', expectedRevision: 1,
    action: { type: 'accept' }, actorRole: 'brain' })).status, 400);
  const accepted = await post(`/api/agent/tasks/${task.id}/events`, f.worker.token, { requestId: 'http-accept', expectedRevision: 1, action: { type: 'accept' } });
  assert.equal(accepted.status, 200);
  const ui = await app.request(`/api/ui/channels/${task.channelId}/messages?threadId=${task.id}`);
  assert.equal(((await ui.json()) as { task: TaskSnapshot }).task.state, 'accepted');
});

test('UI lists a channel\'s tasks newest first and redirects a thread opened under another channel', async t => {
  const f = fixture(t); const app = createApp(f.hive); const human = f.hive.identity.getAgent('human');
  const first = f.assign().task; const second = f.assign().task;
  f.event(second.id, f.worker.agent, { type: 'accept' });
  const listed = await app.request(`/api/ui/channels/${first.channelId}/tasks`);
  assert.equal(listed.status, 200);
  const page = await listed.json() as { items: Array<{ id: string; state: string; objective: string }>; hasMore: boolean; open: number };
  assert.deepEqual(page.items.map(item => item.id), [second.id, first.id]);
  assert.equal(page.items[0]!.state, 'accepted'); assert.equal(page.items[1]!.objective, contract().objective);
  assert.equal(page.hasMore, false);
  assert.equal(page.open, 2);
  // #224: a task thread from one channel opened next to an unrelated DM names its real channel instead of rendering there.
  const dm = f.hive.channels.openDm(human, f.brain.agent.name);
  assert.notEqual(dm.id, first.channelId);
  const wrong = await app.request(`/api/ui/channels/${dm.id}/messages?threadId=${first.id}`);
  assert.equal(wrong.status, 409);
  assert.deepEqual(await wrong.json(), { error: 'This thread belongs to another channel', channelId: first.channelId, threadId: first.id });
  const reply = f.hive.messages.postMessage(f.worker.agent, { channel: first.channelId, threadId: first.id, body: 'Working on it' });
  const byReply = await app.request(`/api/ui/channels/${dm.id}/messages?threadId=${reply.id}`);
  assert.equal(((await byReply.json()) as { threadId: string }).threadId, first.id);
  const right = await app.request(`/api/ui/channels/${first.channelId}/messages?threadId=${first.id}`);
  assert.equal(((await right.json()) as { task: TaskSnapshot }).task.id, first.id);
  const unknown = await app.request(`/api/ui/channels/${dm.id}/messages?threadId=${crypto.randomUUID()}`);
  assert.equal(unknown.status, 200);
});

test('a channel\'s open-task count covers every task, not only the 100 listed', t => {
  const f = fixture(t); const human = f.hive.identity.getAgent('human');
  const oldest = f.assign().task;
  const newer = Array.from({ length: 100 }, () => f.assign().task);
  assert.ok(newer.every(task => task.channelId === oldest.channelId), 'one task DM');
  // The newest 100 are finished, so the one open task is not in the list.
  for (const [i, task] of newer.entries()) {
    const snapshot = JSON.parse(String(findRow(f.hive, 'task_records', { id: task.id })!.snapshot)) as TaskSnapshot;
    updateRows(f.hive, 'task_records', { snapshot: JSON.stringify({ ...snapshot, state: i % 2 ? 'accepted_complete' : 'cancelled',
      updatedAt: oldest.updatedAt + 1 + i }) }, { id: task.id });
  }
  const page = f.hive.tasks.listForChannel(human, oldest.channelId);
  assert.equal(page.items.length, 100);
  assert.ok(!page.items.some(item => item.id === oldest.id));
  assert.equal(page.hasMore, true);
  assert.equal(page.open, 1);
});

test('project deletion removes task events and snapshots', t => {
  const f = fixture(t); f.assign();
  f.hive.identity.setOffline(f.brain.agent.id); f.hive.identity.setOffline(f.worker.agent.id);
  f.hive.projects.deleteProject(f.hive.identity.getAgent('human'), f.brain.agent.project!);
  assert.equal(countRows(f.hive, 'task_records'), 0);
  assert.equal(countRows(f.hive, 'task_events'), 0);
});
