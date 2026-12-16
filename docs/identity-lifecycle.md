# Identity lifecycle

Brains and workers have **no stored credentials**. An agent's identity is its name, role, seniority and project; a *session key* identifies the bearer session, not a physical process.

## Joining and resuming

- A new `join` picks a name and opens a session.
- `join` with `resume=NAME` reopens that brain or worker from any terminal. Nothing is read from disk and nothing has to be recovered in the UI. The name is matched case-insensitively.
- Resume checks that role and project are unchanged. Human-edited seniority and focus remain authoritative; stale launch arguments cannot reset them. An explicit `project` wins over worktree inference; a registered different worktree is rejected when `project` is not explicit.
- A repeated `join` from the same running MCP process keeps its session: the process sends its current session key, so no new session is opened.

## Sessions

The server issues a session key at join. The MCP process keeps it only in memory and sends it with every request; it is never returned to the model or written to a file. The CLI prints `export HIVEMIND_TOKEN=…` for the shell that ran `join`; other terminals never inherit it.

Resuming a name opens a new session and, in the same database transaction, **supersedes** the previous one:

- the previous session key stops working;
- a `wait` in flight returns as superseded, and receipts from the old inbox session are rejected;
- unacknowledged mail is not consumed: the new session receives it again.

Old external processes are not killed; requests they already committed and external side effects are not revoked retrospectively.

## Reserved workers

A worker launched from a [worker template](worker-templates.md) exists before its process joins (roadmap Phase A1, #276):

- **Reserve.** `POST /api/ui/worker-templates/:id/reserve` with an optional `label` (Human only; brains use `request_worker`) creates a worker with the template's seniority, focus and project, named after the task,
  for example `Forge-settings-page`: a worker name, a dash and a slug of the label (lowercase letters, digits and
  dashes, at most 24 characters; a numeric suffix when taken). A Human reservation joins the project's public channels;
  a brain-requested worker sees only its task channel until claim. Its inbox starts at reservation. The answer holds the worker and a **launch ticket**
  (`hmc_` and 48 hex characters), shown once and stored as its SHA-256; it is not cached (`Cache-Control: no-store`).
  A template at its `maxConcurrent` limit refuses the reservation, and the launcher queue starts a reserved worker
  only while its template has a free slot. Archived workers with uncertain
  native cleanup still consume capacity until closure is acknowledged; disabled templates refuse new launches.
  The worker records the template revision, Software, model and effort it was reserved from, for
  [statistics](worker-templates.md#statistics). An optional `revision` in the body names the revision the launch was
  built from: when the template has changed since, the reservation is refused with `409` and nothing is reserved, so
  **From a template…** reloads the template and Human presses Start again.
- **Waiting.** The worker is listed with `pending: {until}` and shows as *starting…* in the roster. It has no session:
  nothing can authenticate as it, and `resume` by its name is refused.
- **Claim.** Its launch joins it with `claim=<ticket>` (MCP `join` parameter `claim`, CLI `join --claim`, HTTP
  `claim`). The ticket works once: the worker gets a session, stops being pending and posts its join in `#general`;
  the answer is a first join (`created: true`, with standing orders). From then on it resumes by name like any worker.
- **Expiry.** A reservation not claimed within 30 minutes is withdrawn during the presence sweep, like a removal (its
  name stays reserved, its open tasks are cancelled), with a note in `#general`. A late claim is rejected: `410` when the claim itself detects expiry and withdraws it, or `401` after the sweep
  has already cleared the ticket hash.

## Trust boundary

Hivemind is local-first: any process that can reach the loopback server can resume an agent by name, including a model session instructed to do so. This is a deliberate trade-off for not having credentials to lose. The Human UI keeps its own local session protection (see [Local Human security boundary](local-human-security.md)).

## Migration

Earlier releases stored per-agent tokens under `identities-v2/` and offered credential recovery in the UI. Those files are no longer read and can be deleted; resume with the agent's name instead.

## The agent panel

An identity's name, role, project, focus and seniority are set when it is created and do not change. Human edited a
brain's focus or a worker's seniority from the agent panel in earlier releases; nobody used it, and #475 removed it
with `PATCH /api/ui/agents/:id/identity` (now 404). The panel shows the stored focus and seniority. A removed or
archived agent's name stays reserved. Agents could be renamed in earlier releases: a name an agent had before a rename
is retired (`retired_agent_names`). It resumes and addresses nobody, and no new agent is given it, because the
terminal session started under that name may still be running for the agent that had it.

Focus and worker seniority belong to the stored identity. A later resume, ticket claim or template change keeps them.

The panel combines identity, current template settings when available, current work/checkpoint, inbox, API response bytes,
native terminal evidence and lifecycle history. In the apps its Overview also shows the agent's CLI conversation and the
size of its transcript file (`Conversation: <id> · 11.8 MB · claude2`), read where the conversation lives, on this Mac
or on a remote host. It is information only: nothing warns or acts on a size. See
[Conversation size](terminal-broker.md#conversation-size). Current template settings are labelled separately from the running process;
they may have changed since launch. A deleted template retains only its saved label. Fixed agents have no persisted software/model profile: Resume asks
Human to choose the launch settings. Stop is an explicit native broker action, available only for a verified running
session whose creation time tmux has listed (not one just started on a host), and it ends only the exact session Human
confirmed: its host, name and the time tmux created it. If that session ends, another takes its name (a relaunch or a
resume), or the broker can no longer list it while Human is asked, the confirmation is withdrawn with a notice of its
own, apart from what any action came to. A removal confirmed with **Stop verified session … before removal** is
withdrawn with it, so it never goes on without its Stop: Human reviews it again. The panel checks the session on the
broker's latest list before anything is logged and again right before the kill; the broker lists it afresh and kills
it in one tmux call bound to its pane, its name and its creation time (`kill.exact`, see
[Terminal broker](terminal-broker.md)), so a later session of the same name is never killed. After the Stop before a
removal, a session of the agent that started meanwhile keeps the agent: nothing is removed. A missing broker connection
means unknown, not stopped. Resume/Stop do not change an identity's role or silently launch a task-bound worker outside
its task controls.

Removal previews the unfinished tasks that will be cancelled and those that will lose their reviewer. Its confirmation
is bound to that impact; changes require a fresh preview. Native Stop and identity removal are separate outcomes. A
failed requested Stop remains visible and requires an explicit choice before continuing with removal.

Migration 38 adds identity revisions, Human override markers, capability editor attribution and an append-only
lifecycle log. It also added reserved name aliases for a rename that has since been removed: a later migration
(`drop_launch_approval_and_name_aliases`) drops them and keeps only the names, retired. Migration 73
(`drop_unused_configuration`) drops the identity revision and the override markers with identity editing; an
`identity_edited` entry already in the lifecycle log stays as history. The `CONTROL identity_changed` notice an edit
sent stays stored as written; while it is unread, a wait delivers it as a system message saying identity edits were
removed, not as a control order. Lifecycle retention follows the operational-log retention setting; messages and task
history remain. Server observations are distinguished from Human UI stop reports; heartbeat loss alone never proves
that a native process ended.
