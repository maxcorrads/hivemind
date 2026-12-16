import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { Hive } from '../server/hive.ts';
import { startServer } from '../server/serve.ts';
import { countRows } from '../server/test-fixtures.ts';
import { childEnv } from '../test-support/child-process.ts';

// Real stdio MCP against a real server: merged tools, #name references and the file denylist of send (#218, #471).
test('real MCP: merged timeline, #name on invite/send, legacy executionId and the file denylist', { timeout: 20_000 }, async t => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mcp-merged-'))), data = path.join(dir, 'data');
  mkdirSync(data);
  const hive = new Hive(path.join(data, 'hive.db'));
  const server = startServer({ hive, port: 0 });
  const home = path.join(dir, 'home'), work = path.join(dir, 'work');
  mkdirSync(path.join(home, '.ssh'), { recursive: true }); mkdirSync(work);
  const client = new Client({ name: 'merged-fixture', version: '1' });
  let transport: StdioClientTransport | undefined;
  try {
    const port = await server.ready;
    const brain = hive.identity.join({ role: 'brain' }), worker = hive.identity.join({ role: 'worker', seniority: 'mid' });
    const room = hive.channels.createChannel(brain.agent, { name: 'merged-room', type: 'private' });
    transport = new StdioClientTransport({ command: process.execPath,
      args: ['--import', path.join(root, 'node_modules/tsx/dist/loader.mjs'), path.join(root, 'src/cli.ts'), 'mcp'], cwd: work,
      env: childEnv({ PATH: process.env.PATH ?? '', HOME: home, HIVEMIND_HOME: path.join(dir, 'client'),
        HIVEMIND_URL: `http://127.0.0.1:${port}`, HIVEMIND_TOKEN: brain.token }), stderr: 'pipe' });
    await client.connect(transport, { signal: t.signal, timeout: 5000 });
    const raw = async (name: string, args: Record<string, unknown>) =>
      CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, CallToolResultSchema, { signal: t.signal, timeout: 5000 }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await raw(name, args); assert.notEqual(result.isError, true, JSON.stringify(result));
      const item = result.content[0]; assert.ok(item?.type === 'text'); return JSON.parse(item.text);
    };
    const refused = async (args: Record<string, unknown>, pattern: RegExp) => {
      const result = await raw('send', { channel: '#merged-room', ...args });
      assert.equal(result.isError, true, JSON.stringify(result)); assert.match(JSON.stringify(result.content), pattern);
    };

    await call('invite', { channel: '#merged-room', members: [worker.agent.name] });
    assert.ok(hive.channels.getChannel(room.id).memberIds.includes(worker.agent.id));

    const report = path.join(work, 'report.txt'); writeFileSync(report, 'findings');
    const posted = await call('send', { channel: '#merged-room', file: report, body: 'report' });
    assert.equal(hive.messageQueries.getMessageById(posted.id).channelId, room.id);
    assert.equal(hive.messageQueries.getMessageById(posted.id).attachments?.[0]?.name, 'report.txt');
    // A file alone is a message too.
    const fileOnly = await call('send', { channel: '#merged-room', file: report });
    assert.equal(hive.messageQueries.getMessageById(fileOnly.id).attachments?.[0]?.mime, 'text/plain');
    // mime overrides the type guessed from the name, as attach's did.
    const typed = await call('send', { channel: '#merged-room', file: report, mime: 'application/vnd.hivemind-test' });
    assert.equal(hive.messageQueries.getMessageById(typed.id).attachments?.[0]?.mime, 'application/vnd.hivemind-test');
    const messagesBefore = countRows(hive, 'messages', { channel_id: room.id });

    writeFileSync(path.join(home, '.ssh', 'config'), 'Host *');
    writeFileSync(path.join(work, '.env'), 'TOKEN=secret');
    symlinkSync(path.join(home, '.ssh', 'config'), path.join(work, 'notes.txt'));
    symlinkSync(path.join(home, '.ssh'), path.join(work, 'keys'));
    await refused({ file: path.join(home, '.ssh', 'config') }, /upload refused .*inside ~\/\.ssh/);
    await refused({ file: '.env' }, /upload refused .*looks like a secret/);
    await refused({ file: 'notes.txt' }, /upload refused .*inside ~\/\.ssh/);
    await refused({ file: path.join('keys', 'config') }, /upload refused .*inside ~\/\.ssh/);
    mkdirSync(path.join(dir, 'client'), { recursive: true }); writeFileSync(path.join(dir, 'client', 'journal.db'), 'state');
    await refused({ file: path.join(dir, 'client', 'journal.db') }, /upload refused .*Hivemind data directory/);
    // The server's own data folder, which this MCP's config does not name (a Codex or Cursor config made by hand): the
    // server reports it, with the backups beside it.
    await refused({ file: path.join(data, 'hive.db') }, /upload refused .*Hivemind data directory/);
    mkdirSync(`${data}-backups`); writeFileSync(path.join(`${data}-backups`, 'backup.json'), '{}');
    await refused({ file: path.join(`${data}-backups`, 'backup.json') }, /upload refused .*backup directory/);
    await refused({ file: 'missing.txt' }, /File not found/);
    assert.equal(countRows(hive, 'messages', { channel_id: room.id }), messagesBefore, 'nothing was posted');

    // Older clients may still pass executionId: the tool schema no longer has it and the call still succeeds.
    const legacy = await call('send', { channel: '#merged-room', body: 'legacy', executionId: 'execution-old' });
    assert.equal(hive.messageQueries.getMessageById(legacy.id).channelId, room.id);

    const task = hive.tasks.assign(brain.agent, { requestId: 'merged-task', worker: worker.agent.name, channel: room.id,
      contract: { objective: 'Timeline', scope: [], nonGoals: [], acceptanceCriteria: ['Done'], evidenceSeqs: [], dependencies: [] } }).task;
    const timeline = await call('get_task_timeline', { taskId: task.id });
    assert.ok(Array.isArray(timeline.timeline.events));
    const exported = await call('get_task_timeline', { taskId: task.id, export: true });
    assert.equal(exported.fixture.mode, 'fake-only');
  } finally {
    try { await client.close(); await transport?.close(); }
    finally { await server.shutdown(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});
