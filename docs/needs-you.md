# Needs you

**Needs you** is one view of what waits for Human, in every project, next to what is running there. It replaces asking
agents for status: blocked tasks, questions, agents that stopped listening, sessions left behind and remote hosts with a
problem come to you, in the app and as macOS notifications.

The server computes it from task, agent and message state, and from what Hivemind Server.app reports about its hosts
and the terminal broker's sessions. No model is called and no token is spent.

## The view

**Needs you** is at the top of the sidebar, with a count of everything that waits. It is the same in every project's
sidebar, and there before the first project too: the view spans all projects (`#/needs-you`), and a host problem can
need you in a hive with no project yet. The count updates live.

The view has a group per project, the project in the sidebar first, then the others that have something to show.
Projects with nothing running and nothing waiting are only named at the end.

Each group starts with **what is running**: the active tasks (paused ones are counted apart), the brains and workers
online, the project's open [jobs](#jobs), each with the status of its open tasks, and the newest checkpoint saved by a
worker of an open task, with its next action. The checkpoint names the
worker that saved it and the objective it was saved for (hover the next action); one saved before the task was
revised or reassigned says so, since its next action may no longer hold. Click the next action to open that task's
thread. That line is left out when its task belongs to a listed job, which shows the task's next action itself. An
agent still marked online but silent for longer than the threshold (a server that slept or restarted) is not counted:
it is listed as disconnected.

Then **what waits for you**, oldest first:

