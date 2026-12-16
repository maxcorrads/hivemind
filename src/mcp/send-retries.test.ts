import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { getRequestListener } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Hive } from "../server/hive.ts";
import { createApp } from "../server/app.ts";
import { countRows, listRows } from "../server/test-fixtures.ts";
import { BODY_MAX } from "../shared/types.ts";
import { childEnv } from "../test-support/child-process.ts";

// Actual CLI process restart, upload, HTTP after-commit loss and stdio tool calls.
test("CLI and MCP preserve send keys and uploaded IDs across lost replies and process restarts", { timeout: 40_000 }, async t => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."), dir = mkdtempSync(path.join(os.tmpdir(), "hive-send-transports-"));
  // The hive in a data folder of its own: an upload refuses the server's data folder, and the fixture file is beside it.
  const hive = new Hive(path.join(dir, "data", "hive.db"));
  const brain = hive.identity.join({ role: "brain" }), worker = hive.identity.join({ role: "worker", seniority: "mid" });
  const dm = hive.channels.openDm(brain.agent, worker.agent.name);
  const listener = getRequestListener(createApp(hive).fetch);
  let drop = true, uploads = 0;
  const server = createServer((req, res) => {
    if (req.url === "/api/agent/files" && req.method === "POST") uploads++;
    if (drop && req.url?.endsWith("/messages") && req.method === "POST") {
      drop = false; res.write = (() => true) as typeof res.write;
      res.end = (() => { res.destroy(); return res; }) as typeof res.end;
    }
    listener(req, res);
  });
  let client: Client | undefined, transport: StdioClientTransport | undefined;
  t.after(async () => {
    try { await client?.close(); await transport?.close(); }
    finally {
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      hive.db.close(); rmSync(dir, { recursive: true, force: true });
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const file = path.join(dir, "fixture.txt"); writeFileSync(file, "durable upload fixture");
  const env = childEnv({ ...process.env, HIVEMIND_HOME: path.join(dir, "client"), HIVEMIND_URL: url, HIVEMIND_TOKEN: brain.token });
  const cli = (body = "CLI lost response") => promisify(execFile)(process.execPath,
    ["--import", "tsx", "src/cli.ts", "send", "--channel", dm.id, "--file", file, "--request-id", "cli-operation", "--body", body],
    { cwd: root, env, signal: t.signal });
  const messages: string[] = []; hive.bus.on("message", message => messages.push(message.id));
  await assert.rejects(cli(), error => error instanceof Error && "code" in error && error.code !== 0 && "stderr" in error && /cli-operation/.test(String(error.stderr)));
  assert.equal(messages.length, 1); assert.equal(uploads, 1);
  const replay = await cli(); assert.ok(replay.stdout.includes(messages[0]!));
  assert.equal(messages.length, 1); assert.equal(uploads, 1);
  await assert.rejects(cli("different"), /another local payload/);
  writeFileSync(file, "different file under same key");
  await assert.rejects(cli(), /another local payload/);
  assert.equal(uploads, 1);

  // One MCP process; a second start is a restart, with the same HIVEMIND_HOME and so the same send journal. It is given the
  // same session key (HIVEMIND_TOKEN, as a launch preloads it): the journal is the session's, and a rejoin is another.
  const startMcp = async (token = brain.token) => {
    transport = new StdioClientTransport({ command: process.execPath,
      args: ["--import", path.join(root, "node_modules/tsx/dist/loader.mjs"), path.join(root, "src/cli.ts"), "mcp"], cwd: dir,
      env: childEnv({ PATH: process.env.PATH ?? "", HIVEMIND_HOME: env.HIVEMIND_HOME, HIVEMIND_URL: url, HIVEMIND_TOKEN: token }), stderr: "pipe" });
    client = new Client({ name: "send-retry-fixture", version: "1" }); await client.connect(transport);
  };
  await startMcp();
  const raw = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await client!.callTool({ name, arguments: args }, CallToolResultSchema, { timeout: 5000, signal: t.signal }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await raw(name, args);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const text = result.content[0]!; assert.equal(text.type, "text");
    return JSON.parse((text as { text: string }).text);
  };
  const input = { channel: dm.id, body: "MCP retry", requestId: "mcp-operation" };
  const a = await call("send", input), b = await call("send", input);
  assert.equal(a.id, b.id); assert.equal(a.seq, b.seq); assert.equal(a.requestId, input.requestId);
  assert.equal(messages.length, 2);
  await call("react", { seq: a.seq, emoji: "👍" });
  await call("react", { seq: a.seq, emoji: "👍" });
  assert.equal(countRows(hive, "reactions", { message_id: a.id }), 1);
  // react's present went in #474: a client that still asks to remove a reaction is refused, never given an added one.
  for (const emoji of ["👍", "👀"]) {
    const removal: ReturnType<typeof CallToolResultSchema.parse> | Error = await client!.callTool(
      { name: "react", arguments: { seq: a.seq, emoji, present: false } }, CallToolResultSchema, { timeout: 5000, signal: t.signal })
      .then(result => CallToolResultSchema.parse(result), (error: unknown) => error instanceof Error ? error : new Error(String(error)));
    if (removal instanceof Error) assert.match(removal.message, /present/);
    else { assert.equal(removal.isError, true, JSON.stringify(removal)); assert.match(JSON.stringify(removal.content), /present/); }
  }
  assert.deepEqual(listRows(hive, "reactions", { where: { message_id: a.id }, columns: "emoji" }), [{ emoji: "👍" }]);
  const attached = { channel: dm.id, file, body: "MCP file", requestId: "mcp-attachment" };
  const af = await call("send", attached), bf = await call("send", attached);
  assert.equal(af.id, bf.id); assert.equal(uploads, 2); assert.equal(messages.length, 3);

  // A fifth file is refused before anything is uploaded, on the first call and on every retry of its key (#471).
  const fifth = { ...attached, requestId: "mcp-fifth-file", attachmentIds: [randomUUID(), randomUUID(), randomUUID(), randomUUID()] };
  for (let attempt = 0; attempt < 2; attempt++) {
    const refused = await raw("send", fifth);
    assert.equal(refused.isError, true); assert.match(JSON.stringify(refused.content), /at most 4 attachments/);
  }
  assert.equal(uploads, 2); assert.equal(messages.length, 3);

  // The reply to a file send is lost and the MCP process restarts in the same session: the same requestId finds the
  // uploaded file and the posted message, so there is one upload and one message, and the result names that file.
  const lost = { channel: dm.id, file, body: "MCP lost reply", requestId: "mcp-lost-file" };
  drop = true;
  const unknown = await raw("send", lost);
  assert.equal(unknown.isError, true); assert.match(JSON.stringify(unknown.content), /mcp-lost-file/);
  assert.equal(uploads, 3); assert.equal(messages.length, 4);
  await client!.close(); await transport!.close();
  await startMcp();
  const replayed = await call("send", lost);
  assert.equal(replayed.id, messages[3]); assert.equal(replayed.requestId, lost.requestId);
  const posted = hive.messageQueries.getMessageById(replayed.id).attachments;
  assert.equal(posted?.length, 1);
  assert.deepEqual(replayed.attachments?.map((item: { id: string }) => item.id), posted?.map(item => item.id));
  assert.equal(uploads, 3); assert.equal(messages.length, 4);

  // A rejoin (resume) is another session, with another journal: the file is uploaded again under a new id, and the key
  // refuses that payload. Its retry is not posted twice; the standing orders send a resumed agent to history instead.
  await client!.close(); await transport!.close();
  const resumed = hive.identity.join({ role: "brain", resumeName: brain.agent.name });
  assert.notEqual(resumed.token, brain.token);
  await startMcp(resumed.token);
  const refusedAfterResume = await raw("send", lost);
  assert.equal(refusedAfterResume.isError, true, JSON.stringify(refusedAfterResume));
  assert.match(JSON.stringify(refusedAfterResume.content), /requestId already used with another payload/);
  assert.equal(uploads, 4); assert.equal(messages.length, 4);

  // A BODY_MAX body (UTF-8 worst case) passes the MCP send schema end-to-end; one more unit does not.
  const long = "界".repeat(BODY_MAX);
  const accepted = await call("send", { channel: dm.id, body: long, requestId: "mcp-long" });
  assert.equal(hive.messageQueries.getMessageById(accepted.id).body, long);
  const over = await client!.callTool({ name: "send", arguments: { channel: dm.id, body: "x".repeat(BODY_MAX + 1) } },
    CallToolResultSchema, { timeout: 5000, signal: t.signal }).then(result => CallToolResultSchema.parse(result), (error: unknown) => error instanceof Error ? error : new Error(String(error)));
  if (over instanceof Error) assert.match(over.message, /body/);
  else assert.equal(over.isError, true, JSON.stringify(over));
  assert.equal(messages.length, 5);
});
