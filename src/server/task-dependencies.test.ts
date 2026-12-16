import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Hive } from './hive.ts';
import { startServer } from './serve.ts';
import type { Agent } from '../shared/types.ts';
import { DEPENDENCY_GRAPH_LIMIT, taskEventSchema, type TaskAction, type TaskContract, type TaskSnapshot } from '../shared/tasks.ts';
import { countRows, insertRow, storedSnapshot } from './test-fixtures.ts';
import { childEnv, stopChild } from '../test-support/child-process.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hive-dependencies-')), file = path.join(dir, 'hive.db');
  let hive = new Hive(file), n = 0;
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const brain = hive.identity.join({ role: 'brain' }), other = hive.identity.join({ role: 'brain' });
  const worker = hive.identity.join({ role: 'worker', seniority: 'mid' });
  const channel = hive.channels.createChannel(brain.agent, { name: 'dependencies', type: 'private', memberNames: [other.agent.name, worker.agent.name] });
  const contract: TaskContract = { objective: 'A synthetic dependent task', scope: [], nonGoals: ['No execution'], acceptanceCriteria: ['Reviewed'], dependencies: [], evidenceSeqs: [] };
  const assign = (dependencies: string[] = [], extra = {}) => hive.tasks.assign(brain.agent,
    { requestId: `a-${++n}`, worker: worker.agent.name, channel: channel.id, contract: { ...contract, dependencies }, ...extra }).task;
  const event = (task: TaskSnapshot, actor: Agent, action: TaskAction) => hive.tasks.event(actor, task.id,
    { requestId: `e-${++n}`, expectedRevision: hive.tasks.get(actor, task.id).revision, action });
  const complete = (task: TaskSnapshot) => {
    event(task, worker.agent, { type: 'accept' });
    event(task, worker.agent, { type: 'result', result: { summary: 'Reported', artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
    return event(task, brain.agent, { type: 'review', decision: 'accepted', summary: 'Explicitly reviewed', evidenceSeqs: [] }).task;
  };
  return { get hive() { return hive; }, brain, other, worker, channel, contract, assign, event, complete,
    reopen() { hive.db.close(); hive = new Hive(file); } };
}
test('two real HTTP task events on one revision have one winner, stable retries, and no duplicate notification', { timeout: 15000 }, async t => {
  const f = fixture(t), task = f.assign();
  const server = startServer({ hive: f.hive, port: 0 });
  const port = await server.ready;
  let events = 0; f.hive.bus.on('task', () => events++);
  const actions: TaskAction[] = [{ type: 'revise', reason: 'Narrower scope', worker: f.worker.agent.name, contract: f.contract }, { type: 'accept' }];
  const inputs = [f.brain, f.worker].map((actor, i) => ({ actor, body: { requestId: `race-${i}`, expectedRevision: 1, action: actions[i]! } }));
  const send = async (input: typeof inputs[number]) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/agent/tasks/${task.id}/events`, {
      method: 'POST', headers: { authorization: `Bearer ${input.actor.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input.body), signal: t.signal,
    });
    return { status: res.status, data: await res.json() as { task?: TaskSnapshot; duplicate?: boolean; message?: { id: string } } };
  };
  try {
    const responses = await Promise.all(inputs.map(send));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const winner = responses.findIndex(r => r.status === 200);
    const replay = await send(inputs[winner]!);
    assert.equal(replay.status, 200); assert.equal(replay.data.duplicate, true);
    assert.equal(replay.data.message!.id, responses[winner]!.data.message!.id);
    assert.equal(events, 1);
    const saved = f.hive.tasks.get(f.brain.agent, task.id);
    assert.equal(saved.revision, 2);
    assert.equal(saved.assignerId, f.brain.agent.id); assert.equal(saved.workerId, f.worker.agent.id);
    assert.equal(saved.state, winner === 0 ? 'sent' : 'accepted'); assert.equal(saved.contractVersion, winner === 0 ? 2 : 1);
    assert.ok(!storedSnapshot(f.hive, 'task_records', task.id).coordination);
  } finally { await server.shutdown(); }
});

