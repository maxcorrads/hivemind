# Optional structured task threads

Structured tasks add authenticated facts to ordinary, readable chat. They do not
launch an agent, execute code, download evidence or grant project/tool permissions.
Existing `send`, replies and attachments continue to work.

## Contract and identity

A brain calls `request_worker` with a worker template and a compact contract:
objective, scope, non-goals, acceptance criteria, dependency task IDs, optional
**relative** worktree/branch references, and evidence sequence numbers. Empty lists are
explicit; at least one acceptance criterion is required. No repository contents are
copied. Hivemind reserves a task-bound worker from the template, opens a private task
channel for the brain and that worker, and assigns the task there as the channel's root
message ([worker templates](docs/worker-templates.md)). A later `revise` can hand the task
to another worker who already has access to that channel, without moving a thread or
silently inviting anyone.

The `assign_task` tool, which assigned a task to a worker already in the project, was
removed (#473) with `POST /api/agent/tasks` and `hivemind task assign`. Tasks assigned
with it keep their threads, state and history.

The root message UUID is the canonical task ID. Assignment, actor, role, worker IDs,
revision and contract version are produced by the authenticated server, not parsed
from prose. Only the assigning brain can revise/review; only the current worker can
accept/reject/block/submit a result.
Evidence messages must be visible to their sender; assignment evidence must also
be visible to the worker, and result evidence to the assigning brain. A review
requesting changes also requires its evidence to be readable by the **current**
assigned worker at submission time. An inaccessible reference rejects the entire
review without changing task state/revision or publishing a message. Use a reference
in a channel both participants can already read; review never invites a worker,
copies private evidence or grants access. Accepted reviews keep the existing
reviewer-only visibility requirement: their references may still be private to the
brain and do not grant the worker access. Later permission changes do not rewrite
past reviews, and retries of committed events remain idempotent. Dependencies
are visible task references for the assigning brain, not automatic scheduling or
authority to access another worker's private thread. Cycles are not a scheduler:
this feature does not execute or automatically unblock dependencies.

## Lifecycle

`get_task` returns the current contract, participant IDs/names, revision,
`contractVersion`, `state`, `dispatchSeq`, `receivedAt`, result and review.

- `sent`: the assignment/revision is persisted. Offering a wait batch is not delivery.
- `delivered`: the assigned worker explicitly ACKed the batch containing the current
  assignment/revision. No task acceptance is inferred from presence, reading history,
  posting unrelated chat, or another member's ACK.
- `accepted` / `rejected`: explicit worker decision. Rejection records its reason.
- `blocked`: an accepted task needs specified input or a decision; it may resume with
  `accept` or submit a result when the issue is resolved.
- `result_submitted`: worker summary, artifact references, checks actually run
  (`passed`, `failed`, `not_run`), evidence references and known gaps. Empty checks
  means none reported, not a passing build. These remain claims, not verification.
- `changes_requested` / `accepted_complete`: an explicit assigning-brain review of
  a submitted result. A worker cannot accept its own result as complete.
- `cancelled`: Human removed the assigned worker from the hive; `cancellation` holds the
  reason. The assigning brain can `revise` it to another worker. When the assigning brain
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
    "dependencies": [],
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
      "nonGoals": [], "acceptanceCriteria": ["Both inputs return an empty result"], "dependencies": [], "evidenceSeqs": [] }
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

## Dependencies and their gate

A contract's `dependencies` lists the task IDs it waits for. Assignment and revision
validate up to 256 referenced ancestors in the same project and reject self and
transitive cycles before anything changes. Direct references require channel
visibility. Hidden transitive ancestors are used only for a generic bounded graph
check; their metadata is not exposed. A large or broken legacy graph fails visibly;
removing bad edges through a revision is the repair path.

The gate: `accept`, `result` and an accepted `review` require every **immediate**
prerequisite to be `accepted_complete`, not merely delivered or result-submitted.
The server rechecks this during each mutation. Reopening a direct prerequisite
blocks these operations again; `block`, `reject` and `checkpoint` stay possible.
There is no cascading cancellation or automatic invalidation of already completed
downstream reviews: brains explicitly review or revise affected downstream contracts
when semantics change.

`task.coordination.dependencies` says `accepted_complete`, `not_complete` or
`unavailable` for each prerequisite without revealing private state, and the Human
task card displays these statuses. This is a view at the last fetch or render, not a
live subscription to every prerequisite. Re-read `get_task` before acting; the
mutation guards remain authoritative even when a UI snapshot is stale.

Advisory task claims (`claim`, `renew_claim`, `release_claim`, `reconcile_claim` and
`preview_task_claim`) were removed. Claim events already in a task thread stay
readable as history; the server no longer accepts new ones, and migration 48 drops
the lease a task snapshot carried.
