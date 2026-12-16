# Worker templates

A worker template is a worker Human allows the brains of one project to launch: the agent CLI and how to run it, plus
what a brain needs to pick it. Templates are the first step of brain-launched, task-bound workers; see the
[roadmap](agent-management-roadmap.md). Human edits templates; brains request task-bound workers through the durable
launcher queue. Hivemind Server.app executes the queued launches with the template secrets.

## Editor

**Project settings → Worker templates…** lists the project's templates with Edit, Duplicate and Delete (after a
confirmation). The editor has the Launch sheet's fields (software, model and effort, CLI flags, environment variables
as `NAME=value` lines) plus the name, slug, "when to use it" description, seniority, focus, how many may run at once,
secret names, the [permission profile](#permissions) and whether brains may use it. A model that is in no list (a new one, or a gateway's own name) goes in
**Model → Custom model…**: one token the CLI takes as it is, with an effort when the CLI has one. A command preview shows what the template will run, built by the same
code as the Launch sheet; Hivemind adds the prompt that joins the worker to its task at launch. Save is offered only
when the preview builds and the environment variables are valid; the server's reason is shown if it refuses.

## A template

| Field | Rule |
| --- | --- |
| `slug` | 1–32 lowercase letters, digits and `-`, starting with a letter or digit; unique in the project |
| `label` | 1–80 characters, shown to Human and brains |
| `description` | 1–500 characters: when a brain should use this worker |
| `software` | The agent command, as in the Launch sheet (`codex`, `codex2`, `claude`…): one command, no shell metacharacters. OpenCode is refused: it is no longer supported. To run a wrapper or an alias under an [account](accounts.md#command), keep Software `codex` or `claude` and name the wrapper in the account's Command |
| `model`, `effort` | As in the Launch sheet; empty for the CLI's default. `effort` is one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent` (`ultra` and `persistent` only for Codex, on the models that take them) |
| `extraFlags` | CLI flags, at most 1,000 characters, no shell metacharacters. With a permission profile other than Unmanaged, a flag that sets permissions itself is refused ([Permissions](#permissions)) |
| `permissionProfile` | `read-only`, `development`, `full` or `unmanaged`: what its workers' CLI may do without asking ([Permissions](#permissions)). A new template gets `development` when it names none; an edit that names none keeps the saved one |
| `environment` | Non-secret environment variables, with the [launch environment](terminal-broker.md#launch-environment) rules |
| `secretNames` | Up to 8 names of secret environment variables (for example `GITHUB_TOKEN`); never the values |
| `seniority`, `focus` | The worker's seniority (`junior`, `mid`, `senior`) and an optional focus label (at most 80 characters) |
| `maxConcurrent` | How many workers of this template may run at once, 1–8 |
| `enabled` | Whether brains may use it |
| `accountId` | Optional: the [account](accounts.md) every launch of this template uses, an account of Software's driver (`codex` or `claude` exactly). Missing or `null` follows the driver's policy. Refused when the account is unknown, its driver differs from Software, or a launch variable or secret name would conflict with it (`account_unknown`, `account_driver_mismatch`, `account_env_conflict`) |
| `hostId` | Optional: the [remote host](remote-hosts.md#launch) its workers run on, a host id from Hivemind Server.app's catalog. Missing or `null` is this Mac, as before hosts. A new pick must be in the catalog (`hostId: the host does not exist`); a template keeps the host it has when that host is gone, and its launches then wait for it |

A template is checked with the same launch builder the Launch sheet uses, so any template that saves can be launched.
A template saved for OpenCode, which Hivemind no longer supports, is kept but turned off by the upgrade: the list says
why, and it saves and can be turned on again once another Software is chosen.
Every edit bumps its `revision`; edits and deletions must name the revision they started from. A project has at most
32 templates. Deleting a project deletes its templates.

## Launching from a template

**Launch agent → From a template…** starts a worker for one task (roadmap Phase A1; brains get the same in Phase A3):
choose the project, an enabled template, a short **Task** name and the workspace path. The preview shows the command
with a stand-in for the ticket. **Start** reserves the worker ([Reserved workers](identity-lifecycle.md#reserved-workers)),
named after the task, and starts it in its own tmux session with the template's environment variables and its id, so
Hivemind Server adds the template's secrets from its Keychain to the launch file. Like Launch agent, the sheet exists
only in the apps. The launch prompt joins with `claim=<ticket>` and tells
the worker to create its own git worktree and branch when its task arrives. A template at its `maxConcurrent` limit
cannot be launched; a reserved worker whose launch fails gives up after 30 minutes.

A template with an **Account** (`accountId`) starts every worker under that account. Without one, a template whose
Software is exactly `codex` or `claude` follows that driver's policy when it has accounts, as the Launch sheet's Auto
does. **Start** and **Open in Terminal** choose the account before they reserve the worker, so a launch that cannot take
one reserves nothing and the sheet says why: the pinned account was removed or every account is used up. A variable or
secret name of the template that the account manages disables both and shows the conflict. A pin wins even when its
account is used up: the worker starts and, on the Mac, the sheet shows the account's warning. A brain's request
chooses its account the same way; if none can take it,
the request stays queued and is tried again on each poll, so it starts once the first reset has passed. See
[Choosing an account](accounts.md#choosing-an-account).

The account also decides the command the worker runs. An account that names its [command](accounts.md#command), for
example a wrapper script `claude-work`, runs it in place of the template's Software, with Software's flags and the
template's variables as they are; this holds for **Start**, a brain's request and a resume alike. The editor's and the
sheet's command preview show the pinned account's command; without a pin they show Software's own and name the
accounts that would run another. A template whose Software is itself an alias (`claude-work`) keeps launching, without
an account, and its editor says how to move the alias into an account
([Moving an alias into an account](accounts.md#moving-an-alias-into-an-account)).

A template with a **Host** (`hostId`, shown only once Hivemind Server has a host) starts every worker on that host:
**From a template…** sends the launch there with the host's MCP, and refuses while the host is offline. A brain's
request records the host it was made for (`launch_requests.host_id`, migration 45) and waits, queued, while that host
is offline, without holding up launches for this Mac or other hosts (`hostWaiting` on the request). A resume goes back to
the host the worker last ran on. See [Launch](remote-hosts.md#launch).

"Used up" comes from the account's stored usage, which the Accounts sheet shows too ([Usage](accounts.md#usage)): an
account without a read yet is never used up. A worker of a Claude template that runs under an account also feeds that
account's usage: its session gets Hivemind's status-line tap, which shows the account's own status line but not one set
in the project's `.claude/settings.json` or `.claude/settings.local.json`
([Claude status-line tap](accounts.md#claude-status-line-tap)).

## Statistics

The template list shows one line per template, and the editor of a saved template a **Statistics** section, so Human can
choose templates by results. A **Statistics** select picks the window: the last 7, 30 (the default) or 90 days, or all
time. The server computes them on each request from the task history and the launch records; nothing is stored or
sampled, and no model is asked.

A template's **task** is one task given to workers started from it: by a brain with `request_worker`, or by Human with
**From a template…** and then given a task with `assign_task`. It counts once, however many of the template's workers
had it (a brain that replaces a cancelled worker with another of the same template), with all their events, and it is in
the window when the first of them was given it. A task moved to a worker of another template counts for each template,
each with its own workers' events: events are matched by the worker their task event names.

| Metric | What it counts |
| --- | --- |
| Tasks, accepted | Tasks in the window; those the assigning brain accepted while a worker of the template had them. The editor also says how many are still open (a launch that waits counts) and how many ended without acceptance: cancelled, rejected, a launch that failed, or moved to a worker of another template or a fixed worker |
| Rework | The share of tasks with at least one review that requested changes (`changes_requested`). A task not reviewed yet counts as not reworked: 0% when no task has a change request, none when there are no tasks |
| Review rounds | Reviews per reviewed task: 1 is accepted at the first review |
| Median to acceptance | The median time from when a worker of the template was first given the task to the review that accepted it. Paused time and time waiting in the launch queue count |
| Blocks per task | `block` task events per task, with their reasons |
| Account usage | Not available (see below) |

**Block reasons.** A worker's `block` may say why with `reason` ([Task protocol](../TASK-PROTOCOL.md)): `authorization`
(Human must allow an action), `permission` (the worker's CLI or sandbox refused one), `environment` (tools, network or
credentials), `decision` or `other`. A block without one, as every block before this field, gets a reason estimated
from what it said it needed, by a conservative keyword match (for example "permission denied" or "sandbox" is
permissions, "approval" or "sign-off" Human authorization, "not installed" or "VPN" environment, "which approach" or
"should we" a decision); a block that matches none is `other`. The editor says how many reasons were estimated.

**Revisions.** Each worker records what it runs: the template's id, label, revision, Software, model and effort. A
reserved worker records them in `agents.template_snapshot`, whoever started it; a brain's launch also records them in
`launch_requests.template_snapshot`, at request and again at dispatch, as Human may edit the template while the launch
waits, and statistics use what Hivemind Server.app actually started. **From a template…** sends the revision it built
the command from, and the reservation is refused when the template changed since (see
[Reserved workers](identity-lifecycle.md#reserved-workers)). A hard resume records the revision it relaunched with.

The editor shows one row for all revisions and one per revision, newest first, with its settings; the current revision
is marked. A task goes to the revision its workers ran: what each worker started with, and what each hard resume that
launched relaunched with. A worker that never ran on the task (its launch failed, or it posted no task event and no
longer has the task) adds nothing; a failed resume adds nothing either. A task whose workers ran more than one revision,
after a hard resume of an edited template or a replacement started from another revision, belongs to no single
revision: it counts in **Several revisions** (`mixed`) and in the all-revisions row, once. Workers and launches from
before Hivemind recorded the revision form one row, **Earlier launches**, shown with the template's current settings; a
task that one of them and a worker that recorded its revision both ran counts in **Several revisions**.

**Account usage.** Not available. Hivemind keeps only the latest usage reading of each [account](accounts.md#usage),
not a history, and an account's usage is shared by every agent that runs under it, so the part one template's tasks
consumed cannot be told apart. The editor says so instead of showing a number.

The reads are indexed: the template's workers (`idx_agents_template`, migration 52), the `assign` and `revise` events that
gave them tasks (`idx_task_events_assignee`, migration 52) with their claim launches, then the events of those tasks by
task (`task_event_task`), with the time of each event's message and, for a launch outcome, what that launch ran.

## Permissions

Each template picks a **permission profile**: what its workers' CLI may do without asking anyone. Workers run with
nobody at their terminal, so a CLI that stops at a permission prompt, or at its classifier, stops the task. A profile
replaces that prompt with a fixed answer: what it allows runs at once, and what it does not allow fails at once, so
the worker can say what it lacks. The editor's **Permissions** select describes each profile and what it becomes for
the template's CLI; the command preview shows it.

| Profile | What the worker may do |
| --- | --- |
| **Read-only** | Read and search the workspace and talk to Hivemind. It cannot change files; everything else fails without a prompt. |
| **Development** (a new template's default) | Change files and run commands without asking, for routine development, within what the CLI can still guard: Claude keeps out of credential folders and `sudo`, Codex stays in its workspace sandbox. |
| **Full** | No permission prompts and no sandbox: everything the CLI can do. Your own Claude deny rules still apply. |
| **Unmanaged** | Hivemind passes nothing: the CLI's own configuration and the template's CLI flags decide, as before profiles. |

### What each CLI gets

The profile is translated at launch into the CLI's own settings. It is added to the command Hivemind builds, so a
template's launch from **From a template…**, a brain's request, a resume after a hard pause and a relaunch all get it.

| CLI | Read-only | Development | Full |
| --- | --- | --- | --- |
| Claude (`claude` and aliases) | settings file, `dontAsk` mode | settings file, `dontAsk` mode | settings file, `bypassPermissions` mode |
| Codex (`codex` and aliases) | `-s read-only -a never` | `-s workspace-write -a never`, with the network and the project's `.git` folder writable | `-s danger-full-access -a never` |
| Cursor (`agent`, `cursor-agent`) | not applied | `--sandbox enabled` | `--force` |
| Any other CLI | not applied | not applied | not applied |

**Claude.** The session's shell first runs `hivemind claude-settings <profile>` with this Hivemind's own CLI (the
remote runtime's on a [remote host](remote-hosts.md#launch)), which writes a settings file and prints its path; Claude
then starts with `--settings <that file>`, and does not start at all when the file could not be written. The file holds
the profile's `permissions`:

- Read-only and Development use the `dontAsk` mode: a tool that no allow rule covers is refused at once instead of
  asked. Both allow `Read`, `Glob`, `Grep` and Hivemind's own tools (`mcp__hivemind`), and deny the file tools in
  `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.hivemind` and `~/Library/Application Support/Hivemind`. Read-only also allows
  `git status`, `git diff`, `git log`, `git show` and `ls`, and denies `Edit`, `Write` and `NotebookEdit`.
  Development allows the file tools, `Bash`, `WebFetch` and `WebSearch`, and denies `Bash(sudo *)`.
- Full uses the `bypassPermissions` mode and adds no rule. On an account that never accepted that mode, Claude may ask
  once to confirm it, at the worker's terminal.

The file only adds to your settings: Claude merges it with your user, project and local settings, and a deny rule of
yours is checked before any allow rule and before the mode, so no profile undoes it. Your own settings files are never
read or written. When Hivemind Server.app gave the session its
[status-line tap](accounts.md#claude-status-line-tap), the tap's settings go into the same file, so Claude still gets
one settings file. The files are kept in `<HIVEMIND_HOME>/clients/claude-settings` (folder 0700, files 0600), named by
their content: launches with the same settings share one, and a file is never rewritten under a running session.

**Codex.** `-a never` everywhere, so what the sandbox refuses fails instead of waiting for an approval, and
`-c mcp_servers.hivemind.default_tools_approval_mode=approve`, so Hivemind's own tools, such as submitting a result,
never wait either; other MCP servers keep their mode. This needs the Hivemind server in Codex's configuration under the
name `hivemind`, as `hivemind mcp-config --codex` writes it: without it Codex refuses to start. Codex's `workspace-write`
sandbox alone has no network and keeps `.git` read-only, so a worker could neither fetch nor commit. Development
therefore adds `-c sandbox_workspace_write.network_access=true` and makes the `.git` folder of the folder it starts in,
the project's worktree, writable (`sandbox_workspace_write.writable_roots`), so the worker can create its worktree
inside the project folder and commit there. A worktree outside the project folder stays read-only. Codex's sandbox
limits writes and the network, not reads. Checked with `codex sandbox` (Codex CLI 0.177).

**Cursor.** Its CLI has no read-only setting, so Read-only passes nothing and the editor says it is not applied.

**Conflicting flags.** With a profile other than Unmanaged, the template's CLI flags may not set permissions
themselves: `--permission-mode`, `--dangerously-skip-permissions` and `--settings` for Claude; `-s`/`--sandbox`,
`-a`/`--ask-for-approval`, `--dangerously-bypass-approvals-and-sandbox`, `--full-auto`, `--yolo`, `--approve-for-me` and
`-c` overrides of `sandbox_mode`, `approval_policy`, `sandbox_workspace_write` or Hivemind's approval mode for Codex;
`-f`/`--force`, `--yolo`, `--sandbox`, `--mode`, `--plan` and `--auto-review` for Cursor. Such a template is refused,
with the flag named: remove it, or choose Unmanaged.

### Templates from before profiles

The upgrade (migration 53, `permission_profiles`) gives every existing template the **Unmanaged** profile: its launches
keep running exactly as before, with the CLI's own configuration and the template's CLI flags. No other profile would
do that: each adds settings a running setup did not have, and Codex refuses a sandbox or approval flag given twice, so
a template that already passes one would stop launching. Unmanaged stays on offer; choose another profile in the editor
when you want Hivemind to set the permissions. A brain cannot widen an Unmanaged worker, since Hivemind passes it
nothing to widen.

### The project's maximum and relaunches

**Project settings → Permission maximum** is how far a brain may widen a worker's profile without asking you. Every
project starts at Read-only, the narrowest profile, so a brain widens nothing until you raise it. It does not limit
what a template itself picks.

A worker whose CLI refuses something the task needs blocks its task with the reason `permission`
(`task_event {type: "block", needed, reason: "permission"}`), naming the refused command or file; it never works around
the refusal. Its brain may then call `relaunch_worker` with a UUID `requestId`, the worker's exact name and a wider
`permissionProfile`, up to the project's maximum (`worker_templates` returns it as `maxPermissionProfile`, beside each
template's `permissionProfile`). Above the maximum the call is refused with the advice to ask you, and the brain asks.

A relaunch closes the worker's session and starts it again as the same identity, with the wider profile, once Hivemind
Server.app confirms the close: on the host where it last ran, holding its template slot, and in the same CLI
conversation when Hivemind finds it among the CLI's transcripts on this Mac (a worker on a remote host starts a new
conversation and rereads its handoff). The task stays blocked until the worker continues it, and the relaunch is in the
task's thread. The wider profile stays with the worker for the rest of its task, a resume after a hard pause included.
A worker's current profile is the one its session was started with (`launchedProfile` on its launch request), even when
you edited the template since; a relaunch runs with the wider of the requested profile and the template's current one.

A relaunch is refused, with the reason, when the worker is not the brain's own joined task-bound worker, when its task
is not blocked with the reason `permission`, when a launch of the worker is still in progress, when the worker already
has that profile or a wider one, when its template is Unmanaged, and when the profile changes nothing for its CLI (Cursor
at Read-only, an unknown CLI). Each permission block allows one relaunch: once a relaunch has started, the worker blocks
again if it still lacks something. A relaunch whose launch fails leaves the worker as it was, and the brain may ask
again. Retrying the same `requestId` and payload returns the same request, and asks again for a session close that
failed. `POST /api/agent/workers/relaunch` is the same call over HTTP.

The block reasons are `authorization`, `permission`, `environment`, `decision` and `other` ([Statistics](#statistics)). The reason is stored
in the task event, shown in the thread (`Block reason: permission`) and in the worker's roster status, so statistics can
count it. A block without a reason is still accepted.

## Secrets

The server stores only secret **names**. Their values are entered in the template editor, in Hivemind.app on the Mac,
once the template is saved: each declared name shows whether a value is kept, with a
write-only field to set or replace it and **Remove**. The value goes from the page to the app and on to Hivemind
Server.app's terminal broker (`secrets.set`, see [Template secrets](terminal-broker.md#template-secrets)), which keeps it
in the login Keychain as a generic password: service `<Hivemind Server bundle id>.template-secrets`, account
`<template id>/<NAME>`. Nothing ever reads a value back: the broker answers with names only, and a value will leave
the app only in a launch's private file ([Launch file](terminal-broker.md#launch-file)) when brains launch
workers (Phase A2). A browser has no bridge, so it says to use the apps. Deleting a template in the apps also deletes
its secrets from the Keychain. A validation error names the field and the reason, never a value.

## HTTP (Human only)

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/ui/projects/:project/worker-templates` | | `{templates}` sorted by slug |
| `POST /api/ui/projects/:project/worker-templates` | `{slug, spec}` | the template, `201` |
| `PUT /api/ui/worker-templates/:id` | `{expectedRevision, slug?, spec}` | the template |
| `DELETE /api/ui/worker-templates/:id?revision=N` | | `{ok: true}` |
| `GET /api/ui/projects/:project/worker-templates/stats?window=30d` | | [statistics](#statistics) of every template of the project |

`POST /api/ui/worker-templates/:id/reserve` with `{label?, revision?}` reserves a worker from the template and returns
`{agent, ticket}` (`201`), or `409` when `revision` is no longer the template's; see
[Reserved workers](identity-lifecycle.md#reserved-workers).

`:project` is the project's slug or id. A stale revision answers `409`, a taken slug `409`, the 33rd template `429`.
The statistics `window` is `7d`, `30d` (the default), `90d` or `all`; another value answers `400`. The answer is
`{projectId, window, since, computedAt, accountUsage: {available: false, reason}, templates}`, where `since` is the start
of the window (`null` for all time) and each entry of `templates` has `templateId`, the metrics (`tasks`, `accepted`,
`open`, `closed`, `reviewed`, `reworked`, `reworkShare`, `reviewRounds`, `medianAcceptMs`, and `blocks` with `total`,
`perTask`, `byReason` and `estimated`) and `revisions`, the same metrics per revision with `revision` (`null` for the
launches that did not record one), `recorded`, `software`, `model` and `effort`. A share, rate or median is `null`
when nothing was reviewed, there are no tasks, or nothing was accepted.
Each committed change publishes a `worker-templates` realtime event with the `projectId`.

## Brain requests

Every brain launches workers automatically: a request is queued for Hivemind Server.app at once, with no approval
step. Human decides what a brain may launch through the templates themselves: which exist, which are enabled and how
many workers each may run at once.

`worker_templates` returns enabled templates in the brain's project, with their per-template capacity.
`request_worker` takes a UUID `requestId`, a template slug or id, a task contract and an optional task `slug`. It atomically
reserves an identity, assigns the task and creates a launch request. Retrying the same id and payload returns the same
result; reusing it with another payload fails. Without a slug the name derives from the objective. The task-bound worker
creates its own worktree and branch before working. For an existing cancelled task, or one whose previous worker is no
longer available, pass `taskId` and `expectedRevision` together. Only its assigning brain can replace the worker.

A template at its `maxConcurrent` limit refuses the request. The queue holds to the same limit when it starts a
launch: one that was queued within a higher limit, before Human lowered it, stays queued until a worker of the
template leaves, or expires with its reservation, without holding up the launches behind it. Launch outcomes appear
in the task history. See [Terminal broker](terminal-broker.md) for the signed queue and crash recovery.

Task acceptance and Human cancellation automatically close and archive task-bound workers.
See [Jobs and task control](task-orchestration.md) for grouping, pause and resume.

`release_worker` closes and archives an owned task-bound worker after its task ends or is revised away. Its history
remains, with an archived label, while it disappears from the roster. Its template slot remains occupied until the
launcher acknowledges session cleanup; a failed kill requires an explicit retry. Fixed workers are unaffected.

Migration 35 adds the per-brain mode, archive timestamp and request retry fingerprint. Back up the entire state home
with every server stopped before Human upgrades; no migration is applied to production by preparing these PRs.
