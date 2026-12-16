import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as yieldForIO } from "node:timers/promises";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Hive } from "../server/hive.ts";
import { startServer } from "../server/serve.ts";
import { PNG } from "../server/fixtures/preview-images.ts";
import { childEnv } from "../test-support/child-process.ts";

function workspace(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-mcp-file-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function client(t: TestContext, cwd: string, url: string, token: string, env: Record<string, string> = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", fileURLToPath(import.meta.resolve("tsx")), fileURLToPath(new URL("./index.ts", import.meta.url))],
    cwd,
    env: childEnv({ PATH: process.env.PATH ?? "", HIVEMIND_URL: url, HIVEMIND_HOME: cwd, HIVEMIND_TOKEN: token, ...env }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => { /* drain diagnostics without credentials in test logs */ });
  const client = new Client({ name: "file-contract", version: "1" });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

test("real MCP fetch_file reads large image headers rather than a synthetic placeholder", { timeout: 10_000 }, async (t) => {
  const dir = workspace(t);
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => hive.db.close());
  const server = startServer({ port: 0, hive });
  const port = await server.ready;
  t.after(async () => { const closed = once(server.server, "close"); server.shutdown(); server.server.closeAllConnections(); await closed; });
  const joined = hive.identity.join({ role: "worker", seniority: "mid" });
  const oversized = Buffer.alloc(1_600_000);
  PNG.copy(oversized);
  oversized.writeUInt32BE(50_000, 16);
  oversized.writeUInt32BE(50_000, 20);
  PNG.subarray(-12).copy(oversized, oversized.length - 12);
  const att = await hive.files.createFileFromBytes(joined.agent, { name: "oversized.png", mime: "image/png", bytes: oversized });
  const mcp = await client(t, dir, `http://127.0.0.1:${port}`, joined.token);
  const result = await mcp.callTool({ name: "fetch_file", arguments: { id: att.id } });
  assert.equal(result.isError, undefined);
  const content = result.content as Array<{ type: string; text?: string }>;
  assert.equal(content.length, 1);
  assert.equal(content[0]!.type, "text");
  const file = JSON.parse(content[0]!.text!) as { path: string; bytes: number };
  assert.equal(file.bytes, oversized.length);
  assert.deepEqual(readFileSync(file.path), oversized);
  assert.ok(readdirSync(path.dirname(file.path)).every((name) => !name.startsWith(".download-")));
});

test("a fixed agent launched Read-only keeps its attachments out of its workspace, though the server knows no profile for it", { timeout: 20_000 }, async (t) => {
  // docs/worker-templates.md#launch-agent: Launch agent's launch hands the MCP process HIVEMIND_PERMISSION_PROFILE (Claude's
  // binding, Codex's -c override); the agent joins as any fixed agent does, through the MCP's own join.
  const dir = workspace(t);
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => hive.db.close());
  const server = startServer({ port: 0, hive });
  const port = await server.ready;
  t.after(async () => { const closed = once(server.server, "close"); server.shutdown(); server.server.closeAllConnections(); await closed; });
  for (const [profile, outside] of [["read-only", true], ["development", false], [undefined, false]] as const) {
    const cwd = realpathSync(mkdtempSync(path.join(dir, "workspace-")));
    const mcp = await client(t, cwd, `http://127.0.0.1:${port}`, "", profile ? { HIVEMIND_PERMISSION_PROFILE: profile } : {});
    const joined = await mcp.callTool({ name: "join", arguments: { role: "brain" } });
    assert.notEqual(joined.isError, true, JSON.stringify(joined));
    const { name } = JSON.parse((joined.content as Array<{ text: string }>)[0]!.text) as { name: string };
    const agent = hive.identity.getAgentByName(name)!;
    assert.equal(agent.templateId, undefined, "a fixed agent, whose profile the server does not know");
    const att = await hive.files.createFileFromBytes(agent, { name: "notes.txt", mime: "text/plain", bytes: Buffer.from("hello") });
    const fetched = await mcp.callTool({ name: "fetch_file", arguments: { id: att.id } });
    assert.equal(fetched.isError, undefined, JSON.stringify(fetched));
    const file = JSON.parse((fetched.content as Array<{ text: string }>)[0]!.text) as { path: string };
    assert.equal(readFileSync(file.path, "utf8"), "hello");
    assert.equal(file.path.startsWith(`${cwd}${path.sep}`), !outside, `${profile}: ${file.path}`);
    assert.deepEqual(readdirSync(cwd), outside ? [] : [".hivemind-inbox"], `${profile}: what is written into the workspace`);
    if (outside) rmSync(path.dirname(file.path), { recursive: true, force: true });
  }
});

test("real MCP cancellation aborts its HTTP download and cleans the partial file", { timeout: 10_000 }, async (t) => {
  const dir = workspace(t);
  let respond!: () => void;
  const requested = new Promise<void>((resolve) => { respond = resolve; });
  let disconnected!: () => void;
  const closedResponse = new Promise<void>((resolve) => { disconnected = resolve; });
  const http = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer fixture-token");
    // fetch_file first reads the worker's permission profile, which picks the folder (docs/worker-templates.md#permissions).
    if (req.url?.startsWith("/api/agent/me")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ you: { name: "Fixture", permissionProfile: "development" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain", "content-disposition": 'attachment; filename="slow.txt"', "content-length": "100000" });
    res.write("partial");
    res.on("close", disconnected);
    respond();
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(async () => { const done = once(http, "close"); http.close(); http.closeAllConnections(); await done; });
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  const mcp = await client(t, dir, `http://127.0.0.1:${address.port}`, "fixture-token");
  const controller = new AbortController();
  const call = mcp.callTool({ name: "fetch_file", arguments: { id: "fixture" } }, undefined, { signal: controller.signal });
  const rejected = assert.rejects(call);
  await requested;
  const inbox = path.join(dir, ".hivemind-inbox");
  // Directory-watch notifications can be coalesced or omitted on macOS. Poll
  // the actual lifecycle predicate instead; no elapsed sleep implies success.
  // The original test deadline and cancellation assertions remain unchanged.
  const waitFor = async (predicate: () => boolean) => {
    while (!predicate()) await yieldForIO(10, undefined, { signal: t.signal });
  };
  await waitFor(() => readdirSync(inbox).some((name) => name.startsWith(".download-")));
  const cleaned = waitFor(() => readdirSync(inbox).length === 0);
  controller.abort();
  await rejected;
  await closedResponse;
  await cleaned;
  assert.deepEqual(readdirSync(inbox), []);
});