test('dependency cycles reject atomically and only accepted review satisfies a prerequisite', t => {
  const f = fixture(t), parent = f.assign(), dependent = f.assign([parent.id]);
  assert.deepEqual(dependent.coordination!.dependencies, [{ taskId: parent.id, status: 'not_complete' }]);
  assert.throws(() => f.event(dependent, f.worker.agent, { type: 'accept' }), /prerequisite/);
  const before = f.hive.tasks.get(f.brain.agent, parent.id);
  assert.throws(() => f.event(parent, f.brain.agent, { type: 'revise', reason: 'cycle', worker: f.worker.agent.name,
    contract: { ...f.contract, dependencies: [dependent.id] } }), /dependency cycle/);
  assert.deepEqual(f.hive.tasks.get(f.brain.agent, parent.id), before);
  f.event(parent, f.worker.agent, { type: 'accept' });
  f.event(parent, f.worker.agent, { type: 'result', result: { summary: 'Not reviewed', artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } });
  assert.throws(() => f.event(dependent, f.worker.agent, { type: 'accept' }), /prerequisite/);
  assert.deepEqual(f.hive.tasks.get(f.brain.agent, dependent.id).coordination, { dependencies: [{ taskId: parent.id, status: 'not_complete' }] });
  f.event(parent, f.brain.agent, { type: 'review', decision: 'accepted', summary: 'Inspected', evidenceSeqs: [] });
  assert.deepEqual(f.hive.tasks.get(f.brain.agent, dependent.id).coordination, { dependencies: [{ taskId: parent.id, status: 'accepted_complete' }] });
  f.event(dependent, f.worker.agent, { type: 'accept' });
  f.event(parent, f.brain.agent, { type: 'revise', reason: 'New contract', worker: f.worker.agent.name, contract: f.contract });
  assert.throws(() => f.event(dependent, f.worker.agent, { type: 'result', result: { summary: 'Old dependency', artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } }), /prerequisite/);
  f.event(dependent, f.worker.agent, { type: 'block', needed: 'Prerequisite reopened' });
});

test('a dependent task is workable once all of its prerequisites are accepted', t => {
  const f = fixture(t), first = f.assign(), second = f.assign();
  const dependent = f.assign([first.id, second.id]);
  assert.throws(() => f.event(dependent, f.worker.agent, { type: 'accept' }), /prerequisite/);
  f.complete(first); f.complete(second);
  assert.deepEqual(f.hive.tasks.get(f.worker.agent, dependent.id).coordination!.dependencies.map(item => item.status),
    ['accepted_complete', 'accepted_complete']);
  assert.equal(f.complete(dependent).state, 'accepted_complete');
});

test('dependency views mask inaccessible prerequisite state and bound legacy graph traversal', t => {
  const f = fixture(t), privateTask = f.assign([], { channel: f.hive.channels.openDm(f.brain.agent, f.worker.agent.name).id });
  const dependent = f.assign([privateTask.id]);
  const otherView = f.hive.tasks.get(f.other.agent, dependent.id);
  assert.deepEqual(otherView.coordination!.dependencies, [{ taskId: privateTask.id, status: 'unavailable' }]);
  // Seed a legacy-only deep graph without recursively exercising assignment.
  let previous: string | undefined;
  for (let i = 0; i <= DEPENDENCY_GRAPH_LIMIT; i++) {
    const id = randomUUID(), snapshot = { ...dependent, id, contract: { ...f.contract, dependencies: previous ? [previous] : [] } };
    insertRow(f.hive, 'task_records', { id, channel_id: f.channel.id, worker_id: f.worker.agent.id, dispatch_seq: 0,
      received_at: null, snapshot: JSON.stringify(snapshot) });
    previous = id;
  }
  assert.throws(() => f.assign([previous!]), /256-task validation budget/);
});

test('a newly introduced transitive cycle is rejected before the task or messages change', t => {
  const f = fixture(t), first = f.assign(), second = f.assign([first.id]), third = f.assign([second.id]);
  const before = f.hive.tasks.get(f.brain.agent, first.id);
  assert.throws(() => f.event(first, f.brain.agent, { type: 'revise', reason: 'Would close the cycle', worker: f.worker.agent.name,
    contract: { ...f.contract, dependencies: [third.id] } }), /dependency cycle/);
  assert.deepEqual(f.hive.tasks.get(f.brain.agent, first.id), before);
});

