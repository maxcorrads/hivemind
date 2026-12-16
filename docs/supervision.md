# Supervision statistics

**Supervision** shows whether supervising agents is getting lighter, so a change to Hivemind, a rule or a template can
be judged by numbers: how long what reached [Needs you](needs-you.md) took to be resolved, how many authorization
requests and questions came, how often you asked agents for status, how much work was reworked or blocked, and how
often agents stopped listening. Each figure is shown for the last 7, 30 and 90 days side by side, over all projects or
for one.

The server computes everything on request from what Hivemind already records, plus the few timestamps it now records
for the Needs you items that had none. No model is called, and nothing leaves the Mac.

## Opening it

**Statistics**, at the top of [Needs you](needs-you.md), opens the view (`#/supervision`). **Projects** chooses all
projects (the default) or one; **Refresh** computes it again; **Needs you** goes back. The view is the same in a
browser and in Hivemind.app.

## Reading the windows

Every item counts in the window it **appeared** in: a question when it was asked, a block when the worker blocked, a
task when it was assigned, a status check when you sent it, a not-listening episode when Needs you listed it. Times are
those of the items that appeared in the window and were resolved since; one that still waits is counted as waiting, not
timed. The 7-day column is part of the 30-day one, which is part of the 90-day one: a 7-day figure lower than the
90-day one means the recent days were lighter.

## What it shows

### From Needs you to resolved

For each kind of Needs you item, the **median** and the **90th percentile** (p90, nearest rank) of the time from when it
appeared to when it was resolved, how many of those that appeared were resolved, and how many still wait.

| Kind | Appears | Resolved | Recorded in |
| --- | --- | --- | --- |
| Questions | The agent asks a [question set](questions.md) | You answer it | `question_sets` (`created_at`, `answered_at`) |
| Authorization requests | The agent asks for [authorization](authorization-rules.md) | You approve, deny or answer in words | `question_sets` |
| Blocked tasks | The worker blocks a task that was not blocked (`task_event` `block`) | The first later task event that takes it out of blocked, by anyone: the worker accepts again or submits a result, the brain revises it, you pause or cancel it | `task_events` |
| Not listening | Needs you lists the agent (its threshold passed) | It is no longer listed: listening again, its mail read, offline, archived or removed | `needs_you_episodes` |
| Disconnected sessions | Needs you lists the session (its threshold passed) | The agent reconnects or the session ends | `needs_you_episodes` |
| Host problems | Needs you lists the host (after its grace period) | The host is fine again | `needs_you_episodes`, over all projects only |

A question set that closed unanswered (its agent left, or its task went to another agent or ended) appeared but is
neither resolved nor waiting. A block while the task is already blocked starts nothing: the wait runs from the first
block. A pause ends the wait (Needs you no longer lists a paused task). A task that left blocked without a task event
(old history) has no time.

### Authorization requests

Asked in the window; **answered by you** (approved, denied, answered in words); still waiting; closed unanswered.

- **Allowed by a rule** is *not recorded*: an agent that a rule allows goes ahead without asking, so Hivemind sees no
  request and no decision to count.
- **Approved by a brain** is *not available*: in this version only Human decides authorization requests.

### Questions

Multiple-choice question sets (authorization requests apart): asked, answered by you, still waiting, closed unanswered.

### Status checks

Your chat messages to agents in the window (join notices, answers to questions, task controls and launches are not
chat), and how many were **short status checks**: messages that ask where the work stands instead of saying anything
new, which Needs you is meant to make unnecessary. A message is one when, once its mentions are dropped, it has at most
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

The not-listening episodes Needs you listed, how many were **woken** (a Wake up line was sent), how many **ended after a
wake-up** (they left Needs you within 5 minutes of a line that was sent), and your clicks of **Wake up** on them by
outcome: sent, typed but not sent, unknown, and refused with nothing typed.

## What is recorded

Questions, authorization requests, blocks, tasks and your messages have their own history: their statistics cover the
whole window from the first day. The other Needs you items live in the server's memory (an agent's activity) or in what
Hivemind Server.app reports (its sessions and hosts), so Needs you now records them as it lists them, from this
version on; the view says since when.

- **`needs_you_episodes`**: one row per not-listening, disconnected or host item Needs you listed: its id (the item's
  id), its kind, its project (none for a host), when it began, when Needs you first listed it, and when it left. Needs
  you writes it only when what it lists changes. An item absent only for want of evidence (Hivemind
  Server.app has not reported its sessions or hosts yet, after a restart) has not left. An item an earlier server listed
  and this one never did ended while no server watched it, or with the evidence a restart forgot (a stall): it is closed
  as **interrupted**, counted but not timed. An item listed again under the same id after it left is open again.