| Item | When it is listed | Actions |
| --- | --- | --- |
| **Blocked** | A worker blocked its task (`task_event` with `block`). The card says what the worker needs, in its words. | **Open thread**, **Message brain** (opens the brain's DM with a link to the task in the draft; nothing is sent). |
| **Question** | An agent asked a [question set](questions.md) that is still open. An [authorization request](authorization-rules.md) is labelled **Authorization**. | Answer it on the card, or **Open conversation**. Each project lists its oldest 20 sets inline; **Show more** loads the next ones, answerable the same way. |
| **Not listening** | A brain or worker is online, mail waits for it, and it has no `wait` in flight: its activity is *stalled* (the roster shows it too), for longer than the threshold (10 minutes unless you choose another). Hivemind marks an agent stalled once its mail has waited 5 minutes with no `wait` and no other request from it. Its `wait` may have been interrupted (a CLI's MCP host that restarted), or its CLI may sit at a prompt. It still looks online, since its MCP process keeps sending heartbeats, but nobody reads its mail. The card says how many messages wait, since when, and its session. | **Wake up** types one line into the agent's own session, then Return, asking it to call `wait`: only while its CLI waits at its prompt, with nothing on screen asking a question. **Resume…** stops that session, then opens Launch agent on its host, which looks up the agent's last conversation and the account that holds it. **Open terminal** shows the session, to see what the agent is doing. |
| **Disconnected** | The terminal broker lists a session whose agent has not been seen by Hivemind for longer than the threshold (6 hours unless you choose another). The CLI may have exited and left its shell, or hung. | **Resume…** stops the stale session, then opens Launch agent to resume the same agent on the host the session ran on. **Stop…** only ends the session. **Open agent** opens the agent panel. |

Hosts have a group of their own, since they belong to no project:

| Item | When it is listed | Actions |
| --- | --- | --- |
| **Host** | A [remote host](remote-hosts.md) cannot be reached, its Hivemind runtime failed to install, or the broker cannot list its sessions, for at least 2 minutes (a short drop raises nothing). The card says what went wrong in fixed words (the connection timed out, the login was refused, the sessions could not be listed…); ssh's and tmux's own lines, which can name the host's address, a user or a path, stay in Hivemind Server's Hosts log. | **Retry** retries this host only: a failed list is asked again over the connection the host has, a host that cannot be reached or whose runtime failed reconnects (as its **Reconnect** in the Hivemind Server menu does). **Show Hosts Log** opens the details. Hosts are set up in the Hivemind Server menu, under **Hosts**. |

Resume, Stop, Wake up, Open terminal and Retry need Hivemind.app; in a browser the view shows the same items, with Stop,
Wake up, Open terminal and a stalled agent's Resume disabled, and no Retry.

- **Stop and Resume** go through the terminal broker, and only for the exact session the card names: its host, name
  and the time tmux created it. On a host, the broker lists the host afresh first, and stops nothing when that list
  fails: the last list it has proves nothing about which session holds the name now. The broker must list that session as the agent's, as the agent panel's **Stop
  session…** asks. A session launched from Launch agent as a new agent has no agent name in the broker's record; when
  the agent reported it on join, the confirmation says Hivemind cannot vouch that it is the agent's and shows when it
  started, and you decide. A confirmation lasts only while the session, its record and the agent's presence stay as
  they were: if any changes, it is withdrawn and you are asked again. The broker lists the session again right before
  the kill and refuses it (nothing is stopped) when the session of that name is another one.
- **Resume** of a session that ran on a remote host checks that the host is online before anything is stopped, then
  opens Launch agent with that host in its Host field. If Hivemind Server no longer lists the host, Launch agent asks
  you to choose where to resume.
- **Retry** goes to Hivemind Server through the terminal broker's authenticated connection, never through a URL another
  app could open. The only Hivemind Server URL the card uses, `hivemind-server://hosts-log`, just opens the log.
- **Wake up** is one click. It acts on the exact session the card names, as Stop does: the broker must list it as the
  agent's (its record of the agent's name, or a session launched as a new agent that the agent reported). Human is
  never woken. The line, word for word (it names the count and nothing else):

  > Hivemind: you have 2 queued messages and no wait in flight. Call the Hivemind wait tool now to read them, then keep
  > waiting for mail.

  See [Wake up](#wake-up) for how the broker decides to type it, press Return, or neither.
- **Which session.** The card names the session the stalled CLI runs in: the agent's, matched as for a disconnected
  agent (below), but only one created before the agent last did anything that Hivemind saw (or before its mail started
  waiting), with no allowance for a host's clock. A session made since, even under the same name (a relaunch whose CLI
  never joined), is not it: it never answered for the agent, and becomes its session only once the agent acts from it,
  which ends the stall. A stall stays bound to the session it first named: if another matches later, the card names
  none, and Wake up, Resume and Open terminal are off. After a server restart Hivemind has seen nothing of the agent
  yet, so the bound is when it first saw its mail waiting.
- **Which mail.** For the stall, an agent's queued mail is counted on the server's 15-second sweep past the first
  window of 256 messages the inbox estimate reads (up to 8192), so mail behind others' chatter still makes a stall;
  between sweeps, a window that does not reach the end only bounds the count from below and never lowers it.
- **Open terminal** opens the Terminals sheet on the agent's session, as the agent panel's Open terminal does. The sheet
  opens a session by its name, so the button is on only while the broker lists exactly one live session of that name,
  the card's (the same host and creation time); a session made again under the name, or one of the same name on
  another host, turns it off.
- **Resume** of an agent that is not listening needs its session to be stopped first, since the agent still runs
  there: it is the Disconnected card's Resume (the same confirmation and checks), and needs the broker to list the
  session as the agent's. Without a session Hivemind knows of (an agent started outside Hivemind's terminals), the card
  only shows what waits: Wake up, Resume and Open terminal say why they are off.
- **Launch agent after a Resume** (from either card) starts on the host the session ran on, and looks up the agent's
  last conversation and the account whose folder holds it at once, as its **Find last conversations** does; its card
  then says whether that account reaches the conversation there before anything launches. Check them before you
  launch: the newest conversation found is the one it resumes.

An item leaves the view as soon as it is resolved: the task is accepted again or revised, the set is answered or
closed, an agent that was not listening has a `wait` in flight again, its mail is read or withdrawn, or it goes
offline, is archived or removed, a disconnected agent reconnects or its session ends, the host is fine again.

### The thresholds

At the end of the view:

- **List an agent that is not listening (mail queued, no wait in flight) once it has been so for** 2, 5, 10 (the
  default), 30 or 60 minutes. It counts from when Hivemind marked the agent stalled, itself 5 minutes after the mail
  or the agent's last request: with 10 minutes, an agent is listed about 15 minutes after it stopped listening.
- **List an open session once its agent has been disconnected for** 1, 2, 3, 6 (the default), 12, 24 or 48 hours.

