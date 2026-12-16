import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Hive } from "../server/hive.ts";
import { startServer } from "../server/serve.ts";
import { countTables } from "../server/test-fixtures.ts";
import { childEnv } from "../test-support/child-process.ts";
import { BODY_MAX } from "../shared/types.ts";
import { PARAM_DESCRIPTIONS } from "./tool-text.ts";

function textResult(result: CallToolResult): Record<string, unknown> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const content = result.content[0];
  assert.ok(content && content.type === "text");
  return JSON.parse(content.text) as Record<string, unknown>;
}

test("production MCP schemas and calls retain their observable contracts", { timeout: 45_000 }, async (t) => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-schema-"));
  let hive: Hive | undefined;
  let server: ReturnType<typeof startServer> | undefined;
  let client: Client | undefined;
  t.after(async () => {
    try {
      await client?.close();
    } finally {
      try {
        await server?.shutdown();
      } finally {
        hive?.db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  const database = new Hive(path.join(dir, "hive.db"));
  hive = database;
  server = startServer({ hive: database, port: 0 });
  const port = await server.ready;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", path.join(root, "src/cli.ts"), "mcp"],
    cwd: root,
    env: childEnv({ HIVEMIND_HOME: path.join(dir, "client"), HIVEMIND_URL: `http://127.0.0.1:${port}`, HIVEMIND_TOKEN: "" }),
    stderr: "pipe",
  });
  let diagnostic = "";
  transport.stderr?.on("data", (chunk: Buffer) => { diagnostic = (diagnostic + String(chunk)).slice(-4000); });
  const connected = new Client({ name: "hivemind-schema-test", version: "0" });
  client = connected;
  try {
    await connected.connect(transport, { timeout: 10_000, signal: t.signal });
  } catch (error) {
    throw new Error(`MCP startup failed: ${diagnostic}`, { cause: error });
  }
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> =>
    CallToolResultSchema.parse(await connected.callTool(
      { name, arguments: args }, CallToolResultSchema, { timeout: 5000, signal: t.signal },
    ));

  await t.test("all advertised production inputs retain types, required fields and enums", async () => {
    const { tools } = await connected.listTools({}, { timeout: 5000, signal: t.signal });
    const expected: Record<string, [string[], Record<string, string>]> = {
      join: [["role"], { role: "string", seniority: "string", focus: "string", resume: "string", project: "string", claim: "string" }],
      whoami: [[], { orders: "boolean" }], agents: [[], {}], wait: [[], {}],
      channels: [[], { unread: "boolean" }],
      search: [["q"], { q: "string", channel: "string", limit: "integer", before: "integer" }],
      history: [["channel"], { channel: "string", threadId: "string", limit: "integer", since: "integer", before: "integer", meta: "boolean" }],
      send: [[], { requestId: "string", body: "string", file: "string", mime: "string", channel: "string", to: "string", threadId: "string", attachmentIds: "array", recipients: "array", eventType: "string", traceId: "string", causeMessageId: "string" }],
      create_channel: [["name"], { name: "string", type: "string", topic: "string", members: "array" }],
      invite: [["channel", "members"], { channel: "string", members: "array" }],
      clear_context: [["agent"], { agent: "string" }],
      fetch_file: [[], { id: "string", seq: "integer", index: "integer" }],
      react: [["seq", "emoji"], { seq: "integer", emoji: "string", present: "boolean" }],
      ack_delivery: [["deliveryId"], { deliveryId: "string" }],
      expand_digest: [["channel", "messageIds"], { channel: "string", messageIds: "array", afterSeq: "integer" }],
      ask_human: [[], { questions: "array-object", authorization: "object", channel: "string", threadId: "string", requestId: "string" }],
      assign_task: [["requestId", "worker", "contract"], { requestId: "string", worker: "string", channel: "string", contract: "object" }],
      job_event: [["requestId", "type", "title"], { requestId: "string", type: "string", title: "string", originMessageId: "string" }],
      worker_templates: [[], {}],
      request_worker: [["requestId", "template", "contract"], { requestId: "string", template: "string", contract: "object", slug: "string", job: "union", taskId: "string", expectedRevision: "integer" }],
      relaunch_worker: [["requestId", "worker", "permissionProfile"], { requestId: "string", worker: "string", permissionProfile: "string" }],
      release_worker: [["worker", "reason"], { worker: "string", reason: "string" }],
      get_task: [["taskId"], { taskId: "string" }],
      get_task_timeline: [["taskId"], { taskId: "string", export: "boolean" }],
      get_handoffs: [[], { taskId: "string", beforeTask: "string" }],
      task_event: [["taskId", "requestId", "expectedRevision", "action"], { taskId: "string", requestId: "string", expectedRevision: "integer", action: "union" }],
    };
    assert.deepEqual(tools.map((tool) => tool.name).sort(), Object.keys(expected).sort());
    for (const tool of tools) {
      const [required, fields] = expected[tool.name]!;
      assert.equal(tool.inputSchema.type, "object");
      assert.deepEqual([...(tool.inputSchema.required ?? [])].sort(), [...required].sort(), tool.name);
      const properties = tool.inputSchema.properties ?? {};
      assert.deepEqual(Object.keys(properties).sort(), Object.keys(fields).sort(), tool.name);
      for (const [name, type] of Object.entries(fields)) {
        const property = properties[name] as Record<string, unknown>;
        if (type === "union") {
          assert.ok(Array.isArray(property.anyOf) || Array.isArray(property.oneOf), `${tool.name}.${name} lost its variants`);
        } else if (type.startsWith("array-")) {
          assert.equal(property.type, "array", `${tool.name}.${name}`);
          assert.equal((property.items as Record<string, unknown>).type, type.slice("array-".length), `${tool.name}.${name} items`);
        } else {
          assert.equal(property.type, type, `${tool.name}.${name}`);
        }
        assert.ok(!Object.hasOwn(property, "default"), `${tool.name}.${name} acquired a schema default`);
        if (type === "array") assert.equal((property.items as Record<string, unknown>).type, "string");
      }
    }
    const enums: Array<[string, string, string[]]> = [
      ["join", "role", ["brain", "worker"]],
      ["join", "seniority", ["junior", "mid", "senior"]],
      ["create_channel", "type", ["public", "private"]],
      ["send", "eventType", ["progress", "blocker", "question", "action_required", "assignment", "decision", "acknowledgement"]],
    ];
    // send's file carries its refusals in the schema a client receives, and send stays a plain object (#471).
    const send = tools.find(entry => entry.name === "send")!.inputSchema;
    assert.equal((send.properties!.file as { description?: string }).description, PARAM_DESCRIPTIONS.file);
    assert.match(PARAM_DESCRIPTIONS.file, /\.env\* files and private keys are refused/);
    assert.ok(!Object.hasOwn(send, "additionalProperties"), "a loose object's permissive additionalProperties is not sent");
    const authorization = (tools.find(entry => entry.name === "ask_human")!.inputSchema.properties!.authorization as
      { properties: Record<string, Record<string, unknown>>; required: string[] });
    assert.deepEqual(authorization.properties.action!.enum,
      ["merge_pull_request", "push_branch", "open_pull_request", "deploy_non_production", "other"], "ask_human.authorization.action");
    assert.deepEqual([...authorization.required].sort(), ["action", "request"]);
    for (const [tool, field, values] of enums) {
      const schema = tools.find((entry) => entry.name === tool)!.inputSchema.properties![field] as Record<string, unknown>;
      assert.deepEqual(schema.enum, values, `${tool}.${field}`);
    }
  });

  await t.test("omitted optionals, false booleans, empty arrays and handler defaults survive real calls", async () => {
    const joined = textResult(await call("join", { role: "brain" }));
    assert.equal(joined.created, true);
    const actor = database.identity.getAgentByName(String(joined.name))!;
    assert.equal(actor.role, "brain");
    assert.equal(actor.seniority, null);
    assert.equal(actor.focus, null);
    // whoami absorbed standing_orders (#218): orders=true adds the full orders, otherwise only a reference.
    const me = textResult(await call("whoami", {}));
    assert.equal((me.you as { name: string }).name, joined.name);
    assert.ok(!Object.hasOwn(me, "standingOrders"));
    const withOrders = textResult(await call("whoami", { orders: true }));
    assert.equal((withOrders.you as { name: string }).name, joined.name);
    assert.match(String(withOrders.standingOrders), /wait/);
    assert.equal(connected.getServerVersion()?.version, JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version);
    const withoutUnread = textResult(await call("channels", { unread: false }));
    assert.ok(!Object.hasOwn(withoutUnread, "unread"));
    const withUnread = textResult(await call("channels", { unread: true }));
    assert.equal(typeof withUnread.unread, "object");
    const created = textResult(await call("create_channel", { name: "schema-room", members: [] }));
    const channel = created.channel as { name: string; type: string; topic: string | null };
    assert.equal(channel.name, "schema-room");
    assert.equal(channel.type, "public");
    assert.equal(channel.topic, null);
    const sent = textResult(await call("send", { channel: "schema-room", body: "schema café 🧪", attachmentIds: [] }));
    assert.equal(sent.ok, true);
    const history = textResult(await call("history", { channel: "schema-room", meta: false, limit: 1 }));
    assert.ok(!Object.hasOwn(history, "threads"));
    assert.ok(!Object.hasOwn(history, "replyCounts"));
    const messages = history.messages as Array<{ body: string }>;
    assert.equal(messages[0]?.body, "schema café 🧪");
    // A thread with a reply: meta=true counts it and carries no thread record (thread status was removed, #472).
    const replied = textResult(await call("send", { channel: "schema-room", threadId: String(sent.id), body: "schema reply" }));
    assert.equal(replied.ok, true);
    const withMeta = textResult(await call("history", { channel: "schema-room", meta: true, limit: 1 }));
    assert.deepEqual(withMeta.replyCounts, { [String(sent.id)]: 1 });
    assert.ok(!Object.hasOwn(withMeta, "threads"));
    const requiredChoice = await call("send", { body: "no destination" });
    assert.equal(requiredChoice.isError, true);
    assert.match(JSON.stringify(requiredChoice.content), /Provide channel or to/);
    // body and file are each optional, but a message needs one of them.
    const empty = await call("send", { channel: "schema-room" });
    assert.equal(empty.isError, true);
    assert.match(JSON.stringify(empty.content), /Provide body or file/);
    // attach's path is refused by name, not dropped with the text posted alone.
    const oldPath = await call("send", { channel: "schema-room", body: "with the old name", path: "report.txt" });
    assert.equal(oldPath.isError, true);
    assert.match(JSON.stringify(oldPath.content), /send takes the local file to upload as file, not path/);
  });

  await t.test("existing-task request requires taskId and expectedRevision together", async () => {
    const result = await call("request_worker", {
      requestId: "00000000-0000-4000-8000-000000000001", template: "example",
      taskId: "00000000-0000-4000-8000-000000000002",
      contract: { objective: "Do the task", scope: [], nonGoals: [], acceptanceCriteria: ["Done"],
        dependencies: [], evidenceSeqs: [] },
    });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /taskId and expectedRevision must be supplied together/);
  });

  const askable = { question: "Which one?", header: "Choice", options: [
    { label: "First", description: "The first option" }, { label: "Second", description: "The second option" }] };
  const invalid: Array<[string, Record<string, unknown>]> = [
    ["join", {}], ["join", { role: "human" }], ["join", { role: 42 }],
    ["join", { role: "brain", seniority: null }], ["join", { role: "brain", focus: null }],
    ["join", { role: "brain", resume: 3 }], ["join", { role: "brain", project: false }],
    ["search", { q: "x", limit: 0 }], ["history", { channel: "general", since: -1 }],
    ["history", { channel: "general", limit: 1.5 }], ["history", { channel: "general", before: 9007199254740992 }],
    ["send", { to: "Nobody", body: "x".repeat(BODY_MAX + 1) }],
    ["send", { to: "Nobody", body: "x", attachmentIds: ["invalid"] }],
    ["channels", { unread: "true" }], ["channels", { unread: null }],
    ["search", {}], ["search", { q: "x", limit: "1" }], ["search", { q: "x", before: null }],
    ["history", { channel: null }], ["history", { channel: "general", meta: 0 }],
    ["history", { channel: "general", threadId: null }], ["history", { channel: "general", before: null }],
    ["send", { body: 17 }], ["send", { body: "x", attachmentIds: [7] }], ["send", { body: "x", channel: null }],
    ["create_channel", { name: "x", type: "brains" }], ["create_channel", { name: "x", topic: null }],
    ["create_channel", { name: "x", members: [42] }],
    ["invite", { channel: "general", members: "Atlas" }], ["clear_context", { agent: null }],
    ["send", { channel: "general", file: null }], ["send", { channel: "general", file: "not-read", body: 0 }],
    // An empty file, attach's old path, a mime without a file and a fifth file are refused before a DM or an upload.
    ["send", { channel: "general", file: "", body: "x" }], ["send", { to: "Nobody", body: "x", path: "report.txt" }],
    ["send", { channel: "general", body: "x", mime: "text/plain" }], ["send", { channel: "general", file: "x", mime: "" }],
    ["send", { to: "Nobody", file: "not-read", attachmentIds: ["00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003", "00000000-0000-4000-8000-000000000004"] }],
    ["fetch_file", { id: null }], ["fetch_file", { seq: "1" }], ["fetch_file", { index: null }],
    ["react", { seq: "1", emoji: "✅" }], ["react", { seq: 1, emoji: [] }],
    ["ack_delivery", {}], ["ack_delivery", { deliveryId: "not-a-delivery-uuid" }],
    ["expand_digest", { channel: "general", messageIds: [] }],
    ["expand_digest", { channel: "general", messageIds: ["invalid"] }],
    ["whoami", { orders: "yes" }],
    ["assign_task", { requestId: "r", worker: "Nobody", contract: {} }],
    ["task_event", { taskId: "00000000-0000-4000-8000-000000000001", requestId: "r", expectedRevision: 1,
      action: { type: "claim", leaseSeconds: 60, paths: [], overlapAcknowledgements: [] } }],
    ["request_worker", { requestId: "r", template: "builder", contract: {} }],
    ["request_worker", { requestId: "00000000-0000-4000-8000-000000000001", template: "", contract: {} }],
    ["relaunch_worker", { requestId: "00000000-0000-4000-8000-000000000001", worker: "Atlas", permissionProfile: "unmanaged" }],
    ["release_worker", { worker: "", reason: "done" }],
    ["get_task", { taskId: "invalid" }],
    ["get_task_timeline", { taskId: "invalid" }],
    ["get_task_timeline", { taskId: "00000000-0000-4000-8000-000000000001", export: "1" }],
    ["get_handoffs", { taskId: "invalid" }],
    ["task_event", { taskId: "00000000-0000-4000-8000-000000000001", requestId: "r", expectedRevision: 0, action: { type: "accept" } }],
    ["send", { channel: "general", body: "x", recipients: [] }],
    ["send", { channel: "general", body: "x", eventType: "admin" }],
    ["send", { channel: "general", body: "x", traceId: "invalid" }],
    ["send", { channel: "general", body: "x", causeMessageId: "invalid" }],
    ["ask_human", {}], ["ask_human", { questions: [] }], ["ask_human", { questions: "Which one?" }],
    ["ask_human", { questions: [askable], channel: "general", threadId: "invalid" }],
    ["ask_human", { questions: [{ ...askable, header: "Thirteen chars" }] }],
    ["ask_human", { questions: [{ ...askable, options: [askable.options[0]] }] }],
    ["ask_human", { questions: [{ ...askable, options: [askable.options[0], { label: "Other", description: "Something else" }] }] }],
    ["ask_human", { questions: [askable, askable] }],
    ["ask_human", { questions: [{ ...askable, multiSelect: "no" }] }],
    ["ask_human", { questions: [askable], to: "Human" }],
    // An authorization request replaces the questions; it names a known action and says what (docs/authorization-rules.md).
    ["ask_human", { questions: [askable], authorization: { action: "push_branch", request: "Push feature-x" } }],
    ["ask_human", { authorization: { action: "delete_repository", request: "Delete the repository" } }],
    ["ask_human", { authorization: { action: "push_branch" } }],
    ["ask_human", { authorization: { action: "push_branch", request: "Push feature-x", reason: "Ready" } }],
  ];
  const count = () => countTables(database, ["agents", "messages", "channels"]);
  const before = count();
  for (const [index, [name, args]] of invalid.entries()) {
    await t.test(`invalid production input ${index + 1}: ${name}`, async () => {
      const result = await call(name, args);
      assert.equal(result.isError, true, JSON.stringify(result));
      assert.equal(result.content.length, 1);
      const content = result.content[0]!;
      assert.equal(content.type, "text");
      if (content.type === "text") {
        assert.match(content.text, /Input validation error/);
        assert.ok(content.text.includes(`tool ${name}:`));
        assert.doesNotMatch(content.text, /\[object Object\]/);
      }
      assert.deepEqual(count(), before, "invalid schema input reached a mutating handler");
    });
  }
});
