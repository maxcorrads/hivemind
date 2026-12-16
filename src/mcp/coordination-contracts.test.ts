import type { TaskSnapshot } from '../shared/tasks.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Hive } from '../server/hive.ts';
import { startServer } from '../server/serve.ts';
import { childEnv } from '../test-support/child-process.ts';
import { countTables } from '../server/test-fixtures.ts';

test('real stdio MCP preserves HTTP task payloads across client reconnect and enforces project/actor scope', { timeout: 20000 }, async t => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hive-coordination-mcp-'));
  const hive = new Hive(path.join(dir, 'hive.db')), server = startServer({ port: 0, hive });
  const clients: Client[] = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    const closed = server.server.listening ? once(server.server, 'close') : Promise.resolve();
    server.shutdown(); server.server.closeAllConnections(); await closed;
    hive.db.close(); rmSync(dir, { recursive: true, force: true });
  });
  const port = await server.ready, url = `http://127.0.0.1:${port}`;
  const human = hive.identity.getAgent('human'), brain = hive.identity.join({ role: 'brain' }), worker = hive.identity.join({ role: 'worker', seniority: 'mid' });
  const other = hive.projects.createProject(human, { name: 'Other MCP fixture', slug: 'other-mcp-fixture' });
  const foreign = hive.identity.join({ role: 'brain', project: other.slug });
  const channel = hive.channels.createChannel(brain.agent, { name: 'contract-fixture', type: 'private', memberNames: [worker.agent.name] });
  const contract = { objective: 'Private fixture objective', scope: ['Fixture'], nonGoals: [],
    acceptanceCriteria: ['Report reviewed result'], dependencies: [] as string[], evidenceSeqs: [] };
  const prerequisite = hive.tasks.assign(brain.agent, { requestId: 'prerequisite', channel: channel.id, worker: worker.agent.name, contract });
  for (const [actor, action] of [[worker.agent, { type: 'accept' }],
    [worker.agent, { type: 'result', result: { summary: 'Prerequisite done', artifacts: [], checks: [], gaps: [], evidenceSeqs: [] } }],
    [brain.agent, { type: 'review', decision: 'accepted', summary: 'Checked', evidenceSeqs: [] }]] as const)
    hive.tasks.event(actor, prerequisite.task.id, { requestId: `prerequisite-${action.type}`,
      expectedRevision: hive.tasks.get(brain.agent, prerequisite.task.id).revision, action });
  const assigned = hive.tasks.assign(brain.agent, { requestId: 'assign', channel: channel.id, worker: worker.agent.name,
    contract: { ...contract, dependencies: [prerequisite.task.id] } });
  hive.tasks.event(worker.agent, assigned.task.id, { requestId: 'accept', expectedRevision: 1, action: { type: 'accept' } });
  const connect = async (token: string) => {
    const client = new Client({ name: 'coordination-wire-fixture', version: '1' }); clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ['--import', path.join(root, 'node_modules/tsx/dist/loader.mjs'), path.join(root, 'src/cli.ts'), 'mcp'], cwd: dir,
      env: childEnv({ PATH: process.env.PATH ?? '', HIVEMIND_TOKEN: token, HIVEMIND_HOME: path.join(dir, 'identities'), HIVEMIND_URL: url }), stderr: 'pipe' }));
    return client;
  };
  const call = async (client: Client, name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const text = (result.content as Array<{ type: string; text: string }>).find(item => item.type === 'text');
    assert.ok(text); return JSON.parse(text.text);
  };
  const http = async <T = unknown>(route: string, token: string): Promise<T> => {
    const response = await fetch(url + route, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200); return await response.json() as T;
  };
  const taskUrl = `/api/agent/tasks/${assigned.task.id}`, handoffUrl = `${taskUrl}/handoff`;
  const first = await connect(worker.token);
  const task = await http<{ task: TaskSnapshot }>(taskUrl, worker.token), handoff = await http(handoffUrl, worker.token);
  assert.deepEqual(await call(first, 'get_task', { taskId: assigned.task.id }), task);
  assert.deepEqual(await call(first, 'get_handoffs', { taskId: assigned.task.id }), handoff);
  assert.equal(task.task.state, 'accepted');
  assert.deepEqual(task.task.coordination, { dependencies: [{ taskId: prerequisite.task.id, status: 'accepted_complete' }] });
  await first.close();
  const resumed = await connect(worker.token);
  assert.deepEqual(await call(resumed, 'get_task', { taskId: assigned.task.id }), task);
  assert.deepEqual(await call(resumed, 'get_handoffs', { taskId: assigned.task.id }), handoff);
  const wrongProject = await connect(foreign.token);
  for (const [name, args] of [['get_task', { taskId: assigned.task.id }], ['get_handoffs', { taskId: assigned.task.id }]] as const) {
    const result = await wrongProject.callTool({ name, arguments: args });
    assert.equal(result.isError, true); assert.ok(!JSON.stringify(result).includes('Private fixture objective'));
  }
  const forged = await resumed.callTool({ name: 'task_event', arguments: { taskId: assigned.task.id, requestId: 'forged-review', expectedRevision: 2,
    action: { type: 'review', decision: 'accepted', summary: 'Worker is not the reviewer', evidenceSeqs: [] } } });
  assert.equal(forged.isError, true);
  assert.deepEqual(await http(taskUrl, worker.token), task);
  // An assignment from a client that still sends the removed room field is refused whole, as it is over HTTP: the
  // MCP process must not drop the field and assign the rest as ordinary work.
  const assigner = await connect(brain.token);
  const written = () => countTables(hive, ['task_records', 'task_events', 'messages']);
  const before = written();
  const stale = await assigner.callTool({ name: 'assign_task', arguments: { requestId: 'stale-room', channel: channel.id,
    worker: worker.agent.name, contract, room: { contractVersion: 1, actionKey: 'stable' } } });
  assert.equal(stale.isError, true, JSON.stringify(stale));
  assert.match(JSON.stringify(stale.content), /Input validation error.*room/);
  assert.deepEqual(written(), before, 'nothing was assigned');
  const current = await call(assigner, 'assign_task', { requestId: 'stale-room', channel: channel.id, worker: worker.agent.name, contract });
  assert.equal(current.duplicate, false);
  assert.equal(written().task_records, before.task_records + 1, 'the refused request ID was not consumed');
});
