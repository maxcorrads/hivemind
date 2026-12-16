import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createApp } from "./app.ts";
import { Hive } from "./hive.ts";
import { runMaintenance } from "./maintenance.ts";
import { applyMigrations, MIGRATIONS, schemaVersion } from "./migrations/index.ts";
import { insertRows, snapshotTables } from "./test-fixtures.ts";
import { formatUiUsageReport, readUiUsageReport } from "./ui-usage.ts";
import { HiveError } from "../shared/types.ts";
import { UI_EVENTS, UI_USAGE_MAX_BATCH_COUNT, usageDay, usageDayBefore, type UiUsagePolicy } from "../shared/ui-usage.ts";

// The local UI usage counter (#477): daily counts per UI event name, Human-only, on until Human turns it off, 90 days kept.

/** Local noon, so the day does not depend on the time zone the tests run in. */
const noon = (year: number, month: number, day: number) => new Date(year, month - 1, day, 12).getTime();
const TODAY = noon(2026, 12, 16);
const status = (code: number) => (error: unknown) => error instanceof HiveError && error.status === code;

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-ui-usage-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => { try { hive.db.close(); } catch { /* closed by the test */ } rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  /** A batch from a page that heard the current setting. */
  const count = (counts: Record<string, number>, at = TODAY) =>
    hive.uiUsage.record(human, { counts, revision: hive.uiUsage.policy().revision }, at);
  return { dir, hive, human, count, app: createApp(hive) };
}
const rows = (hive: Hive) => (snapshotTables(hive, ["ui_usage"]).ui_usage as Array<{ day: string; event: string; count: number }>)
  .sort((a, b) => a.day.localeCompare(b.day) || a.event.localeCompare(b.event));

test("usage days are local calendar days, moved by calendar days across DST", () => {
  assert.equal(usageDay(TODAY), "2026-12-16");
  assert.equal(usageDay(new Date(2026, 0, 1, 0, 0, 1)), "2026-01-01");
  assert.equal(usageDayBefore(TODAY, 0), "2026-12-16");
  assert.equal(usageDayBefore(TODAY, 90), "2026-09-17");
  // From just after midnight across a 23- or 25-hour day, never the same day twice nor one skipped.
  const days = Array.from({ length: 400 }, (_, i) => usageDayBefore(new Date(2026, 11, 31, 0, 30).getTime(), i));
  assert.equal(new Set(days).size, 400);
  assert.equal(days.at(-1), "2025-11-27");
});

test("a batch adds to today's count of each catalog event and drops names the catalog does not have", t => {
  const { hive, count } = fixture(t);
  assert.deepEqual(count({ "screen.search": 2, "action.message.copy-link": 1 }), { recorded: 3 });
  assert.deepEqual(count({ "screen.search": 1, "screen.gone": 5, "#general": 1 }), { recorded: 1 });
  assert.deepEqual(count({ "screen.search": 4 }, noon(2026, 12, 17)), { recorded: 4 });
  assert.deepEqual(rows(hive), [
    { day: "2026-12-16", event: "action.message.copy-link", count: 1 },
    { day: "2026-12-16", event: "screen.search", count: 3 },
    { day: "2026-12-17", event: "screen.search", count: 4 },
  ], "one row per day and event; no unknown name is stored");
  assert.deepEqual(count({}), { recorded: 0 });
});

