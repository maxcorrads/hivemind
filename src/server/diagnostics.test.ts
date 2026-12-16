import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Hono } from "hono";
import { createApp } from "./app.ts";
import { currentWork, DEFAULT_SLOW_QUERY_MS, DEFAULT_STALL_MS, Diagnostics, diagnosticsSettings, heartbeatMs, runWork, sqlShape,
  streamLog, workLabel, type DiagnosticsSettings } from "./diagnostics.ts";
import { Hive } from "./hive.ts";
import { startServer } from "./serve.ts";
import { Storage } from "./storage.ts";
import { childEnv } from "../test-support/child-process.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const SECRET = "private message body 7f3a";
/** A statement that takes a few milliseconds on any machine; `n` makes its SQL (and shape) distinct. */
const slowSql = (n = 60_000) =>
  `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${n}) SELECT count(*), ? b FROM c WHERE 'flag'='flag'`;

/** A plain in-memory connection, not a hive: its raw statements are what diagnostics time. */
function fixture(t: TestContext, settings: Partial<DiagnosticsSettings> = {}) {
  const connection = new DatabaseSync(":memory:");
  connection.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT)");
  const lines: string[] = [];
  let now = Date.UTC(2026, 11, 16, 12, 0, 0);
  const diagnostics = new Diagnostics({ slowQueryMs: 1, stallMs: 40, ...settings }, { log: line => lines.push(line), now: () => now });
  const undo = diagnostics.instrument(connection);
  t.after(() => { undo(); connection.close(); });
  return { connection, lines, diagnostics, advance: (ms: number) => { now += ms; } };
}