test('claim actions are no longer accepted, and a claim event already in a thread stays readable', t => {
  const f = fixture(t), task = f.assign();
  for (const type of ['claim', 'renew_claim', 'release_claim', 'reconcile_claim']) {
    assert.equal(taskEventSchema.safeParse({ requestId: 'r', expectedRevision: 1, action: { type, reason: 'x', leaseSeconds: 60, paths: [], overlapAcknowledgements: [] } }).success, false, type);
    assert.throws(() => f.hive.tasks.event(f.brain.agent, task.id, { requestId: `gone-${type}`, expectedRevision: 1, action: { type, reason: 'x' } }), /Invalid task event/);
  }
  // A thread written before the removal: the event row and its message stay as they were.
  const messageId = randomUUID(), envelope = { taskId: task.id, channelId: task.channelId, revision: 2, contractVersion: 1,
    actorId: f.brain.agent.id, actorRole: 'brain', assignerId: f.brain.agent.id, workerId: f.worker.agent.id, claimVersion: 1,
    action: { type: 'claim', leaseSeconds: 60, paths: ['src/parser'], overlapAcknowledgements: [] } };
  insertRow(f.hive, 'messages', { id: messageId, channel_id: task.channelId, thread_id: task.id, author_id: f.brain.agent.id,
    body: `Task claim · ${task.id} · revision 2 / contract 1\nAdvisory claim version 1`, kind: 'chat', event_type: 'action_required',
    mentions: JSON.stringify([f.worker.agent.id]), recipients: JSON.stringify([f.worker.agent.id]), created_at: Date.now() });
  insertRow(f.hive, 'task_events', { message_id: messageId, task_id: task.id, actor_id: f.brain.agent.id, request_id: 'old-claim',
    request_hash: 'h', envelope: JSON.stringify(envelope) });
  const before = countRows(f.hive, 'task_events');
  f.reopen();
  const thread = f.hive.messageQueries.listMessages(f.worker.agent, task.channelId, { threadId: task.id, limit: 20 }).messages;
  assert.deepEqual(thread.find(message => message.id === messageId)!.taskEvent, envelope);
  const timeline = f.hive.timeline.traceForTask(f.brain.agent, task.id).events;
  assert.ok(timeline.some(event => event.kind === 'message' && event.messageId === messageId && event.taskAction === 'claim'));
  // The task itself goes on: the old event neither blocks nor changes it.
  assert.equal(f.event(task, f.worker.agent, { type: 'accept' }).task.state, 'accepted');
  assert.equal(countRows(f.hive, 'task_events'), before + 1);
});