test("only Human counts, and only well-formed batches", t => {
  const { hive, human } = fixture(t);
  const brain = hive.identity.join({ role: "brain" }).agent;
  assert.throws(() => hive.uiUsage.record(brain, { counts: { "screen.search": 1 }, revision: 0 }), status(403));
  assert.throws(() => hive.uiUsage.setEnabled(brain, false), status(403));
  for (const bad of [null, {}, { counts: [] }, { counts: { "screen.search": 1 } }, { counts: { "screen.search": 1 }, revision: -1 },
    { counts: { "screen.search": 1 }, revision: 0.5 }, { counts: { "screen.search": 1 }, revision: "0" },
    ...[{ "screen.search": 0 }, { "screen.search": 1.5 }, { "screen.search": UI_USAGE_MAX_BATCH_COUNT + 1 }, { "": 1 },
      { ["x".repeat(81)]: 1 }, Object.fromEntries(Array.from({ length: UI_EVENTS.length + 1 }, (_, i) => [`e${i}`, 1]))]
      .map(counts => ({ counts, revision: 0 })),
    { counts: { "screen.search": 1 }, revision: 0, text: "hello" }]) {
    assert.throws(() => hive.uiUsage.record(human, bad, TODAY), status(400), JSON.stringify(bad).slice(0, 80));
  }
  assert.deepEqual(rows(hive), []);
});

test("off, nothing is counted and what was counted stays; on again, counting resumes", t => {
  const { hive, human, count } = fixture(t);
  assert.deepEqual(hive.uiUsage.policy(), { enabled: true, revision: 0 }, "on by default");
  count({ "screen.search": 2 });
  assert.deepEqual(hive.uiUsage.setEnabled(human, false), { enabled: false, revision: 1 });
  assert.deepEqual(count({ "screen.search": 5, "screen.channel": 1 }), { recorded: 0 });
  assert.deepEqual(rows(hive), [{ day: "2026-12-16", event: "screen.search", count: 2 }]);
  assert.equal(hive.uiUsage.report(28, TODAY).enabled, false);
  assert.deepEqual(hive.uiUsage.setEnabled(human, true), { enabled: true, revision: 2 });
  count({ "screen.search": 1 });
  assert.deepEqual(rows(hive), [{ day: "2026-12-16", event: "screen.search", count: 3 }]);
});

test("every change is announced; a batch counted under another revision of the setting is dropped", t => {
  const { hive, human } = fixture(t);
  const heard: UiUsagePolicy[] = [];
  hive.bus.on("ui-usage", policy => heard.push(policy));
  const batch = (revision: number) => hive.uiUsage.record(human, { counts: { "screen.search": 1 }, revision }, TODAY);
  // Two windows heard revision 0. The first turns the counter off and on again before the second sends what it counted
  // meanwhile: the server keeps none of it, though the counter is on when the batch arrives.
  hive.uiUsage.setEnabled(human, false);
  hive.uiUsage.setEnabled(human, true);
  assert.deepEqual(heard, [{ enabled: false, revision: 1 }, { enabled: true, revision: 2 }]);
  assert.deepEqual([batch(0), batch(1), batch(3)], [{ recorded: 0 }, { recorded: 0 }, { recorded: 0 }]);
  assert.deepEqual(rows(hive), []);
  assert.deepEqual(batch(2), { recorded: 1 }, "a window that heard the change counts again");
  // The same setting again changes nothing and announces nothing.
  assert.deepEqual(hive.uiUsage.setEnabled(human, true), { enabled: true, revision: 2 });
  assert.equal(heard.length, 2);
  assert.deepEqual(batch(2), { recorded: 1 });
});

