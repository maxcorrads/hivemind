import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { SQLInputValue } from "node:sqlite";
import { parseSearchQuery } from "../shared/search-query.ts";
import type { Agent } from "../shared/types.ts";
import { Hive } from "./hive.ts";
import { startSearchIndexBackfill } from "./maintenance.ts";
import { ftsMatchExpression, SEARCH_SCAN_SCOPE, SEARCH_SHORT_WINDOW } from "./services/message-search.ts";
import { deleteRows, insertRows, legacySearchSeqs, listRows, queryPlan, resetSearchIndex, searchIndexSeqs, seedMessages, seedPlannerStatistics, updateRows,
  type PlannerStatistic } from "./test-fixtures.ts";

// docs/search.md: the FTS5 index only narrows which messages the exact check runs on, so search must return what
// the LIKE search before it returned. `legacySearch` is that search, verbatim, as the oracle.

function setup(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-search-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  t.after(() => { hive.close(); rmSync(dir, { recursive: true, force: true }); });
  return hive;
}

function legacySearch(hive: Hive, actor: Agent, projectId: string, q: string, beforeSeq: number | undefined, limit: number): number[] {
  return legacySearchSeqs(hive, { projectId, scope: hive.channels.visibleChannelScope(actor), tokens: parseSearchQuery(q),
    before: beforeSeq && beforeSeq > 0 ? beforeSeq : Number.MAX_SAFE_INTEGER, limit }).slice(0, limit);
}

/** A small hive with every kind of match: bodies, names, mentions, attachments, reactions, seqs and other projects. */
async function corpus(hive: Hive) {
  const human = hive.identity.getAgent("human");
  const brain = hive.identity.join({ role: "brain" }).agent;
  const worker = hive.identity.join({ role: "worker", seniority: "mid" }).agent;
  const other = hive.projects.createProject(human, { name: "Elsewhere", slug: "elsewhere" });
  const stranger = hive.identity.join({ role: "brain", project: "elsewhere" }).agent;
  const secret = hive.channels.createChannel(brain, { name: "deploy-secret", type: "private", memberNames: [] });
  const dm = hive.channels.openDm(brain, worker.name);
  const post = (actor: Agent, channel: string, body: string, extra: { threadId?: string; attachmentIds?: string[] } = {}) =>
    hive.messages.postMessage(actor, { channel, body, ...extra });
  const bodies = [
    "Deploy the OAuth fix to staging", "deploy-script failed: ENOENT /var/log/hive.log", "Perché non funziona? Città, perche, PERCHÉ",
    "naïve café résumé, CAFÉ", "searchMessages() in src/server/services/message-queries.ts", "100% done_with_tests \\ backslash",
    `quote "inside" and * star AND OR NOT NEAR(a b) body:names ^caret -minus (paren)`, "issue #460 and #4601, PR 1234",
    "✅ done", "ok", "CI green", "a", "日本語のテキスト", "🚀 launch at 10:30", `${"filler ".repeat(300)}needle at the end`,
    "Kenntnis ÜBER über", "tab\there", "line one\nline two",
  ];
  const posted = bodies.map((body, i) => post(i % 3 === 0 ? brain : i % 3 === 1 ? worker : human, "general", body));
  post(brain, "brains", `brain-only OAuth note @${human.name}`);
  post(brain, secret.id, "private oauth stash, deploy plan");
  post(brain, dm.id, `worker may see this oauth dm @${worker.name}`);
  post(worker, "general", "reply about the deploy", { threadId: posted[0]!.id });
  post(stranger, "general", "elsewhere oauth deploy must not leak");
  const file = await hive.files.createFileFromBytes(human, { name: "oauth-plan_2024.txt", mime: "text/plain", bytes: new TextEncoder().encode("plan") });
  const attached = post(human, "general", "file follows", { attachmentIds: [file.id] });
  hive.messages.toggleReaction(brain, attached.seq, "✅");
  hive.messages.toggleReaction(worker, posted[1]!.seq, "👍");
  // Raw rows: a task-style mention with no name in the body, and a body with an embedded NUL.
  const general = hive.channels.getChannel("general", brain.projectId);
  seedMessages(hive, [
    { channelId: general.id, authorId: brain.id, body: "assigned without naming anyone", mentions: [worker.id] },
    { channelId: general.id, authorId: brain.id, body: "before\u0000after the nul" },
  ]);
  // More messages than SEARCH_SCAN_SCOPE in a room the worker is not in: Human and the brain search through the
  // index, the worker (whose scope stays small) by reading its channels.
  const filler = hive.channels.createChannel(brain, { name: "filler-room", type: "private", memberNames: [] });
  const words = ["deploy", "oauth", "review", "café", "ok", "perché", "#460", "fix"];
  const seeded = seedMessages(hive, Array.from({ length: SEARCH_SCAN_SCOPE + 50 }, (_, i) => ({
    channelId: filler.id, authorId: i % 2 ? brain.id : human.id,
    body: `filler note ${i} ${words[i % words.length]}${i % 7 ? "" : " Deploy to staging"}`,
  })));
  // A seq far ahead: short terms then scan a window that holds only this one, and reach the rest through channels.
  const newest = Math.max(...seeded);
  insertRows(hive, "messages", [{ seq: newest + SEARCH_SHORT_WINDOW + 10, id: "late-message", channel_id: general.id, author_id: human.id,
    body: "late ok note", created_at: Date.now() }]);
  return { human, brain, worker, other, attached, posted, general };
}