/** Busy-waits: an event-loop block, as a synchronous query or a sweep would cause. */
function block(ms: number) {
  const start = performance.now();
  while (performance.now() - start < ms) { /* blocking on purpose */ }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("settings come from the environment: whole milliseconds, 0 turns a part off, anything else stops serve", () => {
  assert.deepEqual(diagnosticsSettings({}), { slowQueryMs: DEFAULT_SLOW_QUERY_MS, stallMs: DEFAULT_STALL_MS });
  assert.deepEqual(diagnosticsSettings({ HIVEMIND_SLOW_QUERY_MS: " 20 ", HIVEMIND_STALL_MS: "" }), { slowQueryMs: 20, stallMs: 100 });
  assert.deepEqual(diagnosticsSettings({ HIVEMIND_SLOW_QUERY_MS: "0", HIVEMIND_STALL_MS: "0" }), { slowQueryMs: 0, stallMs: 0 });
  for (const bad of ["-1", "1.5", "fast", "60001"]) {
    assert.throws(() => diagnosticsSettings({ HIVEMIND_SLOW_QUERY_MS: bad }), /HIVEMIND_SLOW_QUERY_MS must be a whole number of milliseconds/);
    assert.throws(() => diagnosticsSettings({ HIVEMIND_STALL_MS: bad }), /HIVEMIND_STALL_MS must be a whole number of milliseconds/);
  }
});

test("a statement's shape: literals masked, placeholder lists folded, whitespace collapsed, never cut", () => {
  assert.equal(sqlShape("SELECT *\n    FROM messages WHERE body = 'secret ''quoted''' AND id IN (?, ?,?)"),
    "SELECT * FROM messages WHERE body = '…' AND id IN (?,…)");
  assert.equal(sqlShape(`SELECT ${"a, ".repeat(100)}b FROM t`), `SELECT ${"a, ".repeat(100)}b FROM t`);
});

test("statements that begin alike are told apart by their whole shape; the line cuts it and adds a fingerprint", t => {
  const f = fixture(t, { slowQueryMs: 1, stallMs: 0 });
  // The same first 120 characters, a different predicate after them, run from one line of code.
  const alike = (bound: number) => f.connection.prepare(`${slowSql()} AND 1=1 AND 1=1 AND 1=1 AND x>${bound}`).get(null);
  alike(0);
  alike(1);
  const runs = f.lines.filter(line => line.startsWith("hivemind slow query:") && !line.includes(" prepare \""));
  assert.equal(runs.length, 2, "neither is taken for a repeat of the other");
  const label = (line: string) => line.match(/ ms (".*?…" #[0-9a-f]{8}) at /)?.[1];
  assert.ok(label(runs[0]!) && label(runs[1]!), runs.join("\n"));
  assert.notEqual(label(runs[0]!), label(runs[1]!));
  assert.equal(label(runs[0]!)!.slice(0, 122), label(runs[1]!)!.slice(0, 122), "the logged text alone is the same");
  assert.equal(label(runs[0]!)!.length, 133, "quote, 120 characters, ellipsis, quote, fingerprint");

  // Placeholder lists of any length are still one statement: the second list is a repeat, not a line.
  const listed = (ids: number[]) => f.connection.prepare(`${slowSql()} AND x IN (${ids.map(() => "?").join(", ")})`).get(null, ...ids);
  listed([1, 2]);
  listed([1, 2, 3]);
  assert.equal(f.lines.filter(line => line.startsWith("hivemind slow query:") && !line.includes(" prepare \"")).length, 3);
  const report = f.diagnostics.summarize();
  const statements = report.slowest.filter(entry => !entry.sql.startsWith("prepare "));
  assert.equal(statements.length, 3, "two alike statements and one listed one");
  assert.deepEqual(statements.map(entry => entry.slow).sort(), [1, 1, 2]);
});

test("a slow statement is logged with its shape, duration, caller and plan, never its parameters", t => {
  // Well above what a preempted point query takes on a loaded machine, well below the slow query's time.
  const f = fixture(t, { slowQueryMs: 15, stallMs: 0 });
  t.after(f.diagnostics.start({ summaryMs: 3_600_000 }));
  const fast = () => f.connection.prepare("SELECT body FROM items WHERE id = ?").get(1);
  function runSlowQuery() { return f.connection.prepare(slowSql(400_000)).get(SECRET); }
  fast();
  assert.equal(runSlowQuery()!.b, SECRET, "the statement still returns its rows");
  runWork("GET /api/ui/things/:id", () => runSlowQuery());
  assert.equal(f.lines.length, 1, "the repeat from the same caller within a minute is counted, not logged");
  const [line] = f.lines;
  assert.match(line!, /^hivemind slow query: [\d.]+ ms "WITH RECURSIVE c\(x\) AS \(SELECT 1 UNION ALL SELECT x\+1 FROM c WHERE x<400000\) SELECT count\(\*\), \? b FROM c WHERE '…'='…'"/);
  assert.match(line!, / at runSlowQuery \(src\/server\/diagnostics\.test\.ts:\d+\); plan: CO-ROUTINE c \(\+\d+ lines\)$/);
  assert.ok(!f.lines.join("\n").includes(SECRET) && !f.lines.join("\n").includes("flag"), "no parameter value or literal");

  f.advance(61_000);
  runWork("GET /api/ui/things/:id", () => runSlowQuery());
  assert.equal(f.lines.length, 2);
  assert.match(f.lines[1]!, /; during GET \/api\/ui\/things\/:id; 1 more since 12:00:00Z, worst [\d.]+ ms$/);

  const report = f.diagnostics.snapshot().current;
  assert.equal(report.statements, 4);
  assert.equal(report.slowStatements, 3);
  assert.equal(report.slowest[0]!.slow, 3);
  assert.match(report.slowest[0]!.caller, /^runSlowQuery \(src\/server\/diagnostics\.test\.ts:\d+\)$/);
});

test("exec scripts are timed too; a script has no single plan", t => {
  const f = fixture(t, { slowQueryMs: 1 });
  f.connection.exec(`CREATE TABLE numbers AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 60000) SELECT x FROM c`);
  assert.equal(f.lines.length, 1);
  assert.match(f.lines[0]!, /^hivemind slow query: [\d.]+ ms "CREATE TABLE numbers AS WITH RECURSIVE .*" at .*; plan: -$/);
});

test("lines are budgeted per minute; what is left out is counted in the summary", t => {
  const f = fixture(t, { slowQueryMs: 1 });
  for (let i = 0; i < 25; i++) f.connection.prepare(slowSql(60_000 + i)).get(null);
  assert.equal(f.lines.length, 20);
  const report = f.diagnostics.summarize();
  // Each run is slow; on a loaded machine a prepare can be too (another line), so count from the report.
  assert.ok(report.slowStatements >= 25);
  assert.equal(report.droppedLines, report.slowStatements - 20);
  assert.match(f.lines[20]!, new RegExp(`^hivemind diagnostics: last 1 min: 25 statements, [\\d.]+ ms in SQL; ${report.slowStatements} slow \\(>= 1 ms\\), `
    + `0 event-loop stalls \\(>= 40 ms\\); ${report.droppedLines} lines? left out$`));
  assert.equal(f.lines.length, 21 + 5, "the header and the five slowest statements");
  assert.ok(f.lines.slice(21).every(line => /^hivemind diagnostics: {3}slowest [\d.]+ ms \(1 slow\) "WITH RECURSIVE .*" at .*; plan: CO-ROUTINE c/.test(line)));
});

test("the summary lists the slowest statements of the period, slowest first, then starts a new period", t => {
  const f = fixture(t, { slowQueryMs: 10_000 });
  f.connection.prepare("INSERT INTO items (body) VALUES (?)").run(SECRET);
  f.connection.prepare("SELECT body FROM items").all();
  f.connection.prepare(slowSql(200_000)).get(null);
  f.connection.prepare(slowSql(20_000)).get(null);
  assert.deepEqual(f.lines, [], "nothing reached the slow-query threshold");
  const report = f.diagnostics.summarize();
  assert.equal(report.statements, 4);
  assert.equal(report.slowStatements, 0);
  assert.ok(report.slowest.length >= 3 && report.slowest.length <= 5);
  assert.deepEqual(report.slowest.map(entry => entry.maxMs), report.slowest.map(entry => entry.maxMs).sort((a, b) => b - a));
  assert.match(report.slowest[0]!.sql, /x<200000/);
  assert.ok(report.slowest.some(entry => entry.sql.startsWith("prepare ")), "compiling a statement is ranked apart from running it");
  const header = (f.lines as string[])[0]!;
  assert.equal(header, `hivemind diagnostics: last 1 min: 4 statements, ${header.match(/statements, ([\d.]+ ms)/)![1]} in SQL; 0 slow (>= 10000 ms), 0 event-loop stalls (>= 40 ms)`);
  assert.ok(!f.lines.join("\n").includes(SECRET));
  assert.deepEqual(f.diagnostics.snapshot().previous, report);

  const empty = f.diagnostics.summarize();
  assert.equal(empty.statements, 0);
  assert.deepEqual(empty.slowest, []);
  assert.equal(f.lines.length, 1 + report.slowest.length, "an empty period writes nothing");
  assert.deepEqual(f.diagnostics.snapshot().previous, report, "and leaves the last summary written in place");
});

test("an event-loop stall is logged with the work that ran and its SQL", async t => {
  const f = fixture(t, { slowQueryMs: 10_000, stallMs: 40 });
  const stop = f.diagnostics.start({ summaryMs: 3_600_000 });
  t.after(stop);
  await new Promise(resolve => setTimeout(resolve, 30));
  await new Promise<void>(resolve => setTimeout(() => {
    runWork("presence sweep", () => { f.connection.prepare("SELECT count(*) FROM items").get(); block(120); });
    resolve();
  }, 5));
  await new Promise(resolve => setTimeout(resolve, 100));
  // A loaded machine can add stalls of its own: find the one this test caused.
  const stall = f.lines.find(line => line.startsWith("hivemind stall:") && line.includes("presence sweep"));
  assert.ok(stall, f.lines.join("\n"));
  assert.match(stall, /^hivemind stall: event loop blocked [\d.]+ ms \(process CPU [\d.]+ ms\) during presence sweep; SQL [\d.]+ ms in 1 statement$/);
  assert.ok(Number(stall.match(/blocked ([\d.]+) ms/)![1]) >= 100);
  const worst = f.diagnostics.snapshot().current.worstStalls.find(entry => entry.work.length);
  assert.deepEqual(worst!.work, ["presence sweep"]);
  assert.equal(worst!.statements, 1);

  stop();
  assert.ok(f.lines.some(line => /^hivemind diagnostics: {3}stall [\d.]+ ms at \d\d:\d\d:\d\dZ \(process CPU [\d.]+ ms\) during presence sweep; SQL/.test(line)),
    "stopping writes the summary");
});

test("blocks the event loop turned between are not added up into one stall", async t => {
  assert.deepEqual([40, 100, 150, 60_000].map(heartbeatMs), [10, 25, 38, 250], "a quarter of the threshold, within 10 to 250 ms");
  const f = fixture(t, { slowQueryMs: 10_000, stallMs: 150 });
  t.after(f.diagnostics.start({ summaryMs: 3_600_000 }));
  await sleep(50);
  // Four 60 ms blocks, each a timer set by the one before: 240 ms of busy loop, never 150 ms without a turn. A beat
  // sees one block and at most a quarter threshold (38 ms) before it, which leaves room for a loaded machine.
  await new Promise<void>(resolve => {
    let left = 4;
    const step = () => runWork(`burst ${left}`, () => { block(60); if (--left) setTimeout(step, 0); else resolve(); });
    setTimeout(step, 1);
  });
  // Then one block over the threshold, which is a stall.
  await new Promise<void>(resolve => setTimeout(() => { runWork("long block", () => block(200)); resolve(); }, 1));
  await sleep(100);
  const stalls = f.lines.filter(line => line.startsWith("hivemind stall:"));
  // A loaded machine can add stalls of its own: look only at the ones naming this test's work. Blocks added up would
  // have used the threshold's CPU; a beat the machine kept waiting reports far less, and is not what this test checks.
  const cpu = (line: string) => Number(line.match(/process CPU ([\d.]+) ms/)?.[1] ?? Infinity);
  assert.deepEqual(stalls.filter(line => line.includes("burst") && cpu(line) >= 150), [], stalls.join("\n"));
  assert.ok(stalls.some(line => line.includes("during long block")), stalls.join("\n"));
});

test("a request is named by its method and route pattern, across awaits", async t => {
  const f = fixture(t);
  const app = new Hono();
  app.use("*", workLabel);
  const sub = new Hono();
  sub.get("/things/:id", async c => { await new Promise(resolve => setTimeout(resolve, 1)); return c.text(currentWork() ?? "none"); });
  app.route("/api/ui", sub);
  assert.equal(await (await app.request("/api/ui/things/42?q=private")).text(), "none", "nothing is labelled while diagnostics are stopped");
  const stop = f.diagnostics.start({ summaryMs: 3_600_000 });
  t.after(stop);
  assert.equal(await (await app.request("/api/ui/things/42?q=private")).text(), "GET /api/ui/things/:id");
  assert.equal(currentWork(), undefined);
});

test("turning a part off times nothing; undoing the instrumentation restores the database", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const off = new Diagnostics({ slowQueryMs: 0, stallMs: 0 }, { log: () => assert.fail("nothing to log") });
  off.instrument(db)();
  assert.equal(Object.hasOwn(db, "prepare"), false);
  const on = new Diagnostics({ slowQueryMs: 50, stallMs: 0 }, { log: () => {} });
  const undo = on.instrument(db);
  assert.equal(Object.hasOwn(db, "prepare") && Object.hasOwn(db, "exec"), true);
  assert.throws(() => on.instrument(db), /already instrument/);
  db.prepare("SELECT 1").get();
  undo();
  assert.equal(Object.hasOwn(db, "prepare") || Object.hasOwn(db, "exec"), false);
  db.prepare("SELECT 1").get();
  assert.equal(on.snapshot().current.statements, 1);
});

test("serve times the hive and answers the read-only diagnostics endpoint; without settings nothing is timed", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "hive-diagnostics-"));
  const hive = new Hive(path.join(home, "hive.db"));
  t.after(() => { hive.close(); rmSync(home, { recursive: true, force: true }); });
  assert.deepEqual(await (await createApp(hive).request("/api/ui/diagnostics")).json(), { diagnostics: null });

  const lines: string[] = [];
  const service = startServer({ hive, port: 0, diagnostics: { slowQueryMs: 10_000, stallMs: 10_000, log: line => lines.push(line) } });
  const port = await service.ready;
  const origin = `http://127.0.0.1:${port}`;
  const session = await fetch(`${origin}/api/ui/session`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
  const cookie = session.headers.get("set-cookie")!.split(";", 1)[0]!;
  const headers = { origin, cookie, "x-hivemind-ui": "1" };
  assert.equal((await fetch(`${origin}/api/ui/snapshot`, { headers })).status, 200);
  const body = await (await fetch(`${origin}/api/ui/diagnostics`, { headers })).json() as { diagnostics: { settings: DiagnosticsSettings;
    current: { statements: number; slowest: unknown[] }; previous: unknown } };
  assert.deepEqual(body.diagnostics.settings, { slowQueryMs: 10_000, stallMs: 10_000 });
  assert.ok(body.diagnostics.current.statements > 0, "the snapshot's statements were timed");
  assert.ok(body.diagnostics.current.slowest.length > 0);
  assert.equal(body.diagnostics.previous, null);
  assert.equal(Object.hasOwn(hive.db, "prepare"), true);
  await service.shutdown();
  assert.equal(Object.hasOwn(hive.db, "prepare"), false, "shutdown undoes the instrumentation of an injected hive");
  assert.match(lines[0]!, /^hivemind diagnostics: last 1 min: [\d,]+ statements/, "shutdown writes the period's summary");

  const logged = lines.length;
  const off = startServer({ hive, port: 0, diagnostics: { slowQueryMs: 0, stallMs: 0, log: line => lines.push(line) } });
  const offOrigin = `http://127.0.0.1:${await off.ready}`;
  const offSession = await fetch(`${offOrigin}/api/ui/session`, { method: "POST", headers: { origin: offOrigin, "content-type": "application/json" }, body: "{}" });
  const offHeaders = { origin: offOrigin, cookie: offSession.headers.get("set-cookie")!.split(";", 1)[0]!, "x-hivemind-ui": "1" };
  assert.deepEqual(await (await fetch(`${offOrigin}/api/ui/diagnostics`, { headers: offHeaders })).json(), { diagnostics: null }, "both parts off");
  assert.equal(Object.hasOwn(hive.db, "prepare"), false);
  await off.shutdown();
  assert.equal(lines.length, logged, "nothing more is logged");
});

