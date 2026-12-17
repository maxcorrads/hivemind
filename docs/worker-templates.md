# Worker templates

A worker template is a worker Human allows the brains of one project to launch: the agent CLI and how to run it, plus
what a brain needs to pick it. Templates are the first step of brain-launched, task-bound workers; see the
[roadmap](agent-management-roadmap.md). Human edits templates; brains request task-bound workers through the durable
launcher queue. Hivemind Server.app executes the queued launches.

## Editor

**Project settings → What agents may do → Worker templates** (the row counts them, and those whose profile is
Unmanaged: **Worker templates · 3, 1 Unmanaged**) lists the project's templates. Each card shows the template's name and slug,
what it runs, its "when to use it" description, its [statistics](#statistics) as compact figures for the chosen window
(tasks, accepted, rework, median to accept, blocks per task) and its [permission profile](#permissions) as a chip:
**Unmanaged · brains cannot widen** is a warning, with **Choose a profile**, which opens the editor at Permissions; a
profile its CLI does not get warns too ("Read-only · not applied to agent"). With two or more templates, a comparison
table at the top shows them side by side over the same window: Template, Tasks, Rework, Median to accept and Blocks/task.
The worst value of each column is tinted, among templates with at least 5 tasks only (when two or more have a value and
they differ); a template with fewer than 5 tasks is dimmed. Up to 3 tasks, rework is a count ("1 of 3") rather than a
percentage, here and in the editor.

Each card has Edit, Duplicate and Delete. **Delete** says what goes with the template before it goes: the statistics of
its tasks over all time ("14 tasks of statistics go with it"). What is known shows at once; **Delete** is offered once
they are counted, or could not be. It offers **Cancel**, **Disable instead** (brains stop using it, its statistics
stay; only for a template brains may use) and **Delete**. Disabling also cancels the template's launches still waiting to start (a worker waiting for a
remote host, say), and a task waiting for a new worker of it is cancelled with it; the dialog says so, and so does the
editor when **Brains may use this template** is turned off. A delete or disable that fails (the template has workers or
launches still running, or changed in another window) says why beside Close, in the list's footer, over the list it
reloads. The sheet saves to the project it was opened for: if that project is deleted meanwhile, the sheet closes and a
save is refused, even when a new project has taken its slug.

**The editor** is titled **Edit <template>** (or **New template**) and puts the essentials first, under headings, in two
columns as in the Launch sheet: **Template** (name, "when to use it"), **Agent** (software, model and effort, the
[account](accounts.md) and, when Hivemind Server has a host, the [host](remote-hosts.md#launch)) and **Access** (the
[permission profile](#permissions), with the template's permission blocks in the statistics' window next to it when there
are any, and whether brains may use it). A Software alias that takes no account is a warning, not a help line.
**Advanced** holds the rest: the slug, how many may run at once, seniority, focus, CLI flags and the command preview.
It opens when the template holds anything but the defaults there (a slug other than the one its name makes, seniority
other than senior, a focus, other than 2 at once, CLI flags) or when one of them has an error, and its summary lists
what it holds while closed, with **Needs a fix** while one has an error. A save the server refuses for a field in Advanced (a slug another window took
meanwhile, say) opens it at that field. A new template's slug is made from its name (lowercase letters,
digits and `-`, numbered past the project's other slugs: `docs-writer-eu`, `reviewer-2`) until you edit it; a saved
template keeps its slug when renamed, as brains name it. A model that is in no list (a new one, or a gateway's own name)
goes in **Model → Custom model…**: one token the CLI takes as it is, with an effort when the CLI has one. The command
preview shows what the template will run, built by the same code as the Launch sheet: the command on its own, ending in
`'<prompt>'`, and the prompt it passes folded under **Prompt**; Hivemind adds the prompt that joins the worker to its
task at launch. Save is offered only when the preview builds and the slug is valid and free; the server's reason is shown if it refuses, beside Save in the
editor's footer.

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
| `seniority`, `focus` | The worker's seniority (`junior`, `mid`, `senior`) and an optional focus label (at most 80 characters) |
| `maxConcurrent` | How many workers of this template may run at once, 1–8 |
| `enabled` | Whether brains may use it |
| `accountId` | Optional: the [account](accounts.md) every launch of this template uses, an account of Software's driver (`codex` or `claude` exactly). Missing or `null` follows the driver's policy. Refused when the account is unknown or its driver differs from Software (`account_unknown`, `account_driver_mismatch`) |
| `hostId` | Optional: the [remote host](remote-hosts.md#launch) its workers run on, a host id from Hivemind Server.app's catalog. Missing or `null` is this Mac, as before hosts. A new pick must be in the catalog (`hostId: the host does not exist`); a template keeps the host it has when that host is gone, and its launches then wait for it |

A template is checked with the same launch builder the Launch sheet uses, so any template that saves can be launched.
A template saved for OpenCode, which Hivemind no longer supports, is kept but turned off by the upgrade: the list says
why, and it saves and can be turned on again once another Software is chosen.
Every edit bumps its `revision`; edits and deletions must name the revision they started from. A project has at most
32 templates. Deleting a project deletes its templates. A template has no environment variables or secrets: migration
73 (`drop_unused_configuration`) took `environment` and `secretNames` out of every saved template, and a spec that
names either is refused as an unknown key. Secret values saved earlier stay in the macOS Keychain, unused: delete the
items labelled "Hivemind worker template secret <name>" in Keychain Access.

## Launching from a template

**Launch agent → From a template…** starts a worker for one task (roadmap Phase A1; brains get the same in Phase A3):
choose the project, an enabled template, a short **Task** name (optional) and the workspace path. The command preview,
folded, shows the command with a stand-in for the ticket. One status line says the first reason Start is off (the
template's host is offline or gone, the template is at its limit, the launch's Hivemind connection could not be read,
its command does not build, or the terminals are not ready, with the terminal
notice's own button), and only for the project and template chosen now. Once a worker starts, the sheet says
**Started <worker> on <host>**, with the account it runs under, and offers **Open agent** (its panel) and **Launch
another**. While a launch runs, the project and template cannot change. The app takes one launch a second per window,
so a Start right after another waits that out before it reserves a worker; a launch refused before anything ran (that
limit, or a launch the page itself refuses) gives its worker back at once. **Start** reserves the worker ([Reserved workers](identity-lifecycle.md#reserved-workers)),
named after the task, and starts it in its own tmux session. Like Launch agent, the sheet exists
only in the apps. The launch prompt joins with `claim=<ticket>` and tells
the worker to create its own git worktree and branch when its task arrives (a Read-only worker is told to work in the
existing checkout instead, [Permissions](#permissions)). A template at its `maxConcurrent` limit
cannot be launched; a reserved worker whose launch fails gives up after 30 minutes. **Start** reserves against the
template revision the sheet built the command from: a template edited since, in another window, is refused and
nothing is reserved; the sheet then shows the template as it is now, so a launch never runs settings (permissions
included) changed meanwhile.

A template with an **Account** (`accountId`) starts every worker under that account. Without one, a template whose
Software is exactly `codex` or `claude` follows that driver's policy when it has accounts, as the Launch sheet's Auto
does. **Start** and **Open in Terminal** choose the account before they reserve the worker, so a launch that cannot take
one reserves nothing and the sheet says why: the pinned account was removed or every account is used up. A pin wins even when its
account is used up: the worker starts and, on the Mac, the sheet shows the account's warning. A brain's request
chooses its account the same way; if none can take it,
the request stays queued and is tried again on each poll, so it starts once the first reset has passed. See
[Choosing an account](accounts.md#choosing-an-account).

The account also decides the command the worker runs. An account that names its [command](accounts.md#command), for
example a wrapper script `claude-work`, runs it in place of the template's Software, with Software's flags and the
template's variables as they are; this holds for **Start**, a brain's request and a relaunch alike. The editor's and the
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

## Resuming a template worker

A worker started from a template resumes **with the settings it was running with**: its template's Software, model,
effort, CLI flags and account as its latest launch ran them, and the permission profile its session ran with. This holds
wherever the apps resume it: [restart recovery](terminal-broker.md#restart-recovery), **Launch agent → Resume same
employees** and an agent's **Resume…** (Needs you, the agent panel). The Launch sheet's own Software, model, flags and
Account are for brains, fixed workers and new launches; a template worker never takes them in place of its own, and a
resume never guesses: what cannot be established waits for you, with the reason.

**What is recorded.** The worker's latest launch is the newest of three records:

- a launch from the [queue](#brain-requests) that Hivemind Server.app confirmed it started (its launch command
  acknowledged as launched, whatever closed the session since): `launch_requests.template_snapshot`, written at
  dispatch, with the profile the session was handed out with (`launched_profile`). A launch dispatched but never
  acknowledged, or called off before it was, never ran and counts for nothing;
- a resume from the apps: once Hivemind Server.app created its session, the app sends what it started with to
  `POST /api/ui/agents/:id/resumed-launch` (Human only; `revision`, `software`, `model`, `effort`, `extraFlags`,
  `permissionProfile`, `accountId`), kept in `agents.resumed_launch` (migration 71). A session found running was not
  started by that resume and is not recorded;
- its reservation (`agents.template_snapshot`), for a worker Human started **From a template…**, which has no launch
  request.

`whoami`, the worker's standing orders and `fetch_file` read the profile of that latest launch, and so does a brain's
[relaunch](#the-projects-maximum-and-relaunches) when it compares profiles: after a resume with other settings the
server and the worker agree on what it may do. `GET /api/ui/agents/recorded-launches` (Human only, read-only) returns,
by agent id, each joined or reserved worker's `templateId`, `label`, `recorded` (the fields that record holds, `at` and
`source`: `launch`, `resume` or `reservation`; `null` when nothing is known) and `current` (the template now, `null`
once deleted).

**Older records.** Snapshots kept less before this release: Hivemind 0.11.0 and earlier recorded only the template's
id and label on a launch request, and nothing on the worker; later releases also the revision, Software, model and
effort, without the CLI flags, profile or account. Each field is taken from its own source only: a snapshot's own
fields, the session's profile when its launch request recorded one, and, when the snapshot names the template's
current revision, the missing fields of that revision, which are the same. Nothing is taken from another revision.
When the settings cannot be rebuilt in full, the card says so ("Its launch did not record every setting it ran with,
with Full permissions, so they cannot be rebuilt.") and resumes only once you choose **Use the template's current
settings**; when the template was deleted too, it cannot resume from here.

**The card.**

- It says what the worker resumes with: "Resumes with the settings it was running with: Codex, revision 3, codex,
  Development permissions." A profile its CLI does not get says so ("Read-only permissions (not applied to agent)").
  The card's Software, model and effort show them (in an agent's **Resume…**, the Software, model, effort and extra
  flags fields at the top start from them, and stay out of the sheet's own saved settings), and the command preview has
  its CLI flags and profile. A model or effort changed on the card still wins, and is what the server records.
- The card's CLI is the settings' CLI. A Software of another kind left on the card from before is cleared; one typed
  there is refused ("It resumes with its template settings' CLI, codex: clear this card's Software."). A conversation
  of another CLI is not continued: **Find last conversations** does not fill it in, and a card that has one says to
  clear it.
- **Account.** Its empty choice is the settings' account ("As it ran (Codex work)", **Auto** for none), and **Auto**
  sets a pinned account aside, a removed one too. When **Find last conversations** finds the conversation in that
  account's folder, the card keeps it; only when that account does not hold the conversation does the card pin the one
  that does ([Resuming a conversation](accounts.md#resuming-a-conversation)).
- **The template changed since.** When the template's current revision is not the one it ran, the card says so,
  "Codex changed since it started (revision 3, now 5).", and offers **Use the template's current settings**, then
  **Use the recorded settings** to go back. The choice holds only for the record it was made on: when the record or the
  template changes, the card starts from the recorded settings again. A worker resumed with the current settings runs
  that revision from then on: the server records it, so its next resume starts there.
- **Checked again right before the launch.** The sheet reads the records once more when you launch: when another
  window resumed the worker meanwhile, or its template changed, nothing launches. The card shows what it would resume
  with now ("Fix was resumed elsewhere or its template changed since this sheet read its settings: check them, then
  launch again."), and a choice of the template's current settings made on the old record no longer holds.
- **Permissions.** The profile is exactly the one its session ran with, a profile a brain's relaunch widened included.
  A resume is yours, so the project's permission maximum, which limits only what brains do on their own, does not cap
  it, even when you lowered the maximum since. The template's current settings run its current profile.
- **Until it is read.** The card waits ("Reading the settings it was running with…"), and so does a card whose session
  still runs, since its launch starts it again if that session ends first. If the record cannot be read, or has no
  entry for the worker, the card says why, with **Retry**, and does not launch. A worker that joins while the sheet is
  open is read then.

Restart recovery shows the same lines and the same choice for each worker, reads the record once for each offer, keeps
**Resume N agents** off while it reads, and launches exactly what it showed: a record that changes afterwards is not
read again behind your back. A worker whose record could not be read, or cannot run, does not start and stays offered,
with **Retry**; a new offer starts from the recorded settings again.

The apps' resume is the same launch as any employee's: its environment variables are the ones the Launch sheet keeps
for its Software ([Launch environment](terminal-broker.md#launch-environment)), not the template's, and it carries no
template secrets. A launch from the queue, **From a template…** and a relaunch carry the template's.

## Statistics

The template list shows each template's figures and, with two or more templates, a comparison table
([Editor](#editor)); the editor of a saved template has a **Statistics** section, so Human can choose templates by
results. A **Statistics** select picks the window: the last 7, 30 (the default) or 90 days, or all
time (in the editor it sits beside the section's own **Statistics** heading). Statistics that fail to load say so
with a **Retry**; the list and the editor work without them. The server computes them from the task history and the
launch records, and keeps what it read of each task in memory until that task changes ([below](#how-statistics-are-read));
nothing is stored or sampled, and no model is asked. [Supervision statistics](supervision.md#tasks) count rework and blocks over all of a
project's tasks, templated or not (blocks by when they were raised), and open these for the breakdown per template.

A template's **task** is one task given to workers started from it: by a brain with `request_worker`, or handed with a
`revise` to a worker Human started with **From a template…** (before #473, a brain could also give one a task with
`assign_task`). It counts once, however many of the template's workers
had it (a brain that replaces a cancelled worker with another of the same template), with all their events, and it is in
the window when the first of them was given it. A task moved to a worker of another template counts for each template,
each with its own workers' events: events are matched by the worker their task event names.

| Metric | What it counts |
| --- | --- |
| Tasks, accepted | Tasks in the window; those the assigning brain accepted while a worker of the template had them. The editor also says how many are still open (a launch that waits counts) and how many ended without acceptance: cancelled, rejected, a launch that failed, or moved to a worker of another template or a fixed worker |
| Rework | The share of tasks with at least one review that requested changes (`changes_requested`). A task not reviewed yet counts as not reworked: 0% when no task has a change request, none when there are no tasks. Up to 3 tasks it reads as a count ("1 of 3") |
| Review rounds | Reviews per reviewed task: 1 is accepted at the first review |
| Median to acceptance | The median time from when a worker of the template was first given the task to the review that accepted it. Time waiting in the launch queue counts |
| Blocks per task | `block` task events per task, with their reasons |
| Account usage | Not available (see below) |

**Block reasons.** A worker's `block` may say why with `reason` ([Task protocol](../TASK-PROTOCOL.md)): `authorization`
(Human must allow an action), `permission` (the worker's CLI or sandbox refused one), `environment` (tools, network or
credentials), `decision` or `other`. A block without one, as every block before this field, gets a reason estimated
from what it said it needed, by a conservative keyword match (for example "permission denied" or "sandbox" is
permissions, "approval" or "sign-off" Human authorization, "not installed" or "VPN" environment, "which approach" or
"should we" a decision); a block that matches none is `other`. The editor says how many reasons were estimated.

**Revisions.** Each worker records what it runs: the template's id, label, revision, Software, model and effort (and,
from this release, its CLI flags, permission profile and account, which [resumes](#resuming-a-template-worker) read). A
reserved worker records them in `agents.template_snapshot`, whoever started it; a brain's launch also records them in
`launch_requests.template_snapshot`, at request and again at dispatch, as Human may edit the template while the launch
waits, and statistics use what Hivemind Server.app actually started. **From a template…** sends the revision it built
the command from, and the reservation is refused when the template changed since (see
[Reserved workers](identity-lifecycle.md#reserved-workers)). A [relaunch](#the-projects-maximum-and-relaunches) records
the revision it relaunched with.

The editor shows one row for all revisions and one per revision, newest first, with its settings; the current revision
is marked. A task goes to the revision its workers ran: what each worker started with, and what each relaunch that
launched relaunched with (before #474, a resume after a hard pause too). A worker that never ran on the task (its launch
failed, or it posted no task event and no longer has the task) adds nothing; a failed relaunch adds nothing either. A
task whose workers ran more than one revision, after a relaunch of an edited template or a replacement started from
another revision, belongs to no single revision: it counts in **Several revisions** (`mixed`) and in the all-revisions
row, once. Workers and launches from before Hivemind recorded the revision form one row, **Earlier launches**, shown with
the template's current settings; a task that one of them and a worker that recorded its revision both ran counts in
**Several revisions**.

**Account usage.** Not available. Hivemind keeps only the latest usage reading of each [account](accounts.md#usage),
not a history, and an account's usage is shared by every agent that runs under it, so the part one template's tasks
consumed cannot be told apart. The editor says so instead of showing a number ("Account usage is not shown per
template.", with the reason).

### How statistics are read

The reads are indexed: the template's workers (`idx_agents_template`, migration 52), the `assign` and `revise` events that
gave them tasks (`idx_task_events_assignee`, migration 52) with their claim launches, then the events of those tasks by
task (`task_event_task`), with the time of each event's message and, for a launch outcome, what that launch ran.

The server reads a project's tasks whole at the first request, then keeps in memory what it read of each one, without
the window (#539): its outcome, its reviews, its blocks counted by reason and the revision its workers ran. A later
request, in any window, reads the project's templates and only the project's tasks that changed since, from their own
events (`task_event_task`); when none did, it reads no task history at all. A task changes with each of its task
events, when its worker is removed from the hive (which cancels it), and when a launch for it is requested or Hivemind
Server.app starts it (which records the template again). The change is noted inside the transaction that makes it, so
the next request sees it once committed, before anything that commit publishes and even if publishing it fails. The
project's tasks are read whole again when its templates are no longer the same ones, after more than 1,000 of them
changed, and after another connection wrote to the database (`hivemind gc`, for example: SQLite's `data_version`
tells); a deleted project's are dropped, and a restarted server starts with nothing kept. At most 50,000 tasks are kept
over every project: past that, the projects read least recently are dropped first, and a project with more tasks is
read whole at each request. A request made inside another transaction reads everything and keeps nothing, as that
transaction may still roll back what it changed.

## Permissions

Each template picks a **permission profile**: what its workers' CLI may do without asking anyone. Workers run with
nobody at their terminal, so a CLI that stops at a permission prompt, or at its classifier, stops the task. A profile
replaces that prompt with a fixed answer: what it allows runs at once, and what it does not allow fails at once, so
the worker can say what it lacks. The editor's **Permissions** select describes each profile and what it becomes for
the template's CLI; the command preview shows it. **Launch agent** offers the same profiles for the brains and fixed
workers it starts ([Launch agent](#launch-agent)).

| Profile | What the worker may do |
| --- | --- |
| **Read-only** | Read and search the workspace and talk to Hivemind. It cannot change files: Claude gets no shell and no file edits, Codex its read-only sandbox; everything else fails without a prompt. Not applied to Cursor or an unknown CLI. |
| **Development** (a new template's default) | Change files and run commands without asking, for routine development. Codex stays in its workspace sandbox. Claude's rules keep its file tools out of a few credential folders and refuse `sudo` commands, but Claude's Bash is not sandboxed: a command can still reach every file you can. These are guard rails, not isolation. |
| **Full** | No permission prompts and no sandbox: everything the CLI can do. Your own Claude deny rules still apply. |
| **Unmanaged** | Hivemind passes nothing: the CLI's own configuration and the template's CLI flags decide, as before profiles. |

### What each CLI gets

The profile is translated at launch into the CLI's own settings. It is added to the command Hivemind builds, so a
template's launch from **From a template…**, a brain's request, a relaunch and a launch from [Launch agent](#launch-agent)
all get it.

| CLI | Read-only | Development | Full |
| --- | --- | --- | --- |
| Claude (`claude` and aliases) | settings file, `dontAsk` mode, no Bash | settings file, `dontAsk` mode | settings file, `bypassPermissions` mode |
| Codex (`codex` and aliases) | `-s read-only -a never` | `-s workspace-write -a never`, with the network and the project's `.git` folder writable | `-s danger-full-access -a never` |
| Cursor (`agent`, `cursor-agent`) | not applied | `--sandbox enabled` | `--force` |
| Any other CLI | not applied | not applied | not applied |

**Claude.** The session's shell first runs `hivemind claude-settings <profile>` with this Hivemind's own CLI (the
remote runtime's on a [remote host](remote-hosts.md#launch)), which writes a settings file and prints its path; Claude
then starts with `--settings <that file>`, and does not start at all when the file could not be written. Every Claude
launch writes one, for Hivemind's [Stop hook](agent-connection.md#claude-code-the-stop-hook) and its
[prompt hook](needs-you.md#the-hivemind-settings-file); with a profile it also holds the profile's `permissions`:

- Read-only and Development use the `dontAsk` mode: a tool that no allow rule covers is refused at once instead of
  asked. Both allow `Read`, `Glob`, `Grep` and Hivemind's own tools (`mcp__hivemind`), and deny the file tools in
  `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.hivemind`, `~/.hivemind-backups` and `~/Library/Application Support/Hivemind`.
- Read-only also denies `Bash`, `Edit`, `Write` and `NotebookEdit`. It has no shell at all: a rule for a command cannot
  tell reading from writing (`git diff --output=<file>` writes a file), and a deny rule outweighs every allow rule, so
  an allow rule of yours for a command (`Bash(make *)`) does not run either. A Read-only worker reads the repository
  with the file tools; one that needs `git` blocks with the reason `permission`. An allow rule of yours for another
  MCP server's tool still applies.
- Development allows the file tools, `Bash`, `WebFetch` and `WebSearch`, and denies `Bash(sudo *)`. Its limits: the
  credential folders above are kept from the file tools only, and other credential stores are not listed; `sudo` is
  refused as a command pattern; and Claude's Bash rules are no filesystem sandbox, so a command run through Bash can
  read or change any file your user can.
- Full uses the `bypassPermissions` mode and adds no rule. On an account that never accepted that mode, Claude may ask
  once to confirm it, at the worker's terminal.

The file only adds to your settings: Claude merges it with your user, project and local settings, and a deny rule of
yours is checked before any allow rule and before the mode, so no profile undoes it. Your own settings files are never
read or written. When Hivemind Server.app gave the session its
[status-line tap](accounts.md#claude-status-line-tap), the tap's settings go into the same file, so Claude still gets
one settings file. The files are kept in `<HIVEMIND_HOME>/clients/claude-settings` (folder 0700, files 0600), named by
their content: launches with the same settings share one, and a file is never rewritten under a running session. An
Unmanaged launch runs `hivemind claude-settings` with no profile: its file holds the Stop hook (and the tap's settings)
and no permissions. A `--settings` of its CLI flags is merged into that file
([the Stop hook](agent-connection.md#claude-code-the-stop-hook)), not passed beside it.

**Codex.** `-a never` everywhere, so what the sandbox refuses fails instead of waiting for an approval, and
`-c mcp_servers.hivemind.default_tools_approval_mode=approve`, so Hivemind's own tools, such as submitting a result,
never wait either; other MCP servers keep their mode. `-c mcp_servers.hivemind.env.HIVEMIND_PERMISSION_PROFILE=<profile>`
tells Hivemind's MCP process the profile too (Codex hands an MCP server only the variables its table names). This needs the Hivemind server in Codex's configuration under the
name `hivemind`, as `hivemind mcp-config --codex` writes it: without it Codex refuses to start. Codex's `workspace-write`
sandbox alone has no network and keeps `.git` read-only, so a worker could neither fetch nor commit. Development
therefore adds `-c sandbox_workspace_write.network_access=true` and makes the `.git` folder of the folder it starts in,
the project's worktree, writable (`sandbox_workspace_write.writable_roots`), so the worker can create its worktree
inside the project folder and commit there. A worktree outside the project folder stays read-only. Codex's sandbox
limits writes and the network, not reads. Checked with `codex sandbox` (Codex CLI 0.177).

**Cursor.** Its CLI has no read-only sandbox, so Read-only passes nothing and its workers can change files. Cursor's
`--mode=ask` is not used for it: Hivemind has not verified that a worker in that mode can still call Hivemind's tools
(join, `task_event`), which every worker needs. The editor shows only "Not applied" for it, the template list and
**From a template…** say `Read-only permissions (not applied to agent)`, and `worker_templates` gives a brain
`permissionProfileApplied: false`. The same goes for any profile of an unknown CLI.

**A Read-only worker's own work.** Its launch prompt and standing orders tell it to work in the existing checkout and
change no files, instead of starting with its own git worktree and branch as other task-bound workers do; every other
worker's launch prompt names its profile too, so a relaunched worker knows what it may do now. `fetch_file` saves a
Read-only worker's attachments in a private folder of its MCP process outside the workspace (0700, under the system's
temporary folder), so Hivemind writes nothing into a workspace its worker may not change; other workers get
`.hivemind-inbox` in the workspace, as before. The MCP reads the profile from `/api/agent/me` (`you.permissionProfile`,
also in `whoami`): the profile the worker's launch was handed out with, or its template's for a launch from
**From a template…**; when the server has none, the one the launch handed it in `HIVEMIND_PERMISSION_PROFILE`
([Launch agent](#launch-agent)).

**Conflicting flags.** With a profile other than Unmanaged, the template's CLI flags may not set permissions
themselves: `--permission-mode`, `--dangerously-skip-permissions`, `--settings` and `--setting-sources` (which would
leave out your user or local settings, and their deny rules) for Claude; `-s`/`--sandbox`, `-a`/`--ask-for-approval`,
`--dangerously-bypass-approvals-and-sandbox`, `--full-auto`, `--yolo`, `--approve-for-me` and `-c` overrides of
`sandbox_mode`, `approval_policy`, `sandbox_workspace_write` or Hivemind's approval mode for Codex; `-f`/`--force`,
`--yolo`, `--sandbox`, `--mode`, `--plan` and `--auto-review` for Cursor. Such a template is refused, with the flag
named: remove it, or choose Unmanaged.

### Templates from before profiles

The upgrade (migration 53, `permission_profiles`) gives every existing template the **Unmanaged** profile: its launches
keep running exactly as before, with the CLI's own configuration and the template's CLI flags. No other profile would
do that: each adds settings a running setup did not have, and Codex refuses a sandbox or approval flag given twice, so
a template that already passes one would stop launching. Unmanaged stays on offer; choose another profile in the editor
when you want Hivemind to set the permissions. A brain cannot widen an Unmanaged worker, since Hivemind passes it
nothing to widen. A worker whose session started before the upgrade counts as Unmanaged until a launch with a profile
replaces that session, even after you give its template a profile.

### Launch agent

**Launch agent** has the same **Permissions** select, below Model, for the brains and fixed workers it starts (#468).
It offers every profile, narrowest first, then Unmanaged. The project's
[permission maximum](#the-projects-maximum-and-relaunches) does not limit it: the maximum limits brains only, and here
you choose. The sheet remembers the last pick per project, in Hivemind.app with its other launch settings (`profiles`
in the stored settings, by project slug). A project where you never picked one launches Unmanaged, exactly as before
profiles.

The command comes from the same launch builder as a template's: the preview shows it, Claude gets its settings file,
Codex and Cursor their flags, and with a profile other than Unmanaged the sheet's CLI flags may not set permissions
themselves ([Conflicting flags](#what-each-cli-gets)); the sheet then says which flag and launches nothing. A profile
does for a brain what the table above says it does for a worker. For Claude and Codex, Hivemind's own tools are
approved under every profile, so a brain at Development sends, waits and assigns tasks without a prompt while its shell
and file edits follow the profile: Claude's rules allow `mcp__hivemind`, the server the launch gives Claude, and Codex gets
`-c mcp_servers.hivemind.default_tools_approval_mode=approve` (which needs Hivemind in Codex's configuration under the
name `hivemind`, as `hivemind mcp-config --codex` writes it; a launch on a remote host passes it on the command line).
**Cursor** takes no such setting from a launch: its approval of Hivemind's tools follows Cursor's own MCP approval
settings, which the launch does not change, so a Cursor agent can stop at an approval prompt for them until you allow
the hivemind server's tools in Cursor. The sheet says so beside a Development or Full pick for Cursor.
A worker's launch prompt names its profile, as a template worker's does; a brain's prompt is the same with or without
one.

**Resume same agents and restart recovery.** Each agent's Resume card records the profile its last launch from
Hivemind.app started a session with (`lastProfile`): written only once the broker reports that session created, never
by a launch that failed or one that found the session already running, and never by an edit of the card. A new
agent's waits under its session's name until an agent of the launch's project that joined after the launch
started reports that session: the broker gives a free `hm-<project>-new-<n>` name to the next new launch, and an
earlier agent that still reports it takes nothing. The card's own **Permissions** select is a separate pick
(`profile`); its empty choice is **As its last launch** when the record is known, else **Same as above**, the sheet's
pick for the agent's project, as for an agent last launched before profiles or started by hand. **Resume same
agents** starts each agent with its card's pick, else its record, else the sheet's pick, whatever the project's
maximum. An agent whose session still runs keeps that session, and with it its permissions: its card shows the
profile its launch recorded, and when no command could be built to start it again (a profile and conflicting flags,
say), it is left out of the launch
rather than holding up the others. A Launch sheet left open takes in what the app records meanwhile (a new agent
that joined, a launch, restart recovery), and an answer that arrives later (Find last conversations) keeps a pick you
made while it was on its way. [Restart recovery](terminal-broker.md#restart-recovery) resumes each lost session with
the profile it started with: Hivemind Server.app records it with the session when the broker creates it (`profile` in
`sessions.json`), so it survives a lost browser store and a crash before the launch was acknowledged; else the card's
record, else its pick, else the sheet's. Neither caps it at the project's maximum.

**Task-bound workers.** A worker started from a template, by a brain's request or **From a template…**, keeps its
template's profile: Resume same agents and restart recovery start it with the profile its session runs with as the
server keeps it (what its launch was handed out with, else its template's), and never with the project's pick. The
sheet reads it from the server when it opens (`GET /api/ui/launch-permissions`) and again right before each launch,
after the accounts are resolved, and once more before a launch that waited for a [clone](remote-hosts.md#launch);
restart recovery reads it right before each batch. Its card shows the profile, with nothing to pick; until the server
answered, it waits. Its brain relaunches it with another profile (`relaunch_worker`).

**What the server knows.** The profile of a fixed agent's launch is kept by Hivemind.app and the broker only. The launch
hands it to Hivemind's MCP process (`HIVEMIND_PERMISSION_PROFILE`: in Claude's per-launch MCP binding, in Codex's
`-c` override above), so `fetch_file` saves a Read-only agent's attachments in its private folder outside the workspace,
as a Read-only worker's. The server itself does not know it: `whoami` and `/api/agent/me` give such an agent no
`permissionProfile`, and its standing orders are the usual ones. Its brain cannot relaunch it with another profile:
`relaunch_worker` is for task-bound workers only.

### The project's maximum and relaunches

**Project settings → What agents may do → Permission maximum** is how far a brain may widen a worker's profile without asking you. It
limits brains only: it does not limit what a template itself picks, nor what you pick in
[Launch agent](#launch-agent). Every project starts at Read-only, the narrowest profile, so a brain widens nothing
until you raise it. The sheet sends the maximum only when you changed it, together with the value it read: when another window
changed it meanwhile, the save is refused ("changed elsewhere"), so an old sheet cannot put back a maximum you
lowered.

A worker whose CLI refuses something the task needs blocks its task with the reason `permission`
(`task_event {type: "block", needed, reason: "permission"}`), naming the refused command or file; it never works around
the refusal. Its brain may then call `relaunch_worker` with a UUID `requestId`, the worker's exact name and a wider
`permissionProfile`, up to the project's maximum (`worker_templates` returns it as `maxPermissionProfile`, beside each
template's `permissionProfile` and `permissionProfileApplied`). Above the maximum the call is refused with the advice
to ask you, and the brain asks.

A relaunch closes the worker's session and starts it again as the same identity, with exactly the profile the brain
asked for, once Hivemind Server.app confirms the close: on the host where it last ran, holding its template slot. The
task stays blocked until the worker continues it, and the relaunch is in the task's thread. A worker's current profile
is the one its session was started with (`launchedProfile` on its launch request), even when you edited the template
since; a template you widened since does not widen a relaunch beyond what the brain asked for.

A relaunch answers one block, the one it was asked for (`launch_requests.block_event_id`). Right before it starts,
after the old session closed, it is checked again, and fails with the reason in its request's `error` and in the task's
thread (a failed launch event) when any of this changed: the task was revised, cancelled or blocked again since; the template became Unmanaged or its CLI no longer gets the profile; the profile is above the project's
maximum now; the template moved to another host; or the template's command changed after a conversation was found for
it. A failed relaunch leaves the worker as it was, without a session: the brain may relaunch it again for a block that
is still current, or the worker blocks again. Retrying the same `requestId` and payload returns the same request; while
it still applies, it asks again for a session close that failed, and otherwise it is failed with its reason.

A relaunch is refused, with the reason, when the worker is not the brain's own joined task-bound worker, when its task
is not blocked with the reason `permission`, when a launch of the worker is still in progress, when a relaunch already
answers the current block, when the session the worker blocked in already has that profile or a wider one, when its
template is Unmanaged (or its session started before profiles), when the profile changes nothing for its CLI (Cursor
at Read-only, an unknown CLI), and when its template now runs on another host than the worker did: a relaunch would
send the worker, with the template's current account, to a host it never ran on, so the brain
asks you. A relaunch whose session Hivemind Server.app acknowledged but whose worker has not rejoined within 10 minutes
no longer answers its block: the brain may relaunch again, which first closes that session, and the profile is compared
with the session the worker blocked in. `POST /api/agent/workers/relaunch` is the same call over HTTP. The route reads
the brain's session key again before it closes anything, since finding the conversation takes a while: a brain that
resumed elsewhere meanwhile gets `401` and nothing is closed.

**The conversation.** The relaunched worker continues its CLI conversation when Hivemind finds it among the CLI's
transcripts on this Mac: the worker's newest transcript, written since its current session started, of the template's
CLI, in the project's worktree (Cursor's chats name no folder; `agent` and `cursor-agent` reach the same chats), and in
the CLI home the relaunch's launch reaches. For exactly `claude` or `codex` under an [account](accounts.md) that is the
account's home folder, and the launch keeps that account while it can run; without
an account a command reaches only its own home (`claude` `~/.claude`, `claude-work` `~/.claude-work`). Otherwise, and
when the launch ends up under another account, the worker starts a new conversation and rereads its handoff. A worker
on a [remote host](remote-hosts.md#launch) always starts a new conversation: only the apps read a host's transcripts,
while the Launch sheet asks for them.

**How long a widened profile lasts.** Its task: a task-bound worker works only on the task it was launched for, so a
task revised away from it leaves it for `release_worker`, and no brain can assign it other work or revise another task
to it. Releasing, cancelling or removing a relaunched worker closes every session of it that is not confirmed closed, a
predecessor's close that failed included.

The block reasons are `authorization`, `permission`, `environment`, `decision` and `other` ([Statistics](#statistics)). The reason is stored
in the task event, shown in the thread (`Block reason: permission`) and in the worker's roster status, so statistics can
count it. A block without a reason is still accepted.

## HTTP (Human only)

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/ui/projects/:project/worker-templates` | | `{templates}` sorted by slug |
| `POST /api/ui/projects/:project/worker-templates` | `{slug, spec}` | the template, `201` |
| `PUT /api/ui/worker-templates/:id` | `{expectedRevision, slug?, spec}` | the template |
| `DELETE /api/ui/worker-templates/:id?revision=N` | | `{ok: true}` |
| `GET /api/ui/projects/:project/worker-templates/stats?window=30d` | | [statistics](#statistics) of every template of the project |

`GET /api/ui/agents/recorded-launches` returns what each worker started from a template last ran, and
`POST /api/ui/agents/:id/resumed-launch` records what a resume from the apps started it with
([Resuming a template worker](#resuming-a-template-worker)).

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

Task acceptance and cancellation, by Human or by the assigning brain, automatically close and archive task-bound
workers. See [Jobs and task control](task-orchestration.md) for grouping and cancellation.

`release_worker` closes and archives an owned task-bound worker after its task ends or is revised away. While its task
is open it is refused ("Finish, cancel or revise the task before releasing its worker"): a brain whose worker stopped
listening cancels the task first, with `task_event` `{type:"cancel", reason}` (#541), then releases it. Its history
remains, with an archived label, while it disappears from the roster; `release_worker` takes that label too
(`Forge (archived)`, as the response to the accepted review or the cancel that archived it shows the worker). Its template slot remains occupied until the
launcher acknowledges session cleanup; a failed kill requires an explicit retry. Fixed workers are unaffected.

Migration 35 adds the per-brain mode, archive timestamp and request retry fingerprint. Back up the entire state home
with every server stopped before Human upgrades; no migration is applied to production by preparing these PRs.