test("search returns exactly what the LIKE search returned, for every actor, query and page", { timeout: 60_000 }, async t => {
  const hive = setup(t);
  const { human, brain, worker, attached, posted } = await corpus(hive);
  const project = hive.projects.getProject(brain.projectId!);
  const names = [human.name, brain.name, worker.name];
  const queries = [
    // Plain words, case, substrings inside words and identifiers, phrases, several terms.
    "deploy", "DEPLOY", "Deploy oauth", "ploy", "earchMess", "message-queries.ts", `"the OAuth"`, `"fix to staging"`, "oauth stash",
    "hive.log", "/var/log", "needle", "needle at the end", "filler", "zzz-no-hit", "line two", "tab\there",
    // Diacritics, non-ASCII case, other scripts, emoji.
    "perché", "PERCHÉ", "perche", "Città", "café", "CAFÉ", "cafe", "naïve", "über", "ÜBER", "日本語", "本語の", "🚀", "🚀 launch",
    // Short terms alone and with longer ones.
    "ok", "CI", "a", "e", "é", "✅", "4", "46", "#4", "ok deploy", "a deploy", "✅ done",
    // Numbers and seqs.
    "460", "4601", "1234", String(attached.seq), String(posted[3]!.seq), `${posted[2]!.seq} deploy`,
    // LIKE and FTS syntax stay literal.
    "100%", "done_with", "\\", "%", "_", "%%%", "___", `"`, `""`, `"inside"`, "*", "* star", "AND", "OR", "NOT", "NEAR(a", "body:names",
    "^caret", "-minus", "(paren)", `a"b`, "names:oauth",
    // Names: authors, channels, mentions, attachments, reactions.
    ...names, ...names.map(name => name.slice(1, 4)), "deploy-secret", "secret", "brains", "general", "oauth-plan", "plan_2024", "👍",
    "assigned", "after the nul", "before",
  ];
  for (const actor of [human, brain, worker]) {
    for (const q of queries) {
      const input = { q, project: actor.role === "human" ? project.slug : undefined, limit: 4 };
      if (parseSearchQuery(q).length === 0) {
        assert.throws(() => hive.messageQueries.searchMessages(actor, input), /Search needs a query/);
        continue;
      }
      const first = hive.messageQueries.searchMessages(actor, input);
      const expected = legacySearch(hive, actor, project.id, q, undefined, 5);
      assert.deepEqual(first.hits.map(hit => hit.seq), expected.slice(0, 4), `${actor.role} first page of ${JSON.stringify(q)}`);
      assert.equal(first.hasMore, expected.length > 4, `${actor.role} hasMore of ${JSON.stringify(q)}`);
      if (first.hasMore) {
        const before = first.hits.at(-1)!.seq;
        const next = hive.messageQueries.searchMessages(actor, { ...input, beforeSeq: before, limit: 50 });
        assert.deepEqual(next.hits.map(hit => hit.seq), legacySearch(hive, actor, project.id, q, before, 50), `${actor.role} next page of ${JSON.stringify(q)}`);
      }
    }
  }
  // Spot checks of what the oracle agreed with.
  const seqs = (actor: Agent, q: string) => hive.messageQueries.searchMessages(actor, { q, project: actor.role === "human" ? project.slug : undefined })
    .hits.map(hit => hit.seq);
  assert.ok(seqs(human, "eploy the").includes(posted[0]!.seq), "a substring inside a word matches");
  assert.ok(seqs(human, "Perché non").includes(posted[2]!.seq));
  assert.equal(seqs(human, "cafe").includes(posted[3]!.seq), false, "accents still have to be typed, as before");
  assert.equal(seqs(worker, "brain-only").length, 0, "workers do not see brains channels");
  assert.equal(seqs(human, "must not leak").length, 0, "other projects stay out");
});