test("a failure in diagnostics or their sink never changes what a statement or a transaction does", t => {
  const said = t.mock.method(console, "error", () => {});
  // Where the failure strikes: the sink on each kind of line a transaction writes, or the clock while recording.
  const failures = ['"BEGIN IMMEDIATE"', '"INSERT', '"COMMIT"', '"ROLLBACK"', "clock"];
  for (const failure of failures) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT)");
    let clockFails = false;
    // Every statement is slow, so each writes its line.
    const diagnostics = new Diagnostics({ slowQueryMs: Number.MIN_VALUE, stallMs: 0 }, {
      log: line => { if (line.includes(failure)) throw new Error(`sink failed on ${failure}`); },
      now: () => { if (clockFails) throw new Error("clock failed"); return 0; },
    });
    clockFails = failure === "clock";
    const storage = Storage.for(db);
    const undo = storage.instrument(diagnostics);
    t.after(() => { undo(); db.close(); });

    let effects = 0;
    assert.equal(storage.transaction(() => {
      db.prepare("INSERT INTO items (id, body) VALUES (?, ?)").run(1, "kept");
      storage.afterCommit(() => effects++);
      return "committed";
    }), "committed", failure);
    assert.equal(effects, 1, `the commit's effects ran (${failure})`);
    assert.throws(() => storage.transaction(() => {
      db.prepare("INSERT INTO items (id, body) VALUES (?, ?)").run(2, "dropped");
      throw new Error("work failed");
    }), /work failed/, failure);
    assert.throws(() => db.prepare("INSERT INTO items (id, body) VALUES (?, ?)").run(1, "again"), /UNIQUE constraint failed/, failure);
    assert.throws(() => db.exec("INSERT INTO missing VALUES (1)"), /no such table/, failure);
    assert.equal(storage.active, false, failure);
    // No transaction was left open on the connection: a new one begins, and only the committed row is there.
    assert.deepEqual(storage.transaction(() => db.prepare("SELECT id FROM items").all().map(row => row.id)), [1], failure);
  }
  assert.equal(said.mock.callCount(), failures.length, "each failure is said once");
  assert.match(String(said.mock.calls[0]!.arguments[0]), /^hivemind diagnostics failed and are off until restart: sink failed on "BEGIN IMMEDIATE"$/);
  assert.match(String(said.mock.calls.at(-1)!.arguments[0]), /clock failed/);
});

