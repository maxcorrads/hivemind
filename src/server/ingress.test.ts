import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hive } from "./hive.ts";
import { createApp } from "./app.ts";
import { readLimitedJson, assertLocalHumanRequest } from "./ingress.ts";
import { HiveError } from "../shared/types.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-ingress-"));
  const dbPath = path.join(dir, "hive.db");
  let hive = new Hive(dbPath);
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { get hive() { return hive; }, dbPath,
    restart() { hive.db.close(); hive = new Hive(dbPath); },
  };
}
function streamed(body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return new Request("http://localhost/api/agent/channels/target/messages", {
    method: "POST", body, headers, signal, duplex: "half",
  } as RequestInit & { duplex: string });
}
const status = (expected: number) => (error: unknown) => error instanceof HiveError && error.status === expected;

test("JSON ingress bounds real bytes with missing/false lengths and cancels the producer", async () => {
  for (const headers of [{}, { "content-length": "1" }, { "content-length": "-1" }, { "content-length": "99999" }] as Array<Record<string, string>>) {
    let cancelled = false;
    const request = streamed(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode('"' + "€".repeat(20))); },
      cancel() { cancelled = true; },
    }), headers);
    await assert.rejects(readLimitedJson(request, 30), status(headers["content-length"] === "-1" ? 400 : 413));
    assert.equal(cancelled, true);
    assert.equal(request.body!.locked, false);
  }
});

test("JSON ingress validates split UTF-8, rejects malformed/empty input without echoing it", async () => {
  const encoded = new TextEncoder().encode('{"value":"€"}');
  const request = streamed(new ReadableStream<Uint8Array>({ start(c) {
    for (const byte of encoded) c.enqueue(Uint8Array.of(byte));
    c.close();
  } }));
  assert.deepEqual(await readLimitedJson(request, encoded.length), { value: "€" });
  for (const body of ["", '{"private":"fixture-secret",', Uint8Array.of(0xff)]) {
    const bad = new Request("http://localhost", { method: "POST", body });
    await assert.rejects(readLimitedJson(bad, 100), (error: unknown) => {
      assert.ok(error instanceof HiveError);
      assert.equal(error.status, 400);
      assert.doesNotMatch(error.message, /fixture-secret/);
      return true;
    });
  }
  await assert.rejects(readLimitedJson(new Request("http://localhost"), 100), status(400));
});

test("JSON deadline and abort release the reader without waiting for cancellation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelled = 0;
  const request = streamed(new ReadableStream({ cancel() { cancelled++; return new Promise<void>(() => {}); } }));
  const outcome = assert.rejects(readLimitedJson(request, 100, 20), status(408));
  t.mock.timers.tick(20);
  await outcome;
  assert.equal(cancelled, 1);
  assert.equal(request.body!.locked, false);
  for (const beforeRead of [true, false]) {
    const abort = new AbortController();
    const req = streamed(new ReadableStream(), {}, abort.signal);
    if (beforeRead) abort.abort();
    const result = assert.rejects(readLimitedJson(req, 100), status(400));
    if (!beforeRead) abort.abort();
    await result;
    assert.equal(req.body!.locked, false);
  }
});

test("local Human boundary rejects agent credentials, foreign browsers and rebinding hosts", () => {
  for (const [url, headers] of [
    ["http://localhost", { authorization: "Bearer fixture" }],
    ["http://evil.invalid", {}],
    ["http://localhost", { host: "evil.invalid" }],
    ["http://localhost", { origin: "null" }],
    ["http://localhost", { origin: "https://evil.invalid" }],
    ["http://localhost", { origin: "http://localhost:1111" }],
    ["http://localhost", { "sec-fetch-site": "cross-site" }],
  ] as Array<[string, Record<string, string>]>) {
    assert.throws(() => assertLocalHumanRequest(new Request(url, { headers })), status(403));
  }
  assertLocalHumanRequest(new Request("http://localhost"));
  assertLocalHumanRequest(new Request("http://localhost:7421", { headers: { origin: "http://localhost:7421" } }));
  assertLocalHumanRequest(new Request("http://127.0.0.1:7421", { headers: { origin: "http://127.0.0.1:7420" } }));
});

test("credentials remain hashes across restart; HTTP and internal error diagnostics do not leak tokens", async t => {
  const f = fixture(t), app = createApp(f.hive);
  const worker = f.hive.identity.join({ role: "worker", seniority: "mid" });
  const logs: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args); });
  t.mock.method(f.hive.channels, "listChannels", () => { throw new Error(`provider error ${worker.token}`); });
  const result = await app.request("http://localhost/api/agent/channels", { headers: { authorization: `Bearer ${worker.token}` } });
  assert.equal(result.status, 500);
  assert.equal(await result.text(), '{"error":"Internal server error"}');
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(worker.token));
  f.hive.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); // schema-level assertion: flush WAL to inspect the file
  assert.equal(readFileSync(f.dbPath).includes(Buffer.from(worker.token)), false);
  assert.ok(statSync(f.dbPath).size > 0);
  assert.equal(statSync(f.dbPath).mode & 0o777, 0o600);
  f.restart();
  assert.equal(f.hive.identity.agentByToken(worker.token).id, worker.agent.id);
});