test("random substrings of message bodies find the same messages as the LIKE search", { timeout: 60_000 }, async t => {
  const hive = setup(t);
  const { human, brain } = await corpus(hive);
  const project = hive.projects.getProject(brain.projectId!);
  const bodies = listRows(hive, "messages", { columns: ["body"], orderBy: "seq" })
    .map(row => [...String(row.body)].map(ch => ch < " " || ch === "\x7f" || ch === `"` ? " " : ch).join(""));
  let seed = 7;
  // 32-bit LCG in integer arithmetic (Math.imul), high bits first: an exact, well-spread sequence.
  const random = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  let indexedQueries = 0;
  const prepare = hive.db.prepare.bind(hive.db);
  t.mock.method(hive.db, "prepare", (sql: string) => { if (/messages_fts MATCH/.test(sql)) indexedQueries++; return prepare(sql); });
  const lengths = new Map<number, number>();
  for (let i = 0; i < 160; i++) {
    const chars = [...bodies[random(bodies.length)]!];
    const length = 1 + (i % 8), start = random(Math.max(1, chars.length - length));
    const q = chars.slice(start, start + length).join("").trim();
    if (!q) continue;
    lengths.set([...q].length, (lengths.get([...q].length) ?? 0) + 1);
    const quoted = q.includes(" ") ? `"${q}"` : q;
    assert.deepEqual(
      hive.messageQueries.searchMessages(human, { q: quoted, project: project.slug, limit: 50 }).hits.map(hit => hit.seq),
      legacySearch(hive, human, project.id, quoted, undefined, 50), `substring query #${i}`);
  }
  for (let length = 1; length <= 8; length++) assert.ok((lengths.get(length) ?? 0) >= 10, `queries of ${length} characters`);
  assert.ok(indexedQueries >= 80, `${indexedQueries} queries read the index`);
});

/**
 * How a plan reads `messages`: each step on it must be a point lookup, the newest-first index walk, or a range the
 * statement bounds with a LIMIT (the scope count). Anything else (a SCAN, an unbounded index range) is a full read.
 */
function messageReads(plan: string, sql: string): string[] {
  const bounded = /^SELECT COUNT\(\*\)[\s\S]*\bLIMIT \?\)$/.test(sql.trim());
  return plan.split("\n").filter(step => /\b(?:SCAN|SEARCH) (?:m|messages)\b/.test(step)).filter(step =>
    !/USING (?:INTEGER PRIMARY KEY \(rowid=\?\)|(?:COVERING )?INDEX sqlite_autoindex_messages_1 \(id=\?\))/.test(step) &&
    !(bounded && /USING (?:COVERING )?INDEX idx_messages_(?:channel_seq|unread_cover) \(channel_id=\? AND seq<\?\)/.test(step)));
}

