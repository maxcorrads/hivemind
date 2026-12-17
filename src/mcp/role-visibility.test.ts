import assert from 'node:assert/strict';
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
import { configuredToolRole } from './index.ts';
import { leanSchema } from './lean-schema.ts';
import { TOOL_ANNOTATIONS } from './tool-annotations.ts';
import type { ToolName } from './tool-text.ts';

const BRAIN_ONLY = ['worker_templates', 'request_worker', 'relaunch_worker', 'release_worker', 'invite', 'decide_authorization'].sort();

const names = async (client: Client) => (await client.listTools()).tools.map(tool => tool.name).sort();
const without = (all: string[], visible: string[]) => all.filter(name => !visible.includes(name));
/** UTF-8 bytes of a value as tools/list carries it. */
const bytes = (value: unknown) => value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value));

/**
 * The most tools/list may weigh for each role, in bytes and without annotations (docs/agent-connection.md, "Size of
 * the tool list"): every agent carries it in its context. Set about 3% above the size after the slimming of #471
 * (24 183, 24 183 and 16 546: attach merged into send, shorter texts, no safe-integer bounds; the budgets were 27 450,
 * 27 450 and 18 950 before it) at 24 850, 24 850 and 17 000; ask_human's file fields of #457 brought the lists to
 * 24 429, 24 429 and 16 792. Since then the budgets keep the margin they had (421, 421 and 208 bytes) over the lists:
 * 24 008, 24 008 and 16 371 without set_thread_status (#472); 19 577, 19 577 and 15 283 without assign_task,
 * expand_digest, get_task_timeline, job_event, clear_context and create_channel (#473); 20 169, 20 169 and 15 875 with
 * watch_pr (#466, 592 bytes); 21 114, 21 114 and 16 135 with decide_authorization, ask_human's approver and the custom
 * rule an approver "brain" request names (#467); 20 288, 20 288 and 15 490 without task dependencies, the reject action,
 * send's traceId and react's present (#474); 20 264, 20 264 and 15 494 with decide_authorization's shorter text, which
 * covers another brain's request too, and ask_human's answer in the result's thread, which may be #brains (#542); 20 489, 20 489 and 15 719 with task_event's cancel for the assigning brain (#541, 225
 * bytes in every list: task_event is the worker's too). A new tool or a longer definition raises them on purpose, not
 * unnoticed.
 */
const BUDGET = { 'no role': 20_910, brain: 20_910, worker: 16_040 } as const;

test('role hint is exact and a preloaded credential falls back to all tools', () => {
  assert.equal(configuredToolRole({}), null);
  assert.equal(configuredToolRole({ HIVEMIND_ROLE: 'brain' }), 'brain');
  assert.equal(configuredToolRole({ HIVEMIND_ROLE: 'worker', HIVEMIND_TOKEN: '' }), 'worker');
  for (const role of ['Brain', 'human', '', 'worker ']) assert.equal(configuredToolRole({ HIVEMIND_ROLE: role }), null);
  assert.equal(configuredToolRole({ HIVEMIND_ROLE: 'brain', HIVEMIND_TOKEN: 'credential' }), null);
});

