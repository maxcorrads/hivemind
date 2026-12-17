import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Hive } from './hive.ts';
import { markInboxRead, storedSnapshot, updateRows } from './test-fixtures.ts';
import { HiveError } from '../shared/types.ts';
import type { WorkerTemplateSpec } from '../shared/worker-templates.ts';

const spec: WorkerTemplateSpec = { label: 'Worker', description: 'Task worker', software: 'codex2', model: '', effort: '',
  extraFlags: '', seniority: 'mid', focus: 'implementation', maxConcurrent: 1, enabled: true };
const contract = { objective: 'Build a view', scope: [], nonGoals: [], acceptanceCriteria: ['View works'], evidenceSeqs: [] };
const status = (code: number) => (error: unknown) => error instanceof HiveError && error.status === code;

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hive-a4-control-'));
  const hive = new Hive(path.join(dir, 'hive.db'), { routineBatchMs: 0 });
  t.after(async () => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent('human');
  const project = hive.projects.createProject(human, { name: 'Project', slug: 'project', worktree: dir });
  const brain = hive.identity.join({ role: 'brain', project: project.slug }).agent;
  const template = hive.workerTemplates.create(human, project.id, { slug: 'worker', spec });
  const activeBrain = hive.identity.getAgent(brain.id);
  const requested = hive.workerOrchestration.request(activeBrain, { requestId: randomUUID(), template: template.slug, contract });
  const launch = hive.launcherQueue.next('http://127.0.0.1:7520');
  assert.ok(launch && launch.kind === 'launch');
  hive.launcherQueue.result(launch.id, { status: 'launched', session: launch.session });
  const ticket = /hmc_[0-9a-f]{48}/.exec(launch.command)?.[0];
  assert.ok(ticket);
  const joined = hive.identity.join({ role: 'worker', claim: ticket! });
  const current = () => hive.tasks.get(human, requested.task.id);
  const control = (action: unknown, requestId = randomUUID()) => hive.tasks.control(human, requested.task.id,
    { requestId, expectedRevision: current().revision, action });
  return { hive, human, activeBrain, requested, joined, current, control };
}

test('Human cancels a task once, fenced by revision and request ID, and its task-bound worker is closed', t => {
  const f = fixture(t);
  const id = randomUUID(), action = { type: 'cancel', reason: 'No longer needed' }, revision = f.current().revision;
  assert.throws(() => f.hive.tasks.control(f.human, f.requested.task.id, { requestId: id, expectedRevision: revision + 1, action }), status(409));
  const cancelled = f.control(action, id);
  assert.equal(cancelled.task.state, 'cancelled');
  assert.equal(cancelled.task.cancellation?.reason, 'No longer needed');
  assert.equal(f.hive.tasks.control(f.human, f.requested.task.id, { requestId: id, expectedRevision: revision, action }).duplicate, true);
  assert.throws(() => f.control(action), status(409), 'a finished task is not cancelled again');
  assert.ok(f.hive.identity.getAgent(f.joined.agent.id).archivedAt);
  const kill = f.hive.launcherQueue.next('http://127.0.0.1:7520');
  assert.ok(kill && kill.kind === 'kill');
});

test('pause, resume and the hard stop are no task controls any more (#474)', t => {
  const f = fixture(t), revision = f.current().revision;
  for (const action of [{ type: 'pause', mode: 'soft' }, { type: 'pause', mode: 'hard' }, { type: 'resume' }])
    assert.throws(() => f.control(action), /Invalid task control/);
  assert.throws(() => f.control({ type: 'cancel' }), /Invalid task control/, 'a cancel gives its reason');
  assert.equal(f.current().revision, revision);
  assert.equal(f.hive.identity.getAgent(f.joined.agent.id).archivedAt, undefined);
});