- **`needs_you_wake_ups`**: each click of Wake up on a not-listening item and its outcome. Hivemind.app records it once
  the broker answered; a click the page never sent to the broker is not recorded.

Rows go with their project; nothing else deletes them. See [Storage, backup and restore](storage-and-backup.md).

## Cost

One request reads the last 90 days once and counts the three windows from it. Every read is indexed, and all but one
are bounded by the window: question sets by when they were asked (`idx_question_sets_created`), the block events through
their partial index (`idx_task_events_block`, which holds every block: blocks are few) and, for each wait, the task's
events from the block to its end only (`task_event_task`),
the tasks updated in the window (`idx_task_updated_page`) with their reviews and decisions (`idx_task_events_review`),
your chat messages (`idx_messages_human_chat`), and the episodes (`idx_needs_you_episodes_listed`) with their wake-ups.
Recording an episode is one small write when what Needs you lists changes.

## API

Human UI (Human only; agents get 403):

- `GET /api/ui/supervision` returns the view:

  ```json
  { "computedAt": 1765900000000, "episodesSince": 1765000000000,
    "unavailable": { "allowedByRule": "Not recorded: …", "approvedByBrain": "Not available: …" },
    "overall": { "7d": { "…": "metrics" }, "30d": { "…": "metrics" }, "90d": { "…": "metrics" } },
    "projects": [ { "project": { "id": "…", "slug": "alpha", "name": "Alpha" }, "stats": { "7d": {}, "30d": {}, "90d": {} } } ] }
  ```

  Each window's metrics:

  ```json
  { "resolution": { "question": { "appeared": 4, "resolved": 3, "waiting": 1, "medianMs": 1200000, "p90Ms": 7200000 },
      "authorization": {}, "blocked": {}, "stalled": {}, "disconnected": {}, "host": {} },
    "authorizations": { "asked": 5, "approved": 3, "denied": 1, "inWords": 0, "waiting": 1, "closed": 0 },
    "questions": { "asked": 4, "answered": 3, "waiting": 1, "closed": 0 },
    "statusChecks": { "messages": 40, "statusChecks": 3, "share": 0.075 },
    "tasks": { "tasks": 12, "reviewed": 10, "reworked": 3, "reworkShare": 0.25,
      "blocks": { "total": 2, "estimated": 1, "byReason": { "authorization": 1, "permission": 0, "environment": 1, "decision": 0, "other": 0 } } },
    "notListening": { "episodes": 2, "wokenEpisodes": 1, "endedAfterWakeUp": 1,
      "wakeUps": { "total": 2, "sent": 1, "not-sent": 0, "unknown": 0, "refused": 1 } } }
  ```

  `medianMs`, `p90Ms`, `share` and `reworkShare` are null without values. `episodesSince` is when Needs you listed its
  first recorded episode, null before.
- `POST /api/ui/needs-you/wake-ups` with `{ "itemId": "stalled:<agent id>:<since ms>", "outcome": "sent" }` (`sent`,
  `not-sent`, `unknown` or `refused`) records one click of Wake up; 404 for an item Needs you never listed, 400 for any
  other id or outcome. The answer is `{ "ok": true }` (201).

## Verification

- `src/server/supervision.test.ts`: questions and authorization requests (answered with their times, waiting, closed
  when the agent leaves or the task is cancelled, each in the window it was asked), blocks by reason and their waits (a
  block while blocked, one that began before the window, one still waiting), tasks and rework, status checks per project
  (join notices and answers apart), not-listening episodes with their wake-ups and one closed as interrupted by a
  restart, disconnected sessions and host problems that wait for Hivemind Server.app's evidence after a restart and go
  with their project, the HTTP routes, and the query plans (every read through its index).
- `src/shared/supervision.unit.test.ts`: the status-check heuristic (English and Italian, and the instructions it must
  not count), the 90th percentile, and the wake-up record's contract.
- `src/server/migrations/runner.test.ts`: migration 58 adds its tables and indexes and changes no row.
- `web/supervision.test.tsx`: the view on a real hive (each window, a project's scope without host problems, the link to
  the template statistics, Refresh); `web/needs-you.test.tsx`: each click of Wake up recorded with its outcome, and
  Statistics opening the view.
- `tests/browser/needs-you.spec.ts`: the view in a browser, its project scope and accessibility checks.