Each is stored in the hive and applies at once.

### Wake up

Wake up types into a terminal where a CLI runs, so the broker (in Hivemind Server.app) does it only when that CLI waits
at its input and nothing on screen would take the keys as an answer: a question, a menu, an approval or permission
prompt would take them, and Return would pick its highlighted choice. Step by step, on this Mac or over the host's
connection:

1. **The exact session, listed afresh.** The broker lists the session's host (or this Mac) now, and goes on only when
   that list succeeded and still has the session the card names: the same name and creation time, its pane running,
   its launch recorded for the agent's project and its name (or no agent). A host whose list fails, even one listed
   before, gets nothing typed: a list it could not make proves nothing about which session holds the name now. Stop
   and Resume on a host ask the same.
2. **The pane, by id.** The broker reads the active pane of the session's window once, by name, then acts only on that
   pane's id (`%N`). Every later read checks that the pane is still that session's (the session's name and creation
   time), and every write (the line, then Return) runs inside one tmux call only while that holds (`if-shell -F` on the
   pane's id, session name and creation time): a pane switched meanwhile, or a session made again under the name, gets
   nothing.
3. **Ready for the line?** The broker reads the pane's screen (`capture-pane`) and its state, and types nothing when:
   - only a shell runs in the pane (the CLI exited and the session's shell is what is left: `zsh`, `bash` and the
     like): resume it instead;
   - the pane is scrolled back (tmux copy mode), where keys would scroll, not reach the CLI;
   - a turn is running (`esc to interrupt` near the bottom);
   - a prompt or an overlay is near the bottom (see the patterns below);
   - it does not recognize Codex's composer with its footer, or Claude Code's input box. When unsure, it refuses.

   The card then says why, in fixed words ("Atlas is showing a prompt in its terminal: open it to answer"), and **Open
   terminal** is next to it. Nothing is typed, and Wake up can be clicked again.
4. **The line, held in a tmux buffer** and pasted into the pane (no word of it is ever read as a command or a format;
   it is printable ASCII, so it holds no control key, escape sequence or newline, and nothing that interrupts a turn).
5. **Half a second, then the screen again.** Return goes only when the composer now holds exactly the line (compared
   by its letters and digits, so the CLI's wrapping and borders do not matter; a draft of yours before it, or a paste
   the CLI folded into a placeholder, is not exactly the line) and still no prompt or turn shows. Otherwise the line
   stays typed and unsent, and the card says so: open the terminal, and press Return there or clear the line.

The answer is one of: **sent** (Return pressed); **typed but not sent**; refused before anything was typed (with the
reason); or **unknown**, when a host stopped answering while the line or its Return went, or no answer reached the page
in 75 seconds. Unknown is said as such: open the terminal to check. After a line may have been typed (sent, unsent or
unknown), Wake up pauses for 30 seconds.

Each click is one request, with a token of its own and the time it was sent: the broker types nothing for a token it
has seen (for 10 minutes), nothing while another wake of the same session is under way, and nothing once the request
is more than 10 seconds old when the line would go (a request held up behind others, or by a slow host, is refused
rather than typed after you stopped waiting for it). The log names the session and the outcome, never the line.

**The patterns** are the ones Codex and Claude Code draw today, read from the bottom 24 lines of the screen:

- *Codex's composer*: a line starting with `›` (older versions `▌`) with Codex's footer a few lines below
  (`context left`, `? for shortcuts`, `⏎ send`, `newline`).
- *Claude Code's input box*: a line starting with `>` between two rules or box edges (or with its footer below:
  `? for shortcuts`, or its mode line, such as `accept edits on`, `plan mode on`, `bypass permissions on`).
- *A prompt*, from the composer's box down (or anywhere at the bottom when there is no composer): `do you want`,
  `would you like`, `do you trust`, `allow command`, `don't ask again`, `what to do differently`, `press enter`,
  `enter to confirm`/`select`/`submit`/`continue`, `esc to cancel`/`exit`/`go back`/`close`/`dismiss`, `to navigate`,
  `to select`, `(y/n)`, `[y/n]`, `(yes/no)`, `update available`, `update now`, `select model`; any numbered option
  there (`2. Yes, and…`); and a pointer before a number (`❯ 1.`, `› 1.`, `▶ 1)`) anywhere at the bottom. The agent's
  own words above the composer may ask anything: they are not read.

