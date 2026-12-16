import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { createApp } from "./app.ts";
import { currentWork, DEFAULT_SLOW_QUERY_MS, DEFAULT_STALL_MS, Diagnostics, diagnosticsSettings, runWork, sqlShape, workLabel,
  type DiagnosticsSettings } from "./diagnostics.ts";
import { Hive } from "./hive.ts";
import { startServer } from "./serve.ts";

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

test("settings come from the environment: whole milliseconds, 0 turns a part off, anything else stops serve", () => {
  assert.deepEqual(diagnosticsSettings({}), { slowQueryMs: DEFAULT_SLOW_QUERY_MS, stallMs: DEFAULT_STALL_MS });
  assert.deepEqual(diagnosticsSettings({ HIVEMIND_SLOW_QUERY_MS: " 20 ", HIVEMIND_STALL_MS: "" }), { slowQueryMs: 20, stallMs: 100 });
  assert.deepEqual(diagnosticsSettings({ HIVEMIND_SLOW_QUERY_MS: "0", HIVEMIND_STALL_MS: "0" }), { slowQueryMs: 0, stallMs: 0 });
  for (const bad of ["-1", "1.5", "fast", "60001"]) {
    assert.throws(() => diagnosticsSettings({ HIVEMIND_SLOW_QUERY_MS: bad }), /HIVEMIND_SLOW_QUERY_MS must be a whole number of milliseconds/);
    assert.throws(() => diagnosticsSettings({ HIVEMIND_STALL_MS: bad }), /HIVEMIND_STALL_MS must be a whole number of milliseconds/);
  }
});

test("the logged SQL is its shape: literals masked, placeholder lists folded, whitespace collapsed, first characters only", () => {
  assert.equal(sqlShape("SELECT *\n    FROM messages WHERE body = 'secret ''quoted''' AND id IN (?, ?,?)"),
    "SELECT * FROM messages WHERE body = '…' AND id IN (?,…)");
  const long = sqlShape(`SELECT ${"a, ".repeat(100)}b FROM t`);
  assert.equal(long.length, 121);
  assert.ok(long.endsWith("…"));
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

test("server code runs statements through run, get and all, which diagnostics time", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const sources = (dir: string): string[] => readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sources(relative);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [relative] : [];
  });
  const offenders = sources("src/server").filter(file => /\.iterate\(/.test(readFileSync(path.join(root, file), "utf8")));
  assert.deepEqual(offenders, [], "iterate() is not timed: time it in diagnostics.ts before using it");
});