test("a search of three characters or more reads the index, never a scan of messages", async t => {
  const hive = setup(t);
  const { human, brain, worker } = await corpus(hive);
  const project = hive.projects.getProject(brain.projectId!);
  const statements: { sql: string; args: SQLInputValue[] }[] = [];
  const prepare = hive.db.prepare.bind(hive.db);
  const mock = t.mock.method(hive.db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    if (sql.startsWith("EXPLAIN")) return statement;
    for (const method of ["all", "get", "run", "iterate"] as const) {
      const original = statement[method].bind(statement) as (...args: SQLInputValue[]) => unknown;
      Object.defineProperty(statement, method, { value: (...args: SQLInputValue[]) => { statements.push({ sql, args }); return original(...args); } });
    }
    return statement;
  });
  for (const [actor, q] of [[human, "deploy"], [brain, "oauth plan"], [human, "460 ok"], [human, `"fix to staging"`]] as const) {
    statements.length = 0;
    hive.messageQueries.searchMessages(actor, { q, project: actor.role === "human" ? project.slug : undefined });
    const indexed = statements.filter(s => /messages_fts MATCH/.test(s.sql));
    assert.equal(indexed.length, 1, `one index query for ${q}`);
    const plan = queryPlan(hive, indexed[0]!.sql, indexed[0]!.args);
    assert.match(plan, /SCAN f VIRTUAL TABLE INDEX/, q);
    assert.match(plan, /SEARCH m USING INTEGER PRIMARY KEY \(rowid=\?\)/, q);
    // Newest first straight from the index: no sort of every match, so the page stops early.
    assert.doesNotMatch(plan, /TEMP B-TREE/, q);
    assert.ok(statements.some(s => /SELECT COUNT\(\*\)/.test(s.sql)), "the scope count (a get) is among the checked statements");
    for (const statement of statements) {
      assert.deepEqual(messageReads(queryPlan(hive, statement.sql, statement.args), statement.sql), [],
        `only bounded reads of messages for ${q}: ${statement.sql}`);
    }
    const count = statements.find(s => /SELECT COUNT\(\*\)/.test(s.sql))!;
    assert.equal(count.args.at(-1), SEARCH_SCAN_SCOPE + 1, "the scope count stops after SEARCH_SCAN_SCOPE + 1 messages");
  }
  // The check itself catches an unbounded read: the scan of short terms walks the newest seqs.
  assert.notDeepEqual(messageReads("SEARCH m USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)", "SELECT 1"), []);
  assert.notDeepEqual(messageReads("SEARCH m USING COVERING INDEX idx_messages_unread_cover (channel_id=? AND seq<?)", "SELECT 1 LIMIT ?"), []);
  // Short terms only cannot use the index: the scan walks the newest seqs and stops at the page.
  statements.length = 0;
  hive.messageQueries.searchMessages(human, { q: "ok", project: project.slug });
  const window = statements.find(s => /m\.seq >= \?/.test(s.sql))!;
  assert.match(queryPlan(hive, window.sql, window.args), /SEARCH m USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/);
  // The worker's few channels hold fewer messages than SEARCH_SCAN_SCOPE: reading them beats walking index matches.
  statements.length = 0;
  hive.messageQueries.searchMessages(worker, { q: "deploy" });
  assert.equal(statements.some(s => /messages_fts/.test(s.sql)), false);
  mock.mock.restore();
});