test('real SDK tools/list is static per role; unknown credentials keep server authorization', { timeout: 30_000 }, async t => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hive-role-tools-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  const service = startServer({ hive, port: 0 });
  t.after(async () => { await service.shutdown(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${await service.ready}`;

  async function open(role?: string, token = '') {
    const client = new Client({ name: 'role-tools-fixture', version: '0' });
    const transport = new StdioClientTransport({ command: process.execPath,
      args: ['--import', path.join(root, 'node_modules/tsx/dist/loader.mjs'), path.join(root, 'src/cli.ts'), 'mcp'],
      cwd: dir,
      env: childEnv({ PATH: process.env.PATH ?? '', HIVEMIND_HOME: path.join(dir, 'client'),
        HIVEMIND_URL: url, HIVEMIND_TOKEN: token, ...(role === undefined ? {} : { HIVEMIND_ROLE: role }) }),
      stderr: 'pipe' });
    await client.connect(transport, { timeout: 5000, signal: t.signal });
    t.after(async () => { await client.close(); await transport.close(); });
    return client;
  }

  const fallback = await open();
  const full = await names(fallback);
  assert.ok(BRAIN_ONLY.every(name => full.includes(name)));
  assert.ok(['join', 'task_event', 'get_task', 'get_handoffs'].every(name => full.includes(name)));

  // No tool is a worker's alone: a brain sees the whole list.
  const brain = await open('brain');
  const brainVisible = await names(brain);
  assert.deepEqual(brainVisible, full);

  const worker = await open('worker');
  const workerVisible = await names(worker);
  assert.deepEqual(without(full, workerVisible), BRAIN_ONLY);
  assert.deepEqual(without(workerVisible, full), []);
  assert.ok(['join', 'task_event', 'get_task', 'get_handoffs', 'ask_human'].every(name => workerVisible.includes(name)));
  const hiddenBrainTool = await worker.callTool({ name: 'worker_templates', arguments: {} });
  assert.equal(hiddenBrainTool.isError, true);
  assert.match(JSON.stringify(hiddenBrainTool.content), /disabled/);

  // What tools/list costs each role: every agent carries it in its context. Its schemas are sent lean, within a budget.
  for (const [role, client] of [['no role', fallback], ['brain', brain], ['worker', worker]] as const) {
    const { tools } = await client.listTools();
    const sum = (part: 'description' | 'inputSchema' | 'annotations') => tools.reduce((total, tool) => total + bytes(tool[part]), 0);
    // The budget counts each definition without its annotations: those are for the client, and are reported apart.
    const size = bytes(tools.map(({ annotations: _annotations, ...definition }) => definition));
    t.diagnostic(`tools/list size, ${role}: ${size} bytes in ${tools.length} tools (descriptions ${sum('description')}, schemas ${sum('inputSchema')}), plus ${bytes(tools) - size} bytes of annotations`);
    assert.ok(size <= BUDGET[role],
      `tools/list for ${role} is ${size} bytes, over its budget of ${BUDGET[role]}: shorten a definition, or raise the budget on purpose`);
    for (const tool of tools) {
      assert.deepEqual(leanSchema(tool.inputSchema), tool.inputSchema, `${tool.name} is sent without $schema or a pattern next to a format`);
      assert.deepEqual(tool.annotations, TOOL_ANNOTATIONS[tool.name as ToolName], `${tool.name} is sent with its declared annotations`);
      assert.equal(tool.title, undefined, `${tool.name} is known by its name alone`);
    }
    // A UUID keeps its format, which says what its regex said.
    assert.deepEqual(tools.find(tool => tool.name === 'ack_delivery')!.inputSchema,
      { type: 'object', properties: { deliveryId: { type: 'string', format: 'uuid' } }, required: ['deliveryId'] });
  }

  const prior = hive.identity.listAgents().length;
  const mismatch = await worker.callTool({ name: 'join', arguments: { role: 'brain' } });
  assert.equal(mismatch.isError, true);
  assert.match(JSON.stringify(mismatch.content), /configured for worker/);
  assert.equal(hive.identity.listAgents().length, prior, 'a mismatched join was rejected before HTTP');
  const joined = await worker.callTool({ name: 'join', arguments: { role: 'worker', seniority: 'mid' } });
  assert.notEqual(joined.isError, true, JSON.stringify(joined));
  assert.deepEqual(await names(worker), workerVisible, 'joining never mutates the tool list');

  const invalid = await open('human');
  assert.deepEqual(await names(invalid), full);
  const preloaded = await open('brain', hive.identity.join({ role: 'worker', seniority: 'mid' }).token);
  assert.deepEqual(await names(preloaded), full, 'the role hint cannot be trusted with a preloaded token');
  const preloadedJoin = await preloaded.callTool({ name: 'join', arguments: { role: 'worker' } });
  assert.notEqual(preloadedJoin.isError, true, 'the authenticated worker may join despite an unverified brain hint');
  const forbidden = await preloaded.callTool({ name: 'worker_templates', arguments: {} });
  assert.equal(forbidden.isError, true);
  assert.match(JSON.stringify(forbidden.content), /403|Only a project brain/);
});
