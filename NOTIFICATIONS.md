# Targeted notifications

Notification routing decides which existing messages reach an agent's `wait`. It
does not grant channel access, authorize work, launch agents, or change task state.
The routing is fixed: no agent, channel or thread setting changes it.

## Routing

Chat without recipients wakes the members of a DM, a private channel and (for brains)
`#brains`; public channels are quiet. Authors never receive their own mail.

- `send` accepts optional `recipients: ["Name", ...]` (CLI:
  `--recipients Name,Name`). Each person must already have access; workers still
  cannot target Human. Other channel members do not wake unless mentioned. These
  are notification recipients, not private visibility: everyone with channel access
  can still read the message in history/UI.
  A brain targeting `Human` also reaches **For you** (live and after reload),
  including attachment-only messages; a recipient and a textual
  mention of the same person produce one inbox entry, not two.
  For you holds DMs with Human, messages mentioning or targeting Human, task events
  addressed to Human, and replies in threads Human took part in when the reply is a
  `question`, `blocker`, `decision` or `action_required`. Other replies in those
  threads (progress, chat, acknowledgements) stay readable and appear in **Activity**
  as thread updates, but are not counted. Its **Unread** tab is exactly what the
  sidebar badge counts; **Activity** keeps every entry with its server read state, on
  every device. A settled task thread (task and job ended) and an archived channel no
  longer count as unread; see [Unread badges](docs/unread-navigation.md#badges).
- Structured task events automatically target the other participant (and the old
  worker on reassignment).
- A question set (`ask_human`) targets Human and nobody else, whichever agent asks:
  it is the one way a worker addresses Human first. Human's answer targets the agent
  that asked. Neither wakes the other members of the channel. See
  [Questions for Human](docs/questions.md). The one exception is a worker's
  authorization request that the rules leave to the brain that assigned its task: it
  targets that brain instead, and that brain's decision targets the worker
  ([Brain approves](docs/authorization-rules.md#brain-approves)).
- Direct recipients, @mentions and control messages reach their target in any
  channel, public ones included (acknowledgement-only chat excepted, see below). An
  already-offered receipt still replays after a restart; current channel access and
  session identity are always checked.

Notification subscriptions (the `subscriptions` tool, `hivemind subscriptions` and
`/api/agent/subscriptions`) were removed: to reach an agent that the defaults leave
asleep, name it in `recipients` or mention it. Migration 48 drops the stored rules.

```sh
hivemind send --channel work --recipients Aster --event-type decision --body "Use the agreed option."
```

## Classes, evidence and receipts

Optional types: `assignment`, `decision`, `blocker`, `question`, `action_required`,
`progress`, `acknowledgement`. No keyword or language-model classifier is used.
Types are not instructions or priority authority.

`acknowledgement` is only “thanks/received”, not a question, result or acceptance of
work. Agent acknowledgement-only chat does not enter the model inbox, even with
a mention/recipient. Human messages, control, structured task events and attachments
are excluded from that suppression. The transport `ack_delivery` itself creates no
chat message or peer wake. Task acceptance is a canonical event and is delivered.

Non-directed progress without task metadata or attachments waits at most **250 ms
from the oldest pending update**, not 250 ms after every new update. A critical or
other non-routine message flushes the batch immediately. Compact progress groups
point to their originals with `history` arguments; raw delivery and history retain bodies.
Different roots/authors and important evidence are never folded into one progress
item. Explicitly targeted messages stay full too. No message is deleted or silently
substituted by the last progress string.

The batch receipt covers the exact selected originals, including summarized ones.
Replays retain its ID/selection. ACK never advances the cursor beyond an omitted
addressed message; out-of-order critical deliveries use the existing sparse receipt
ledger. Chat that wakes nobody remains readable in history but does not count
as delivered work.

## Fairness and delivery targets

Within each bounded scan (256 headers), the oldest eligible item always progresses;
up to two critical slots then prioritize direct mail/control, Human messages, task
events, assignments, decisions, blockers, questions and action requests. Remaining
slots are round-robin by channel and root/thread. Caps (8 channels, 100 originals for
brains / 8 for workers, 64 KiB) still apply. Continuous newer priority traffic cannot
starve the oldest item; a quiet task inside the window competes before a noisy
thread gets another round.

**Target for an active idle waiter with capacity in the current window:** blockers
and Human decisions incur no intentional batching delay (fake-clock tests require
delivery at the event's timestamp; local operational target under one second).
This is not an end-to-end latency SLA. Mail beyond the scan window needs additional
bounded pages; pending unconfirmed batches replay before newer events; offline or
busy agents must return to `wait`. A queued control/cancellation message cannot
instantly interrupt code, tools or a model running inside an external host.

## Transport retries

Successful idle HTTP long-poll cadence is unchanged. Empty pages and routine
`retryAfterMs` stay inside MCP, not model turns. Failures use exponential equal
jitter: first retry 750–1500 ms, doubling to a 15–30 s range. A successful HTTP poll
resets the backoff. Permanent auth/session/protocol failures still stop; host
cancellation interrupts the retry timer.

## Verification and measurement limits

`src/server/notifications.test.ts` and `src/mcp/notifications.test.ts` exercise
fake-clock batching, critical delivery, ACK-only silence, fairness, restart, access
boundaries, receipt replay and real MCP/CLI clients on an isolated local hive. The full suite also
checks prior byte/scan limits, tasks and exact digest recovery.

The controlled one-task replay compares model-returning waits to the previous
private-channel broadcast rule through an explicit reference-policy adapter in the
same real wait/ACK pipeline (not an old server binary). Both runs reach structured
`accepted_complete` with the same 20-message history. For this fixture, eight
progress updates and eight thanks produce 18 vs 3 model-returning waits and 18 vs
10 addressed wake signals; HTTP calls are tracked separately. It is a deterministic
protocol comparison with a scripted consumer, **not** a measured model-token or
productivity saving. Real-agent
before/after comparison should record completed tasks, notification wake signals,
model-returning waits, blocker/decision latency, and undelivered evidence over the
same workload. Do not change the successful idle polling cadence based on HTTP
request counts alone.