test("the report lists every catalog event over the window, used or not, most used first", t => {
  const { hive, human, count } = fixture(t);
  const empty = hive.uiUsage.report(28, TODAY);
  assert.deepEqual({ ...empty, events: empty.events.length },
    { enabled: true, days: 28, from: "2026-11-19", to: "2026-12-16", since: null, events: UI_EVENTS.length });
  assert.ok(empty.events.every(row => row.count === 0 && row.days === 0));
  count({ "screen.channel": 3, "screen.search": 1 }, noon(2026, 11, 1));
  count({ "screen.channel": 5 }, noon(2026, 11, 19));
  count({ "screen.channel": 2, "action.dm.close": 4 });
  // A name a later release removed from the catalog keeps its stored counts and is listed after its count.
  insertRows(hive, "ui_usage", [{ day: "2026-12-10", event: "screen.retired", count: 3 }]);
  const report = hive.uiUsage.report(28, TODAY);
  assert.equal(report.since, "2026-11-01", "the first day anything was counted, even before the window");
  assert.deepEqual(report.events.slice(0, 3), [
    { event: "screen.channel", count: 7, days: 2 },
    { event: "action.dm.close", count: 4, days: 1 },
    { event: "screen.retired", count: 3, days: 1 },
  ], "counts of days before the window are left out");
  assert.equal(report.events.length, UI_EVENTS.length + 1);
  assert.deepEqual(report.events.find(row => row.event === "screen.search"), { event: "screen.search", count: 0, days: 0 });
  const zeros = report.events.slice(3).map(row => row.event);
  assert.deepEqual(zeros, [...zeros].sort(), "unused events follow by name");
  assert.deepEqual(hive.uiUsage.report(1, TODAY).events.slice(0, 2).map(row => [row.event, row.count]),
    [["action.dm.close", 4], ["screen.channel", 2]]);
  for (const days of [0, 91, 1.5, Number.NaN]) assert.throws(() => hive.uiUsage.report(days, TODAY), status(400));

  const lines = formatUiUsageReport(report);
  assert.equal(lines[0], "UI usage, 2026-11-19 to 2026-12-16 (28 days): counter on; counting since 2026-11-01.");
  assert.deepEqual(lines.slice(1, 5), ["count  days  event", "    7     2  screen.channel", "    4     1  action.dm.close",
    "    3     1  screen.retired (no longer counted)"]);
  assert.equal(lines.length, 2 + report.events.length);
  hive.uiUsage.setEnabled(human, false);
  assert.equal(formatUiUsageReport(hive.uiUsage.report(1, TODAY))[0],
    "UI usage, 2026-12-16 to 2026-12-16 (1 day): counter off (turn it on in Settings); counting since 2026-11-01.");
});

test("maintenance deletes counts older than 90 days, whatever the log retention window", t => {
  const { hive, count } = fixture(t);
  for (const at of [noon(2026, 9, 16), noon(2026, 9, 17), noon(2026, 12, 15)]) count({ "screen.search": 1 }, at);
  assert.equal(hive.uiUsage.prune(TODAY), 1);
  assert.deepEqual(rows(hive).map(row => row.day), ["2026-09-17", "2026-12-15"], "90 days before today is still kept");
  count({ "screen.search": 1 }, noon(2026, 1, 1));
  // HIVEMIND_RETENTION_DAYS=0 turns off log retention, not the counter's own window.
  assert.equal(runMaintenance(hive, { retentionDays: 0, now: TODAY }).uiUsage, 1);
  assert.deepEqual(rows(hive).map(row => row.day), ["2026-09-17", "2026-12-15"]);
  assert.equal(runMaintenance(hive, { retentionDays: 30, now: noon(2027, 3, 15) }).uiUsage, 1);
  assert.deepEqual(rows(hive).map(row => row.day), ["2026-12-15"]);
});

