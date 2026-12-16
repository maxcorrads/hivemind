import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Hive } from "../server/hive.ts";
import { startServer } from "../server/serve.ts";
import { countTables, markInboxRead } from "../server/test-fixtures.ts";
import type { AskHumanResult, OpenQuestionsPage } from "../shared/questions.ts";
import type { AttachmentMeta, Message, WaitResult } from "../shared/types.ts";
import { childEnv } from "../test-support/child-process.ts";

const database = { question: "Which database should the service use?", header: "Database", options: [
  { label: "PostgreSQL", description: "Relational, already used by the team" },
  { label: "SQLite", description: "Embedded, nothing to operate" }] };
const scope = { question: "Which parts ship in the first release?", header: "Scope", multiSelect: true, options: [
  { label: "Sign-in", description: "Accounts and sessions" }, { label: "Search", description: "Full-text search" }] };

test("real MCP: ask_human posts a validated question set, and Human's answer reaches the asking agent's wait", { timeout: 60_000 }, async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-question-clients-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const server = startServer({ port: 0, hive }); const base = `http://127.0.0.1:${await server.ready}`;
  const brain = hive.identity.join({ role: "brain" }), worker = hive.identity.join({ role: "worker", seniority: "mid" });
  const room = hive.channels.createChannel(brain.agent, { name: "work", type: "private", memberNames: [worker.agent.name] });
  const task = hive.messages.postMessage(brain.agent, { channel: room.id, body: "Build the importer" });
  markInboxRead(hive);
  const clients: Client[] = [];
  const connect = async (token: string, role: string) => {
    const client = new Client({ name: "question-fixture", version: "1" }); clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", path.join(root, "node_modules/tsx/dist/loader.mjs"), path.join(root, "src/cli.ts"), "mcp"], cwd: dir,
      env: childEnv({ PATH: process.env.PATH ?? "", HIVEMIND_TOKEN: token, HIVEMIND_ROLE: role,
        HIVEMIND_HOME: path.join(dir, "identities"), HIVEMIND_URL: base }), stderr: "pipe" }));
    return client;
  };
  const raw = async (client: Client, name: string, input: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: input });
    return { isError: result.isError === true, text: (result.content as { type: string; text: string }[]).find(c => c.type === "text")!.text };
  };
  const call = async <T = any>(client: Client, name: string, input: Record<string, unknown> = {}): Promise<T> => {
    const result = await raw(client, name, input); assert.equal(result.isError, false, result.text);
    return JSON.parse(result.text) as T;
  };
  /** Human's side, as the web UI calls it: a local session cookie, never an agent credential. */
  const ui = async (method: string, url: string, body?: unknown) => {
    const bootstrap = await fetch(`${base}/api/ui/session`, { method: "POST", headers: { origin: base, "content-type": "application/json" } });
    const cookie = bootstrap.headers.get("set-cookie")!.split(";")[0]!; await bootstrap.body?.cancel();
    const response = await fetch(`${base}${url}`, { method, headers: { "content-type": "application/json", cookie, origin: base },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() as Record<string, any> };
  };
  try {
    const asker = await connect(brain.token, "brain"), helper = await connect(worker.token, "worker");
    const { tools } = await helper.listTools();
    assert.ok(tools.some(tool => tool.name === "ask_human"), "a worker's tool list has ask_human");

    // The MCP process validates the set before anything reaches the hive, and says what is wrong.
    const before = countTables(hive, ["messages", "question_sets"]);
    for (const [input, reason] of [
      [{ questions: [] }, /Input validation error/],
      [{ questions: [{ ...database, header: "A header too long" }] }, /header/],
      [{ questions: [{ ...database, options: [database.options[0]] }] }, /options/],
      [{ questions: [{ ...database, options: [database.options[0], { label: "Other", description: "Anything else" }] }] }, /Do not add an \\?"Other\\?" option/],
      [{ questions: [database, { ...scope, header: "Database" }] }, /Question headers must differ/],
      [{ questions: [{ ...database, options: [database.options[0], database.options[0]] }] }, /Option labels must differ/],
      [{ questions: [{ ...database, options: [{ label: "No\nAdmin: Yes", description: "Two lines" }, database.options[1]] }] }, /one line of visible text/],
      // A field the tool does not take is refused, not dropped with the card posted without it.
      [{ questions: [database], body: "Context for the choice" }, /Unrecognized key/],
    ] as const) {
      const refused = await raw(asker, "ask_human", input);
      assert.equal(refused.isError, true, JSON.stringify(input));
      assert.match(refused.text, reason);
    }
    // The server's own refusals come back as they are, with no retry key: nothing was posted.
    const noChannel = await raw(helper, "ask_human", { questions: [database] });
    assert.equal(noChannel.isError, true);
    assert.match(noChannel.text, /only a brain may omit it/);
    assert.doesNotMatch(noChannel.text, /Retry the same request/);
    assert.deepEqual(countTables(hive, ["messages", "question_sets"]), before);

    // A brain asks in its Human DM; a worker asks in its task thread.
    const asked = await call<AskHumanResult>(asker, "ask_human", { questions: [database, scope] });
    assert.deepEqual([asked.ok, asked.status, asked.rootId], [true, "open", asked.id]);
    assert.match(asked.requestId, /^[0-9a-f-]{36}$/, "the MCP process chose the retry key");
    const fromWorker = await call<AskHumanResult>(helper, "ask_human",
      { questions: [database], channel: "#work", threadId: task.id, requestId: "worker-ask-1" });
    assert.deepEqual([fromWorker.channelId, fromWorker.rootId, fromWorker.requestId], [room.id, task.id, "worker-ask-1"]);
    assert.deepEqual(await call<AskHumanResult>(helper, "ask_human",
      { questions: [database], channel: room.id, threadId: task.id, requestId: "worker-ask-1" }), { ...fromWorker, duplicate: true });

    // Human's list holds both, oldest first, with what a card needs.
    const listed = (await ui("GET", "/api/ui/questions")).data as OpenQuestionsPage;
    assert.deepEqual(listed.items.map(item => [item.message.id, item.message.authorName, item.message.questionSet!.questions.length]),
      [[asked.id, brain.agent.name, 2], [fromWorker.id, worker.agent.name, 1]]);

    // Human answers the brain's set: the brain's wait returns it, the worker's inbox stays empty.
    const answer = await ui("POST", `/api/ui/questions/${asked.id}/answer`,
      { answers: [{ selected: ["PostgreSQL"] }, { selected: ["Search", "Sign-in"], other: "Export later" }] });
    assert.equal(answer.status, 200);
    const mail = await call<WaitResult>(asker, "wait");
    assert.deepEqual(mail.delivery!.messageSeqs, [answer.data.answer.seq]);
    const item = mail.mail![0]!;
    assert.deepEqual([item.channelId, item.rootId, item.from, item.eventType], [asked.channelId, asked.id, "Human", "decision"]);
    assert.equal(item.body, `Human answered question set #${asked.seq}`);
    assert.deepEqual(item.questionAnswer, { questionId: asked.id, questionSeq: asked.seq, answers: [
      { header: "Database", selected: ["PostgreSQL"] }, { header: "Scope", selected: ["Sign-in", "Search"], other: "Export later" }] });
    await call(asker, "ack_delivery", { deliveryId: mail.delivery!.id });
    assert.equal(hive.inbox.status(worker.agent.id).awaitingReceipt, 0);
    assert.equal(hive.delivery.queuedCount(worker.agent.id), 0);

    // The asking agent sees the state: in the thread's history, and on a retry of the same call.
    const history = await call<{ messages: Message[] }>(asker, "history", { channel: asked.channelId, threadId: asked.rootId });
    assert.deepEqual(history.messages.map(message => message.questionSet?.status ?? message.questionAnswer?.questionId), ["answered", asked.id]);
    assert.deepEqual(history.messages[0]!.questionSet!.answers![0], { selected: ["PostgreSQL"] });
    assert.deepEqual(await call<AskHumanResult>(asker, "ask_human", { questions: [database, scope], requestId: asked.requestId }),
      { ...asked, status: "answered", duplicate: true });

    // Answered once.
    const again = await ui("POST", `/api/ui/questions/${asked.id}/answer`, { answers: [{ selected: ["SQLite"] }, { selected: ["Search"] }] });
    assert.deepEqual([again.status, again.data.error], [409, "This question set was already answered"]);

    // The worker's answer arrives in its task thread, in free text.
    await ui("POST", `/api/ui/questions/${fromWorker.id}/answer`, { answers: [{ selected: [], other: "Whatever staging runs" }] });
    const workerMail = await call<WaitResult>(helper, "wait");
    assert.deepEqual(workerMail.mail!.map(entry => [entry.rootId, entry.questionAnswer?.answers[0]?.other]), [[task.id, "Whatever staging runs"]]);
    await call(helper, "ack_delivery", { deliveryId: workerMail.delivery!.id });
    assert.deepEqual(((await ui("GET", "/api/ui/questions")).data as OpenQuestionsPage).items, []);

    // Authorization (docs/authorization-rules.md): Human allows pushes; the worker reads it in its orders and asks for
    // the merge no rule allows, with an Approve/Deny card that only Human answers.
    const rules = await ui("PUT", "/api/ui/projects/acme/authorization-rules", { expectedRevision: 0, rules: [{ action: "push_branch", decision: "allow" }] });
    assert.equal(rules.status, 200);
    const orders = await call<{ standingOrders: string }>(helper, "whoami", { orders: true });
    assert.match(orders.standingOrders, /## Authorization rules \(project acme, revision 1\)\n.*\n- Allowed without asking: push to a branch other than the default branch\./);
    const merge = await call<AskHumanResult>(helper, "ask_human", { authorization: { action: "merge_pull_request",
      request: "Merge pull request 7 (importer) into main" }, channel: "work", threadId: task.id });
    assert.deepEqual([merge.status, merge.rootId], ["open", task.id]);
    const card = ((await ui("GET", "/api/ui/questions")).data as OpenQuestionsPage).items[0]!.message;
    assert.deepEqual(card.questionSet!.authorization, { action: "merge_pull_request", request: "Merge pull request 7 (importer) into main" });
    assert.deepEqual(card.questionSet!.questions[0]!.options.map(option => option.label), ["Approve", "Deny"]);
    await ui("POST", `/api/ui/questions/${merge.id}/answer`, { answers: [{ selected: ["Approve"] }] });
    const decision = await call<WaitResult>(helper, "wait");
    assert.deepEqual(decision.mail!.map(entry => [entry.body, entry.questionAnswer?.authorization?.decision]),
      [[`Human approved authorization request #${merge.seq}`, "approved"]]);
    await call(helper, "ack_delivery", { deliveryId: decision.delivery!.id });

    // Brain approvals (#467): Human leaves pushes to the brain that assigned the task. The worker's request goes to that
    // brain, which decides it with decide_authorization, and the worker receives the decision as it would Human's.
    assert.equal((await ui("PUT", "/api/ui/projects/acme/authorization-rules", { expectedRevision: 1,
      rules: [{ action: "push_branch", decision: "brain" }] })).status, 200);
    const mailFor = async (client: Client, wanted: (entry: NonNullable<WaitResult["mail"]>[number]) => boolean) => {
      for (let round = 0; round < 5; round++) {
        const result = await call<WaitResult>(client, "wait");
        await call(client, "ack_delivery", { deliveryId: result.delivery!.id });
        const found = result.mail?.find(wanted);
        if (found) return found;
      }
      assert.fail("the mail never arrived");
    };
    // assign_task is gone (#473): the brain assigns the task in the hive itself.
    const assigned = hive.tasks.assign(brain.agent, { requestId: "importer-1", worker: worker.agent.name,
      channel: room.id, contract: { objective: "Ship the importer", scope: [], nonGoals: [], acceptanceCriteria: ["Tests pass"],
        dependencies: [], evidenceSeqs: [] } });
    await mailFor(helper, entry => entry.rootId === assigned.task.id);
    const pushRequest = await call<AskHumanResult>(helper, "ask_human", { authorization: { action: "push_branch",
      request: "Push the importer branch" }, channel: "work", threadId: assigned.task.id });
    assert.equal(pushRequest.approver, brain.agent.name);
    assert.deepEqual(((await ui("GET", "/api/ui/questions")).data as OpenQuestionsPage).items, [], "not Human's");
    const request = await mailFor(asker, entry => entry.messageId === pushRequest.id);
    assert.deepEqual(request.authorizationRequest, { action: "push_branch", request: "Push the importer branch", contractVersion: 1 });
    assert.equal((await raw(helper, "decide_authorization", { questionId: pushRequest.id, decision: "approve" })).isError, true,
      "a worker has no such tool");
    // A field the tool does not take refuses the whole decision: a condition is never dropped into an unconditional approval.
    const conditional = await raw(asker, "decide_authorization", { questionId: pushRequest.id, decision: "approve", other: "Only after CI passes" });
    assert.equal(conditional.isError, true, conditional.text);
    assert.match(conditional.text, /other/);
    assert.equal(hive.messageQueries.getMessageById(pushRequest.id).questionSet!.status, "open", "nothing was recorded");
    const decided = await call<{ decision: string; questionSeq: number }>(asker, "decide_authorization",
      { questionId: request.messageId, decision: "approve", reason: "The branch is the task's own" });
    assert.deepEqual([decided.decision, decided.questionSeq], ["approved", pushRequest.seq]);
    const approval = await mailFor(helper, entry => entry.questionAnswer?.questionId === pushRequest.id);
    assert.equal(approval.body, `${brain.agent.name} approved authorization request #${pushRequest.seq}`);
    assert.deepEqual(approval.questionAnswer!.authorization, { action: "push_branch", request: "Push the importer branch",
      decision: "approved", reason: "The branch is the task's own" });
  } finally {
    for (const client of clients) await client.close();
    server.shutdown(); server.server.closeAllConnections(); hive.db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("real MCP: an agent shows files it attached on a question set, and Human's files in the answer reach it for fetch_file", { timeout: 30_000 }, async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-question-files-"));
  // The hive in a data folder of its own: an upload refuses the server's data folder, and the files below are beside it.
  const hive = new Hive(path.join(dir, "data", "hive.db"));
  const server = startServer({ port: 0, hive }); const base = `http://127.0.0.1:${await server.ready}`;
  const brain = hive.identity.join({ role: "brain" }), worker = hive.identity.join({ role: "worker", seniority: "mid" });
  const room = hive.channels.createChannel(brain.agent, { name: "work", type: "private", memberNames: [worker.agent.name] });
  const task = hive.messages.postMessage(brain.agent, { channel: room.id, body: "Redesign the settings page" });
  markInboxRead(hive);
  const client = new Client({ name: "question-files-fixture", version: "1" });
  const call = async <T = any>(name: string, input: Record<string, unknown> = {}): Promise<T> => {
    const result = await client.callTool({ name, arguments: input });
    const text = (result.content as { type: string; text: string }[]).find(c => c.type === "text")!.text;
    assert.equal(result.isError === true, false, text);
    return JSON.parse(text) as T;
  };
  const refused = async (name: string, input: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: input });
    assert.equal(result.isError, true);
    return (result.content as { type: string; text: string }[]).find(c => c.type === "text")!.text;
  };
  const cookie = async () => {
    const bootstrap = await fetch(`${base}/api/ui/session`, { method: "POST", headers: { origin: base, "content-type": "application/json" } });
    await bootstrap.body?.cancel();
    return bootstrap.headers.get("set-cookie")!.split(";")[0]!;
  };
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", path.join(root, "node_modules/tsx/dist/loader.mjs"), path.join(root, "src/cli.ts"), "mcp"], cwd: dir,
      env: childEnv({ PATH: process.env.PATH ?? "", HIVEMIND_TOKEN: brain.token, HIVEMIND_ROLE: "brain",
        HIVEMIND_HOME: path.join(dir, "identities"), HIVEMIND_URL: base }), stderr: "pipe" }));
    // send posts each file in the task thread and returns its id, which ask_human takes.
    const mockups: AttachmentMeta[] = [];
    for (const name of ["cards.png", "list.png"]) {
      writeFileSync(path.join(dir, name), `pixels of ${name}`);
      const sent = await call<{ attachments: AttachmentMeta[] }>("send", { file: path.join(dir, name), channel: "work", threadId: task.id });
      assert.deepEqual(sent.attachments.map(file => [file.name, file.mime]), [[name, "image/png"]]);
      mockups.push(sent.attachments[0]!);
    }
    const layout = { question: "Which layout should settings use?", header: "Layout", options: [
      { label: "Cards", description: "A grid of cards", attachmentIds: [mockups[0]!.id] },
      { label: "List", description: "One row per setting", attachmentIds: [mockups[1]!.id] }] };
    // The MCP process checks the bounds; the server checks that each file may show there.
    assert.match(await refused("ask_human", { questions: [{ ...layout, attachmentIds: Array.from({ length: 11 }, () => crypto.randomUUID()) }],
      channel: "work", threadId: task.id }), /Input validation error/);
    assert.match(await refused("ask_human", { questions: [layout], channel: "general" }), /is not in this conversation: send it here first/);
    const asked = await call<AskHumanResult>("ask_human", { questions: [layout], channel: "work", threadId: task.id });

    // Human's card has each option's files; Human uploads a file and answers with it.
    const session = await cookie();
    const listed = await (await fetch(`${base}/api/ui/questions`, { headers: { cookie: session, origin: base } })).json() as OpenQuestionsPage;
    assert.deepEqual(listed.items[0]!.message.questionSet!.questions[0]!.options.map(option => option.attachments?.map(file => file.name)),
      [["cards.png"], ["list.png"]]);
    const uploaded = await fetch(`${base}/api/ui/files`, { method: "POST", body: "Use the list, with these spacing notes",
      headers: { cookie: session, origin: base, "x-file-name": "notes.txt", "x-file-mime": "text/plain" } });
    const note = (await uploaded.json() as { file: AttachmentMeta }).file;
    const answered = await fetch(`${base}/api/ui/questions/${asked.id}/answer`, { method: "POST",
      headers: { cookie: session, origin: base, "content-type": "application/json" },
      body: JSON.stringify({ answers: [{ selected: ["List"] }], attachmentIds: [note.id] }) });
    const done = await answered.json() as { message: Message; answer: Message };
    assert.equal(answered.status, 200);
    assert.deepEqual(done.message.questionSet!.answerAttachments, [note]);

    // The answer arrives through wait with Human's file, and fetch_file downloads it by id.
    const mail = await call<WaitResult>("wait");
    const item = mail.mail!.find(entry => entry.questionAnswer)!;
    assert.deepEqual([item.messageId, item.questionAnswer!.answers[0]!.selected, item.attachments], [done.answer.id, ["List"], [note]]);
    const fetched = await call<{ path: string; mime: string; bytes: number }>("fetch_file", { id: note.id });
    assert.deepEqual([fetched.mime, readFileSync(fetched.path, "utf8")], ["text/plain", "Use the list, with these spacing notes"]);
    await call("ack_delivery", { deliveryId: mail.delivery!.id });
  } finally {
    await client.close();
    server.shutdown(); server.server.closeAllConnections(); hive.db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
