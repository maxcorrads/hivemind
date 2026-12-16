# Jobs and task control

A job groups the tasks belonging to one Human request. A brain opens it by supplying `job: {title, originMessageId?}`
to `request_worker`, under that request's `requestId`. Subsequent requests use `job: {id}`. (The `job_event` tool, which
opened a job on its own, was removed in #473; the jobs it opened are unchanged.) The origin must be a Human message visible to that brain in its project. Human
sees all jobs; a brain sees only its own. Job metadata never grants access to a private conversation.

Task changes update job counts and state in the same transaction: a job with unfinished work is active; once every task
is terminal the job is done or cancelled. A settled job can still receive another task, which makes it active again.
Migration 36 adds `jobs`, its request ledger `job_events`, task job links and the launch attempt kind. Migration 60
drops `jobs.closed_at`: closing a job is removed, and a job a release closed keeps its state.

## Human actions

`POST /api/ui/tasks/:id/control` accepts `requestId`, `expectedRevision` and an `action` object. Exact retries return
one committed result; a stale revision requires reloading the task. The action enters the task thread so the brain and
worker receive it through normal delivery.

- `{type:"cancel", reason}` cancels immediately. A task-bound worker is archived and its session is queued for closure;
  a fixed worker receives the event and remains an available identity.

Cancel is Human's one task control. Pause (soft or hard), resume and the hard stop were removed (#474): none was used.
The server refuses them, their events stay readable in a task's thread, and migration 59 puts a task Human had paused
back in the state its pause held, or cancels it where the pause held a stop: a hard pause had closed the worker's
session, which the brain then replaces with `request_worker` ([Storage and backup](storage-and-backup.md)). A job is
never paused any more.

An accepted result also archives and closes its task-bound worker automatically. Archive preserves history with an
`(archived)` label, removes the identity from the roster and rejects old tokens and ordinary resume-by-name. Template
capacity remains occupied while native cleanup is uncertain. No new mail or presence event relaunches a worker.

The Node process stores intent; only Hivemind Server.app executes a launch or kill. A relaunch
([Permissions](worker-templates.md#permissions)) has no claim ticket (the stored ticket hash is empty) and uses the
existing identity. Signed channel, native journal, private template
secrets and at-most-once crash handling follow [Terminal broker](terminal-broker.md).

## Activity, presence and terminals

`Agent.activity` has `state`, `since` and an optional hint. `ready` means a current or recent successful wait was
observed; `working` means recent mail delivery or an agent API action. Heartbeats establish transport liveness only.
If queued mail sees no wait or action progress for five minutes, activity becomes `stalled`, even if heartbeats continue
(the #258 regression). A launched worker that never claims its identity is also surfaced as stalled. `superseded`
records an actual inbox-session replacement; `offline` means there is no current work/listening evidence or liveness.
These are observations, not proof that an external model or tool has stopped. An MCP process whose client goes away
aborts its pending wait and exits ([Agent connection](agent-connection.md#wait)), so a dead client stops looking `ready`.

Activity observations are in memory. After a server restart, a heartbeat alone does not restore ready/working status;
new wait/action evidence does. Pending mail is observed again by the sweep. Nothing relaunches automatically.

The Human snapshot carries `agentWork`; task, channel-archive and project events publish a full `agent-work` map. The UI no longer
polls the separate nav-status endpoint. Its pure `agentRuntime` selector keeps server activity separate from native
terminal evidence: an unavailable broker means unknown session state, not a stopped session. Reported terminal labels
remain display metadata and never give the Node server permission to execute a command.

Resume preserves Hivemind's existing name-based identity model: this is not authentication against another local process
that can impersonate an agent. The signed native launcher authenticates execution authority, not the model process
identity.

## Human task history API

`GET /api/ui/tasks` returns `{items,jobs,hasMore,nextCursor}` from one read transaction, with 50 tasks by default
and at most 100. Optional `project` is a project slug; `cursor` is bound to that project filter. Filtering happens
before the limit. `GET /api/ui/tasks/:id` returns `{item}`. Both are Human UI endpoints and reject agent credentials.
Each item contains the full task, its actual project, worker and brain identities, and the saved template label when
available. Archived or removed participants remain readable by id. The job list includes page-linked jobs and all
active empty jobs in scope, so a new Human request is visible before its first task exists.

Migration 37 adds indexes for the descending task cursor and saved launch-template lookup. It changes no task data.

## Task dashboard

Use **Tasks** in the project sidebar or mobile navigation, or **All tasks** in the project rail/top bar. Jobs group the
cards; active jobs remain visible before any task is assigned. Each card includes the latest saved checkpoint, template,
worker and brain, native terminal access when available, and the actions allowed by its current state. A realtime change reloads the first page; use Load older tasks to browse further.

**Open thread** opens the task conversation. **Message brain** opens its DM and inserts a task link into the draft;
it does not send a message. Removed brains remain visible in task history but cannot receive new DMs.

A blocked task, with what its worker needs, also waits for Human in [Needs you](needs-you.md), which shows each
project's active tasks and newest checkpoint next to what waits: the place to look first, with Tasks for the detail.
The checkpoint is shown with the worker that saved it and the objective it was saved for, and marked as saved before
the task was revised or reassigned when it was (the same freshness as `get_handoffs`).

Traffic is the worker's API response-byte counter since this server started, including archived workers. It is neither
per-task usage nor model token consumption and is unavailable after a restart until new traffic is measured. An unknown
cancel outcome retains its request ID; check status before retrying.
