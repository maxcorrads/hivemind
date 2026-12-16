# Worker templates

A worker template is a worker Human allows the brains of one project to launch: the agent CLI and how to run it, plus
what a brain needs to pick it. Templates are the first step of brain-launched, task-bound workers; see the
[roadmap](agent-management-roadmap.md). Human edits templates; brains request task-bound workers through the durable
launcher queue. Hivemind Server.app executes the queued launches with the template secrets.

## Editor

**Project settings → Worker templates…** lists the project's templates with Edit, Duplicate and Delete (after a
confirmation). The editor has the Launch sheet's fields (software, model and effort, CLI flags, environment variables
as `NAME=value` lines) plus the name, slug, "when to use it" description, seniority, focus, how many may run at once,
secret names and whether brains may use it. A model that is in no list (a new one, or a gateway's own name) goes in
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
| `extraFlags` | CLI flags, at most 1,000 characters, no shell metacharacters |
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

`POST /api/ui/worker-templates/:id/reserve` with `{label?}` reserves a worker from the template and returns
`{agent, ticket}` (`201`); see [Reserved workers](identity-lifecycle.md#reserved-workers).

`:project` is the project's slug or id. A stale revision answers `409`, a taken slug `409`, the 33rd template `429`.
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
