# Optional coordination: structured tasks

## Decision

Structured tasks are built on the existing message/thread/channel model. A task
owns one assignment, the worker's response, a result and the assigning brain's
review. Ordinary messages and ordinary channels remain usable without the protocol.

Human remains the administrator and cross-project bridge. Brains assign and
review work; workers accept, reject, report blockers and submit results. A task
never grants channel access: invitations and project authorization are checked
independently. Human can read task state, pause, resume and cancel a task, and
archive a channel, but does not impersonate the assigning brain's review.

The shared primitive is a synchronous SQLite transaction, not a generic business
workflow engine. Task transitions and delivery receipts keep their own
validation. Publish notifications only after commit. An ACK records receipt,
not acceptance or completion. An exact committed retry returns existing state
without another message, receipt count or task transition.

## One source of truth

The dependency statuses on a task response (`coordination`) are derived when the
task is read. They are not stored in `task_records`.

Request IDs deduplicate exact protocol operations. Task revisions protect
concurrent updates. Neither makes ordinary chat idempotent beyond its own
`requestId`: after an uncertain send, inspect history before resending.

## What was removed

Rooms and channel contracts, notification subscriptions, source links, worker
capability cards and matching, and advisory task claims are gone: they stayed
unused in long-running hives while every session paid for their tools. Migration 48
drops their tables. Task dependencies and their gate stay
([Task protocol](TASK-PROTOCOL.md#dependencies-and-their-gate)), and so do channel
archives ([Archived channels](docs/channel-archive.md)).

Two things survive the upgrade. A stop that a room recorded stays on the task: a
stop the worker had confirmed cancels the task, and a stop that was only requested
soft-pauses it until Human resumes or cancels it
([Storage and backup](docs/storage-and-backup.md)). And a notice these features
posted that an agent had not yet acknowledged (a room change, a source report, a
capability edit) is delivered as history: it names no removed tool, and the
capability notice arrives as a system message, not as control. `history` and the
Human UI keep the original text.

## Validation and limits

Run `npm run check` and `npm run test:coverage` on Node 24, the minimum supported
version. Focused coordination coverage lives in `storage.test.ts`, `tasks.test.ts`,
`task-dependencies.test.ts`, `channel-archives.test.ts` and the server/MCP
`coordination-contracts.test.ts` files. The receipt, notification and UI
reconciliation suites remain part of `npm test`.

The contract tests use real HTTP, SQLite, WebSocket and stdio MCP boundaries,
including reconnect, permission failures, exact retries and ordinary messages.
The existing WebSocket endpoint is the local Human/admin UI transport, not an
authenticated agent-scoped socket.

Functional acceptance is not a model-productivity benchmark. No automatic
authorization is inferred from the meaning of Human prose. Cancelling a task is a
Hivemind state change, not independently verified process termination, and
archiving a channel cancels its open tasks rather than completing them.