test("the UI posts batches and turns the counter off and on; the snapshot carries the setting", async t => {
  const { hive, app } = fixture(t);
  const post = (body: unknown) => app.request("/api/ui/usage", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body) });
  const snapshot = async () => (await (await app.request("/api/ui/snapshot")).json() as { uiUsage: UiUsagePolicy }).uiUsage;
  assert.deepEqual(await snapshot(), { enabled: true, revision: 0 });
  const posted = await post({ counts: { "screen.needs-you": 2, "screen.unknown": 1 }, revision: 0 });
  assert.equal(posted.status, 200);
  assert.deepEqual(await posted.json(), { recorded: 2 });
  assert.equal(hive.uiUsage.report(1).events[0]!.event, "screen.needs-you");
  const refused = await post({ counts: { "screen.search": 1 }, revision: 0, body: "never-echo-this" });
  assert.equal(refused.status, 400);
  assert.ok(!(await refused.text()).includes("never-echo-this"));
  assert.equal((await post({ counts: { "screen.search": -1 }, revision: 0 })).status, 400);
  // An agent's bearer token never reaches Human's routes.
  const brain = hive.identity.join({ role: "brain" });
  assert.equal((await app.request("/api/ui/usage", { method: "POST", headers: { authorization: `Bearer ${brain.token}`,
    "content-type": "application/json" }, body: JSON.stringify({ counts: { "screen.search": 1 }, revision: 0 }) })).status, 403);

  const off = await app.request("/api/ui/settings/ui-usage", { method: "DELETE" });
  assert.deepEqual(await off.json(), { enabled: false, revision: 1 });
  assert.deepEqual(await snapshot(), { enabled: false, revision: 1 });
  assert.deepEqual(await (await post({ counts: { "screen.search": 1 }, revision: 1 })).json(), { recorded: 0 });
  assert.deepEqual(await (await app.request("/api/ui/settings/ui-usage", { method: "POST" })).json(), { enabled: true, revision: 2 });
  assert.deepEqual(await snapshot(), { enabled: true, revision: 2 });
  assert.deepEqual(rows(hive).map(row => [row.event, row.count]), [["screen.needs-you", 2]]);
});

/** Every file of `dir` with its bytes' hash, folders listed by name. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name), name = path.relative(dir, full);
      if (entry.isDirectory()) { out[`${name}/`] = "dir"; visit(full); }
      else out[name] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  };
  visit(dir);
  return out;
}

test("hivemind usage reads the hive read only: it never upgrades it nor cleans the home", t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "hive-ui-usage-read-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "hive.db");
  assert.equal(readUiUsageReport(file, 28, TODAY), null, "no database yet: nothing to read, and none is created");
  assert.deepEqual(readdirSync(home), []);
  // A stopped schema-57 home, as the previous release left it: projects, agents, and the legacy identity folders that
  // only opening a Hive removes.
  const before = MIGRATIONS.find(m => m.name === "ui_usage")!.version - 1;
  const db = new DatabaseSync(file);
  applyMigrations(db, { target: before });
  db.exec("PRAGMA journal_mode = WAL");
  db.prepare("INSERT INTO projects(id, slug, name, worktree, created_at) VALUES ('p1', 'acme', 'Acme', '/tmp/acme', 1)").run();
  db.close();
  for (const legacy of ["identities", "identities-v2"]) {
    mkdirSync(path.join(home, legacy));
    writeFileSync(path.join(home, legacy, "ada.json"), "{}");
  }
  const files = tree(home);
  assert.equal(readUiUsageReport(file, 28, TODAY), null, "an older hive has no counter to read");
  const after = tree(home);
  // SQLite may leave the empty -wal and -shm files of a read-only connection; the database itself is the same bytes.
  for (const name of ["hive.db-wal", "hive.db-shm"]) if (!(name in files)) delete after[name];
  assert.deepEqual(after, files, "the database and the legacy folders are untouched");
  const reopened = new DatabaseSync(file, { readOnly: true });
  assert.equal(schemaVersion(reopened), before, "the previous release still opens it");
  reopened.close();

  // Once a server with the counter has upgraded the hive, it reads the counts, beside a running server too.
  const hive = new Hive(file);
  t.after(() => { try { hive.db.close(); } catch { /* closed */ } });
  hive.uiUsage.record(hive.identity.getAgent("human"), { counts: { "screen.search": 3 }, revision: 0 }, TODAY);
  const report = readUiUsageReport(file, 7, TODAY)!;
  assert.deepEqual([report.days, report.enabled, report.since, report.events[0]], [7, true, "2026-12-16",
    { event: "screen.search", count: 3, days: 1 }]);
  assert.throws(() => readUiUsageReport(file, 91, TODAY), status(400));
  hive.uiUsage.setEnabled(hive.identity.getAgent("human"), false);
  assert.equal(readUiUsageReport(file, 7, TODAY)!.enabled, false);
  assert.equal(existsSync(path.join(home, "identities")), false, "the server, not the report, removed the legacy folders");
});