**What remains.** The read before Return and Return itself are two tmux calls: a prompt that appears in between (tens of
milliseconds on this Mac, an SSH round trip on a host) takes the Return. A CLI version that draws its composer or its
prompts otherwise is read as unknown (nothing typed) or, for a prompt worded like none of the patterns, could be taken
for a ready composer only if it also shows a composer with its footer; the patterns are checked against the screens
these CLIs draw today, not against every version. A turn's question asked in the agent's own words, above an idle
composer, is not a prompt: the line then answers the conversation, as if you had typed it. The checks bind the session
and its pane; they cannot tell what a TUI does with keys beyond what its screen shows.

## Jobs

Human asks agents "how is it going?" a lot. Each open job answers it where Human already looks, in Needs you and at the
top of the brain's DM, from tasks, task events and checkpoints alone: no model is called, and no agent is asked.

A job is open from when its brain opens it (before its first task too) while it is active or paused and Human has not
closed it: once every task is finished, it leaves. Each project lists its open jobs, oldest first:

- **The job**: its title, how many of its tasks were accepted out of all of them (and how many were cancelled or
  rejected), and the brain that runs it.
- **Each open task**, in the order they were assigned: the worker, the task's state and for how long, its objective
  (click it to open the task's thread), what the worker needs when it is blocked or the result's summary when it waits
  for review, the checkpoint's next action (**Next**) and its last completed step (**Last**).

| State | When |
| --- | --- |
| **waiting for launch** | Sent to a worker whose launch has not joined yet, or hard-paused with its resume launch under way. |
| **not accepted yet** | Sent to a worker that has joined but has not accepted it. |
| **working** | Accepted, or the brain requested changes. |
| **blocked** | The worker blocked it; it is also a **Blocked** item above. |
| **in review** | Its result waits for the brain's review. |
| **paused** | Human paused it. |

The time in a state counts from the change that put the task there. A change that keeps the state does not reset it: a
checkpoint, another block (what the worker needs is updated), a hard pause's retried stop, a relaunch. A task sent to a
reserved worker is **not accepted yet** from when that worker joined, not from when it was sent; a hard resume whose
launch failed is **paused** again from that failure; a pause carried over from a room counts from its own time.

The checkpoint is the task's newest. When another worker saved it (before a reassignment), **Next** names that worker;
when it was saved before the task was revised or reassigned, it is marked as possibly out of date, with the objective it
was saved for when that was another; when the task only moved on since (a block, a result), **Next** says it was saved
before the task's latest update.

**What changed.** Each job has a status seq that moves with every change of what its status shows: a task event that
changes a task's state, worker, objective, checkpoint or what a blocked worker needs, but also a change no task event
carries, a reserved worker joining (its task stops waiting for the launch) or a removed worker's task cancelled. Each
job has a seen marker: the newest seq Human was shown. A job never shown is **New**; one that changed since is
**Updated**: each of its tasks that changed since says **Changed since you last looked**, and the tasks accepted or
cancelled since are counted on the job, task by task (a task finished before and reopened since is open again, not
counted).

Showing a job moves its marker there: Needs you shows every job it lists, a brain's DM the jobs of its summary once
opened. A view shows only while Human can see it: the page is visible (not a background tab or hidden window), and in a
DM the summary is open on the Messages tab. A hidden view marks nothing seen; shown again, it starts from the markers as
they are then. What a view marked stays marked while it shows, live changes included; a new job stays **New** for the
whole visit, and what happens to it meanwhile is marked as well. The next view marks only what came after. A marker that
fails to reach the server is sent again (after 1 s, then twice as long each time up to 30 s, six times) and at once
after the next load that reaches it. The marker belongs to the hive (every window and the browser share it): it never
moves back, and never past the job's newest change.

**A brain's DM** starts with the brain's open jobs on one line: the job (or how many there are), the tasks accepted out
of all of them, and the open tasks per state, blocked first, with **Updated** when something changed since Human last
opened them. Click it to open the same summary Needs you shows; opening it marks those jobs seen. A brain with no open
job shows nothing there. The summary reloads when the live connection comes back; a load that fails says so in place of
the line, with **Retry**. A conversation at its newest message stays there as the summary opens, closes or grows, so the
next message arrives live.

**What it reads.** Each task of a job has a status row (migration 58): what the status shows of it, its state (or how
it finished) and since when, and the job's status seq at its last change, written in the same transaction as the change.
The view reads the open jobs and their open tasks by index; each job's counts, newest change and newest finished tasks
(at most 50, newest first, for what finished since) come from an index of the status rows, aggregated in SQL: a finished
task is never read row by row, however long the job ran. An open task opened before migration 58 has no row until its
next change: its time in its state is read from its task events other than checkpoints, by their own index. Measured on
a hive of 200,000 finished tasks, 20,000 finished jobs and 100,000 more task events, with 10 open jobs of 12 open tasks
of 41 events each and one open job with 20,000 finished tasks of its own: Needs you computes in about 11 ms, a brain's
DM summary in about 7 ms, and the roster's status lines in under 1 ms (the open-task index of migration 58 also serves
them, and the rest of Needs you).