test("the stdout sink never takes the server down: a reader gone turns it off, a reader behind leaves lines out", async () => {
  // A reader that went away: the write fails afterwards, as EPIPE does, and the stream emits the error.
  const failing = () => new Writable({ write: (_chunk, _encoding, callback) => setImmediate(() => callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))) });
  const gone = failing();
  const toGone = streamLog(gone);
  // No other error listener here (events.once would add one): with none, an unhandled error would end the test process.
  const closed = new Promise(resolve => gone.on("close", resolve));
  assert.equal(toGone("first"), true);
  await closed;
  assert.equal(toGone("second"), false, "off for good");

  // Something else pipes into the stream: pipe() listens for errors too, then removes itself and emits the error again.
  const piped = failing();
  new PassThrough().pipe(piped);
  const pipedClosed = new Promise(resolve => piped.on("close", resolve));
  assert.equal(streamLog(piped)("first"), true);
  await pipedClosed;

  // A reader that is behind: past the stream's buffer, lines are left out rather than queued.
  const behind = new Writable({ highWaterMark: 64, write: () => { /* never drains */ } });
  const diagnostics = new Diagnostics({ slowQueryMs: 1, stallMs: 0 }, { log: streamLog(behind) });
  for (let i = 0; i < 5; i++) diagnostics.statement(`SELECT ${i} FROM items WHERE body = ?`, 5, () => {});
  const report = diagnostics.summarize();
  assert.equal(report.slowStatements, 5);
  assert.equal(report.droppedLines, 4, "the first line filled the buffer; the other four were left out");
});

