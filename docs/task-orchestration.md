# Jobs and task control

A job groups the tasks belonging to one Human request. A brain opens it by supplying `job: {title, originMessageId?}`
to `request_worker`, under that request's `requestId`. Subsequent requests use `job: {id}`. (The `job_event` tool, which
opened a job on its own, was removed in #473; the jobs it opened are unchanged.) The origin must be a Human message visible to that brain in its project. Human
sees all jobs; a brain sees only its own. Job metadata never grants access to a private conversation.

Task changes update job counts and state in the same transaction: a job with unfinished work is active; once every task
is terminal the job is done or cancelled. A settled job can still receive another task, which makes it active again.
Migration 36 adds `jobs`, its request ledger `job_events`, task job links and the launch attempt kind. Migration 73
drops `jobs.closed_at`: closing a job is removed, and a job a release closed keeps its state.

Each open job's status, with what changed since Human last looked, shows in [Needs you](needs-you.md#jobs) and at the
top of the assigning brain's DM: the tasks accepted out of all, and each open task's worker, state and time in it, next
action and last progress line. Migration 64 adds each job task's status row (kept by every change of the task, a
reserved worker joining and a removed worker's task cancelled included), Human's seen marker per job and the indexes it
reads.

A job that becomes done or cancelled is listed in [Needs you](needs-you.md#finished-jobs), under Finished, until Human
closes it or opens its thread; the job records the revision and time of that finish (migration 65). A task that
runs again (a revise) ends the finish, and the next one is listed anew.

## Human actions

`POST /api/ui/tasks/:id/control` accepts `requestId`, `expectedRevision` and an `action` object. Exact retries return
one committed result; a stale revision requires reloading the task. The action enters the task thread so the brain and
worker receive it through normal delivery.

- `{type:"cancel", reason}` cancels immediately. A task-bound worker is archived and its session is queued for closure;
  a fixed worker receives the event and remains an available identity.

The brain that assigned a task can cancel it too (#541), with the same action sent as a task event (`task_event`
`{type:"cancel", reason}`, `POST /api/agent/tasks/:id/events`), fenced by revision and request ID like its other events.
Its reason enters the task thread, and the cancel does what Human's does: a fixed worker receives the event as mail,
told to stop at once, and remains an available identity; a task-bound worker is archived in the same transaction, so it
leaves the task channel, a wait it has pending ends as superseded rather than with the event, and its session is queued
for closure. `release_worker` then succeeds, also with the worker named as the cancel's response shows it
(`Forge (archived)`). The brain uses it when the work must stop, such as a worker that stopped listening for hours,
where until now it could only revise the task; it can then give the task to a new worker with `request_worker` and
`taskId`. No other brain and no worker can send it (403), a finished task (`accepted_complete`, `cancelled`, or
`rejected` from before #474) is not cancelled again (409), and `POST /api/ui/tasks/:id/control` stays Human's alone:
Human keeps every control it had, over every task. The thread says who cancelled ("Human cancelled this task" or "The
assigning brain cancelled this task"), and [Supervision](supervision.md#resolved-by-you-and-left-otherwise) counts only
Human's cancel as Human's.

Cancel is Human's one task control. Pause (soft or hard), resume and the hard stop were removed (#474): none was used.
The server refuses them, their events stay readable in a task's thread, and migration 72 puts a task Human had paused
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

A kill closes exactly the session its launch started, never a later one that took the same name (a relaunch or a
resume). A launch's `launched` result carries the session's tmux creation time (`createdAt`, Unix ms) when Server.app
could read it, kept as `launch_requests.session_created_at` and cleared whenever the request is handed out to launch.
The kill reads it as it is handed out, so a close queued while its launch was still running gets it too, and carries
it as `createdAt` with the launch's `host` (absent for this Mac): Server.app then stops only the session with that
host, name and creation time, and reports `killed` when that session is already gone. A kill whose launch reported no
time (a failed launch, or one from before migration 69) names the session alone and closes whatever holds the name.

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

The Human snapshot carries `agentWork`: per agent with open tasks, the newest task it holds, how many it holds, has
assigned and has to review, and when the newest of them last changed (`updatedAt`, which restart recovery shows). Task,
channel-archive and project events publish a full `agent-work` map. The UI no longer
polls the separate nav-status endpoint. Its pure `agentRuntime` selector keeps server activity separate from native
terminal evidence: an unavailable broker means unknown session state, not a stopped session. Reported terminal labels
remain display metadata and never give the Node server permission to execute a command.

Resume preserves Hivemind's existing name-based identity model: this is not authentication against another local process
that can impersonate an agent. The signed native launcher authenticates execution authority, not the model process
identity.

## Pull requests

A task's worker or brain that waits for a pull request's CI or reviews calls `watch_pr` with the task id, the
repository and the number, and keeps waiting for mail. Hivemind Server.app reads the pull request with Human's own `gh`
every 2 minutes, and the task thread hears when its checks finish, on a conflict, a review, a merge or a close, as a
system notice to the task's worker and brain. Watching stops on a merge, a close, or when the task ends. See
[Pull request watches](pull-requests.md).

## Human task history API

`GET /api/ui/tasks` returns `{items,jobs,hasMore,nextCursor}` from one read transaction, with 50 tasks by default
and at most 100. Optional `project` is a project slug; optional `channel` is a channel id or name (looked up in that
project), and lists that channel's tasks only. `cursor` is bound to the project and channel filter. Filtering happens
before the limit. `GET /api/ui/tasks/:id` returns `{item}`. Both are Human UI endpoints and reject agent credentials.
Each item contains the full task, its actual project, worker and brain identities, and the saved template label when
available. Archived or removed participants remain readable by id. The job list includes page-linked jobs and all
active empty jobs in scope, so a new Human request is visible before its first task exists. A job belongs to no
channel: with a channel filter, an empty job is listed when the Human request that opened it was posted in that
channel.

Migration 37 adds indexes for the descending task cursor and saved launch-template lookup. It changes no task data.

## Task dashboard

Use **Tasks** in the project sidebar or mobile navigation, or **All tasks** in the project rail/top bar. Jobs group the
cards; active jobs remain visible before any task is assigned. Each card includes the latest saved checkpoint, template,
worker and brain, native terminal access when available, and the actions allowed by its current state. A realtime change reloads the first page; use Load older tasks to browse further.

A project's Tasks view has a **Channel** filter: All channels, or one of the project's channels and DMs (archived ones
are marked). The filter is part of the route (`#/tasks/<project>/c/<channel>`), and each project remembers in this
browser the filter its Tasks view showed last: its **Tasks** entry opens with it. Channels have no Tasks tab of their
own. A DM's header, a task DM between a brain and a worker included, counts all the open tasks of the DM, and the count
opens this view filtered to the DM. An old link to a channel's Tasks tab (`#/c/<channel>/tasks`) opens the view
filtered to that channel, and Back skips the old link. A route naming a channel of another project moves to that
project and is never remembered as the first project's view.

**Open thread** opens the task conversation. **Ask <brain>** opens its DM and inserts a task link into the draft;
it does not send a message. Removed brains remain visible in task history but cannot receive new DMs.

A blocked task, with what its worker needs, also waits for Human in [Needs you](needs-you.md), which shows each
project's active tasks and newest checkpoint next to what waits: the place to look first, with Tasks for the detail.
A finished job is listed there too, apart from what waits, with **Open thread**.
The checkpoint is shown with the worker that saved it and the objective it was saved for, and marked as saved before
the task was revised or reassigned when it was (the same freshness as `get_handoffs`).

Traffic is the worker's API response-byte counter since this server started, including archived workers. It is neither
per-task usage nor model token consumption and is unavailable after a restart until new traffic is measured. An unknown
cancel outcome retains its request ID; check status before retrying.
