# Supervision statistics

**Supervision** shows whether supervising agents is getting lighter, so a change to Hivemind, a rule or a template can
be judged by numbers: how long what reached [Needs you](needs-you.md) took you to resolve, and how long the rest stayed
there, how many authorization requests and questions came, how often you asked agents for status, how much work was
reworked or blocked, and how often agents stopped listening. Each figure is shown for the last 7, 30 and 90 days side by side, over all projects or
for one.

The server computes everything on request from what Hivemind already records, plus the few timestamps it now records
for the Needs you items that had none. No model is called, and nothing leaves the Mac.

## Opening it

**Statistics**, at the top of [Needs you](needs-you.md), opens the view (`#/supervision`). **Projects** chooses all
projects (the default) or one; **Refresh** computes it again; **Needs you** goes back. The view is the same in a
browser and in Hivemind.app.

## Reading the windows

Every item counts in the window it **appeared** in: a question when it was asked, a block when the worker blocked, a
task when it was assigned, a status check when you sent it, a not-listening episode when Needs you listed it, a click of
Wake up when you made it. Times are those of the items that appeared in the window and were resolved since; one that
still waits is counted as waiting, not timed. The 7-day column is part of the 30-day one, which is part of the 90-day
one: a 7-day figure lower than the 90-day one means the recent days were lighter.

## What it shows

### Resolved by you, and left otherwise

Each item that appeared in Needs you ends up in exactly one group:

- **Resolved by you**: an action of yours that Hivemind records resolved it. The time runs from when it appeared to that
  action.
- **Left otherwise**: it left Needs you with its problem over, without such an action. The time runs from when it
  appeared to when it left: how long it was listed, not who helped (you may have answered the worker in its terminal).
- **Unresolved**: it left without a resolution to time. It is counted, not timed.
- **Waiting**: it is still there.

Two tables show the **median** and the **90th percentile** (p90, nearest rank) of each timed group per kind, with how
many items of the kind fell in each group:

