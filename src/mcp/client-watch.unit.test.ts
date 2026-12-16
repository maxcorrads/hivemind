import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { pingAnswered, watchClient, type ClientGoneReason } from "./client-watch.ts";

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

function streams() {
  const stdin = new PassThrough(), stdout = new PassThrough();
  // The SDK's transport reads stdin: 'end' only comes to a flowing stream.
  stdin.on("data", () => undefined);
  return { stdin, stdout };
}

for (const [reason, end] of [
  ["stdin-end", (s: ReturnType<typeof streams>) => s.stdin.end()],
  ["stdin-error", (s: ReturnType<typeof streams>) => s.stdin.destroy(new Error("read ECONNRESET"))],
  ["stdout-error", (s: ReturnType<typeof streams>) => s.stdout.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))],
] as const) {
  test(`the client is gone once on ${reason}, and later stream errors stay handled`, async () => {
    const s = streams();
    const seen: ClientGoneReason[] = [];
    watchClient(gone => seen.push(gone), { ...s, parentPid: () => 42, intervalMs: 5 });
    end(s);
    await tick(20);
    assert.deepEqual(seen, [reason]);
    s.stdout.emit("error", new Error("write EPIPE"));
    s.stdin.emit("error", new Error("read EIO"));
    await tick(20);
    assert.deepEqual(seen, [reason], "nothing fires twice, and no error is left unhandled");
  });
}

test("a new parent alone keeps the process: the client is asked once and, when it answers, the new parent is kept", async () => {
  const s = streams();
  let parent = 4242, asked = 0;
  const seen: ClientGoneReason[] = [];
  watchClient(gone => seen.push(gone), { ...s, parentPid: () => parent, intervalMs: 5, clientAnswers: async () => { asked += 1; return true; } });
  await tick(30);
  assert.equal(asked, 0, "the same parent is a live client");
  parent = 1;
  await tick(30);
  assert.equal(asked, 1, "a launcher between them exited; the client answered once and its new parent was kept");
  assert.deepEqual(seen, []);
  parent = 777;
  await tick(30);
  assert.equal(asked, 2, "another change asks again");
});

for (const [what, clientAnswers] of [
  ["does not answer", async () => false],
  ["fails to be asked", async () => { throw new Error("Not connected"); }],
] as const) {
  test(`the client is gone when this process gets another parent and the client ${what}`, async () => {
    const s = streams();
    let parent = 4242, asked = 0;
    const seen: ClientGoneReason[] = [];
    watchClient(gone => seen.push(gone), { ...s, parentPid: () => parent, intervalMs: 5,
      clientAnswers: () => { asked += 1; return clientAnswers(); } });
    parent = 1;
    await tick(30);
    assert.deepEqual(seen, ["parent-exit"]);
    assert.equal(asked, 1);
    s.stdin.end();
    await tick(20);
    assert.deepEqual(seen, ["parent-exit"]);
  });
}

test("one question at a time: a slow answer is not asked again on every check", async () => {
  const s = streams();
  let parent = 4242, asked = 0, answer!: (value: boolean) => void;
  const seen: ClientGoneReason[] = [];
  watchClient(gone => seen.push(gone), { ...s, parentPid: () => parent, intervalMs: 5,
    clientAnswers: () => { asked += 1; return new Promise<boolean>(resolve => { answer = resolve; }); } });
  parent = 1;
  await tick(40);
  assert.equal(asked, 1);
  answer(false);
  await tick(10);
  assert.deepEqual(seen, ["parent-exit"]);
});

test("a ping counts as answered on any reply, an error reply included, but not on a timeout or a closed connection", async () => {
  assert.equal(await pingAnswered(async () => ({})), true);
  assert.equal(await pingAnswered(async () => { throw new McpError(ErrorCode.MethodNotFound, "Method not found"); }), true,
    "a client without ping still replied");
  assert.equal(await pingAnswered(async () => { throw new McpError(ErrorCode.RequestTimeout, "Request timed out"); }), false);
  assert.equal(await pingAnswered(async () => { throw new McpError(ErrorCode.ConnectionClosed, "Connection closed"); }), false);
  assert.equal(await pingAnswered(async () => { throw new Error("Not connected"); }), false);
});

test("stopping the watch ignores whatever happens to the client afterwards", async () => {
  const s = streams();
  let parent = 7;
  const seen: ClientGoneReason[] = [];
  const stop = watchClient(gone => seen.push(gone), { ...s, parentPid: () => parent, intervalMs: 5 });
  stop();
  parent = 1;
  s.stdin.end();
  s.stdout.destroy(new Error("write EPIPE"));
  await tick(30);
  assert.deepEqual(seen, []);
});