test('separate SQLite processes serialize two task events on one revision with one explicit conflict', { timeout: 30000 }, async t => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { writeFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const f = fixture(t), task = f.assign();
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const file = path.join(f.hive.home, 'task-event-child.mjs');
  writeFileSync(file, `import { Hive } from ${JSON.stringify(new URL('./hive.ts', import.meta.url).href)};
    let hive, pending;
    const finish = (message) => {
      hive?.db.close();
      process.send(message, () => process.disconnect());
    };
    process.on('message', (input) => {
      if (input?.type === 'init') {
        try {
          hive = new Hive(process.argv[2]);
          process.send({ phase: 'ready' });
        } catch (error) {
          finish({ phase: 'result', status: error.status ?? 500, error: String(error?.stack ?? error) });
        }
        return;
      }
      if (input?.type === 'arm') {
        try {
          pending = { actor: hive.identity.agentByToken(input.token), id: input.id, event: input.event };
          process.send({ phase: 'armed' });
        } catch (error) {
          finish({ phase: 'result', status: error.status ?? 500, error: String(error?.stack ?? error) });
        }
        return;
      }
      if (input?.type !== 'release' || !pending) return;
      process.send({ phase: 'writing' }, () => {
        let status = 200, errorText;
        try { hive.tasks.event(pending.actor, pending.id, pending.event); }
        catch (error) { status = error.status ?? 500; errorText = String(error?.stack ?? error); }
        finish({ phase: 'result', status, error: errorText });
      });
    });`, { mode: 0o600 });

  type ChildMessage =
    | { phase: 'ready' }
    | { phase: 'armed' }
    | { phase: 'writing' }
    | { phase: 'result'; status: number; error?: string };
  type ChildState = { phase: string; stderr: string };
  type MessageFor<P extends ChildMessage['phase']> = Extract<ChildMessage, { phase: P }>;

  const actors = [f.brain, f.worker];
  // The assigning brain revises while the worker accepts the same revision: one commits, the other reads a newer task.
  const actions: TaskAction[] = [{ type: 'revise', reason: 'Narrower scope', worker: f.worker.agent.name, contract: f.contract }, { type: 'accept' }];
  const states: ChildState[] = [];
  const queues: ChildMessage[][] = [];
  const listeners: Array<Array<() => void>> = [];
  const exits: Array<ReturnType<typeof once>> = [];
  const children = actors.map((_, index) => {
    const child = spawn(process.execPath,
      ['--import', path.join(root, 'node_modules/tsx/dist/loader.mjs'), file, path.join(f.hive.home, 'hive.db')],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: childEnv() });
    exits[index] = once(child, 'close');
    const state = { phase: 'spawned', stderr: '' };
    states[index] = state;
    queues[index] = [];
    listeners[index] = [];
    child.stdout?.resume();
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { state.stderr = (state.stderr + chunk).slice(-4000); });
    child.on('message', value => {
      if (typeof value !== 'object' || value === null || !('phase' in value)) return;
      const message = value as ChildMessage;
      state.phase = message.phase;
      queues[index]!.push(message);
      for (const listener of listeners[index]!.slice()) listener();
    });
    child.on('error', error => { state.phase = `process error: ${error.message}`; });
    return child;
  });

  const describe = (index: number) => {
    const state = states[index]!;
    const stderr = state.stderr.trim().replace(/\s+/g, ' ');
    return `child ${index} phase=${state.phase}${stderr ? ` stderr=${stderr}` : ''}`;
  };
  const waitForMessage = <P extends ChildMessage['phase']>(
    child: (typeof children)[number], index: number, phase: P, timeoutMs: number,
  ): Promise<MessageFor<P>> => new Promise((resolve, reject) => {
    const queue = queues[index]!;
    const pending = listeners[index]!;
    const take = () => {
      const position = queue.findIndex(message => message.phase === phase);
      if (position < 0) return false;
      const [message] = queue.splice(position, 1);
      cleanup();
      resolve(message as MessageFor<P>);
      return true;
    };
    const notify = () => { take(); };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`task child ${index} exited while waiting for ${phase} (code=${code}, signal=${signal}); ${describe(index)}`));
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`task child ${index} timed out after ${timeoutMs}ms waiting for ${phase}; ${describe(index)}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timeout);
      const listenerIndex = pending.indexOf(notify);
      if (listenerIndex >= 0) pending.splice(listenerIndex, 1);
      child.off('close', onClose);
    };
    if (take()) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      cleanup();
      reject(new Error(`task child ${index} already exited while waiting for ${phase}; ${describe(index)}`));
      return;
    }
    pending.push(notify);
    child.once('close', onClose);
    take();
  });
  const send = (child: (typeof children)[number], index: number, message: object) =>
    new Promise<void>((resolve, reject) => {
      child.send(message, error => {
        if (error) reject(new Error(`task child ${index} IPC send failed; ${describe(index)}: ${error.message}`));
        else resolve();
      });
    });

  try {
    // Schema/bootstrap writes are not the concurrency target of this test. Initialize
    // each process against the shared DB in sequence, then race only the task event.
    for (const [index, child] of children.entries()) {
      const ready = waitForMessage(child, index, 'ready', 12000);
      await send(child, index, { type: 'init' });
      await ready;
    }

    const armed = children.map((child, index) => waitForMessage(child, index, 'armed', 3000));
    await Promise.all(children.map((child, index) => send(child, index, {
      type: 'arm',
      token: actors[index]!.token,
      id: task.id,
      event: { requestId: `process-${index}`, expectedRevision: 1, action: actions[index]! },
    })));
    await Promise.all(armed);

    const writing = children.map((child, index) => waitForMessage(child, index, 'writing', 3000));
    const responses = children.map((child, index) => waitForMessage(child, index, 'result', 8000));
    await Promise.all(children.map((child, index) => send(child, index, { type: 'release' })));
    await Promise.all(writing);
    const results = await Promise.all(responses);

    const diagnostics = results.map((result, index) =>
      `child ${index}: status=${result.status}${result.error ? ` error=${result.error}` : ''}`).join('\n');
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409],
      `Expected exactly one committed task event and one explicit conflict.\n${diagnostics}`);
    await Promise.all(exits);
    assert.equal(f.hive.tasks.get(f.brain.agent, task.id).revision, 2);
  } finally {
    for (const [index, child] of children.entries()) {
      if (child.exitCode === null && child.signalCode === null) {
        states[index]!.phase = `${states[index]!.phase} -> stopped by parent`;
      }
    }
    await Promise.allSettled(children.map(child => stopChild(child)));
    await Promise.allSettled(exits);
  }
});

