import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Hive } from "./hive.ts";
import { queryPlan, seedChannels, seedMessageBacklog } from "./test-fixtures.ts";

// #478: the statements the server runs on every sweep, snapshot and page read through their indexes. Each plan is of
// the statement the service itself prepared, so a query edited out of its index's shape fails here.
const contract = { objective: "Ship the parser.", scope: [], nonGoals: [], acceptanceCriteria: ["Tests pass."], dependencies: [], evidenceSeqs: [] };

type Call = { sql: string; args: SQLInputValue[] };

function setup(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-hot-plans-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => { hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" });
  const worker = hive.identity.join({ role: "worker", seniority: "mid", project: brain.agent.project! }).agent;
  const room = hive.channels.createChannel(brain.agent, { name: "parser", type: "private", memberNames: [worker.name] });
  const task = hive.tasks.assign(brain.agent, { requestId: "task", worker: worker.name, channel: room.id, contract }).task;
  const job = hive.jobs.resolve(brain.agent, { title: "Parser" }, randomUUID());
  return { hive, human, brain, worker, task, job };
}

/** Runs `work` and returns every statement it executed, with its arguments. */
function statements(t: TestContext, hive: Hive, work: () => void): Call[] {
  const calls: Call[] = [];
  const prepare = hive.db.prepare.bind(hive.db);
  const mock = t.mock.method(hive.db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    for (const method of ["all", "get", "run"] as const) {
      const original = statement[method].bind(statement);
      Object.defineProperty(statement, method, { value: (...args: SQLInputValue[]) => { calls.push({ sql, args }); return original(...args); } });
    }
    return statement;
  });
  try { work(); } finally { mock.mock.restore(); }
  return calls;
}

function planOf(hive: Hive, calls: Call[], fragment: string): string {
  const call = calls.find(c => c.sql.includes(fragment));
  assert.ok(call, `a statement with ${fragment}`);
  return queryPlan(hive, call.sql, call.args);
}

/**
 * How the plan names an index on expressions that covers the query. SQLite reports it as such from 3.48 ("Improved
 * EXPLAIN QUERY PLAN output for covering indexes"), and says only INDEX before for the same use of the same index: from
 * 3.48 a plan that also reads the table (USING INDEX) fails.
 */
function coveringExpressionIndex(index: string): string {
  const [major, minor] = (process.versions.sqlite ?? "0.0").split(".").map(Number);
  return `USING ${major! > 3 || minor! >= 48 ? "COVERING " : "(?:COVERING )?"}INDEX ${index}`;
}

test("open-task reads walk the task_open index: work status and Needs you", t => {
  const { hive } = setup(t);
  const calls = statements(t, hive, () => { hive.tasks.workStatus(); hive.needsYou.refresh(); });
  const work = planOf(hive, calls, "AS block_reason");
  assert.match(work, /^SCAN t USING INDEX task_open$/m);
  assert.doesNotMatch(work, /TEMP B-TREE/, "the index gives the newest first");
  assert.match(planOf(hive, calls, "json_object('at', m.created_at"), /^SCAN t USING INDEX task_open$/m);
});

test("the Tasks page walks idx_task_updated_page newest first, with or without a project", t => {
  const { hive, human, brain } = setup(t);
  for (const scope of [{}, { projectId: brain.agent.projectId! }]) {
    const calls = statements(t, hive, () => { hive.taskViews.list(human, scope); });
    const page = planOf(hive, calls, "CROSS JOIN channels c");
    assert.match(page, new RegExp(`^SCAN t ${coveringExpressionIndex("idx_task_updated_page")}$`, "m"));
    assert.doesNotMatch(page, /TEMP B-TREE/);
  }
});

test("a timeline reads its trace's candidates by index, never every message", t => {
  const { hive, human, task } = setup(t);
  const calls = statements(t, hive, () => { hive.timeline.traceForTask(human, task.id); });
  const fragment = "m.id IN (SELECT message_id FROM message_provenance";
  const trace = planOf(hive, calls, fragment);
  assert.doesNotMatch(calls.find(c => c.sql.includes(fragment))!.sql, /\?\d/,
    "anonymous parameters only: Node 22.13's positional binding skips numbered ones (?1)");
  assert.match(trace, /SEARCH m USING INDEX sqlite_autoindex_messages_1 \(id=\?\)/);
  assert.match(trace, /SEARCH message_provenance USING COVERING INDEX timeline_trace_created \(trace_id=\?\)/);
  assert.match(trace, /SEARCH messages USING (?:COVERING )?INDEX idx_messages_thread_author_seq \(thread_id=\?\)/);
  assert.doesNotMatch(trace, /SCAN m$/m);
});

