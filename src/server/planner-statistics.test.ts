import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Hive } from "./hive.ts";
import { ANALYSIS_ROW_LIMIT, ANALYZED_TABLES, runMaintenance } from "./maintenance.ts";
import { OPTIMIZE_ANALYSIS_LIMIT } from "./storage.ts";
import { countRows, inTransaction, optimizePlan, plannerStatistics, pragmaValue, queryPlan, recordStatements, seedPlannerStatistics,
  type PlannerStatistic } from "./test-fixtures.ts";

function tempHive(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-planner-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => { hive.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" }).agent;
  const workers = Array.from({ length: 6 }, () => hive.identity.join({ role: "worker", seniority: "mid" }).agent);
  for (const worker of workers) hive.messages.postMessage(brain, { channel: "general", body: `hello ${worker.name}`, recipients: [worker.name] });
  hive.messages.postMessage(brain, { channel: "general", body: "@human a question" });
  return { hive, human, brain, workers };
}

/** The rows SQLite believes a table has: the first number of each index's stat, the largest (partial indexes hold fewer). */
const rowsBelieved = (stats: Record<string, string>) => Math.max(...Object.values(stats).map(stat => Number(stat.split(" ")[0])));

test("maintenance refreshes the statistics of the small hot tables that PRAGMA optimize leaves stale", t => {
  const { hive } = tempHive(t);
  runMaintenance(hive, { retentionDays: 30 });
  const agents = countRows(hive, "agents");
  // Statistics 3x off, as after the table grew since its last analysis: PRAGMA optimize waits for a tenfold drift.
  const stale = Object.entries(plannerStatistics(hive, "agents"))
    .map(([index, stat]): PlannerStatistic => [ "agents", index || null, stat.replace(/^\d+/, String(agents * 3)) ]);
  assert.ok(stale.length > 1, "the fixture's agents table has analyzed indexes");
  seedPlannerStatistics(hive, stale);
  hive.storage.optimize();
  assert.equal(rowsBelieved(plannerStatistics(hive, "agents")), agents * 3, "PRAGMA optimize alone keeps the stale statistics");

  const statements = recordStatements(hive, () => runMaintenance(hive, { retentionDays: 30 }));
  // PRAGMA optimize lists only messages, which is skipped: the hot tables alone are analyzed, by name.
  assert.deepEqual(statements.filter(sql => /\bANALYZE\b|analysis_limit|PRAGMA optimize/i.test(sql)), [
    "PRAGMA optimize(65535)", "PRAGMA analysis_limit", `PRAGMA analysis_limit = ${ANALYSIS_ROW_LIMIT}`,
    ...ANALYZED_TABLES.map(table => `ANALYZE "${table}"`), "PRAGMA analysis_limit = 0"]);
  assert.equal(rowsBelieved(plannerStatistics(hive, "agents")), agents, "the targeted ANALYZE refreshed them");
});

test("maintenance analyzes what PRAGMA optimize would, within its row limit, except messages: neither missing nor tenfold stale", t => {
  const { hive, human } = tempHive(t);
  // A new hive: no table has statistics yet, and PRAGMA optimize would analyze messages with the others.
  assert.deepEqual(plannerStatistics(hive, "messages"), {});
  const first = optimizePlan(hive);
  assert.ok(first.includes("messages"), first.join(", "));
  const others = first.filter(table => table !== "messages" && !ANALYZED_TABLES.includes(table as never));
  assert.ok(others.length > 0, "the plan has tables besides messages and the hot ones");
  const statements = recordStatements(hive, () => runMaintenance(hive, { retentionDays: 30 }));
  assert.deepEqual(statements.filter(sql => /\bANALYZE\b|analysis_limit/i.test(sql)).slice(0, others.length + 3), [
    "PRAGMA analysis_limit", `PRAGMA analysis_limit = ${OPTIMIZE_ANALYSIS_LIMIT}`, ...others.map(table => `ANALYZE "${table}"`), "PRAGMA analysis_limit = 0"]);
  assert.equal(OPTIMIZE_ANALYSIS_LIMIT, 2000, "PRAGMA optimize's own limit");
  for (const table of others) assert.notDeepEqual(plannerStatistics(hive, table), {}, table);
  assert.deepEqual(plannerStatistics(hive, "messages"), {}, "the first pass leaves messages without statistics");
  assert.deepEqual(optimizePlan(hive), ["messages"], "everything else is analyzed");

  // Statistics a hundred times off, which the connection plans with: PRAGMA optimize would analyze messages again.
  const believed = countRows(hive, "messages") * 100;
  const seeded = LARGE_HIVE.filter(([table]) => table === "messages")
    .map(([table, index, stat]): PlannerStatistic => [table, index, stat.replace(/^\d+/, String(believed))]);
  seedPlannerStatistics(hive, seeded);
  hive.reads.readSnapshot(human);
  assert.ok(optimizePlan(hive).includes("messages"), "tenfold stale and used");
  const stale = plannerStatistics(hive, "messages");
  assert.equal(rowsBelieved(stale), believed);
  runMaintenance(hive, { retentionDays: 30 });
  assert.deepEqual(plannerStatistics(hive, "messages"), stale, "a later pass keeps them as they are");
});

test("a targeted ANALYZE keeps the connection's analysis limit and never runs inside a transaction", t => {
  const { hive } = tempHive(t);
  hive.storage.analyze(["agents"], 7);
  assert.equal(pragmaValue(hive, "analysis_limit"), 0);
  assert.ok(Object.keys(plannerStatistics(hive, "agents")).length > 0);
  assert.throws(() => inTransaction(hive, () => hive.storage.analyze(["agents"], 7)), /outside a transaction/);
  assert.throws(() => hive.storage.analyze(["agents"], 0), /positive row limit/);
});

/**
 * Planner statistics shaped like a large real hive after maintenance (about 180k messages, 4.7k agents and
 * channels, 4.6k launch requests): the small hot tables freshly analyzed, `messages` as PRAGMA optimize left it.
 * Numbers rounded to two digits; indexes a later migration drops are ignored by SQLite.
 */
const LARGE_HIVE: readonly PlannerStatistic[] = [
  ["agents", "idx_agents_claim", "0 0"], ["agents", "idx_agents_project_role", "4700 81 51"], ["agents", "idx_agents_role", "4700 130"],
  ["agents", "idx_agents_template", "4600 34"], ["agents", "sqlite_autoindex_agents_1", "4700 1"], ["agents", "sqlite_autoindex_agents_2", "4700 1"],
  ["attachments", "idx_attachments_message", "620 1"], ["attachments", "idx_attachments_sha256", "620 2"],
  ["attachments", "sqlite_autoindex_attachments_1", "620 1"],
  ["channel_archives", "sqlite_autoindex_channel_archives_1", "270 1"],
  ["channel_members", "idx_channel_members_agent_channel", "9500 100 1"], ["channel_members", "sqlite_autoindex_channel_members_1", "9500 3 1"],
  ["channels", "idx_channels_project_type_name", "4800 130 45 1"], ["channels", "sqlite_autoindex_channels_1", "4800 1"],
  ["inbox_deliveries", "inbox_agent_receipts", "22000 16 1"], ["inbox_deliveries", "inbox_one_pending", "79 1"],
  ["inbox_deliveries", "sqlite_autoindex_inbox_deliveries_1", "22000 1"],
  ["inbox_receipts", "sqlite_autoindex_inbox_receipts_1", "42000 250 1"],
  ["inbox_sessions", "sqlite_autoindex_inbox_sessions_1", "1100 3 1"], ["inbox_sessions", "sqlite_autoindex_inbox_sessions_2", "1100 3 1"],
  ["launch_requests", "idx_launch_requests_agent", "4600 1 1"], ["launch_requests", "idx_launch_requests_state", "4600 100 1"],
  ["launch_requests", "idx_launch_task_worker", "4600 1 1 1"], ["launch_requests", "sqlite_autoindex_launch_requests_1", "4600 1"],
  ["launcher_commands", "idx_launcher_commands_queue", "9200 200 1"], ["launcher_commands", "sqlite_autoindex_launcher_commands_1", "9200 1"],
  ["message_reads", "message_reads_message", "11000 1"], ["message_reads", "sqlite_autoindex_message_reads_1", "11000 1300 1"],
  ["messages", "idx_messages_channel_seq", "66000 20 1"], ["messages", "idx_messages_channel_thread_seq", "66000 20 10 1"],
  ["messages", "idx_messages_thread", "66000 36"], ["messages", "idx_messages_thread_author_seq", "66000 36 12 1"],
  ["messages", "idx_messages_unread_cover", "66000 20 1 1 1 1 1 1"], ["messages", "sqlite_autoindex_messages_1", "66000 1"],
  ["projects", "sqlite_autoindex_projects_1", "3 1"], ["projects", "sqlite_autoindex_projects_2", "3 1"],
  ["reactions", "sqlite_autoindex_reactions_1", "320 1 1 1"], ["reads", "sqlite_autoindex_reads_1", "6 6 1"],
  ["task_events", "idx_task_events_assignee", "6500 2"], ["task_events", "sqlite_autoindex_task_events_1", "37000 1"],
  ["task_events", "sqlite_autoindex_task_events_2", "37000 6 1"], ["task_events", "task_event_task", "37000 8"],
  ["task_records", "idx_task_updated_page", "4800 1 1"], ["task_records", "idx_tasks_job", "4800 7"],
  ["task_records", "sqlite_autoindex_task_records_1", "4800 1"], ["task_records", "task_assigner_handoff", "63 5 1"],
  ["task_records", "task_channel", "4800 1"], ["task_records", "task_dispatch", "4800 1 1"], ["task_records", "task_worker_handoff", "63 1 1"],
  ["threads", "idx_threads_channel", "4000 1"], ["threads", "sqlite_autoindex_threads_1", "4000 1"],
];

/** Tables too large to read whole on a timer or for every UI load. */
const LARGE_TABLES = ["messages", "launch_requests", "launcher_commands", "task_events", "message_reads", "inbox_deliveries", "inbox_receipts"];

/** The names a statement's plan may give each large table: the table itself and its aliases. */
function largeTableNames(sql: string): Set<string> {
  const names = new Set<string>();
  for (const table of LARGE_TABLES) {
    for (const match of sql.matchAll(new RegExp(`\\b${table}\\b(?:\\s+(?:AS\\s+)?(\\w+))?`, "gi"))) {
      names.add(table);
      const alias = match[1];
      if (alias && !/^(?:ON|WHERE|JOIN|LEFT|INNER|CROSS|SET|USING|GROUP|ORDER|LIMIT|AND|OR|VALUES|INDEXED|NOT)$/i.test(alias)) names.add(alias);
    }
  }
  return names;
}

// Maintenance never analyzes messages: a hive keeps the statistics it has or, if new, none.
for (const messages of ["as a large hive has them", "none"] as const) {
  test(`with a large hive's statistics (messages: ${messages}), the sweeps and the Human's snapshot read large tables only through an index`, t => {
    const { hive, human } = tempHive(t);
    seedPlannerStatistics(hive, messages === "none" ? LARGE_HIVE.filter(([table]) => table !== "messages") : LARGE_HIVE);
    if (messages === "none") assert.deepEqual(plannerStatistics(hive, "messages"), {});
    // What `serve` runs every 15 seconds, and what every open web UI loads.
    const sweepExpired = recordStatements(hive, () => hive.launcherQueue.sweepExpired());
    const statements = [...sweepExpired, ...recordStatements(hive, () => {
      hive.identity.sweepPresence();
      hive.activity.sweep();
      hive.needsYou.refresh();
      hive.reads.readSnapshot(human);
      hive.channels.listChannels(human);
      hive.tasks.workStatus();
    })];
    const plans = new Map([...new Set(statements)].filter(sql => /^\s*(?:WITH|SELECT|UPDATE|DELETE|INSERT)\b/i.test(sql))
      .map(sql => [sql, queryPlan(hive, sql)] as const));
    assert.ok(plans.size > 10, "the hot paths were recorded");

    // The launch sweep searches the state index instead of reading every launch request (in request order, as before).
    assert.deepEqual(sweepExpired.map(sql => queryPlan(hive, sql)), [
      "SEARCH launch_requests USING INDEX idx_launch_requests_state (state=?)\nUSE TEMP B-TREE FOR ORDER BY"]);
    // Unread counts per channel come from the covering index alone, each channel from its read floor up to the newest
    // seq the snapshot saw (#538).
    const unreadCounts = [...plans].filter(([sql]) => /\) AS walk\b/.test(sql));
    assert.ok(unreadCounts.length > 0, "the snapshot counts unread messages");
    for (const [, plan] of unreadCounts) assert.match(plan, /USING COVERING INDEX idx_messages_unread_cover \(channel_id=\? AND seq>\? AND seq<\?\)/);

    const scans = [...plans].flatMap(([sql, plan]) => {
      const large = largeTableNames(sql);
      return plan.split("\n").filter(step => { const name = /^SCAN (\w+)/.exec(step)?.[1]; return name !== undefined && large.has(name); })
        .map(step => `${step}  <=  ${sql.replace(/\s+/g, " ").slice(0, 120)}`);
    });
    assert.deepEqual(scans, []);
  });
}
