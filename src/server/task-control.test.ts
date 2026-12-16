import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Hive } from './hive.ts';
import { HiveError } from '../shared/types.ts';
import type { WorkerTemplateSpec } from '../shared/worker-templates.ts';

const spec: WorkerTemplateSpec = { label: 'Worker', description: 'Task worker', software: 'codex2', model: '', effort: '',
  extraFlags: '', environment: {}, secretNames: [], seniority: 'mid', focus: 'implementation', maxConcurrent: 1, enabled: true };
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