test("a closed stdout pipe does not stop the server's process, however many servers it runs", async () => {
  // Twelve servers one after another, as restarts in one process: stdout comes back after each failed write, so each
  // one's sink fails on it in turn. Then another writer's line fails too, after the last sink's.
  const script = `
    const { Diagnostics } = await import(${JSON.stringify(pathToFileURL(path.join(root, "src/server/diagnostics.ts")).href)});
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    await pause(100);
    for (let server = 0; server < 12; server++) {
      const diagnostics = new Diagnostics({ slowQueryMs: 1, stallMs: 0 });
      for (let i = 0; i < 5; i++) diagnostics.statement("SELECT " + i, 5, () => {});
      diagnostics.summarize();
      await pause(20);
    }
    process.stdout.write("another writer\\n");
    await pause(100);
    process.stderr.write("still running with " + process.stdout.listenerCount("error") + " error listener\\n");`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: childEnv() });
  child.stdout.destroy(); // the reader goes away before the first line
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  assert.match(stderr, /still running with 1 error listener\n/);
  assert.doesNotMatch(stderr, /EPIPE|MaxListenersExceeded/);
});

test("a transaction's statements name the code that opened it, from the sources and in the packaged build", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-diagnostics-bundle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, "callers.ts"), bundle = path.join(dir, "callers.mjs");
  writeFileSync(entry, `
    import { DatabaseSync } from "node:sqlite";
    import { Diagnostics } from ${JSON.stringify(path.join(root, "src/server/diagnostics.ts"))};
    import { Storage } from ${JSON.stringify(path.join(root, "src/server/storage.ts"))};
    export function run(): string[] {
      const db = new DatabaseSync(":memory:");
      // An indexed table with rows and no statistics, which optimize() plans to analyze: analyze() runs inside it.
      db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); CREATE INDEX notes_body ON notes (body); INSERT INTO notes (body) VALUES ('a'), ('b')");
      const lines: string[] = [];
      const storage = Storage.for(db);
      const undo = storage.instrument(new Diagnostics({ slowQueryMs: Number.MIN_VALUE, stallMs: 0 }, { log: line => lines.push(line) }));
      function createTable() { db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)"); }
      function nested() { storage.transaction(() => createTable()); }
      function openTransaction() { storage.transaction(() => nested()); }
      function tidyUp() { storage.optimize(); }
      function refresh() { storage.analyze(["items"], 100); }
      openTransaction();
      tidyUp();
      refresh();
      undo();
      db.close();
      return lines;
    }`);
  // scripts/build-server.mjs's options that shape the code; npm packages are bundled too, as the temporary folder has none.
  await build({ absWorkingDir: root, entryPoints: [entry], outfile: bundle, bundle: true, format: "esm", platform: "node", target: "node22.13",
    legalComments: "none", logLevel: "silent" });
  for (const [module, file] of [[entry, "callers.ts"], [bundle, "callers.mjs"]] as const) {
    const { run } = await import(pathToFileURL(module).href) as { run: () => string[] };
    // Each line on its own: optimize() and refresh() run some of the same statements.
    const callers = run().map(line => {
      const [, prepare = "", sql, caller] = line.match(/ ms (prepare )?"(.+?)" at (.+?) \(/)!;
      assert.ok(line.includes(`(${file}:`), line);
      return `${prepare}${sql}: ${caller}`;
    });
    assert.deepEqual(callers, [
      "BEGIN IMMEDIATE: openTransaction", "SAVEPOINT storage_1: nested", "CREATE TABLE items (id INTEGER PRIMARY KEY): createTable",
      "RELEASE storage_1: nested", "COMMIT: openTransaction",
      // optimize() runs analyze(), a boundary inside a boundary: their statements still name tidyUp.
      "prepare PRAGMA optimize(65535): tidyUp", "PRAGMA optimize(65535): tidyUp",
      "prepare PRAGMA analysis_limit: tidyUp", "PRAGMA analysis_limit: tidyUp", "PRAGMA analysis_limit = 2000: tidyUp",
      'ANALYZE "notes": tidyUp', "PRAGMA analysis_limit = 0: tidyUp",
      "prepare PRAGMA analysis_limit: refresh", "PRAGMA analysis_limit: refresh", "PRAGMA analysis_limit = 100: refresh", 'ANALYZE "items": refresh', "PRAGMA analysis_limit = 0: refresh",
    ], file);
  }
});