test("agent lookups read the live agents' indexes: token, roster and name", t => {
  const { hive, brain } = setup(t);
  const calls = statements(t, hive, () => {
    hive.identity.agentByToken(brain.token);
    hive.identity.listAgents();
    hive.identity.findAgentByName(brain.agent.name.toUpperCase());
  });
  assert.match(planOf(hive, calls, "WHERE token_hash = ?"), /SEARCH agents USING INDEX idx_agents_token \(token_hash=\?\)/);
  const roster = planOf(hive, calls, "ORDER BY a.role, a.seniority, a.name");
  assert.match(roster, /SCAN a USING INDEX idx_agents_live/);
  assert.doesNotMatch(roster, /TEMP B-TREE/);
  assert.match(planOf(hive, calls, "WHERE lower(name) = lower(?)"), /SEARCH agents USING INDEX idx_agents_lname \(<expr>=\?\)/);
});

test("a job's task states are read from idx_tasks_job_state alone", t => {
  const { hive, human, job } = setup(t);
  const states = planOf(hive, statements(t, hive, () => { hive.jobs.get(human, job.id); }), "FROM task_records WHERE job_id=?");
  assert.match(states, new RegExp(`SEARCH task_records ${coveringExpressionIndex("idx_tasks_job_state")} \\(job_id=\\?\\)`));
});

test("#540: the activity sweep picks every inbox's messages together from the channel index, and reads them by seq", t => {
  const { hive, brain, worker } = setup(t);
  hive.messages.postMessage(brain.agent, { channel: hive.channels.openDm(brain.agent, worker.name).id, body: "One more thing." });
  const calls = statements(t, hive, () => { hive.activity.sweep(); });
  const inboxes = planOf(hive, calls, "json_group_array(seq)");
  assert.match(inboxes, /SEARCH a USING INDEX sqlite_autoindex_agents_1 \(id=\?\)/);
  assert.match(inboxes, /SEARCH cm USING COVERING INDEX idx_channel_members_agent_channel \(agent_id=\?\)/);
  assert.match(inboxes, /SEARCH mail USING COVERING INDEX idx_messages_unread_cover \(channel_id=\? AND seq>\?\)/);
  assert.match(inboxes, /SEARCH d USING INDEX inbox_agent_receipts \(agent_id=\? AND acknowledged_at=\?\)/);
  assert.doesNotMatch(inboxes, /TEMP B-TREE/, "a window is picked in index order, never sorted");
  const headers = planOf(hive, calls, "WITH actors AS MATERIALIZED");
  assert.match(headers, /SEARCH mail USING INTEGER PRIMARY KEY \(rowid=\?\)/);
  assert.doesNotMatch(headers, /SCAN (?:messages|mail)\b/);
});

test("#540: with a hive's statistics and others' chatter after every cursor, each inbox is still picked from its channels' index", t => {
  const { hive, brain, worker } = setup(t);
  hive.messages.postMessage(brain.agent, { channel: hive.channels.openDm(brain.agent, worker.name).id, body: "One more thing." });
  // A busy channel nobody swept is in, all of it after every cursor. Analyzed, the seq range looks cheaper to SQLite than
  // one agent's channels, and a membership looked up per message would read it all, for every agent.
  const [noise] = seedChannels(hive, [{ name: "noise", projectId: brain.agent.projectId!, createdBy: brain.agent.id, members: [] }]);
  seedMessageBacklog(hive, { channelId: noise!, authorId: brain.agent.id, count: 20_000, idPrefix: "noise-" });
  hive.storage.analyze(["agents", "channel_members", "messages", "inbox_deliveries"], 100_000);
  const calls = statements(t, hive, () => { hive.activity.sweep(); });
  const inboxes = planOf(hive, calls, "json_group_array(seq)");
  assert.match(inboxes, /SEARCH cm USING COVERING INDEX idx_channel_members_agent_channel \(agent_id=\?\)\n.*SEARCH mail USING COVERING INDEX idx_messages_unread_cover \(channel_id=\? AND seq>\?\)/,
    "each agent's memberships, then each channel's messages after its cursor");
  assert.doesNotMatch(inboxes, /rowid>|CORRELATED LIST SUBQUERY/);
});