test('accepted review archives the task-bound worker automatically; Human cancel leaves fixed worker intact', t => {
  const f = fixture(t);
  f.hive.tasks.event(f.joined.agent, f.requested.task.id,
    { requestId: randomUUID(), expectedRevision: f.current().revision, action: { type: 'accept' } });
  f.hive.tasks.event(f.joined.agent, f.requested.task.id,
    { requestId: randomUUID(), expectedRevision: f.current().revision,
      action: { type: 'result', result: { summary: 'Done', artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } } });
  f.hive.tasks.event(f.activeBrain, f.requested.task.id,
    { requestId: randomUUID(), expectedRevision: f.current().revision,
      action: { type: 'review', decision: 'accepted', summary: 'Checked', evidenceSeqs: [] } });
  assert.ok(f.hive.identity.getAgent(f.joined.agent.id).archivedAt);
  assert.equal(f.hive.launcherQueue.get(f.requested.request.id).state, 'cancelled');
  const fixed = f.hive.identity.join({ role: 'worker', seniority: 'mid', project: 'project' }).agent;
  const task = f.hive.tasks.assign(f.activeBrain, { requestId: 'fixed-task', worker: fixed.name, contract }).task;
  const cancelled = f.hive.tasks.control(f.human, task.id,
    { requestId: randomUUID(), expectedRevision: task.revision, action: { type: 'cancel', reason: 'No longer needed' } });
  assert.equal(cancelled.task.state, 'cancelled');
  assert.equal(f.hive.identity.getAgent(fixed.id).archivedAt, undefined);
});

test('the assigning brain cancels its task with a reason in the thread, then releases or replaces its worker (#541)', async t => {
  const f = fixture(t), taskId = f.requested.task.id, worker = f.joined.agent;
  const release = (name = worker.name) => f.hive.workerOrchestration.release(f.activeBrain, { worker: name, reason: 'Not listening' });
  const cancel = (actor: typeof worker, action: unknown, requestId = randomUUID(), expectedRevision = f.current().revision) =>
    f.hive.tasks.event(actor, taskId, { requestId, expectedRevision, action });
  const reason = 'The worker stopped listening four hours ago';
  f.hive.tasks.event(worker, taskId, { requestId: randomUUID(), expectedRevision: f.current().revision, action: { type: 'accept' } });
  // Before: the brain could neither release its worker nor stop the task.
  assert.throws(() => release(), /Finish, cancel or revise the task before releasing its worker/);
  // Only the brain that assigned the task cancels it, with a reason; another brain, the worker and Human (whose cancel
  // is its task control) cannot send it.
  const other = f.hive.identity.join({ role: 'brain', project: 'project' }).agent;
  f.hive.channels.invite(f.activeBrain, f.current().channelId, [other.name]);
  const refused = (pattern: RegExp) => (error: unknown) => status(403)(error) && pattern.test((error as Error).message);
  for (const actor of [other, worker])
    assert.throws(() => cancel(actor, { type: 'cancel', reason }), refused(/assigning brain or the assigned worker/), actor.role);
  assert.throws(() => cancel(f.human, { type: 'cancel', reason }), refused(/Only task participants submit events/));
  assert.throws(() => cancel(f.activeBrain, { type: 'cancel' }), status(400), 'a cancel gives its reason');
  assert.throws(() => cancel(f.activeBrain, { type: 'cancel', reason: ' ' }), status(400));
  const revision = f.current().revision, id = randomUUID();
  assert.throws(() => cancel(f.activeBrain, { type: 'cancel', reason }, id, revision - 1), status(409), 'fenced by revision');
  assert.equal(f.current().state, 'accepted');
  assert.equal(f.hive.identity.getAgent(worker.id).archivedAt, undefined);

  // The task-bound worker is waiting for mail when its brain cancels.
  markInboxRead(f.hive, worker.id);
  const waiting = f.hive.delivery.wait(f.hive.identity.getAgent(worker.id), 5_000);
  const superseded = assert.rejects(waiting, error => status(409)(error) && /superseded/.test((error as Error).message));
  const cancelled = cancel(f.activeBrain, { type: 'cancel', reason }, id, revision);
  assert.equal(cancelled.task.state, 'cancelled');
  assert.equal(cancelled.task.cancellation?.reason, reason);
  assert.equal(cancelled.task.revision, revision + 1);
  // The reason is in the task's thread, from the brain, addressed to its worker.
  assert.equal(cancelled.message.threadId, taskId);
  assert.equal(cancelled.message.authorId, f.activeBrain.id);
  assert.equal(cancelled.message.body.split('\n')[1], `The assigning brain cancelled this task. Stop work immediately. Reason: ${reason}`);
  assert.ok(cancelled.message.recipientIds?.includes(worker.id));
  assert.deepEqual(cancelled.message.taskEvent?.action, { type: 'cancel', reason });
  assert.equal(cancelled.message.taskEvent?.actorRole, 'brain');
  // Like Human's cancel, it archives the task-bound worker in the same transaction: its wait ends superseded rather than
  // with the cancel, and its session is queued for closure.
  assert.ok(f.hive.identity.getAgent(worker.id).archivedAt);
  await superseded;
  const kill = f.hive.launcherQueue.next('http://127.0.0.1:7520');
  assert.ok(kill && kill.kind === 'kill');
  // An exact retry returns it; the same request ID with another reason is refused, as is a cancel of a finished task,
  // by the brain or by Human.
  assert.equal(cancel(f.activeBrain, { type: 'cancel', reason }, id, revision).duplicate, true);
  assert.throws(() => cancel(f.activeBrain, { type: 'cancel', reason: 'Another reason' }, id, revision),
    /requestId was already used for a different task event/);
  assert.throws(() => cancel(f.activeBrain, { type: 'cancel', reason: 'Again' }), /Task is already finished/);
  assert.throws(() => f.control({ type: 'cancel', reason: 'Again' }), /Task is already finished/);
  assert.equal(f.current().revision, revision + 1);

  // Then release_worker works, with the worker named as the cancel returned it, archived label included, and the task
  // can go to a new worker.
  assert.equal(cancelled.task.workerName, `${worker.name} (archived)`);
  assert.equal(release(cancelled.task.workerName).archived, true);
  f.hive.launcherQueue.result(kill.id, { status: 'killed' });
  const replaced = f.hive.workerOrchestration.request(f.activeBrain, { requestId: randomUUID(), template: 'worker',
    taskId, expectedRevision: f.current().revision, contract });
  assert.equal(replaced.task.state, 'sent');
  assert.notEqual(replaced.task.workerId, worker.id);
  assert.equal(replaced.task.cancellation, undefined);
});

