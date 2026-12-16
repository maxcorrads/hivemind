import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Hive } from "./hive.ts";
import { startServer } from "./serve.ts";

test("a thread is its root and replies: pages count replies, carry no thread status, and the status routes are gone", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-thread-contract-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const human = hive.identity.getAgent("human");
  const root = hive.messages.postMessage(human, { channel: "general", body: "root" });
  hive.messages.postMessage(human, { channel: "general", threadId: root.id, body: "reply" });

  const reader = hive.identity.join({ role: "brain", focus: "thread-reader" });
  const started = startServer({ port: 0, hive });
  const port = await started.ready;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await started.shutdown();
    hive.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const session = await fetch(`${base}/api/ui/session`, {
    method: "POST", headers: { origin: base, "content-type": "application/json" },
  });
  assert.equal(session.status, 200);
  const cookie = session.headers.get("set-cookie")!.split(";", 1)[0]!;
  await session.body?.cancel();
  const humanHeaders = { origin: base, cookie, "x-hivemind-ui": "1", "content-type": "application/json" };
  const agentHeaders = { authorization: `Bearer ${reader.token}`, "content-type": "application/json" };

  // The Human's pages carry an empty `threads` list for one release: a web bundle loaded before the upgrade still reads it.
  for (const [url, headers, threads] of [
    ["/api/agent/channels/general/messages?meta=1", agentHeaders, undefined],
    ["/api/ui/channels/general/messages", humanHeaders, []],
    [`/api/ui/channels/general/messages?threadId=${root.id}`, humanHeaders, []],
  ] as const) {
    const res = await fetch(base + url, { headers });
    assert.equal(res.status, 200, url);
    const page = await res.json() as Record<string, unknown>;
    assert.deepEqual(page.threads, threads, `${url} carries no thread records`);
    assert.deepEqual(page.replyCounts, { [root.id]: 1 }, url);
  }

  for (const [prefix, headers] of [["/api/agent", agentHeaders], ["/api/ui", humanHeaders]] as const) {
    const res = await fetch(`${base}${prefix}/threads/${root.id}/status`, { method: "POST", headers, body: JSON.stringify({ status: "done" }) });
    await res.body?.cancel();
    assert.equal(res.status, 404, `${prefix} has no thread status route`);
  }
});
