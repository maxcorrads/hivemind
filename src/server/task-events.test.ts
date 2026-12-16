import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Hive } from './hive.ts';
import { startServer } from './serve.ts';
import type { Agent } from '../shared/types.ts';
import { taskEventSchema, type TaskAction, type TaskContract, type TaskSnapshot } from '../shared/tasks.ts';
import { countRows, insertRow } from './test-fixtures.ts';
import { childEnv, stopChild } from '../test-support/child-process.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hive-task-events-')), file = path.join(dir, 'hive.db');
  let hive = new Hive(file), n = 0;
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const brain = hive.identity.join({ role: 'brain' }), worker = hive.identity.join({ role: 'worker', seniority: 'mid' });
  const channel = hive.channels.createChannel(brain.agent, { name: 'task-events', type: 'private', memberNames: [worker.agent.name] });
  const contract: TaskContract = { objective: 'A synthetic task', scope: [], nonGoals: ['No execution'], acceptanceCriteria: ['Reviewed'], evidenceSeqs: [] };
  const assign = () => hive.tasks.assign(brain.agent,
    { requestId: `a-${++n}`, worker: worker.agent.name, channel: channel.id, contract }).task;
  const event = (task: TaskSnapshot, actor: Agent, action: TaskAction) => hive.tasks.event(actor, task.id,
    { requestId: `e-${++n}`, expectedRevision: hive.tasks.get(actor, task.id).revision, action });
  return { get hive() { return hive; }, brain, worker, channel, contract, assign, event,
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
  } finally { await server.shutdown(); }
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

test('reject is no task action any more (#474), and reject, pause and resume events already in a thread stay readable', t => {
  const f = fixture(t), task = f.assign();
  assert.equal(taskEventSchema.safeParse({ requestId: 'r', expectedRevision: 1, action: { type: 'reject', reason: 'Not mine' } }).success, false);
  assert.throws(() => f.event(task, f.worker.agent, { type: 'reject', reason: 'Not mine' } as never), /Invalid task event/);
  // A thread written before the removal: a worker's reject, then Human's hard pause, its stop and a resume.
  const old = [
    { actorId: f.worker.agent.id, actorRole: 'worker', action: { type: 'reject', reason: 'Not mine' } },
    { actorId: 'human', actorRole: 'human', action: { type: 'pause', mode: 'hard', reason: 'Hold on' } },
    { actorId: 'human', actorRole: 'human', action: { type: 'hard_stop_requested' } },
    { actorId: 'human', actorRole: 'human', action: { type: 'hard_stopped' } },
    { actorId: 'human', actorRole: 'human', action: { type: 'resume' } },
  ].map((event, index) => {
    const messageId = randomUUID(), envelope = { taskId: task.id, channelId: task.channelId, revision: index + 2, contractVersion: 1,
      actorId: event.actorId, actorRole: event.actorRole, assignerId: f.brain.agent.id, workerId: f.worker.agent.id, action: event.action };
    insertRow(f.hive, 'messages', { id: messageId, channel_id: task.channelId, thread_id: task.id, author_id: event.actorId,
      body: `Task ${event.action.type} · ${task.id} · revision ${index + 2} / contract 1`, kind: 'chat', event_type: 'progress',
      mentions: '[]', recipients: '[]', created_at: Date.now() + index + 1 });
    insertRow(f.hive, 'task_events', { message_id: messageId, task_id: task.id, actor_id: event.actorId, request_id: `old-${index}`,
      request_hash: 'h', envelope: JSON.stringify(envelope) });
    return { messageId, envelope };
  });
  f.reopen();
  const thread = f.hive.messageQueries.listMessages(f.brain.agent, task.channelId, { threadId: task.id, limit: 20 }).messages;
  for (const { messageId, envelope } of old) assert.deepEqual(thread.find(message => message.id === messageId)!.taskEvent, envelope);
  const timeline = f.hive.timeline.traceForTask(f.brain.agent, task.id).events.flatMap(event => event.kind === 'message' ? [event.taskAction] : []);
  assert.deepEqual(timeline, ['assign', 'reject', 'pause', 'hard_stop_requested', 'hard_stopped', 'resume']);
  assert.equal(f.event(task, f.worker.agent, { type: 'accept' }).task.state, 'accepted', 'the old events neither block nor change the task');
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