## Notifications

Hivemind Server.app posts a macOS notification when a new item needs you: one per item, never again for the same item.
It runs as long as the server does, with or without a Hivemind.app window, so nothing is missed while the app is
closed. These are the only notifications Needs you sends; there are no other channels.

- **What it says.** "Forge is blocked · Alpha" with what Forge needs; "Atlas asks · Beta" with the first question;
  "Forge asks for authorization · Alpha" with the action and the request; "Atlas is not listening · Alpha" with how
  many messages wait for it; "Quill is disconnected · Alpha" with its session; "Build Mac is unreachable" with what
  went wrong, in fixed words.
- **Once per item.** Each item has an id that changes only when the item happens again: a task blocked a second time,
  an agent that listened again and stopped again, an agent that reconnected and left again, a host that failed again.
  The items that already waited when Hivemind Server started are not notified: you see them in the view. That holds
  for disconnected sessions and host problems too, which the server only learns once Hivemind Server has reported its
  sessions and hosts: until then their absence is not taken for a resolution, and once they are known, those already
  there are not new.
- **A stall is what the running server saw.** Whether an agent has a `wait` in flight lives in the server's memory, so
  a server restart forgets it: the stall's notification is removed, and an agent still not listening is marked stalled
  again 5 minutes after the restart, listed once the threshold passes, and notified again as a new stall.
- **Every open question set** is notified, also beyond the ones the view lists inline.
- **Clicking** opens Hivemind.app on Needs you. Hivemind Server opens `hivemind://needs-you`, the only URL Hivemind.app
  takes from outside; anything else under `hivemind://` is ignored.
- **Resolved items** have their notification removed from Notification Center, also one still waiting for your answer
  to the permission request: it is never posted.
- **While Hivemind.app is in front**, a new item is not notified: the sidebar's count says it.
- **Permission.** macOS asks for it on the first notification, not at launch. If you refuse, nothing is posted until
  you allow Hivemind Server in System Settings → Notifications.

Question sets are notified by Needs you only: the page raises no notification of its own for one, in the app or in a
browser. Mentions and direct messages keep their notifications from Hivemind.app.

## What Server.app reports

Two pieces of Hivemind Server.app's state reach the server over the signed [launcher channel](terminal-broker.md#launcher-channel),
which the server holds in memory only:

- **The broker's sessions.** `PUT /api/launcher/sessions` sends the live sessions the broker lists, on this Mac and on
  each ready host: `{sessions: [{name, host?, project, agent, createdAt}]}`, at most 512, with `project` and `agent`
  the launch labels (null when unknown) and `createdAt` when tmux created it (Unix ms). A name is unique on one host
  only: this Mac and a host may each list one of the same name, and a host and a name are never listed twice.
  Server.app sends the whole list when it changes and to every new server. It is evidence for Needs you and grants
  nothing: the server never opens or kills a session. Until it arrives, disconnected sessions are not listed and the
  view says so.
