# Diagnostics: slow queries and event-loop stalls

The server reads and writes SQLite through Node's synchronous `node:sqlite`. While a
statement runs, nothing else does: one slow query holds up every agent's call and the UI
at once. `hivemind serve` therefore times every statement and watches the event loop, and
writes what it finds to its log, so a slowdown says what caused it.

The lines go to the server's standard output. Hivemind Server.app writes them to
`~/Library/Logs/Hivemind/server.log` (**Show Logs**), each with its timestamp, and does
not show them as the server's last error. A server started from a terminal prints them there.

## Settings

Set these in the environment of `hivemind serve`:

| Variable | Default | Effect |
| --- | --- | --- |
| `HIVEMIND_SLOW_QUERY_MS` | `50` | A statement that runs this many milliseconds or longer is logged. `0` turns statement timing off. |
| `HIVEMIND_STALL_MS` | `100` | An event-loop block this long or longer is logged. `0` turns the event-loop monitor off. |

Each takes a whole number of milliseconds up to 60000. Any other value (negative,
fractional, text) stops `serve` at startup with an error that names the variable. With both
at `0`, nothing is timed and nothing is logged. Servers embedded in tests time nothing.

## Slow-query log

Each statement the server's database connection runs is timed: `run`, `get` and `all` of
every prepared statement, each `exec` script (transactions' `BEGIN`, `COMMIT` and
`ROLLBACK` included, so a wait for the database lock shows up) and each `prepare`, which
compiles a statement. One at or over the threshold gives a line like this one (synthetic
values):

```text
hivemind slow query: 212 ms "SELECT m.id, m.seq FROM messages m WHERE m.channel_id = ? AND m.body LIKE '…' ORDER BY m.seq DESC" at MessageQueries.searchMessages (src/server/services/message-queries.ts:301); plan: SCAN m (+2 lines); during GET /api/agent/search
```

- **The SQL's first 120 characters**, with whitespace collapsed, every string literal
  masked as `'…'` and placeholder lists folded to `?,…`. A compile is marked `prepare "…"`.
  A longer statement is cut there and followed by a fingerprint of the whole statement
  (`"SELECT … WHERE …" #3f9a2c1d`), so two statements that begin alike stay apart: each has
  its own lines, repeat count and summary entry. Statements that differ only in the length
  of a placeholder list are one statement.
- **The duration** in milliseconds.
- **The caller**: the function and line that ran the statement. A transaction statement
  (`BEGIN`, `COMMIT`, `ROLLBACK`, a savepoint) names the code that opened the transaction,
  and `PRAGMA optimize` the code that asked for it, in a checkout and in an installed
  package alike. Paths start at the package (`src/` in a checkout, `dist/` in an installed
  package), never at your home folder.
- **The plan's first line**: the first line of SQLite's `EXPLAIN QUERY PLAN` for the
  statement, and how many more lines the plan has. `SCAN` means a full table scan. The plan
  is computed once per statement text and cached. An `exec` script has no single plan (`-`).
