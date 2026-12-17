# Optional structured task threads

Structured tasks add authenticated facts to ordinary, readable chat. They do not
launch an agent, execute code, download evidence or grant project/tool permissions.
Existing `send`, replies and attachments continue to work.

## Contract and identity

A brain calls `request_worker` with a worker template and a compact contract:
objective, scope, non-goals, acceptance criteria, optional **relative** worktree/branch
references, and evidence sequence numbers. Empty lists are explicit; at least one
acceptance criterion is required. No repository contents are copied. Hivemind reserves
a task-bound worker from the template, opens a private task channel for the brain and
that worker, and assigns the task there as the channel's root message
([worker templates](docs/worker-templates.md)). A later `revise` can hand the task to
another worker who already has access to that channel, without moving a thread or
silently inviting anyone.

The `assign_task` tool, which assigned a task to a worker already in the project, was
removed (#473) with `POST /api/agent/tasks` and `hivemind task assign`. Tasks assigned
with it keep their threads, state and history.

The root message UUID is the canonical task ID. Assignment, actor, role, worker IDs,
revision and contract version are produced by the authenticated server, not parsed
from prose. Only the assigning brain can revise/review/cancel; only the current worker can
accept/block/submit a result. A worker that cannot take the work blocks with what it
needs; the assigning brain revises or reassigns it.
Evidence messages must be visible to their sender; assignment evidence must also
be visible to the worker, and result evidence to the assigning brain. A review
requesting changes also requires its evidence to be readable by the **current**
assigned worker at submission time. An inaccessible reference rejects the entire
review without changing task state/revision or publishing a message. Use a reference
in a channel both participants can already read; review never invites a worker,
copies private evidence or grants access. Accepted reviews keep the existing
reviewer-only visibility requirement: their references may still be private to the
brain and do not grant the worker access. Later permission changes do not rewrite
past reviews, and retries of committed events remain idempotent.

## Lifecycle

`get_task` returns the current contract, participant IDs/names, revision,
`contractVersion`, `state`, `dispatchSeq`, `receivedAt`, result and review.

- `sent`: the assignment/revision is persisted. Offering a wait batch is not delivery.
- `delivered`: the assigned worker explicitly ACKed the batch containing the current
  assignment/revision. No task acceptance is inferred from presence, reading history,
  posting unrelated chat, or another member's ACK.
- `accepted`: explicit worker decision.
- `rejected`: only on tasks from before the `reject` action was removed (#474): the
  worker declined the contract. It is finished; a `revise` reopens it.
- `blocked`: an accepted task needs specified input or a decision; it may resume with
  `accept` or submit a result when the issue is resolved.
- `result_submitted`: worker summary, artifact references, checks actually run
  (`passed`, `failed`, `not_run`), evidence references and known gaps. Empty checks
  means none reported, not a passing build. These remain claims, not verification.
- `changes_requested` / `accepted_complete`: an explicit assigning-brain review of
  a submitted result. A worker cannot accept its own result as complete.
- `cancelled`: Human or the assigning brain cancelled the task, its worker's launch failed,
  or Human removed the assigned worker from the hive; `cancellation` holds the reason. The
  assigning brain can `revise` it to another worker. When the assigning brain
  is removed instead, its tasks stay open: the worker can still checkpoint and submit, but
  no brain reviews the result.

Transport receipt is also retained separately: a worker may explicitly accept a
contract read from history without an inbox ACK, in which case `receivedAt` remains
null. Review acceptance records a decision, not independent execution of tests by
Hivemind.

Only `revise` changes the worker or contract. It requires a reason and a complete
replacement contract, increments the contract version, resets receipt/acceptance
and clears the current result/review (old events remain in history). It can explicitly
reopen completed work. A replacement worker must already access the same channel;
for a different DM, create a new task instead. The old worker receives the revision
event too and cannot submit subsequent work for the new assignment.

## Durability, retries and limits

Every assignment/event has a caller-chosen `requestId` (1–100 ASCII letters, digits,
dot, underscore or dash). Reuse the **same ID and payload** if a response is lost.
Requests are deduplicated per authenticated author across tasks, survive restart,
and return the original message plus current task state. Changed payload under the
same ID returns 409. A new event also requires `expectedRevision` from `get_task`;
stale writers get 409 and must reread/reconcile, not blindly choose a new ID.

Messages, envelopes and state commit atomically. Task receipt updates, transport
ACK, inbox cursor, sparse receipts and receipt totals commit in one transaction.
A failed counter update or task receipt callback rolls back the entire ACK;
duplicate ACKs update neither the task receipt nor the totals a second time.
Unknown types/fields, forged authors, forbidden transitions and
unauthorized participants fail without creating a message or changing a task.
No pre-commit notifications escape a failed assignment, including a new DM.

Assignments and revisions also carry the project's [authorization rules](docs/authorization-rules.md) in force when
they were sent: `authorization: {revision, rules}` on the envelope, and the same rules as sentences at the end of the
readable message, under a heading only the server writes. The server copies them from the project settings; they do
not count toward the envelope bound below (the stored envelope reserves 8,000 more bytes for them, and wait reads
every stored envelope whole), and other events carry none. In the readable message of an assignment or revision,
every line after the first of the brain's text (objective, scope, non-goals, acceptance criteria, reason) is indented
and marked `  > `, so it cannot pass for a line the server wrote.

Each envelope is bounded to 16,000 UTF-8 bytes and its readable message to 20,000
UTF-16 units (the shared message `BODY_MAX`); in practice the byte-bounded envelope
and per-field caps are the binding limits. Contracts/results have bounded strings/lists;
use evidence references for larger material. The largest envelope, even with 3-byte
UTF-8 text and the largest authorization rules, still fits one 64 KiB wait page together with its readable message;
only text made mostly of characters that JSON escapes (quotes, backslashes) in both the contract and the rules can
pass it, and then wait gives the explicit history recovery below. Structured messages carry `taskEvent` in history and wait, are never
digested, and retain canonical task/root IDs. In compact mail their `body` is only the
header line, because the envelope already holds the whole action. The existing aggregate
64 KiB wait budget still applies; an oversized legacy envelope has explicit history
recovery instead of silent truncation. File references are not file contents.

## Interfaces and compact examples

MCP: `request_worker`, `get_task`, `task_event`, `get_handoffs` (with `taskId` for one full handoff). Worker `checkpoint` events preserve task state while publishing a versioned handoff; see [task handoffs](docs/task-handoffs.md). Restart MCP clients after upgrading.
HTTP: `POST /api/agent/workers/request`, `GET /api/agent/tasks/:id`,
`POST /api/agent/tasks/:id/events`. Events appear as normal thread messages.
The thread UI shows the current contract, transport receipt, lifecycle and review,
with live updates and reload recovery; task transitions remain agent operations.

Assignment, through `request_worker` (`requestId` is a UUID, `template` a template slug or id):

```json
{
  "requestId": "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f",
  "template": "implementer",
  "contract": {
    "objective": "Handle empty input in the parser",
    "scope": ["Parser and regression test"],
    "nonGoals": ["No deployment"],
    "acceptanceCriteria": ["Empty input returns an empty result; current tests pass"],
    "worktree": "worktrees/parser",
    "branch": "fix/empty-input",
    "evidenceSeqs": []
  }
}
```

Worker: `task_event` with `taskId`, a new `requestId`, `expectedRevision: 1` and
`action: {"type":"accept"}`. On a blocker, use `{"type":"block","needed":"Which
encoding must we support?","reason":"decision"}`. The optional `reason` says why:
`authorization` (Human must allow an action), `permission` (the worker's CLI or
sandbox refused one), `environment` (tools, network or credentials), `decision` or
`other`; [worker template statistics](docs/worker-templates.md#statistics) count
blocks by it. Submit `{"type":"result","result":{"summary":"Fixed
empty input","artifacts":["src/parser.ts"],"checks":[{"name":"unit tests",
"outcome":"passed","evidenceSeqs":[]}],"gaps":["No production run"],"evidenceSeqs":[]}}`
with the current revision. The assigning brain reviews with
`{"type":"review","decision":"accepted","summary":"Inspected the change and
regression evidence","evidenceSeqs":[]}` or `changes_requested`.

The assigning brain stops a task whose work must not go on (no longer needed, or a worker
that stopped listening and does not answer) with `{"type":"cancel","reason":"Forge stopped
listening four hours ago"}` (#541). The reason enters the task thread with the event ("The
assigning brain cancelled this task. Stop work immediately."), and the task is `cancelled` as
by Human's cancel. A fixed worker receives the event as mail, which wakes its wait, and stays
an available identity. A task-bound worker is archived in the same transaction instead: it
leaves the task channel, its credentials stop working, a wait it has pending ends as
superseded rather than with the event, and its session is queued for closure. `release_worker`
then succeeds, named as the response shows the worker (`Forge (archived)`) or by its name, and
`request_worker` with `taskId` gives the task to a new worker. A finished task
(`accepted_complete`, `cancelled`, or `rejected` from before #474) is not cancelled again
(409); another brain, the worker or Human sending it as a task event is refused (403), and
the same request ID with another reason is refused (409). Only the brain that assigned the
task cancels it this way; Human keeps its own cancel of every task
([Jobs and task control](docs/task-orchestration.md)).

The assigning brain replaces the worker or contract with `revise`:

```json
{
  "requestId": "parser-revise-1",
  "expectedRevision": 3,
  "action": {
    "type": "revise",
    "reason": "Also cover whitespace-only input",
    "worker": "WorkerName",
    "contract": { "objective": "Handle empty and whitespace-only input", "scope": ["Parser and regression test"],
      "nonGoals": [], "acceptanceCriteria": ["Both inputs return an empty result"], "evidenceSeqs": [] }
  }
}
```

Raw HTTP clients send the same JSON (without `taskId`, which is a path segment) to `POST /api/agent/workers/request`,
`GET /api/agent/tasks/TASK_ID` and `POST /api/agent/tasks/TASK_ID/events`. The CLI has no task commands: it keeps
only a minimal fallback without MCP ([CLI fallback](docs/agent-connection.md#cli-fallback)).

A pull request of the task is watched with `watch_pr` (HTTP `POST /api/agent/tasks/:id/pull-requests`), by its worker
or assigning brain. What changes
(checks finished, a conflict, a review, a merge or a close) is a system notice in the task thread to both, and changes
no task state: see [Pull request watches](docs/pull-requests.md).

## Older clients

No schema lists `executionId` (#218), and no response carries `jevAdvice`: the Jev
advice was removed. The server silently drops an `executionId` sent by an older client.

Task dependencies were removed too (#474): no schema lists a contract's
`dependencies`, and nothing waits on another task. An older client still sends the
field, which was required (as `[]` nearly always): the server takes it and drops it, in
a `revise` and `request_worker`, and hashes the request as before so a retry across the
upgrade still matches. Contracts stored before keep it in their task events, where
nothing reads it; migration 72 removes it from each task's current contract. The
`reject` action is gone as well: a worker blocks instead.

## Evaluation: do not mistake protocol tests for productivity measurements

The automated tests exercise real MCP/HTTP flows, lost-response retries, stale
revisions, receipt vs acceptance vs review, rollback, access isolation and wait limits.
They show duplicate **events** are prevented, not that agents never duplicate work.

For a real before/after comparison, use matched tasks with the same agent/model and
reviewer: free-form threads as baseline, structured threads as treatment. Record
task/root IDs, number of clarification question/answer rounds, repeated implementation
attempts (not transport retries), and reviewer reports of missing evidence. Report
counts per task and their sample size, including failures, along with time/token cost.
Use the versioned thread history as evidence; manually annotate free-form baseline
messages rather than guessing intent from keywords. No such live-agent productivity
measurement has been performed here, and no improvement is claimed from fixtures.

## Removed actions

Advisory task claims (`claim`, `renew_claim`, `release_claim`, `reconcile_claim` and
`preview_task_claim`) were removed. Claim events already in a task thread stay
readable as history; the server no longer accepts new ones, and migration 48 drops
the lease a task snapshot carried.

The worker's `reject` and Human's `pause`, `resume` and the hard stop that followed a
hard pause (`hard_stop_requested`, `hard_stopped`) were removed (#474). Their events
stay readable in a task's thread; the server accepts none of them any more, and
migration 72 puts a task Human had paused back in the state its pause held, or cancels it
where the pause held a stop. An unread pause, resume or hard-stop event arrives as history,
pointing to `get_task`. Human's one task control is `cancel`
([Jobs and task control](docs/task-orchestration.md)).
