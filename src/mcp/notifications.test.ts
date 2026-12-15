import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Hive } from '../server/hive.ts';
import { startServer } from '../server/serve.ts';
import { markInboxRead } from '../server/test-fixtures.ts';
import type { WaitResult } from '../shared/types.ts';
import { childEnv } from '../test-support/child-process.ts';

test('real MCP and CLI deliver only addressed mail of a public channel, with explicit ACK', { timeout: 25_000 }, async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hive-notification-clients-'));
  const hive = new Hive(path.join(dir, 'hive.db'));
  const server = startServer({ port: 0, hive }); const port = await server.ready;
  const brain = hive.identity.join({ role: 'brain' }), worker = hive.identity.join({ role: 'worker', seniority: 'mid' });
  const general = hive.channels.getChannel('general', brain.agent.projectId);
  markInboxRead(hive);
  const clients: Client[] = [];
  const env = (token: string) => childEnv({ PATH: process.env.PATH ?? '', HIVEMIND_TOKEN: token,
    HIVEMIND_HOME: path.join(dir, 'identities'), HIVEMIND_URL: `http://127.0.0.1:${port}` });
  const args = ['--import', path.join(root, 'node_modules/tsx/dist/loader.mjs'), path.join(root, 'src/cli.ts')];
  const connect = async (token: string) => {
    const client = new Client({ name: 'notification-fixture', version: '1' }); clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [...args, 'mcp'], cwd: dir, env: env(token), stderr: 'pipe' }));
    return client;
  };
  const call = async <T = any>(client: Client, name: string, input: Record<string, unknown> = {}): Promise<T> => {
    const result = await client.callTool({ name, arguments: input }); assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse((result.content as { type: string; text: string }[]).find(c => c.type === 'text')!.text);
  };
  const cli = async (token: string, input: string[]) => (await promisify(execFile)(process.execPath, [...args, ...input],
    { cwd: dir, env: env(token), timeout: 10_000 })).stdout;
  try {
    const reader = await connect(brain.token), writer = await connect(worker.token);
    // A public channel is quiet by default: only mail addressed to the reader wakes it.
    await call(writer, 'send', { channel: '#general', body: 'Thanks', eventType: 'acknowledgement', recipients: [brain.agent.name] });
    await call(writer, 'send', { channel: general.id, body: 'Non-actionable update', eventType: 'progress' });
    await call(writer, 'send', { channel: general.id, body: 'Input needed by someone', eventType: 'blocker' });
    const mention = await call(writer, 'send', { channel: general.id, body: `@${brain.agent.name} input needed`, eventType: 'blocker' });
    const first = await call<WaitResult>(reader, 'wait');
    assert.deepEqual(first.delivery!.messageSeqs, [mention.seq]);
    assert.equal(hive.inbox.status(brain.agent.id).awaitingReceipt, 1);
    await call(reader, 'ack_delivery', { deliveryId: first.delivery!.id });
    const sent = await cli(worker.token, ['send', '--channel', general.id, '--recipients', brain.agent.name,
      '--event-type', 'decision', '--body', 'Explicit target in a quiet channel']);
    const seq = Number(/seq (\d+)/.exec(sent)![1]);
    const direct = await call<WaitResult>(reader, 'wait');
    assert.deepEqual(direct.delivery!.messageSeqs, [seq]);
    assert.deepEqual(direct.mail![0].recipientIds, [brain.agent.id]);
    await call(reader, 'ack_delivery', { deliveryId: direct.delivery!.id });
    // The subscriptions tool and command went with the feature.
    const gone = await reader.callTool({ name: 'subscriptions', arguments: { mode: 'list' } });
    assert.equal(gone.isError, true);
    await assert.rejects(cli(brain.token, ['subscriptions', 'list']));
  } finally {
    for (const client of clients) await client.close();
    server.shutdown(); server.server.closeAllConnections(); hive.db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
