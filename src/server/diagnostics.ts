import { AsyncLocalStorage } from "node:async_hooks";
import { performance, type EventLoopUtilization } from "node:perf_hooks";
import { StatementSync, type DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";

/**
 * Slow-query log, event-loop stall monitor and rolling summary (docs/diagnostics.md).
 * node:sqlite is synchronous, so one slow statement stalls every agent and the UI at once:
 * these lines say which statement, from where, and during which request or sweep.
 * They never carry a parameter value or message content: only SQL text (string literals masked),
 * durations, code locations, query-plan lines and route patterns.
 */

/** A statement that runs this long or longer is logged (`HIVEMIND_SLOW_QUERY_MS`). */
export const DEFAULT_SLOW_QUERY_MS = 50;
/** An event-loop block this long or longer is logged (`HIVEMIND_STALL_MS`). */
export const DEFAULT_STALL_MS = 100;
/** How often the rolling summary goes to the server log. */
export const SUMMARY_INTERVAL_MS = 10 * 60_000;
const MAX_THRESHOLD_MS = 60_000;
/** One line per statement and caller in this window; the repeats are counted on its next line and in the summary. */
const REPEAT_MS = 60_000;
/** At most this many slow-query lines, and as many stall lines, per minute; the rest are counted in the summary. */
const LINES_PER_MINUTE = 20;
const SQL_CHARS = 120;
const TOP_STATEMENTS = 5;
const TOP_STALLS = 3;
/** Work labels remembered per tick: what a stall line names. */
const LABELS_PER_TICK = 3;
const MAX_REPEAT_KEYS = 500;
const MAX_PLANS = 200;

export type DiagnosticsSettings = {
  /** 0 turns statement timing off. */
  slowQueryMs: number;
  /** 0 turns the event-loop monitor off. */
  stallMs: number;
};

/**
 * The thresholds from the environment of `hivemind serve`: whole milliseconds, 0 turns that part off,
 * unset or empty means the default. Anything else is a startup error that names the variable.
 */
export function diagnosticsSettings(env: NodeJS.ProcessEnv = process.env): DiagnosticsSettings {
  return {
    slowQueryMs: thresholdMs(env, "HIVEMIND_SLOW_QUERY_MS", DEFAULT_SLOW_QUERY_MS),
    stallMs: thresholdMs(env, "HIVEMIND_STALL_MS", DEFAULT_STALL_MS),
  };
}

function thresholdMs(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) > MAX_THRESHOLD_MS)
    throw new Error(`${name} must be a whole number of milliseconds between 0 (off) and ${MAX_THRESHOLD_MS}, got "${raw}"`);
  return Number(raw);
}

// ---------------------------------------------------------------------------------------------------------------
// What is running: a request's route pattern or a sweep's name, carried across awaits.

const work = new AsyncLocalStorage<string>();
const running = new Set<Diagnostics>();

/**
 * Runs `fn` as the named work, so stalls and slow statements during it (and its awaits) name it.
 * With no diagnostics running it only calls `fn`.
 */
export function runWork<T>(label: string, fn: () => T): T {
  if (!running.size) return fn();
  for (const diagnostics of running) diagnostics.noteWork(label);
  const start = performance.now();
  try {
    return work.run(label, fn);
  } finally {
    // The synchronous part only: a sweep's whole run, a request's until its first await.
    const spent = performance.now() - start;
    for (const diagnostics of running) diagnostics.workDone(label, spent);
  }
}

/** The work running now, when it is known. */
export function currentWork(): string | undefined {
  return work.getStore();
}

/** Names each request by its method and route pattern (never the raw path: it carries ids and search terms). */
export const workLabel: MiddlewareHandler = (c, next) => running.size ? runWork(`${c.req.method} ${routePath(c, -1)}`, next) : next();

// ---------------------------------------------------------------------------------------------------------------
// Statement timing: run, get and all of every statement the database prepares, and exec.