| Kind | Appears | Resolved by you | Left otherwise | Unresolved | Recorded in |
| --- | --- | --- | --- | --- | --- |
| Questions | The agent asks a [question set](questions.md) | You answer it | | Closed unanswered: its agent left, or its task went to another agent or ended | `question_sets` (`created_at`, `answered_at`) |
| Authorization requests | The agent asks you for [authorization](authorization-rules.md); for a request the rules leave to a brain ([Brain approves](authorization-rules.md#brain-approves)), when it escalates to you | You approve, deny or answer in words | | Closed unanswered, as a question | `question_sets` (`created_at`, `escalated_at`, `answered_at`, and the answer's author) |
| Blocked tasks | The worker blocks a task that was not blocked (`task_event` `block`) | You cancel it | The worker accepts again or submits a result, or the brain revises or cancels it | Old history: the task left blocked without a task event | `task_events` |
| Not listening | Needs you lists the agent (its threshold passed) | It listens again (or its mail is read) within 5 minutes of a Wake up whose line was sent | It listens again (or its mail is read) otherwise | It went offline, was archived or removed; you raised the threshold; a restart | `needs_you_episodes` |
| Disconnected sessions | Needs you lists the session (its threshold passed) | | The agent reconnects or the session ends | The agent was archived or removed; you raised the threshold; a restart | `needs_you_episodes` |
| Host problems | Needs you lists the host (after its grace period) | | The host is fine again | You removed the host; a restart | `needs_you_episodes`, over all projects only |

A launch no agent joined from ([Not joined](needs-you.md#not-joined)) is listed in Needs you but not recorded here.

Questions and the authorization requests that reach you wait for you alone, so they are in the first table only. An
authorization request the rules leave to a brain is that brain's until it escalates: one the brain decided, or that
still waits for it, never reached Needs you, and is counted under [Authorization requests](#authorization-requests)
only. One that escalated appeared when it escalated: it is timed from then, in the windows its escalation falls in (even
when it was asked before them), while [Authorization requests](#authorization-requests) counts it where it was asked.
One you decided in its thread before the brain did appeared when it was asked, and is timed from then. Disconnected sessions and host problems are resolved outside Hivemind (a session stopped in its terminal, a
host repaired), so nothing attributes them to you, and they are in the second only.

A block while the task is already blocked starts nothing: the wait runs from the first block. A relaunch of the
worker (a brain's `relaunch_worker` with a wider permission profile or another model) leaves the task blocked, so the
wait goes on under the same block, whether the relaunch starts or fails: it ends with whoever takes the task out of
blocked. History from before task pause was removed may hold your pauses: a pause took the task out of Needs you, a
resume that put it back to blocked continued the same wait (its time includes the pause), and a cancel ended it as yours.
A pause still held when task pause was removed was ended by the upgrade: a hard pause that had stopped the worker's
session cancelled the task, which ended the wait as yours, unless your resume was starting then, and any other put the
task back to blocked, so the same wait goes on until something takes the task out (also when that starting resume
failed after the upgrade). The brain that assigned the task can cancel it with the same event as yours
(#541): that cancel ends the wait as left otherwise, not as yours. A pause before it in the task's history had been
ended by the upgrade, since brains can cancel only from a later version, so the wait runs from the block to the
brain's cancel.

A not-listening episode that left Needs you only because you raised the threshold, or because its agent went offline, is
unresolved: the agent did not start listening, whatever Wake up did before. Any other request from the agent (reading its
identity, posting) takes it off Needs you as working, but it has not listened: its episode goes on, still waiting, until
the agent calls `wait` or its mail is read, and ends then (or unresolved, as above).

### Authorization requests

Asked in the window, and each decision counted for whoever made it, by the author of the answer in the thread:

- **Answered by you**: approved, denied or answered in words. A request the rules left to a brain counts here when you
  decided it: once it escalated to you, or in its thread before the brain did.
- **Decided by a brain**: approved or denied by the brain the rules left it to ([Brain approves](authorization-rules.md#brain-approves)).
- **Still waiting for you**: asked of you, or escalated to you, and not answered yet.
- **Waiting for a brain**: left to a brain that has neither decided it nor escalated it yet.
- **Closed unanswered**: its agent left, or its task went to another agent or ended, whoever it waited for.
- **Left to a brain**: the requests of the window the rules left to a brain, and of those, how many **escalated to
  you** (the brain did not decide within 10 minutes, or was offline): they count as yours from then on.
- **Allowed by a rule** is *not recorded*: an agent that a rule allows goes ahead without asking, so Hivemind sees no
  request and no decision to count.

### Questions

Multiple-choice question sets (authorization requests apart): asked, answered by you, still waiting, closed unanswered.

### Status checks

Your chat messages to agents in the window (join notices, answers to questions, task controls and launches are not
chat), and how many were **short status checks**. A message is to agents when delivery takes it to one, as for the
agents' own mail: it mentions or targets an agent, or it is untargeted in a DM, or in a private channel or #brains that an
agent is a member of or has written in. Untargeted chat in a public channel wakes no one, and a private channel with no
agent (your notes) has no one to ask; neither counts. A short status check is a message that asks where the work stands
instead of saying anything new, which Needs you is meant to make unnecessary. A message is one when, once its mentions
are dropped, it has at most
120 characters and matches one of a fixed set of patterns, in English or Italian: "status?", "what's the status",
"any update?", "update?", "ETA?", "ping", "how is it going?", "where are you with…", "are you still there?", "done
yet?", "what are you working on?", "a che punto sei?", "come va?", "come procede?", "aggiornamenti?", "novità?",
"ci sei?", "hai finito?", "quanto manca?", "sei bloccato?", "tutto ok?" and the like
(`isStatusCheck` in `src/shared/supervision.ts`). Conservative on purpose: an instruction that names one of the words
("update the README", "fix the status bar", "come va fatto il deploy?") is not one. It reads no context: a status check
written in other words is not counted.

### Tasks

**Tasks assigned** in the window, how many were **reviewed**, and how many were **reworked**: at least one review that
requested changes, as a share of all of them (a task not reviewed yet counts as not reworked), as in
[worker template statistics](worker-templates.md#statistics). **Blocks** are those workers raised in the window, by
reason: the one the worker gave, or one estimated from its text when it gave none (the same keyword match as template
statistics). For one project, **Statistics per worker template** opens its worker templates, whose editor breaks tasks
down per template and revision.

### Not listening

The not-listening episodes Needs you listed in the window, how many were **woken** (a Wake up line was sent), and how
many **ended after a wake-up** (the agent listened again within 5 minutes of a line that was sent; not an agent that
went offline, nor one you raised the threshold for). Your clicks of **Wake up** count in the window you made them in,
whichever episode they were for, by outcome: sent, typed but not sent, unknown, and refused with nothing typed.

## What is recorded

Questions, authorization requests, blocks, tasks and your messages have their own history: their statistics cover the
whole window from the first day. The other Needs you items live in the server's memory (an agent's activity) or in what
Hivemind Server.app reports (its sessions and hosts), so Needs you now records them as it lists them, from this
version on; the view says since when.

- **`needs_you_episodes`**: one row per not-listening, disconnected or host item Needs you listed: its id (the item's
  id), its kind, its project (none for a host), when it began, when Needs you first listed it, when it left and how
  (`outcome`): `resolved` (its problem is over), `gone` (its agent went offline or was archived or removed, its host was
  removed), `threshold` (still there, under a threshold you raised) or `interrupted`. Only `resolved` is timed. An item
  absent only for want of evidence (Hivemind Server.app has not reported its sessions or hosts yet, after a restart) has
  not left. A server with no agent listener knows there is no host to report (Server.app runs one while it has a host,
  and restarts the server when you remove the last), so a removed last host's problem does not wait forever. An item an
  earlier server listed and this one never did ended while no server watched it, or with the evidence a restart forgot (a
  stall): it is closed as **interrupted**, counted but not timed. An item listed again under the same id after it left is
  open again.

  Needs you writes only when the episodes change (an item listed or gone, a kind's evidence known), not when anything
  else it shows does, and never waits for the database: when another process holds it (`hivemind gc`, a backup), the
  write is skipped at once and the next pass (at most 15 seconds later) writes it, with the times Needs you saw.
- **`needs_you_wake_ups`**: each click of Wake up on a not-listening item, when you clicked and its outcome.
  Hivemind.app sends it once the broker answered (up to 75 seconds later), with the time of the click, which the server
  takes when it is at most 5 minutes old (a time after its own clock counts as now); a click the page never sent to the
  broker is not recorded.

Rows go with their project; nothing else deletes them. See [Storage, backup and restore](storage-and-backup.md).

## Cost

One request reads the last 90 days once and counts the three windows from it. Every read is indexed, and all but one
are bounded by the window: question sets by when they were asked (`idx_question_sets_created`), the block events through
their partial index (`idx_task_events_block`, which holds every block: blocks are few) and, for each wait, the task's
events from the block to its end only (`task_event_task`),
the tasks updated in the window (`idx_task_updated_page`) with their reviews and decisions (`idx_task_events_review`),
your chat messages (`idx_messages_human_chat`), with the channels they went to (each once), and the episodes
(`idx_needs_you_episodes_listed`) with their wake-ups, and the wake-ups by when they were clicked
(`idx_needs_you_wake_ups_at`). The walk from a block reads its task's events a page at a time, to the end of the wait.
Recording an episode is one small write when the episodes change, and never waits for a busy database.

## API

Human UI (Human only; agents get 403):

- `GET /api/ui/supervision` returns the view:

  ```json
  { "computedAt": 1765900000000, "episodesSince": 1765000000000,
    "unavailable": { "allowedByRule": "Not recorded: …" },
    "overall": { "7d": { "…": "metrics" }, "30d": { "…": "metrics" }, "90d": { "…": "metrics" } },
    "projects": [ { "project": { "id": "…", "slug": "alpha", "name": "Alpha" }, "stats": { "7d": {}, "30d": {}, "90d": {} } } ] }
  ```

  Each window's metrics:

  ```json
  { "resolution": { "question": { "appeared": 5, "waiting": 1, "untimed": 1,
        "byYou": { "count": 3, "medianMs": 1200000, "p90Ms": 7200000 }, "otherwise": { "count": 0, "medianMs": null, "p90Ms": null } },
      "authorization": {}, "blocked": {}, "stalled": {}, "disconnected": {}, "host": {} },
    "authorizations": { "asked": 7, "approved": 3, "denied": 1, "inWords": 0, "waiting": 1, "closed": 0,
      "brain": { "asked": 3, "approved": 1, "denied": 0, "waiting": 1, "escalated": 1 } },
    "questions": { "asked": 4, "answered": 3, "waiting": 1, "closed": 0 },
    "statusChecks": { "messages": 40, "statusChecks": 3, "share": 0.075 },
    "tasks": { "tasks": 12, "reviewed": 10, "reworked": 3, "reworkShare": 0.25,
      "blocks": { "total": 2, "estimated": 1, "byReason": { "authorization": 1, "permission": 0, "environment": 1, "decision": 0, "other": 0 } } },
    "notListening": { "episodes": 2, "wokenEpisodes": 1, "endedAfterWakeUp": 1,
      "wakeUps": { "total": 2, "sent": 1, "not-sent": 0, "unknown": 0, "refused": 1 } } }
  ```

  `medianMs`, `p90Ms`, `share` and `reworkShare` are null without values. A kind's `appeared` is `waiting` plus
  `byYou.count`, `otherwise.count` and `untimed`. `authorizations.asked` is Human's decisions (`approved`, `denied`,
  `inWords`) plus `waiting` and `closed` plus the brains' decisions and waits (`brain.approved`, `brain.denied`,
  `brain.waiting`); `brain.asked` counts every request left to a brain, `brain.escalated` those that went to Human and
  count under Human's figures since. `episodesSince` is when Needs you listed its
  first recorded episode, null before.
- `POST /api/ui/needs-you/wake-ups` with `{ "itemId": "stalled:<agent id>:<since ms>", "outcome": "sent", "at": <ms> }`
  (`sent`, `not-sent`, `unknown` or `refused`; `at` when you clicked) records one click of Wake up; 404 for an item Needs
  you never listed, 400 for any other id or outcome, or a click more than 5 minutes old. The answer is `{ "ok": true }`
  (201).

## Verification

- `src/server/supervision.test.ts`: questions and authorization requests (answered with their times, waiting, closed
  when the agent leaves or the task is cancelled, each in the window it was asked), each authorization decision counted
  for whoever made it (the brain's approval and denial, one still with the brain, one escalated and decided by Human and
  timed from its escalation, one escalated and waiting, one Human decided before the brain; the open ones closed by a
  cancel), blocks by reason and their waits (a block while blocked, one that began before the window, one still waiting,
  one ended by Human or by the worker), a blocked task whose worker is relaunched (started, or failed) waiting on under
  its block until the worker takes it up or Human cancels it, a pause and resume from before #474 in its history, a
  blocked task its brain cancels or revises (left otherwise, also after a pause the upgrade ended, and after a hard
  pause whose resume was starting at the upgrade and failed since), tasks
  and rework, status checks per
  project (join notices and answers apart; untargeted public chat, a mention in a public channel, a private channel with
  and without agents), not-listening episodes with their wake-ups, one closed as interrupted by a restart, and ones left
  unresolved (a threshold raised, an agent gone offline), wake-ups counted by when they were clicked (a report that
  arrives after the agent listened again, one too old, one from the future), recording that never waits for a database
  another connection holds and writes only when the episodes change, a removed last host's episode closed by a server
  without an agent listener, disconnected sessions and host problems that wait for Hivemind Server.app's evidence after
  a restart and go with their project, the HTTP routes, and the query plans (every read through its index).
- `src/server/storage.test.ts`: a best-effort write (`wait: false`) fails at once on a held database and restores the
  busy timeout; `src/server/agent-listener.test.ts`: a server without an agent listener knows its host catalog is empty.
- `src/shared/supervision.unit.test.ts`: the status-check heuristic (English and Italian, and the instructions it must
  not count), the 90th percentile, and the wake-up record's contract.
- `src/server/migrations/runner.test.ts`: migration 61 adds its tables and indexes and changes no row; an episode that
  left says how, and one listed has not left.
- `web/supervision.test.tsx`: the view on a real hive (each window, a brain's decision apart from yours, a project's
  scope without host problems, the link to the template statistics, Refresh); `web/needs-you.test.tsx`: each click of Wake up recorded with its outcome and
  the time of the click, and Statistics opening the view.
- `tests/browser/needs-you.spec.ts`: the view in a browser, its project scope and accessibility checks.