test("through the index too, a question set is found by a file it names that was sent earlier, in another message", async t => {
  const hive = setup(t);
  const { human, brain, worker } = await corpus(hive);
  const project = hive.projects.getProject(brain.projectId!);
  const general = hive.channels.getChannel("general", brain.projectId);
  // As the MCP flow does: the file is sent first, then named by id in ask_human. The index holds it under its send.
  const file = await hive.files.createFileFromBytes(worker, { name: "zebra-schema.png", mime: "image/png", bytes: new TextEncoder().encode("png") });
  const sent = hive.messages.postMessage(worker, { channel: general.id, body: "", attachmentIds: [file.id] });
  const asked = hive.questions.ask(brain, { channel: general.id, questions: [{ question: "Which schema should ship?", header: "Schema",
    attachmentIds: [file.id], options: [{ label: "This one", description: "As drawn" }, { label: "Another", description: "Redraw it" }] }] });
  const result = hive.messageQueries.searchMessages(human, { q: "zebra-schema", project: project.slug });
  assert.deepEqual(result.hits.map(hit => hit.seq), [asked.seq, sent.seq], "the set and the send, newest first");
  assert.deepEqual(result.hits[0]!.attachments, ["zebra-schema.png"], "the set's hit lists the file its card shows");
});

/** Statistics of a large hive: 20 messages per channel on average, though its question sets sit in the largest ones. */
const LARGE_HIVE_STATISTICS: PlannerStatistic[] = [
  ["messages", "idx_messages_channel_thread_seq", "66000 20 10 1"],
  ["messages", "idx_messages_thread_author_seq", "66000 36 12 1"],
  ["messages", "sqlite_autoindex_messages_1", "66000 1"],
  ["attachments", "idx_attachments_message", "12700 1"],
  ["attachments", "idx_attachments_sha256", "12700 2"],
  ["attachments", "sqlite_autoindex_attachments_1", "12700 1"],
  ["question_sets", "sqlite_autoindex_question_sets_1", "130 1"],
];

test("a question set's files are read by their ids, whatever the hive's statistics say", async t => {
  const hive = setup(t);
  const { human, brain } = await corpus(hive);
  const project = hive.projects.getProject(brain.projectId!);
  // With these SQLite preferred to read each channel's messages and files.
  seedPlannerStatistics(hive, LARGE_HIVE_STATISTICS);
  const calls: { sql: string; args: SQLInputValue[] }[] = [];
  const prepare = hive.db.prepare.bind(hive.db);
  const mock = t.mock.method(hive.db, "prepare", (sql: string) => {
    const statement = prepare(sql), all = statement.all.bind(statement) as (...args: SQLInputValue[]) => unknown;
    Object.defineProperty(statement, "all", { value: (...args: SQLInputValue[]) => { calls.push({ sql, args }); return all(...args); } });
    return statement;
  });
  hive.messageQueries.searchMessages(human, { q: "deploy", project: project.slug });
  mock.mock.restore();
  const sets = calls.find(call => /FROM question_sets qs\s+CROSS JOIN messages m/.test(call.sql))!;
  const plan = queryPlan(hive, sets.sql, sets.args);
  assert.match(plan, /SEARCH qa USING INDEX sqlite_autoindex_attachments_1 \(id=\?\)/);
  assert.match(plan, /SEARCH qm USING INDEX sqlite_autoindex_messages_1 \(id=\?\)/);
});

