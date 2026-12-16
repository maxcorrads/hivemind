import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import WebSocket from 'ws';
import type { TaskSnapshot } from '../shared/tasks.ts';
import type { Message } from '../shared/types.ts';
import { Hive } from './hive.ts';
import { startServer } from './serve.ts';
import { countRows } from './test-fixtures.ts';

type TaskReply = { task: TaskSnapshot; message: Message; duplicate: boolean };
/**
 * A task as the Human UI gets it for one release after #474: with `contract.dependencies` empty, which the task card
 * of a page opened before the upgrade joins (src/server/open-pages.ts). Agents get the task without it.
 */
const forOpenPage = (task: TaskSnapshot) => ({ ...task, contract: { ...task.contract, dependencies: [] } });

async function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hive-coordination-wire-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  const server = startServer({ port: 0, hive });
  const sockets: WebSocket[] = [], frames: Array<{ type: string; payload: unknown }> = [];
  const events = new EventEmitter();
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await server.shutdown();
    events.removeAllListeners(); hive.db.close(); rmSync(dir, { recursive: true, force: true });
  });
  const port = await server.ready, base = `http://127.0.0.1:${port}`;
  const brain = hive.identity.join({ role: 'brain' }), worker = hive.identity.join({ role: 'worker', seniority: 'mid' });
  const channel = hive.channels.createChannel(brain.agent, { name: 'coordination-contract', type: 'private', memberNames: [worker.agent.name] });
  const session = await fetch(`${base}/api/ui/session`, { method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(session.status, 200);
  const cookie = session.headers.get('set-cookie')!.split(';', 1)[0]!;
  const humanHeaders = { origin: base, cookie, 'x-hivemind-ui': '1' };
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { origin: base, cookie, 'sec-fetch-site': 'same-origin' },
  }); sockets.push(socket);
  socket.on('message', bytes => { frames.push(JSON.parse(bytes.toString())); events.emit('frame'); });
  await once(socket, 'open');
  const frame = async <T>(type: string, matches: (payload: T) => boolean): Promise<T> => {
    for (;;) {
      const found = frames.find(value => value.type === type && matches(value.payload as T));
      if (found) return found.payload as T;
      await once(events, 'frame', { signal: t.signal });
    }
  };
  const request = async <T = Record<string, unknown>>(url: string, token?: string, body?: unknown) => {
    const response = await fetch(base + url, { method: body === undefined ? 'GET' : 'POST',
      headers: { ...(url.startsWith('/api/ui/') ? humanHeaders : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    // A route that does not exist answers in plain text.
    return { status: response.status, body: await response.json().catch(() => ({})) as T };
  };
  const taskContract = { objective: 'Inspect the shared fixture', scope: ['Fixture only'], nonGoals: [],
    acceptanceCriteria: ['Return a reviewed result'], dependencies: [], evidenceSeqs: [] };
  return { hive, brain, worker, channel, taskContract, frame, request };
}

test('HTTP and Human WebSocket expose the same typed task contract through review and exact retry', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  // The assignment request_worker makes; agents no longer assign over HTTP (#473).
  const input = { requestId: 'wire-assign', channel: f.channel.id, worker: f.worker.agent.name, contract: f.taskContract };
  const assigned = { body: JSON.parse(JSON.stringify(f.hive.tasks.assign(f.brain.agent, input))) as TaskReply };
  assert.equal((await f.request('/api/agent/tasks', f.brain.token, input)).status, 404);
  const initial = assigned.body.task as TaskSnapshot;
  assert.deepEqual(await f.frame<TaskSnapshot>('task', task => task.id === initial.id && task.revision === 1), forOpenPage(initial));
  assert.equal(Object.hasOwn(initial.contract, 'dependencies'), false);
  const message = await f.frame<Message>('message', value => value.id === assigned.body.message.id);
  assert.deepEqual(message, assigned.body.message);
  assert.equal(message.taskEvent!.action.type, 'assign');
  assert.equal(message.taskEvent!.actorRole, 'brain');
  assert.equal(message.threadId, null);
  const post = async (requestId: string, expectedRevision: number, action: unknown, token = f.worker.token) => {
    const response = await f.request<TaskReply>(`/api/agent/tasks/${initial.id}/events`, token, { requestId, expectedRevision, action });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const task = response.body.task as TaskSnapshot;
    assert.deepEqual(await f.frame<TaskSnapshot>('task', value => value.id === task.id && value.revision === task.revision), forOpenPage(task));
    assert.deepEqual((await f.request<{ task: TaskSnapshot }>(`/api/agent/tasks/${task.id}`, f.worker.token)).body.task, task);
    return task;
  };
  assert.equal((await post('wire-accept', 1, { type: 'accept' })).state, 'accepted');
  assert.equal((await post('wire-result', 2, { type: 'result', result: { summary: 'Checked the fixture', artifacts: ['report.txt'],
    checks: [{ name: 'fixture', outcome: 'passed', evidenceSeqs: [] }], gaps: [], evidenceSeqs: [] } })).state, 'result_submitted');
  const completed = await post('wire-review', 3, { type: 'review', decision: 'accepted', summary: 'Independently reviewed', evidenceSeqs: [] }, f.brain.token);
  assert.equal(completed.state, 'accepted_complete');
  let published = 0;
  const listener = () => { published++; }; f.hive.bus.on('task', listener); t.after(() => f.hive.bus.off('task', listener));
  const retry = JSON.parse(JSON.stringify(f.hive.tasks.assign(f.brain.agent, input))) as TaskReply;
  assert.equal(retry.duplicate, true);
  assert.deepEqual(retry.task, completed); assert.deepEqual(retry.message, assigned.body.message);
  assert.equal(published, 0, 'an exact retry must not republish a completed operation');
  // The removed room field is refused, not ignored.
  assert.throws(() => f.hive.tasks.assign(f.brain.agent, { ...input, requestId: 'wire-room', room: { contractVersion: 1, actionKey: 'k' } }),
    (error: unknown) => error instanceof Error && (error as { status?: number }).status === 400);
  const archived = await f.request<{ archived: boolean }>(`/api/ui/channels/${f.channel.id}/archive`, undefined, {});
  assert.deepEqual(archived, { status: 200, body: { archived: true } });
  assert.deepEqual(await f.frame<{ channelId: string; archived: boolean }>('channel-archive', event => event.channelId === f.channel.id),
    { channelId: f.channel.id, archived: true });
});

test('HTTP rejects missing credentials, cross-project reads and forged coordination authority without partial state', { timeout: 15000 }, async t => {
  const f = await fixture(t), human = f.hive.identity.getAgent('human');
  const project = f.hive.projects.createProject(human, { name: 'Other fixture', slug: 'other-wire-fixture' });
  const outsider = f.hive.identity.join({ role: 'brain', project: project.slug });
  const assigned = f.hive.tasks.assign(f.brain.agent, { requestId: 'private-task', worker: f.worker.agent.name,
    channel: f.channel.id, contract: f.taskContract });
  const url = `/api/agent/tasks/${assigned.task.id}`;
  assert.equal((await f.request(url)).status, 401);
  for (const target of [url, `/api/agent/channels/${f.channel.id}/messages`]) {
    const rejected = await f.request(target, outsider.token);
    assert.ok([403, 404].includes(rejected.status));
    assert.equal(Object.hasOwn(rejected.body, 'task'), false);
    assert.equal(Object.hasOwn(rejected.body, 'messages'), false);
    assert.ok(!JSON.stringify(rejected.body).includes(f.taskContract.objective));
  }
  const wrongRole = await f.request(`${url}/events`, f.worker.token,
    { requestId: 'forged-review', expectedRevision: 1, action: { type: 'review', decision: 'accepted', summary: 'Pretend', evidenceSeqs: [] } });
  assert.equal(wrongRole.status, 403);
  const forgedActor = await f.request(`${url}/events`, f.worker.token,
    { requestId: 'forged-actor', actorId: f.brain.agent.id, expectedRevision: 1, action: { type: 'accept' } });
  assert.equal(forgedActor.status, 400);
  assert.deepEqual(f.hive.tasks.get(f.worker.agent, assigned.task.id), assigned.task);
  assert.equal(countRows(f.hive, 'task_events', { task_id: assigned.task.id }), 1);
});

test('plain message bodies retain embedded NUL through HTTP, WebSocket and history on Node 22.13', { timeout: 15000 }, async t => {
  const f = await fixture(t), body = 'before\0after – 界';
  const sent = await f.request<Message>(`/api/agent/channels/${f.channel.id}/messages`, f.brain.token, { body });
  assert.equal(sent.status, 200);
  const message = await f.frame<Message>('message', value => value.id === sent.body.id);
  assert.equal(message.body, body);
  const history = await f.request<{ messages: Message[] }>(`/api/agent/channels/${f.channel.id}/messages`, f.worker.token);
  assert.equal(history.status, 200);
  assert.equal(history.body.messages.find((value: Message) => value.id === sent.body.id)!.body, body);
  assert.equal(f.hive.tasks.has(message.id), false, 'ordinary messaging remains unstructured');
});

test('explicit invitation remains separate from assigning work in a channel', { timeout: 15000 }, async t => {
  const f = await fixture(t), human = f.hive.identity.getAgent('human');
  // Neither Human nor agents create channels over HTTP any more (#473).
  assert.equal((await f.request('/api/ui/channels', undefined, { name: 'explicit-invitations', type: 'private', project: f.channel.project })).status, 404);
  assert.equal((await f.request('/api/agent/channels', f.brain.token, { name: 'explicit-invitations', type: 'private' })).status, 404);
  const channel = f.hive.channels.createChannel(human, { name: 'explicit-invitations', type: 'private',
    memberNames: [f.brain.agent.name], project: f.channel.project });
  assert.ok(channel.memberIds.includes('human'));
  assert.ok(!channel.memberIds.includes(f.worker.agent.id));
  const assign = { requestId: 'invitation-task', channel: channel.id, worker: f.worker.agent.name, contract: f.taskContract };
  assert.throws(() => f.hive.tasks.assign(f.brain.agent, assign),
    (error: unknown) => error instanceof Error && (error as { status?: number }).status === 403 && /already have access/.test(error.message),
    'a task cannot grant a worker channel membership');
  assert.equal(countRows(f.hive, 'task_records', { channel_id: channel.id }), 0);
  const invited = await f.request<{ channel: { memberIds: string[] } }>(`/api/ui/channels/${channel.id}/invite`, undefined,
    { names: [f.worker.agent.name] });
  assert.equal(invited.status, 200);
  assert.ok(invited.body.channel.memberIds.includes(f.worker.agent.id));
  const assigned = f.hive.tasks.assign(f.brain.agent, assign);
  assert.equal(assigned.duplicate, false, 'a definitively rejected request has not consumed its ID');
  const workerView = await f.request<{ task: TaskSnapshot }>(`/api/agent/tasks/${assigned.task.id}`, f.worker.token);
  assert.equal(workerView.status, 200);
  assert.equal(workerView.body.task.channelId, channel.id);
  const outsider = f.hive.identity.join({ role: 'worker', seniority: 'mid' });
  assert.equal((await f.request(`/api/agent/tasks/${assigned.task.id}`, outsider.token)).status, 403);
});

test('Human thread snapshots expose structured state but generic thread edits cannot bypass brain review', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const task = f.hive.tasks.assign(f.brain.agent, { requestId: 'human-visible-task', worker: f.worker.agent.name,
    channel: f.channel.id, contract: f.taskContract }).task;
  const thread = await f.request<{ task: TaskSnapshot; threads: Array<{ id: string; channelId: string }> }>(
    `/api/ui/channels/${f.channel.id}/messages?threadId=${task.id}`);
  assert.equal(thread.status, 200);
  assert.deepEqual(thread.body.task, forOpenPage(JSON.parse(JSON.stringify(task)) as TaskSnapshot));
  // What the task card of a page opened before #474 renders when it reconnects, and threw on without the list.
  const opened = thread.body.task as TaskSnapshot & { contract: { dependencies: string[] } };
  assert.equal(`Dependencies: ${opened.contract.dependencies.join(', ') || 'none'}`, 'Dependencies: none');
  assert.equal(thread.body.threads.find(value => value.id === task.id)!.channelId, f.channel.id);
  const rejected = await f.request(`/api/ui/threads/${task.id}/status`, undefined, { status: 'done' });
  assert.equal(rejected.status, 409);
  assert.deepEqual(f.hive.tasks.get(f.brain.agent, task.id), task);
  const dm = await f.request<{ channel: { id: string } }>('/api/ui/dms', undefined, { name: f.worker.agent.name });
  assert.equal(dm.status, 200);
  const ordinary = await f.request<{ message: Message }>(`/api/ui/channels/${dm.body.channel.id}/messages`, undefined,
    { body: 'Human can still send ordinary messages.' });
  assert.equal(ordinary.status, 200);
  assert.equal(ordinary.body.message.authorRole, 'human');
  assert.equal(ordinary.body.message.taskEvent, undefined);
  assert.equal(f.hive.tasks.has(ordinary.body.message.id), false);
});
