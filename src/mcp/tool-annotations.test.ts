import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { Hive } from '../server/hive.ts';
import { startServer } from '../server/serve.ts';
import { snapshotTables, tableNames } from '../server/test-fixtures.ts';
import { childEnv } from '../test-support/child-process.ts';
import { TOOL_ANNOTATIONS } from './tool-annotations.ts';

// A client may run a read-only call without asking the person, and several side by side, so the claim is checked
// against the real server: every tool declared read-only is called over stdio and the whole database compared.
test('a tool declared read-only leaves the hive as it was', { timeout: 30_000 }, async t => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hive-read-only-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  const server = startServer({ hive, port: 0 });
  const client = new Client({ name: 'read-only-fixture', version: '1' });
  let transport: StdioClientTransport | undefined;
  t.after(async () => {
    try { await client.close(); await transport?.close(); }
    finally { await server.shutdown(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  const port = await server.ready;

  // Something to read: a brain and a worker of one project, a task between them, and a message in its channel.
  const brain = hive.identity.join({ role: 'brain', project: 'acme' });
  const worker = hive.identity.join({ role: 'worker', seniority: 'mid', project: 'acme' });
  const task = hive.tasks.assign(brain.agent, { requestId: 'read-only-fixture', worker: worker.agent.name,
    contract: { objective: 'Read the fixture', scope: [], nonGoals: [], acceptanceCriteria: ['Read'], dependencies: [], evidenceSeqs: [] } }).task;
  const message = hive.messages.postMessage(brain.agent, { channel: task.channelId, body: 'Something to read' });
  // Rules at revision 1, which the worker has read in its orders: a row a read by another agent must leave alone.
  hive.authorization.update(hive.identity.getAgent('human'), brain.agent.projectId!, { expectedRevision: 0,
    rules: [{ action: 'push_branch', decision: 'allow' }] });
  hive.authorization.recordRead(worker.agent, 1);

  transport = new StdioClientTransport({ command: process.execPath,
    args: ['--import', path.join(root, 'node_modules/tsx/dist/loader.mjs'), path.join(root, 'src/cli.ts'), 'mcp'],
    cwd: dir,
    env: childEnv({ PATH: process.env.PATH ?? '', HIVEMIND_HOME: path.join(dir, 'client'),
      HIVEMIND_URL: `http://127.0.0.1:${port}`, HIVEMIND_TOKEN: brain.token }),
    stderr: 'pipe' });
  await client.connect(transport, { timeout: 5000, signal: t.signal });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, CallToolResultSchema,
      { timeout: 5000, signal: t.signal }));
    assert.notEqual(result.isError, true, `${name} ${JSON.stringify(args)}: ${JSON.stringify(result.content)}`);
  };

  // Every way each read-only tool reads, with arguments that reach the data above.
  const reads: Record<string, Array<Record<string, unknown>>> = {
    whoami: [{}, { orders: true }],
    agents: [{}],
    channels: [{}, { unread: true }],
    search: [{ q: 'read' }],
    history: [{ channel: task.channelId, meta: true }, { channel: task.channelId, threadId: task.id }],
    expand_digest: [{ channel: task.channelId, messageIds: [message.id] }],
    worker_templates: [{}],
    get_handoffs: [{}, { taskId: task.id }],
    get_task: [{ taskId: task.id }],
    get_task_timeline: [{ taskId: task.id }, { taskId: task.id, export: true }],
  };
  const declared = Object.entries(TOOL_ANNOTATIONS).filter(([, hints]) => hints.readOnlyHint).map(([name]) => name);
  assert.deepEqual(Object.keys(reads).sort(), declared.sort(), 'every tool declared read-only is called here');

  const tables = tableNames(hive);
  assert.ok(tables.includes('agents') && tables.includes('messages'));
  // Every request records its caller's presence (last seen, online); a read-only call may change nothing else, except
  // that whoami with its orders records, for its caller alone, the revision of the rules those orders hold
  // (docs/agent-connection.md#tool-annotations).
  const state = () => {
    const rows = snapshotTables(hive, tables);
    rows.agents = rows.agents!.map(({ last_seen_at: _seen, online: _online, ...agent }) => agent);
    return rows;
  };
  const caller = (rows: Array<Record<string, unknown>>) => rows.filter(row => row.agent_id === brain.agent.id);
  const others = (rows: Array<Record<string, unknown>>) => rows.filter(row => row.agent_id !== brain.agent.id);
  for (const [name, variants] of Object.entries(reads)) {
    for (const args of variants) {
      const before = state();
      await call(name, args);
      const after = state();
      for (const table of tables) {
        if (table === 'authorization_rule_reads' && name === 'whoami' && args.orders === true) {
          assert.deepEqual(others(after[table]!), others(before[table]!), `${name} ${JSON.stringify(args)} changed another agent's read`);
          assert.deepEqual(caller(after[table]!).map(row => row.revision), [1], 'the caller read revision 1 in its orders');
          continue;
        }
        assert.deepEqual(after[table], before[table], `${name} ${JSON.stringify(args)} changed ${table}`);
      }
    }
  }

  const before = state();
  await call('send', { channel: task.channelId, body: 'A write' });
  assert.notDeepEqual(state(), before, 'the comparison sees a write');
});