test("the index follows inserts, edits, moves, renames and deletes", async t => {
  const hive = setup(t);
  const { human, brain, worker, posted, general } = await corpus(hive);
  const project = hive.projects.getProject(brain.projectId!);
  const indexed = (term: string) => searchIndexSeqs(hive, ftsMatchExpression([term])!);
  const found = (q: string) => hive.messageQueries.searchMessages(human, { q, project: project.slug }).hits.map(hit => hit.seq);
  const target = posted[0]!;
  assert.deepEqual(indexed("Deploy the OAuth"), [target.seq]);

  updateRows(hive, "messages", { body: "Rolled back the hotfix" }, { id: target.id });
  assert.deepEqual(indexed("Deploy the OAuth"), [], "an edit drops the old text");
  assert.deepEqual(indexed("rolled back"), [target.seq], "and indexes the new one");
  assert.deepEqual(found("hotfix"), [target.seq]);

  const room = hive.channels.createChannel(brain, { name: "release-room", type: "public", memberNames: [] });
  updateRows(hive, "messages", { channel_id: room.id }, { id: target.id });
  assert.ok(indexed("release-room").includes(target.seq), "a moved message is found by its new channel's name");
  assert.equal(found("release-room").includes(target.seq), true);
  updateRows(hive, "channels", { name: "launch-room" }, { id: room.id });
  assert.equal(indexed("release-room").includes(target.seq), false, "a channel rename re-indexes its messages");
  assert.ok(indexed("launch-room").includes(target.seq));
  updateRows(hive, "agents", { name: "Renamed-Author" }, { id: target.authorId });
  assert.ok(indexed("Renamed-Author").includes(target.seq), "an agent rename re-indexes what it wrote");

  // A mention the body does not spell out, as task events record their recipients.
  const [quiet] = seedMessages(hive, [{ channelId: general.id, authorId: brain.id, body: "assigned quietly", mentions: [worker.id] }]);
  assert.ok(indexed(worker.name).includes(quiet!), "a message is indexed with the names it mentions");
  assert.ok(found(worker.name).includes(quiet!));
  updateRows(hive, "agents", { name: "Renamed-Mentioned" }, { id: worker.id });
  assert.ok(indexed("Renamed-Mentioned").includes(quiet!), "a mentioned agent's rename re-indexes the message");
  assert.equal(indexed(worker.name).includes(quiet!), false);

  // Attachment names and reactions are indexed with their message, and follow it.
  const file = await hive.files.createFileFromBytes(brain, { name: "quarterly-figures.csv", mime: "text/csv", bytes: new TextEncoder().encode("1") });
  const carrier = hive.messages.postMessage(brain, { channel: general.id, body: "see attached", attachmentIds: [file.id] });
  assert.deepEqual(indexed("quarterly-figures"), [carrier.seq]);
  assert.deepEqual(found("quarterly-figures"), [carrier.seq]);
  insertRows(hive, "reactions", [{ message_id: carrier.id, agent_id: human.id, emoji: "🎉🎉🎉", created_at: 1 }]);
  assert.deepEqual(indexed("🎉🎉🎉"), [carrier.seq], "a reaction is indexed with its message");
  deleteRows(hive, "reactions", { message_id: carrier.id });
  assert.deepEqual(indexed("🎉🎉🎉"), [], "and dropped with it");
  assert.deepEqual(indexed("see attached"), [carrier.seq], "re-indexing keeps the body");
  deleteRows(hive, "attachments", { id: file.id });
  assert.deepEqual(indexed("quarterly-figures"), [], "a deleted attachment leaves the index");

  deleteRows(hive, "messages", { id: target.id });
  assert.deepEqual(indexed("rolled back"), [], "a delete removes the message from the index");
  assert.deepEqual(found("hotfix"), []);

  updateRows(hive, "agents", { online: 0 }, { project_id: hive.projects.getProjectBySlug("elsewhere").id });
  hive.projects.deleteProject(human, "elsewhere");
  assert.deepEqual(indexed("must not leak"), [], "deleting a project removes its messages from the index");
});