- **During**: the request route or sweep that ran it, when that is known (see
  [What was running](#what-was-running)).

Parameter values are never logged, and neither is message content or any other row
content: a line carries only SQL text written in the code, durations, code locations and
plan lines.

**Repeats are rate-limited.** The same statement from the same caller is logged at most
once a minute; the next line for it says how many were left out since and the worst of
them (`; 14 more since 09:12:03Z, worst 340 ms`). Across all statements, at most 20
slow-query lines are written per minute, and at most 20 stall lines; the summary counts
what that budget left out, together with the lines the log could not take (below).

**The log never holds up or stops the server.** While whatever reads the standard output
is behind, lines are left out rather than queued in memory. If the reader goes away (the
pipe is closed), the lines stop until the next start; the server goes on. A failure in
the diagnostics themselves never reaches the statement, request or timer they observe:
the statement keeps its result or its error, and a transaction commits or rolls back as it
would have. The failure is written once to the standard error, and the diagnostics stay
off until the next start.

## Event-loop stalls

A heartbeat timer beats four times per threshold (every 25 ms by default). At each beat
the server reads how long the event loop was busy since the previous one. When that is the
threshold or longer, the loop could not answer anything else for that long:

```text
hivemind stall: event loop blocked 1840 ms (process CPU 1795 ms) during activity sweep, POST /api/agent/wait; SQL 1702 ms in 1,194 statements
```

- **Blocked**: the busy time between two beats. It is busy time, not the timer's
  lateness, so a Mac waking from sleep does not count as a stall. The beat runs as soon as
  the loop turns, so blocks the loop turned between (to answer a request, to run a timer)
  are never added up: several short callbacks under load are not a stall. A block adds up
  only with what ran in the quarter threshold before it, and with what ran in the same
  turn (callbacks due at the same moment, requests read together), when nothing else
  could run either.
- **Process CPU**: the CPU time the server used meanwhile. Close to the blocked time, the
  server was running its own code. Far below it, the machine kept the process waiting
  (other processes, memory pressure) and the cause is outside Hivemind.
- **During**: what was running (next section).
- **SQL**: the time spent in statements during the block and their number. Many fast
  statements point at a loop in the code; one slow statement also has its own slow-query line.

### What was running

Each request is named by its method and route pattern (`GET /api/ui/snapshot`,
`POST /api/agent/wait`), never its path or query, which carry ids and search terms. The
server's timers are named too: `presence sweep`, `launch queue sweep`,
`activity sweep` (every 15 seconds, see [Sweeps](#sweeps)), `needs-you refresh` and
`maintenance`. The name carries across a request's awaits. A stall lists up to three
names, likeliest first: a sweep or request whose synchronous part took half the stall or
more, then the one that ran the slowest statement of the block, then what started during
it. Without a name, the line leaves `during` out.

## Sweeps

Every 15 seconds the server sweeps presence, expired launches and the agents' activity,
then escalates the authorization requests whose time is up and computes Needs you again
with what the activity sweep found. Each sweep runs in its own turn of the event loop, in
that order, one second after the one before it ended: requests are answered between them,
and their blocks never add up to one stall. The next round starts 13 seconds after the
activity sweep ended, so a round lasts 15 seconds plus what its sweeps took, ends before
another starts, and a sweep whose timer fired late (a blocked event loop) never runs in
the same turn as the next. A stop cancels the rest of a round, also from inside one of its
sweeps. The presence and launch-queue sweeps expire reservations by the same time, the
round's: a launch whose reservation runs out between them is withdrawn by the next round's
presence sweep, as when they ran in one turn. The presence sweep also forgets, as it marks
an agent offline, the prompt the agent was known to wait at ([Needs
you](needs-you.md#waiting-at-its-terminal)): a heartbeat before the activity sweep does not
bring it back.

The activity sweep reads the roster once and counts the queued mail of every agent it
counts ([Needs you](needs-you.md), "Which mail") in a few statements, not a few per agent.
One statement picks each agent's messages after its cursor from the channel index, up to
one window (256): its memberships first, then each of its channels' messages after the
cursor, an order the statement fixes whatever the planner statistics say. The headers of
the agents with fewer are read together, by seq, in statements of at most 8192 headers; an
agent with a window or more is read on its own, as before: there reading the rows is what
costs, not the statement. Publishing an agent runs the listeners of its event; when they
publish anything else (they posted mail, changed a membership, removed an agent), the
agents after it are read and counted again, together, as they stand then. Measured on
Apple Silicon under load, each against the sweep it replaces, with the same results:

| Hive | Statements per sweep | CPU per sweep |
| --- | --- | --- |
| Copy of a real hive (25 brains and workers, one with mail waiting) | 96 → 3 | about 5.7 → 3.6 ms |
| The same with a busy night's 38 workers back, every cursor 30 minutes behind (63 brains and workers, 44 with mail waiting) | 442 → 3 | about 16 → 6.4 ms |
| Synthetic: 48 agents, 46 with mail, most thousands of messages behind | 341 → 30 | about 320 ms either way |

## Rolling summary

Every 10 minutes, and when the server stops, the server writes a summary of the period:

```text
hivemind diagnostics: last 10 min: 48,210 statements, 9120 ms in SQL; 6 slow (>= 50 ms), 2 event-loop stalls (>= 100 ms)
hivemind diagnostics:   slowest 1109 ms (5 slow) "SELECT * FROM (SELECT m.id, m.seq, m.channel_id, …" #5be04a17 at ReadState.feed (src/server/read-state.ts:120); plan: SEARCH c USING INDEX sqlite_autoindex_channels_1 (id=?) (+32 lines)
hivemind diagnostics:   slowest 38 ms "SELECT id FROM task_records WHERE …" #c41d9e02 at TaskStore.sweepHardPauses (src/server/tasks.ts:379); plan: SCAN task_records
hivemind diagnostics:   stall 1840 ms at 09:14:22Z (process CPU 1795 ms) during activity sweep, POST /api/agent/wait; SQL 1702 ms in 1,194 statements
```

It lists the five slowest statements of the period, whether or not they reached the
threshold (with how many runs did), and the three worst stalls. A period with no statement
and no stall writes nothing.

The same data is read-only at `GET /api/ui/diagnostics` (Human session only):
`{ "diagnostics": { "settings", "current", "previous" } }`, where `current` is the period so
far and `previous` the last summary written; `diagnostics` is `null` while both parts are
off. Nothing in the UI shows it yet.

## Overhead

Timing a call costs two clock reads and a few counter updates; the stack and the query
plan are read only for a slow statement or a new entry in the period's top five. Measured
on a copy of a real database (about 180,000 messages) on Apple Silicon under heavy load:

- **Per statement**: about 130 ns for each timed call (260 ns for a `prepare` plus a
  `get`), about 6% of the cheapest point lookup. On a realistic workload (the snapshot,
  12 channel pages, the feeds and the 15-second sweeps) the difference stayed below the
  measurement noise: its 2,391 statements, each prepared and run, add about 0.6 ms to a
  round that took about 3 s.
- **Event-loop monitor**: one timer wake-up per beat (40 a second by default), about 0.2%
  of one core on an idle server, measured on the same machine.

## Limits

- Only the server's own database connection is timed. MCP processes and CLI commands such
  as `hivemind gc` time nothing. The migrations that run before the server starts are not
  timed either.
- `iterate()` is not timed. The server does not use it, and a test fails if it starts to.
- Thresholds apply to wall time: on a loaded machine a fast statement can take longer than
  its own work. The stall line's process CPU tells the two apart; a slow-query line does not.