test("a brain's cancel reaches a fixed worker, which stays an available identity; Human still cancels a brain's task", async t => {
  const f = fixture(t);
  const fixed = f.hive.identity.join({ role: 'worker', seniority: 'mid', project: 'project' }).agent;
  const assign = (requestId: string) => f.hive.tasks.assign(f.activeBrain, { requestId, worker: fixed.name, contract }).task;
  const first = assign('fixed-first');
  markInboxRead(f.hive, fixed.id);
  const waiting = f.hive.delivery.wait(fixed, 5_000);
  const cancelled = f.hive.tasks.event(f.activeBrain, first.id,
    { requestId: randomUUID(), expectedRevision: first.revision, action: { type: 'cancel', reason: 'No longer needed' } });
  assert.equal(cancelled.task.state, 'cancelled');
  assert.equal(f.hive.identity.getAgent(fixed.id).archivedAt, undefined);
  // Its wait wakes with the cancel, addressed to it.
  assert.deepEqual((await waiting).mentions.map(message => message.id), [cancelled.message.id]);
  // Human keeps the control over every task.
  const second = assign('fixed-second');
  assert.equal(f.hive.tasks.control(f.human, second.id, { requestId: randomUUID(), expectedRevision: second.revision,
    action: { type: 'cancel', reason: 'Human stops it' } }).message.body.split('\n')[1],
  'Human cancelled this task. Stop work immediately. Reason: Human stops it');
});

test("the assigning brain does not cancel a finished task: accepted complete, or rejected before #474 (#541)", t => {
  const f = fixture(t), taskId = f.requested.task.id, worker = f.joined.agent;
  const event = (actor: typeof worker, action: unknown) =>
    f.hive.tasks.event(actor, taskId, { requestId: randomUUID(), expectedRevision: f.current().revision, action });
  const cancel = () => event(f.activeBrain, { type: 'cancel', reason: 'No longer needed' });
  event(worker, { type: 'accept' });
  event(worker, { type: 'result', result: { summary: 'Done', artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
  event(f.activeBrain, { type: 'review', decision: 'accepted', summary: 'Checked', evidenceSeqs: [] });
  assert.equal(f.current().state, 'accepted_complete');
  const revision = f.current().revision;
  assert.throws(cancel, error => status(409)(error) && /Task is already finished/.test((error as Error).message));
  // A task its worker rejected before the reject action was removed is finished too (a revise reopens it).
  updateRows(f.hive, 'task_records', { snapshot: JSON.stringify({ ...storedSnapshot(f.hive, 'task_records', taskId), state: 'rejected' }) },
    { id: taskId });
  assert.throws(cancel, error => status(409)(error) && /Task is already finished/.test((error as Error).message));
  assert.deepEqual([f.current().state, f.current().revision], ['rejected', revision]);
});