test("an upgraded hive searches without the index until the backfill is done, with the same results", async t => {
  const hive = setup(t);
  const { human, brain, worker, general } = await corpus(hive);
  const project = hive.projects.getProject(brain.projectId!);
  resetSearchIndex(hive);
  const usedIndex: boolean[] = [];
  const prepare = hive.db.prepare.bind(hive.db);
  t.mock.method(hive.db, "prepare", (sql: string) => { if (/messages_fts MATCH/.test(sql)) usedIndex.push(true); return prepare(sql); });
  const compare = (label: string) => {
    for (const actor of [human, brain, worker]) for (const q of ["deploy", "oauth plan", "perché", "ok", "460", `"fix to staging"`]) {
      const input = { q, project: actor.role === "human" ? project.slug : undefined, limit: 50 };
      assert.deepEqual(hive.messageQueries.searchMessages(actor, input).hits.map(hit => hit.seq),
        legacySearch(hive, actor, project.id, q, undefined, 50), `${label}: ${actor.role} ${q}`);
    }
  };
  compare("while filling");
  assert.equal(usedIndex.length, 0, "the incomplete index is not used");
  // Posted and edited during the backfill: indexed by the triggers, once.
  const late = hive.messages.postMessage(brain, { channel: general.id, body: "posted during the backfill" });
  let steps = 0;
  while (hive.messageQueries.buildSearchIndex()) steps++;
  assert.ok(steps > 1);
  compare("after the backfill");
  assert.ok(usedIndex.length > 0, "the complete index is used");
  assert.deepEqual(searchIndexSeqs(hive, ftsMatchExpression(["posted during the backfill"])!), [late.seq]);
  assert.equal(hive.messageQueries.buildSearchIndex(), false);
});

test("the server's backfill paces its steps, backs off when busy, retries a failure, and stops when asked", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  const advance = (ms: number) => { clock += ms; t.mock.timers.tick(ms); };
  const results: Array<boolean | Error> = [true, new Error("busy"), true, false];
  const costs = [30, 0, 0, 0];
  let calls = 0;
  const hive = { messageQueries: { buildSearchIndex: () => {
    clock += costs[calls]!;
    const result = results[calls++]!;
    if (result instanceof Error) throw result;
    return result;
  } } } as never;
  const error = t.mock.method(console, "error", () => {});
  const stop = startSearchIndexBackfill(hive, { gapMs: 10, lateMs: 50, busyMs: 250, retryMs: 100, now: () => clock });
  advance(10);
  assert.equal(calls, 1);
  advance(29);
  assert.equal(calls, 1, "a 30 ms step is followed by a pause as long");
  advance(1);
  assert.equal(calls, 2);
  assert.equal(error.mock.callCount(), 1, "a failed step is logged");
  advance(100);
  assert.equal(calls, 3, "and retried later");
  clock += 100; // requests held the event loop: the next timer fires 100 ms late
  t.mock.timers.tick(10);
  assert.equal(calls, 3, "a late timer backs off instead of working");
  advance(250);
  assert.equal(calls, 4);
  advance(10_000);
  assert.equal(calls, 4, "no step after the last");
  stop();
  let more = 0;
  const stopNow = startSearchIndexBackfill({ messageQueries: { buildSearchIndex: () => { more++; return true; } } } as never,
    { gapMs: 10, now: () => clock });
  advance(10);
  stopNow();
  advance(1_000);
  assert.equal(more, 1, "stop cancels the next step");
});


test("a mention is an agent id listed in the message, not any id that occurs in its mentions text", async t => {
  const hive = setup(t);
  const { human, brain, general } = await corpus(hive);
  const project = hive.projects.getProject(brain.projectId!);
  // Legacy ids where one contains another: the LIKE search took a mention of "legacy-ab" for one of "legacy-a" too.
  insertRows(hive, "agents", ["legacy-a", "legacy-ab"].map((id, i) => ({ id, name: i ? "Overlap-Long" : "Overlap-Short",
    role: "worker", token_hash: id, online: 0, last_seen_at: 1, created_at: 1, project_id: project.id })));
  const [seq] = seedMessages(hive, [{ channelId: general.id, authorId: brain.id, body: "for the long one", mentions: ["legacy-ab"] }]);
  const search = (q: string) => hive.messageQueries.searchMessages(human, { q, project: project.slug }).hits.map(hit => hit.seq);
  assert.deepEqual(search("Overlap-Long"), [seq]);
  assert.deepEqual(search("Overlap-Short"), [], "the listed id only");
  assert.deepEqual(legacySearch(hive, human, project.id, "Overlap-Short", undefined, 20), [seq], "where the LIKE search matched by substring");
});