test("a shutdown that misses its drain deadline still removes its timing before a restart on the same hive", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "hive-diagnostics-"));
  const hive = new Hive(path.join(home, "hive.db"));
  t.after(() => { hive.close(); rmSync(home, { recursive: true, force: true }); });
  const firstLines: string[] = [], secondLines: string[] = [];
  const settings = { slowQueryMs: 10_000, stallMs: 10_000 };
  const first = startServer({ hive, port: 0, shutdownGraceMs: 50, diagnostics: { ...settings, log: line => firstLines.push(line) } });
  const port = await first.ready;
  // A WebSocket client that never answers the close frame: the drain finishes only after the deadline terminated it,
  // in a later turn of the loop than the one that released the lock.
  const origin = `http://127.0.0.1:${port}`;
  const session = await fetch(`${origin}/api/ui/session`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
  const cookie = session.headers.get("set-cookie")!.split(";", 1)[0]!;
  const silent = net.connect(port, "127.0.0.1").on("error", () => { /* the deadline resets it */ });
  t.after(() => silent.destroy());
  await once(silent, "connect");
  silent.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nCookie: ${cookie}\r\nUpgrade: websocket\r\n`
    + "Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
  assert.match(String((await once(silent, "data"))[0]), /^HTTP\/1\.1 101 /);
  hive.storage.transaction(() => {});
  await assert.rejects(first.shutdown(), /drain deadline exceeded/);
  assert.equal(Object.hasOwn(hive.db, "prepare"), false, "instrumentation removed before the lock was released");
  assert.ok(firstLines.some(line => line.startsWith("hivemind diagnostics: last ")), "the period's summary was written");
  const firstLogged = firstLines.length;

  const second = startServer({ hive, port: 0, diagnostics: { ...settings, log: line => secondLines.push(line) } });
  await second.ready;
  assert.equal(Object.hasOwn(hive.db, "prepare"), true);
  hive.storage.transaction(() => {});
  await second.shutdown();
  assert.equal(Object.hasOwn(hive.db, "prepare") || Object.hasOwn(hive.db, "exec"), false, "nothing left in place");
  assert.match(secondLines[0]!, /^hivemind diagnostics: last 1 min: [\d,]+ statements?/);
  assert.equal(firstLines.length, firstLogged, "the first server stopped once: its late drain wrote nothing more");
});

test("server code runs statements through run, get and all, which diagnostics time", () => {
  const sources = (dir: string): string[] => readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sources(relative);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [relative] : [];
  });
  const offenders = sources("src/server").filter(file => /\.iterate\(/.test(readFileSync(path.join(root, file), "utf8")));
  assert.deepEqual(offenders, [], "iterate() is not timed: time it in diagnostics.ts before using it");
});