- **Host problems.** The host catalog (`PUT /api/launcher/hosts`) carries, for a host with a problem, `problem: {kind,
  message, since}`: `unreachable` (its connection fails), `runtime` (its runtime failed) or `listing` (the broker's
  last list of it failed), with the time it began in Unix ms. The message is one of a fixed set of explanations,
  chosen by what went wrong; ssh's and tmux's own words stay in the Hosts log. A problem keeps its `since` while its
  kind stays the same.

An agent's session is the one its last join reported (`agent.terminalSession`), but only when the broker's record of
it agrees: the same project, no other agent's name, created before the agent was last seen (give or take five minutes
for a remote host's clock), and on one host only. A
label the broker contradicts claims nothing, so it never hides the session from the agent it was launched for. An
agent that reported none is matched, as in the Sessions sheet, to the only unclaimed session launched for its project
and name.

## API

Human UI (Human only; agents get 403):

- `GET /api/ui/needs-you` returns the view:

  ```json
  { "count": 3, "revision": "3f9a1c2e.17", "at": 1765900000000, "sessionsKnown": true,
    "settings": { "disconnectedAfterMs": 21600000, "stalledAfterMs": 600000 },
    "hosts": [ { "kind": "host", "id": "host:<host id>:unreachable:<ms>", "since": 0, "host": { "id": "…", "label": "Build Mac" },
      "problem": { "kind": "unreachable", "message": "The SSH connection timed out." } } ],
    "projects": [ { "project": { "id": "…", "slug": "alpha", "name": "Alpha" }, "moreQuestions": 0,
      "running": { "tasks": 2, "paused": 0, "brains": 1, "workers": 2,
        "checkpoint": { "taskId": "…", "channelId": "…", "workerName": "Forge", "objective": "…", "nextAction": "…", "savedAt": 0,
          "stale": false } },
      "jobs": [ { "id": "…", "projectId": "…", "title": "Ship the settings page", "state": "active", "createdAt": 0,
        "brain": { "id": "…", "name": "Atlas" }, "counts": { "accepted": 1, "cancelled": 0, "total": 3 }, "seq": 12,
        "seenSeq": 9, "finished": [ { "seq": 11, "outcome": "accepted" } ],
        "tasks": [ { "id": "…", "channelId": "…", "objective": "Wire the form", "worker": { "id": "…", "name": "Forge" },
          "phase": "blocked", "since": 0, "note": "Which validation library?", "seq": 12,
          "checkpoint": { "nextAction": "…", "lastStep": "…", "savedAt": 0, "worker": { "id": "…", "name": "Forge" },
            "objective": "Wire the form", "freshness": "task_changed" } } ] } ],
      "items": [
        { "kind": "blocked", "id": "blocked:<task id>:<block revision>", "since": 0, "needed": "…",
          "task": { "id": "…", "channelId": "…", "objective": "…", "revision": 5 },
          "worker": { "id": "…", "name": "Forge" }, "brain": { "id": "…", "name": "Atlas" } },
        { "kind": "question", "id": "question:<message id>", "since": 0, "message": { "…": "the set's message" } },
        { "kind": "stalled", "id": "stalled:<agent id>:<stalled since ms>", "since": 0, "agent": { "…": "…" }, "queued": 2,
          "session": { "name": "hm-alpha-atlas", "host": null, "createdAt": 0 } },
        { "kind": "disconnected", "id": "disconnected:<agent id>:<last seen ms>", "since": 0, "agent": { "…": "…" },
          "session": { "name": "hm-alpha-quill", "host": null, "createdAt": 0 } } ] } ] }
  ```

  A `stalled` item's `since` is when the server marked the agent stalled, `queued` how many messages wait for it, and
  `session` the session matched as a disconnected agent's is (below), or null when none is known.
  Each project's `jobs` are its open jobs (see [Jobs](#jobs)): `phase` is one of `launching`, `assigned`, `working`,
  `blocked`, `review` and `paused`; `since` when the task entered its state; `note` what a blocked task's worker needs or
  a reviewed task's result summary; `checkpoint` the newest one, with the worker that saved it, the objective it was
  saved for and its `freshness` (`current`, `task_changed` or `contract_changed`); `seq` the job's status seq at a
  task's last change, or the job's newest; `finished` the job's finished tasks that changed last (at most 50, newest
  first), each with its `outcome` (`accepted` or `cancelled`) and seq; `seenSeq` the job's seen marker (null when never
  shown). Jobs are not counted: they wait for nobody.
  `count` is every project's items and unlisted questions, plus the hosts. `revision` changes whenever anything the
  view shows changes (a host's message, a project's name, a session's host as much as an item that comes or goes), and
  whenever the set of open question sets changes; never with time alone. A new server starts a new series.
- More question sets of a project: `GET /api/ui/questions?project=<slug>&afterSeq=<seq of the last listed set>`.
- One brain's open jobs, for its DM: `GET /api/ui/jobs/status?brain=<agent id>` answers `{jobs}`, each as in the view
  (every brain's without `brain`).
- `POST /api/ui/jobs/seen` with `{ "jobs": [{ "id": "<job id>", "seq": 12 }] }` (1 to 200 jobs) moves each job's seen
  marker to `seq`, never back and never past the job's newest change; a job that no longer exists is skipped. A marker
  that moves is a new revision. The answer is `{ok: true}`.
- `PUT /api/ui/needs-you/settings` with `{ "disconnectedAfterMs": 43200000 }`, `{ "stalledAfterMs": 1800000 }` or both
  sets those thresholds; the other keeps its value. Only the choices above are accepted (400 otherwise, also for an
  empty body). The answer is `{settings}`, both thresholds.
- The snapshot (`GET /api/ui/snapshot`) carries `needsYou: {count, revision}`, and the stream sends a `needs-you` event
  with the same shape whenever it changes. The view reloads on a revision it has not shown. An event that arrives while
  a snapshot is being fetched is kept over that snapshot's older count.

Launcher channel (Hivemind Server.app only, signed):

- `GET /api/launcher/needs-you?after=<revision>&timeoutMs=25000` answers `{revision, notices: [{id, title, body}],
  active, truncated, sessionsKnown, hostsKnown}`: `notices` are the newest 100 items with their text, oldest first;
  `active` every item that waits, by id (the newest 4096; `truncated` when some were cut, and then Server.app withdraws
  nothing); `sessionsKnown` and `hostsKnown` whether the server holds Server.app's session list and host catalog yet.
  With `after` the revision the caller holds, the answer waits (up to `timeoutMs`, at most 30 000) until the view
  changes; with any other revision, or none, it is answered at once.
- `PUT /api/launcher/sessions`: see above.

The server recomputes the view (coalesced) after task, job, question, agent, channel and project events (an agent's activity
changing is an agent event: a `wait` that starts or ends, mail that queues or drains), on every report from Server.app,
and on its 15-second sweep, which first sweeps the agents' activity and catches thresholds that pass with time alone.

## Storage

The thresholds are the one row of `needs_you_policy` (migration 55; `stalled_after_ms` from migration 57, null until
set); without a row, or with a null, the default applies. Each job's seen marker is its row of `job_seen` (migration
58), deleted with the job; a job without one was never shown. Each task of a job has its row of `job_task_status`
(migration 58: what its status shows, its state and since when, and the job's status seq at its last change), deleted
with the task or the job. Everything else is computed: items are not stored, the
sessions and host problems Server.app reports live in the server's memory, and so does each agent's activity.
See [Storage, backup and restore](storage-and-backup.md).

## Verification

- `src/server/needs-you.test.ts`: blocked tasks with their reason and a stable id per block, question sets and their
  count beyond the inline limit, agents not listening (the threshold and its settings, the queued count and the
  revision it moves, the session and a replacement made under its name, a host's clock, the notice, a new item per
  stall, mail behind a full window of chatter through an hour of heartbeats and a snapshot, and leaving when listening
  again, read, offline, archived or removed; never Human, a reserved worker or an agent with no mail), running work and the newest checkpoint (its own worker, stale after a
  reassignment),
  disconnected sessions (threshold, reported list, host labels, the fallback match, removed agents, contradicted and
  ambiguous labels, a name on two hosts, a row left online by a server that slept, the presence sweep), host problems
  and their grace period, notices (every open set, the active ids, the known catalogs) and their order and bound, the
  revision and its events (also on a change of what is shown alone), the HTTP routes, the launcher endpoints and their
  long poll, and the running server's recomputation.
- `src/server/job-status.test.ts`: each open job and its open tasks (the phases and since when, a checkpoint or another
  block that does not reset it, what a blocked worker needs, a result in review, the next action and last step), the
  jobs listed (before the first task; not once finished; a removed brain's label), the seen marker (never shown, what
  changed since, a view's baseline, never back or past the newest change, a job gone, Human only), changes without a
  task event (a reserved worker joining, from its join; a removed worker's task cancelled), the time in a state (a
  retried stop, a failed resume, a task read from its history, a pause migrated from a room), tasks finished since
  counted task by task (one reopened, another cancelled), a checkpoint's worker, objective and freshness after a
  reassignment, the HTTP routes, and a large hive with a long open job where every read of jobs, tasks, events and
  status rows uses an index and no finished task is read row by row.
- `src/server/services/agent-activity.test.ts`: the stall Needs you reads, and since when the agent was quiet, without
  moving the projection.
- `web/terminal.unit.test.tsx`: a wake's token and time per request, its outcome, and no answer in time.
- `src/server/migrations/runner.test.ts`: migration 57 keeps a saved disconnected threshold and leaves the stalled one
  unset; migration 58 follows each job's finished tasks, adds the seen markers, unset, and the indexes the status reads.
- `web/job-status.test.tsx`: the one-line summary, the time in a state, what changed from a view's baseline, a
  checkpoint's note, and a stream kept at its newest message; the mounted app on a real hive: a job in Needs you with
  its tasks, what changed marked and kept marked through a live change, the job marked seen, nothing seen while the page
  is hidden, a task's thread opened; a new job new for the whole visit, with its first task and its completion marked;
  a brain's DM with its line, opened to the summary (marking the jobs seen), nothing seen behind another tab, and marked
  again by a change; a summary that fails to load with Retry, a reconnect that reloads it, and a failed marker sent
  again after the next load.
- `web/needs-you.test.tsx`: the mounted app on a real hive in Hivemind.app: the sidebar count, every card and its action
  (Retry of one host, Show Hosts Log, an inline answer, Open thread, Stop and Resume of the exact session through the
  broker, a confirmation that goes stale, the broker's refusal, a session launched as a new agent, Resume on the
  session's host; a stalled agent's one-click Wake up with its line, token and time, a prompt's refusal, the broker's
  refusal, sent and typed-but-not-sent, the pause, a replaced or ambiguous session, its Resume with the conversation
  looked up in Launch agent, Open terminal, and why each is off without a session), both thresholds, an empty hive with a host problem, an event during
  a snapshot fetch, and live updates.
- `tests/browser/needs-you.spec.ts`: the view in a browser (a stalled agent's actions off there), its live count, both
  thresholds, a hive with no project, an open job and a brain's DM summary, a long DM kept at its newest message while
  the summary opens and a message arrives live, and accessibility checks.
- `macos/Tests/HivemindKitTests/NeedsYouTests.swift`: the session report, the notices (the first answer only learns
  what waits, each new item once, what waited before the sessions and hosts were known, resolved ones withdrawn, a cut
  list, a restarted server), the notification poster (a withdrawal during the permission prompt or while adding),
  malformed notices, the URLs, the host problems' fixed words, a stall notified once per stall and withdrawn;
  `NeedsYouBrokerTests.swift`: the exact kill, the host retry and Wake up on the wire, through the bridge (its trust
  gate and throttle) and in the broker (only the exact, running session of that agent and project, then only its
  pane; a prompt, a turn, a shell left behind, copy mode and an unknown screen refused; Return only when the composer
  holds exactly the line; a pane switch or a session made again between steps; a repeated or late request; the log
  without the line), and `WakeScreenTests` (Codex's and Claude Code's composers, prompts, menus and turns as they draw
  them, and the composer's text); `TmuxTests.swift`: Wake up's tmux arguments; `HostsServiceTests.swift`: host problems
  and a host's retry; `RemoteHostLaunchTests.swift`: the broker's list reports, Wake up of a host's session there, and
  a host that cannot be listed now refusing a wake and an exact stop.
