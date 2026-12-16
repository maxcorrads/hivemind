import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { watchClient, type ClientGoneReason } from "./client-watch.ts";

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

test("the client is gone when this process gets another parent, and not while the parent stays", async () => {
  const s = streams();
  let parent = 4242;
  const seen: ClientGoneReason[] = [];
  watchClient(gone => seen.push(gone), { ...s, parentPid: () => parent, intervalMs: 5 });
  await tick(30);
  assert.deepEqual(seen, [], "the same parent is a live client");
  parent = 1;
  await tick(30);
  assert.deepEqual(seen, ["parent-exit"]);
  s.stdin.end();
  await tick(20);
  assert.deepEqual(seen, ["parent-exit"]);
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