type Timed = { sql: string; diagnostics: Diagnostics };
const TIMED = Symbol("hivemind.timed");
type TimedStatement = StatementSync & { [TIMED]: Timed };
const { run, get, all } = StatementSync.prototype;

function timedRun(this: TimedStatement, ...args: SQLInputValue[]) {
  const start = performance.now();
  try { return (run as (...a: SQLInputValue[]) => ReturnType<StatementSync["run"]>).apply(this, args); } finally {
    const timed = this[TIMED]; timed.diagnostics.statement(timed.sql, performance.now() - start, timedRun);
  }
}
function timedGet(this: TimedStatement, ...args: SQLInputValue[]) {
  const start = performance.now();
  try { return (get as (...a: SQLInputValue[]) => ReturnType<StatementSync["get"]>).apply(this, args); } finally {
    const timed = this[TIMED]; timed.diagnostics.statement(timed.sql, performance.now() - start, timedGet);
  }
}
function timedAll(this: TimedStatement, ...args: SQLInputValue[]) {
  const start = performance.now();
  try { return (all as (...a: SQLInputValue[]) => ReturnType<StatementSync["all"]>).apply(this, args); } finally {
    const timed = this[TIMED]; timed.diagnostics.statement(timed.sql, performance.now() - start, timedAll);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reports

export type StatementReport = {
  /** The SQL's first characters, whitespace collapsed and string literals masked. */
  sql: string;
  maxMs: number;
  /** Executions at or over the slow-query threshold. */
  slow: number;
  /** The code that ran the slowest execution. */
  caller: string;
  /** The first line of the query plan; "-" for statements without one. */
  plan: string;
};
export type StallReport = {
  at: number;
  ms: number;
  /** CPU the process used meanwhile: far less than `ms` means the machine kept it waiting, not its own work. */
  cpuMs: number;
  /** The requests and sweeps seen while the loop was blocked; empty when unknown. */
  work: string[];
  sqlMs: number;
  statements: number;
};
export type DiagnosticsReport = {
  since: number;
  until: number;
  statements: number;
  sqlMs: number;
  slowStatements: number;
  stalls: number;
  /** Slow-query and stall lines left out by the per-minute line budget. */
  droppedLines: number;
  slowest: StatementReport[];
  worstStalls: StallReport[];
};
export type DiagnosticsSnapshot = {
  settings: DiagnosticsSettings;
  current: DiagnosticsReport;
  /** The last summary written to the log; null before the first. */
  previous: DiagnosticsReport | null;
};

/** What was timed: an execution (run, get or all), an exec() script, or the prepare that compiled a statement. */
type Kind = "statement" | "exec" | "prepare";
/** A statement in the period's top list. `label` is the shape as logged; a prepare and a run of the same SQL are two entries. */
type Ranked = { label: string; maxMs: number; caller: string; sql: string; kind: Kind };
type Repeat = { at: number; repeats: number; worstMs: number };

/** At most `limit` lines per minute. */
class LineBudget {
  private start = 0;
  private used = 0;
  constructor(private readonly limit: number) {}
  take(now: number): boolean {
    if (now - this.start >= 60_000) { this.start = now; this.used = 0; }
    if (this.used >= this.limit) return false;
    this.used++;
    return true;
  }
}

export type DiagnosticsOptions = {
  /** Where lines go: stdout by default, which Server.app writes to server.log without taking it for an error. */
  log?: (line: string) => void;
  /** Wall clock for timestamps (tests). */
  now?: () => number;
};

/**
 * One server's diagnostics. `instrument(db)` times the database's statements; `start()` runs the
 * event-loop monitor and the rolling summary. Both are undone by the functions they return.
 */
export class Diagnostics {
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private connection: DatabaseSync | null = null;
  private rawPrepare: DatabaseSync["prepare"] | null = null;
  private readonly plans = new Map<string, string>();
  private readonly repeats = new Map<string, Repeat>();
  private readonly slowLines = new LineBudget(LINES_PER_MINUTE);
  private readonly stallLines = new LineBudget(LINES_PER_MINUTE);

  // The summary period.
  private since: number;
  private statements = 0;
  private sqlMs = 0;
  private slowStatements = 0;
  private stalls = 0;
  private droppedLines = 0;
  private ranked: Ranked[] = [];
  private rankedBySql = new Map<string, Ranked>();
  private rankFloor = 0;
  private slowCounts = new Map<string, number>();
  private worstStalls: StallReport[] = [];
  private previous: DiagnosticsReport | null = null;

  // The current tick of the loop monitor.
  private tickStatements = 0;
  private tickSqlMs = 0;
  private tickSlowestMs = 0;
  private tickSlowestWork: string | undefined;
  private tickWork: string[] = [];
  private tickLongestWork: string | undefined;
  private tickLongestWorkMs = 0;

  readonly settings: DiagnosticsSettings;

  constructor(settings: DiagnosticsSettings, options: DiagnosticsOptions = {}) {
    this.settings = { slowQueryMs: settings.slowQueryMs, stallMs: settings.stallMs };
    this.log = options.log ?? (line => { process.stdout.write(`${line}\n`); });
    this.now = options.now ?? Date.now;
    this.since = this.now();
  }

  /** Times every statement `db` prepares from now on, and `db.exec`; the returned function undoes it. */
  instrument(db: DatabaseSync): () => void {
    if (this.settings.slowQueryMs <= 0) return () => {};
    if (this.connection) throw new Error("Diagnostics already instrument a database");
    const prepare = db.prepare, exec = db.exec;
    const ownPrepare = Object.hasOwn(db, "prepare"), ownExec = Object.hasOwn(db, "exec");
    this.connection = db;
    this.rawPrepare = prepare;
    // Arrow functions on this one handle: a caller's stack is read below them (callerOf).
    const timedPrepare = ((sql: string, ...rest: unknown[]) => {
      const start = performance.now();
      const statement = (prepare as (sql: string, ...rest: unknown[]) => StatementSync).call(db, sql, ...rest) as TimedStatement;
      this.statement(sql, performance.now() - start, timedPrepare, "prepare");
      statement[TIMED] = { sql, diagnostics: this };
      statement.run = timedRun as StatementSync["run"];
      statement.get = timedGet as StatementSync["get"];
      statement.all = timedAll as StatementSync["all"];
      return statement;
    }) as DatabaseSync["prepare"];
    const timedExec = (sql: string) => {
      const start = performance.now();
      try { return exec.call(db, sql); } finally { this.statement(sql, performance.now() - start, timedExec, "exec"); }
    };
    db.prepare = timedPrepare;
    db.exec = timedExec;
    return () => {
      if (db.prepare === timedPrepare) { if (ownPrepare) db.prepare = prepare; else delete (db as Partial<DatabaseSync>).prepare; }
      if (db.exec === timedExec) { if (ownExec) db.exec = exec; else delete (db as Partial<DatabaseSync>).exec; }
      this.connection = null;
      this.rawPrepare = null;
    };
  }

  /** Starts the event-loop monitor and the rolling summary; the returned function stops both. */
  start(options: { summaryMs?: number } = {}): () => void {
    running.add(this);
    let monitor: ReturnType<typeof setInterval> | undefined;
    if (this.settings.stallMs > 0) {
      // One tick per threshold: a block that long always lands in one tick's window. An idle server wakes once
      // per tick (10 times a second by default, about 0.07% of a core); a shorter tick only costs more wake-ups.
      const tickMs = Math.min(1000, Math.max(20, this.settings.stallMs));
      let lastUtilization: EventLoopUtilization = performance.eventLoopUtilization();
      let lastCpu = process.cpuUsage();
      monitor = setInterval(() => {
        const utilization = performance.eventLoopUtilization(), cpu = process.cpuUsage();
        // Busy time, not the tick's lateness: a Mac waking from sleep fires timers late with an idle loop.
        const busy = utilization.active - lastUtilization.active;
        if (busy >= this.settings.stallMs) this.stall(busy, (cpu.user - lastCpu.user + cpu.system - lastCpu.system) / 1000);
        lastUtilization = utilization;
        lastCpu = cpu;
        this.resetTick();
      }, tickMs);
      monitor.unref();
    }
    const summary = setInterval(() => this.summarize(), options.summaryMs ?? SUMMARY_INTERVAL_MS);
    summary.unref();
    return () => {
      if (!running.delete(this)) return;
      if (monitor) clearInterval(monitor);
      clearInterval(summary);
      // What the period gathered so far is not lost to a restart. Before the database closes: plans read it.
      this.summarize();
    };
  }

  /** A request or sweep started (runWork). */
  noteWork(label: string): void {
    if (this.tickWork.length < LABELS_PER_TICK && !this.tickWork.includes(label)) this.tickWork.push(label);
  }

  /** A request's or sweep's synchronous part ended after `ms`. */
  workDone(label: string, ms: number): void {
    if (ms <= this.tickLongestWorkMs) return;
    this.tickLongestWorkMs = ms;
    this.tickLongestWork = label;
  }

  /** One timed call: the hot path, kept to counters and comparisons. A prepare adds its time, not a statement. */
  statement(sql: string, ms: number, skip: Function, kind: Kind = "statement"): void {
    if (kind !== "prepare") { this.tickStatements++; this.statements++; }
    this.tickSqlMs += ms;
    this.sqlMs += ms;
    if (ms > this.tickSlowestMs) {
      this.tickSlowestMs = ms;
      this.tickSlowestWork = work.getStore();
    }
    const slow = ms >= this.settings.slowQueryMs;
    if (!slow && ms <= this.rankFloor) return;
    // Past here only for the rare call that is slow or enters the top list.
    const key = kind === "prepare" ? `\u0001${sql}` : sql;
    const ranked = this.rankedBySql.get(key);
    if (!slow && ranked && ms <= ranked.maxMs) return;
    const caller = callerOf(skip);
    const label = sqlLabel(sql, kind);
    if (ms > this.rankFloor && (!ranked || ms > ranked.maxMs)) this.rank(key, label, sql, ms, caller, kind);
    if (slow) this.slow(label, sql, ms, caller, kind);
  }

  /** Writes the period's summary to the log and starts a new period. */
  summarize(): DiagnosticsReport {
    const report = this.report();
    this.previous = report;
    this.since = report.until;
    this.statements = this.sqlMs = this.slowStatements = this.stalls = this.droppedLines = 0;
    this.ranked = [];
    this.rankedBySql = new Map();
    this.rankFloor = 0;
    this.slowCounts = new Map();
    this.worstStalls = [];
    if (report.statements === 0 && report.stalls === 0) return report;
    const minutes = Math.max(1, Math.round((report.until - report.since) / 60_000));
    this.log(`hivemind diagnostics: last ${minutes} min: ${plural(report.statements, "statement")}, ${duration(report.sqlMs)} in SQL; `
      + `${count(report.slowStatements)} slow (>= ${this.settings.slowQueryMs} ms), ${plural(report.stalls, "event-loop stall")} (>= ${this.settings.stallMs} ms)`
      + (report.droppedLines ? `; ${plural(report.droppedLines, "line")} left out` : ""));
    for (const entry of report.slowest)
      this.log(`hivemind diagnostics:   slowest ${duration(entry.maxMs)}${entry.slow ? ` (${count(entry.slow)} slow)` : ""} ${entry.sql} at ${entry.caller}; plan: ${entry.plan}`);
    for (const stall of report.worstStalls)
      this.log(`hivemind diagnostics:   stall ${duration(stall.ms)} at ${clock(stall.at)}${describeStall(stall)}`);
    return report;
  }

  /** The current period so far and the last summary, for the read-only diagnostics endpoint. */
  snapshot(): DiagnosticsSnapshot {
    return { settings: { ...this.settings }, current: this.report(), previous: this.previous };
  }

  private report(): DiagnosticsReport {
    return {
      since: this.since, until: this.now(), statements: this.statements, sqlMs: round(this.sqlMs),
      slowStatements: this.slowStatements, stalls: this.stalls, droppedLines: this.droppedLines,
      slowest: this.ranked.map(entry => ({ sql: entry.label, maxMs: round(entry.maxMs),
        slow: this.slowCounts.get(entry.label) ?? 0, caller: entry.caller, plan: entry.kind === "exec" ? "-" : this.plan(entry.sql) })),
      worstStalls: this.worstStalls.map(stall => ({ ...stall, work: [...stall.work] })),
    };
  }

  private rank(key: string, label: string, sql: string, ms: number, caller: string, kind: Kind): void {
    // Statements that differ only in a placeholder list's length share one entry.
    let entry = this.rankedBySql.get(key) ?? this.ranked.find(item => item.label === label);
    if (entry) {
      if (ms <= entry.maxMs) { this.rankedBySql.set(key, entry); return; }
      Object.assign(entry, { maxMs: ms, caller, sql });
    } else {
      entry = { label, maxMs: ms, caller, sql, kind };
      this.ranked.push(entry);
    }
    this.rankedBySql.set(key, entry);
    this.ranked.sort((a, b) => b.maxMs - a.maxMs);
    for (const dropped of this.ranked.splice(TOP_STATEMENTS))
      for (const [key, value] of this.rankedBySql) if (value === dropped) this.rankedBySql.delete(key);
    this.rankFloor = this.ranked.length === TOP_STATEMENTS ? this.ranked[TOP_STATEMENTS - 1]!.maxMs : 0;
  }

  private slow(label: string, sql: string, ms: number, caller: string, kind: Kind): void {
    this.slowStatements++;
    this.slowCounts.set(label, (this.slowCounts.get(label) ?? 0) + 1);
    if (this.slowCounts.size > MAX_REPEAT_KEYS) this.slowCounts.clear();
    const now = this.now(), key = `${label}\u0000${caller}`;
    const seen = this.repeats.get(key);
    if (seen && now - seen.at < REPEAT_MS) { seen.repeats++; seen.worstMs = Math.max(seen.worstMs, ms); return; }
    if (!this.slowLines.take(now)) { this.droppedLines++; return; }
    if (this.repeats.size >= MAX_REPEAT_KEYS) {
      for (const [old, value] of this.repeats) if (now - value.at >= REPEAT_MS) this.repeats.delete(old);
      if (this.repeats.size >= MAX_REPEAT_KEYS) this.repeats.clear();
    }
    this.repeats.set(key, { at: now, repeats: 0, worstMs: 0 });
    const during = work.getStore();
    this.log(`hivemind slow query: ${duration(ms)} ${label} at ${caller}; plan: ${kind === "exec" ? "-" : this.plan(sql)}`
      + (during ? `; during ${during}` : "")
      + (seen?.repeats ? `; ${count(seen.repeats)} more since ${clock(seen.at)}, worst ${duration(seen.worstMs)}` : ""));
  }

  private stall(busy: number, cpuMs: number): void {
    this.stalls++;
    const stall: StallReport = { at: this.now(), ms: round(busy), cpuMs: round(cpuMs), work: this.stallWork(busy),
      sqlMs: round(this.tickSqlMs), statements: this.tickStatements };
    this.worstStalls.push(stall);
    this.worstStalls.sort((a, b) => b.ms - a.ms);
    this.worstStalls.length = Math.min(this.worstStalls.length, TOP_STALLS);
    if (!this.stallLines.take(stall.at)) { this.droppedLines++; return; }
    this.log(`hivemind stall: event loop blocked ${duration(busy)}${describeStall(stall)}`);
  }

  /**
   * What ran during the blocked tick, likeliest first: a sweep or request whose synchronous part took
   * half the stall or more, the work behind the tick's slowest statement, then what started in the tick.
   */
  private stallWork(busy: number): string[] {
    const labels: string[] = [];
    const add = (label: string | undefined) => { if (label && !labels.includes(label)) labels.push(label); };
    if (this.tickLongestWorkMs * 2 >= busy) add(this.tickLongestWork);
    add(this.tickSlowestWork);
    for (const label of this.tickWork) add(label);
    return labels.slice(0, LABELS_PER_TICK);
  }

  private resetTick(): void {
    this.tickStatements = 0;
    this.tickSqlMs = 0;
    this.tickSlowestMs = 0;
    this.tickSlowestWork = undefined;
    this.tickWork.length = 0;
    this.tickLongestWork = undefined;
    this.tickLongestWorkMs = 0;
  }

  /** The first line of the statement's query plan, cached per SQL; prepared untimed, never executed. */
  private plan(sql: string): string {
    const cached = this.plans.get(sql);
    if (cached !== undefined) return cached;
    let plan = "unavailable";
    try {
      const rows = this.connection && this.rawPrepare
        ? this.rawPrepare.call(this.connection, `EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail?: unknown }> : null;
      if (rows) plan = rows.length ? `${String(rows[0]!.detail)}${rows.length > 1 ? ` (+${rows.length - 1} lines)` : ""}` : "-";
    } catch { /* a statement that cannot be explained keeps "unavailable" */ }
    if (this.plans.size >= MAX_PLANS) this.plans.clear();
    this.plans.set(sql, plan);
    return plan;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Formatting

/** The SQL as logged: whitespace collapsed, string literals masked, placeholder lists folded, cut to its first characters. */
export function sqlShape(sql: string): string {
  const shape = sql.replace(/'(?:[^']|'')*'/g, "'…'").replace(/\?(?:\s*,\s*\?)+/g, "?,…").replace(/\s+/g, " ").trim();
  return shape.length > SQL_CHARS ? `${shape.slice(0, SQL_CHARS)}…` : shape;
}

/**
 * The first frame below `skip` that is not Storage's own: "Class.method (src/server/x.ts:12)".
 * Paths are cut to the package (src/ or dist/), so the log never carries the home folder.
 */
export function callerOf(skip: Function): string {
  const holder: { stack?: string } = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 6;
  try { Error.captureStackTrace(holder, skip); } finally { Error.stackTraceLimit = limit; }
  for (const line of (holder.stack ?? "").split("\n").slice(1)) {
    const frame = /^\s*at (?:(.+?) \()?(.+?):(\d+):\d+\)?$/.exec(line);
    if (!frame) continue;
    const [, name, file, row] = frame;
    if (name?.startsWith("Storage.") || file!.startsWith("node:")) continue;
    const place = `${packagePath(file!)}:${row}`;
    return name ? `${name.replace(/^(?:async |new )/, "")} (${place})` : place;
  }
  return "unknown";
}

function packagePath(file: string): string {
  const plain = file.replace(/^file:\/\//, "");
  const cut = Math.max(plain.lastIndexOf("/src/"), plain.lastIndexOf("/dist/"));
  return cut >= 0 ? plain.slice(cut + 1) : plain.slice(plain.lastIndexOf("/") + 1);
}

function describeStall(stall: StallReport): string {
  return ` (process CPU ${duration(stall.cpuMs)})` + (stall.work.length ? ` during ${stall.work.join(", ")}` : "")
    + `; SQL ${duration(stall.sqlMs)} in ${plural(stall.statements, "statement")}`;
}

const round = (value: number) => Math.round(value * 10) / 10;
const duration = (value: number) => `${value >= 10 ? Math.round(value) : round(value)} ms`;
const count = (value: number) => value.toLocaleString("en-US");
const plural = (value: number, noun: string) => `${count(value)} ${noun}${value === 1 ? "" : "s"}`;
/** The quoted SQL shape; a prepare says so, as its time is compiling, not running. */
const sqlLabel = (sql: string, kind: Kind) => `${kind === "prepare" ? "prepare " : ""}"${sqlShape(sql)}"`;
const clock = (at: number) => `${new Date(at).toISOString().slice(11, 19)}Z`;
