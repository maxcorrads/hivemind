# Needs you

**Needs you** is one view of what waits for Human, in every project, next to what is running there. It replaces asking
agents for status: blocked tasks, questions, agents that stopped listening, sessions left behind and remote hosts with a
problem come to you, in the app and as macOS notifications. So do jobs that finished, until you have seen them.

The server computes it from task, agent and message state, and from what Hivemind Server.app reports about its hosts
and the terminal broker's sessions. No model is called and no token is spent.

## The view

**Needs you** is at the top of the sidebar, with a count of everything that waits. It is the same in every project's
sidebar, and there before the first project too: the view spans all projects (`#/needs-you`), and a host problem can
need you in a hive with no project yet. The count updates live.

The view has a group per project, the project in the sidebar first, then the others that have something to show.
Projects with nothing running and nothing waiting are only named at the end.

Each group starts with **what is running**: the active tasks (paused ones are counted apart), the brains and workers
online, and the newest checkpoint saved by a worker of an open task, with its next action. The checkpoint names the
worker that saved it and the objective it was saved for (hover the next action); one saved before the task was
revised or reassigned says so, since its next action may no longer hold. Click the next action to open that task's
thread. An agent still marked online but silent for longer than the threshold (a server that slept or restarted) is
not counted: it is listed as disconnected.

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

Jobs that finished have a group of their own, **Finished**, after the projects: see [Finished jobs](#finished-jobs).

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
offline, is archived or removed, a disconnected agent reconnects or its session ends, the host is fine again, a finished
job is closed or its thread opened.

### Finished jobs

A [job](task-orchestration.md) groups the tasks of one Human request. Once every task of it is finished, the job is
**done** (at least one task was accepted) or **cancelled** (none was), and Needs you tells you so instead of you having
to ask: the job is listed under **Finished** until you close it or open its thread.

| Item | When it is listed | Actions |
| --- | --- | --- |
| **Done** or **Cancelled** | A job became done or cancelled, Human has not closed it, and has not opened its thread since. The card says "Job Release 2.0 finished · Alpha", the brain that opened it, and the outcome in one line: how many of its tasks were accepted, each one a link to its task's thread (where its result is; hover for the result's summary), and how many were cancelled. | **Close job** closes it (the brain can add no task to a closed job). **Open thread** opens the thread of the Human request the job was opened for, or, for a job opened without one, the thread of its task updated last. |

- **Not counted.** A finished job waits for nothing: the sidebar's count and the view's total leave it out. It still
  gets its macOS [notification](#notifications), once.
- **Seen.** Opening the job's thread marks the finish seen (`POST /api/ui/jobs/:id/seen`), and the item leaves,
  however you open it: Open thread on the card, a link in the outcome line that goes to that same thread, Tasks, a
  link or the address. The app marks it once the thread is shown, never on the way: a thread that fails to load, or a
  channel that is not there, marks nothing. Only a finish already listed when you opened the thread is marked; one that
  comes while the thread stays open is marked the next time you open it (the app may sit on a thread nobody is reading).
  A mark that fails is reported in the app and tried again on the thread's next update. A task's thread that is not
  the job's thread (another task of a job opened for a Human request) does not mark it.
- **Once per finish.** The item's id names the job's revision when it finished (`done:<job id>:<revision>`). A later
  write that leaves the job finished (a launch outcome reported late on one of its tasks) keeps the same item. A job
  that runs again (a brain revises one of its tasks) leaves the view; when it finishes again, that is a new item, listed
  and notified even if you saw the first one.
- **Close job** is fenced by the job's current revision: a job that changed since the view loaded is refused, and the
  card says so; the view reloads with the change.
- **After the upgrade** (migration 58), a job that had finished before it and is not closed is listed like any other:
  nothing says you saw it. Hivemind Server learns what is listed when it starts, so none of them is notified.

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

## Notifications

Hivemind Server.app posts a macOS notification when a new item needs you: one per item, never again for the same item.
It runs as long as the server does, with or without a Hivemind.app window, so nothing is missed while the app is
closed. These are the only notifications Needs you sends; there are no other channels.

- **What it says.** "Forge is blocked · Alpha" with what Forge needs; "Atlas asks · Beta" with the first question;
  "Forge asks for authorization · Alpha" with the action and the request; "Atlas is not listening · Alpha" with how
  many messages wait for it; "Quill is disconnected · Alpha" with its session; "Build Mac is unreachable" with what
  went wrong, in fixed words; "Job Release 2.0 finished · Alpha" with its outcome ("1 of 2 tasks accepted: Write the
  changelog. 1 cancelled.", or "Cancelled: none of its 2 tasks was accepted.").
- **Once per item.** Each item has an id that changes only when the item happens again: a task blocked a second time,
  an agent that listened again and stopped again, an agent that reconnected and left again, a host that failed again,
  a job that ran again and finished again.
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
- **While Hivemind.app is in front**, a new item is not notified: the sidebar's count says it. A finished job is
  notified then too, since that count leaves it out.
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
      "items": [
        { "kind": "blocked", "id": "blocked:<task id>:<block revision>", "since": 0, "needed": "…",
          "task": { "id": "…", "channelId": "…", "objective": "…", "revision": 5 },
          "worker": { "id": "…", "name": "Forge" }, "brain": { "id": "…", "name": "Atlas" } },
        { "kind": "question", "id": "question:<message id>", "since": 0, "message": { "…": "the set's message" } },
        { "kind": "stalled", "id": "stalled:<agent id>:<stalled since ms>", "since": 0, "agent": { "…": "…" }, "queued": 2,
          "session": { "name": "hm-alpha-atlas", "host": null, "createdAt": 0 } },
        { "kind": "disconnected", "id": "disconnected:<agent id>:<last seen ms>", "since": 0, "agent": { "…": "…" },
          "session": { "name": "hm-alpha-quill", "host": null, "createdAt": 0 } } ] } ],
    "finished": [ { "kind": "done", "id": "done:<job id>:<finished revision>", "since": 0,
      "project": { "id": "…", "slug": "alpha", "name": "Alpha" },
      "job": { "id": "…", "title": "Release 2.0", "state": "done", "revision": 8, "finishedRevision": 7 },
      "brain": { "id": "…", "name": "Atlas" },
      "accepted": [ { "id": "<task id>", "channelId": "…", "objective": "Write the changelog", "summary": "…" } ],
      "cancelled": 1, "total": 2, "thread": { "channelId": "…", "threadId": "…" } } ] }
  ```

  A `stalled` item's `since` is when the server marked the agent stalled, `queued` how many messages wait for it, and
  `session` the session matched as a disconnected agent's is (below), or null when none is known.
  A `done` item's `since` is when the job finished, `job.revision` its current revision (Close job sends it) and
  `job.finishedRevision` the revision it finished at (the one in its id, which opening its thread marks seen);
  `accepted` lists its accepted tasks, oldest assigned first, with their result's summary; `cancelled` counts its
  cancelled and rejected tasks; `thread` is the job's thread, where Open thread goes, null when neither the request
  nor a task is left. `finished` is oldest first, every project's.
  `count` is every project's items and unlisted questions, plus the hosts; never the finished jobs. `revision` changes whenever anything the
  view shows changes (a host's message, a project's name, a session's host as much as an item that comes or goes), and
  whenever the set of open question sets changes; never with time alone. A new server starts a new series.
- More question sets of a project: `GET /api/ui/questions?project=<slug>&afterSeq=<seq of the last listed set>`.
- `POST /api/ui/jobs/:id/seen` with `{ "finishedRevision": 7 }` marks that finish of the job seen: it leaves Needs you.
  The app sends it once it shows the job's thread (see [Finished jobs](#finished-jobs)). The job itself does not
  change (its revision stays). 409 when the job has not finished at that revision (it runs again, or finished again
  since); seeing it twice changes nothing. **Close job** is the existing
  `POST /api/ui/jobs/:id/close` with `{ "expectedRevision": 8 }` ([Jobs](task-orchestration.md)).
- `PUT /api/ui/needs-you/settings` with `{ "disconnectedAfterMs": 43200000 }`, `{ "stalledAfterMs": 1800000 }` or both
  sets those thresholds; the other keeps its value. Only the choices above are accepted (400 otherwise, also for an
  empty body). The answer is `{settings}`, both thresholds.
- The snapshot (`GET /api/ui/snapshot`) carries `needsYou: {count, revision, finishedThreads}`, and the stream sends a
  `needs-you` event with the same shape whenever it changes. The view reloads on a revision it has not shown. An event
  that arrives while a snapshot is being fetched is kept over that snapshot's older count. `finishedThreads` names the
  thread of every finished job listed that has one, `[{jobId, finishedRevision, channelId, threadId}]`: when the app
  shows one of those threads, it marks that finish seen.

Launcher channel (Hivemind Server.app only, signed):

- `GET /api/launcher/needs-you?after=<revision>&timeoutMs=25000` answers `{revision, notices: [{id, title, body}],
  active, truncated, sessionsKnown, hostsKnown}`: `notices` are the newest 100 items that wait and, apart, the newest
  100 finished jobs, with their text, oldest first (finished jobs stay listed until seen and can pile up: their own
  bound keeps them from pushing out an item that waits, whose `since` can be older, as a disconnected agent's is);
  `active` every item, by id (the newest 4096; `truncated` when some were cut, and then Server.app withdraws
  nothing); `sessionsKnown` and `hostsKnown` whether the server holds Server.app's session list and host catalog yet.
  With `after` the revision the caller holds, the answer waits (up to `timeoutMs`, at most 30 000) until the view
  changes; with any other revision, or none, it is answered at once.
- `PUT /api/launcher/sessions`: see above.

The server recomputes the view (coalesced) after task, job, question, agent, channel and project events (an agent's activity
changing is an agent event: a `wait` that starts or ends, mail that queues or drains), on every report from Server.app,
and on its 15-second sweep, which first sweeps the agents' activity and catches thresholds that pass with time alone.

## Storage

The thresholds are the one row of `needs_you_policy` (migration 55; `stalled_after_ms` from migration 57, null until
set); without a row, or with a null, the default applies. A job's finish is three columns of `jobs` (migration 58):
`finished_revision` and `finished_at`, the revision and time at which it last became done or cancelled (null while it
runs), and `seen_revision`, the finish Human saw; the partial index `idx_jobs_finished` holds the jobs listed. Everything
else is computed: items are not stored, the sessions and host problems Server.app reports live in the server's memory,
and so does each agent's activity.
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
- `src/server/needs-you.test.ts` also covers finished jobs: listed apart and not counted, the outcome and its notice,
  the thread of the Human request or of the last task, a late write that keeps the finish, seen (and refused for another
  finish), a job that runs and finishes again as a new item, closed, the partial index, the HTTP route, the summary's
  finished threads, the notices' own bound for finished jobs (a backlog of them leaves a newly listed disconnected
  agent its notice), and the running server's recomputation after a job event alone.
- `src/server/services/agent-activity.test.ts`: the stall Needs you reads, and since when the agent was quiet, without
  moving the projection.
- `web/terminal.unit.test.tsx`: a wake's token and time per request, its outcome, and no answer in time.
- `src/server/migrations/runner.test.ts`: migration 57 keeps a saved disconnected threshold and leaves the stalled one
  unset; migration 58 records when settled jobs finished, and lists those not closed.
- `web/needs-you.test.tsx`: the mounted app on a real hive in Hivemind.app: the sidebar count, every card and its action
  (Retry of one host, Show Hosts Log, an inline answer, Open thread, Stop and Resume of the exact session through the
  broker, a confirmation that goes stale, the broker's refusal, a session launched as a new agent, Resume on the
  session's host; a stalled agent's one-click Wake up with its line, token and time, a prompt's refusal, the broker's
  refusal, sent and typed-but-not-sent, the pause, a replaced or ambiguous session, its Resume with the conversation
  looked up in Launch agent, Open terminal, and why each is off without a session), both thresholds, an empty hive with a host problem, an event during
  a snapshot fetch, and live updates; the Finished group (not counted, the outcome and its links, Close job, a finish
  marked seen only once its thread is shown, whether opened by Open thread, its address or a result link, a lost answer
  reported and marked again, a finish that came while its thread was open left for the next opening).
- `tests/browser/needs-you.spec.ts`: the view in a browser (a stalled agent's actions off there), its live count, both
  thresholds, a hive with no project, a finished job (Close job, Open thread and the mark once the thread is shown), and
  accessibility checks.
- `macos/Tests/HivemindKitTests/NeedsYouTests.swift`: the session report, the notices (the first answer only learns
  what waits, each new item once, what waited before the sessions and hosts were known, resolved ones withdrawn, a cut
  list, a restarted server), the notification poster (a withdrawal during the permission prompt or while adding, a
  finished job posted while Hivemind.app is in front and nothing else),
  malformed notices, the URLs, the host problems' fixed words, a stall notified once per stall and withdrawn, a finished
  job notified once per finish and withdrawn;
  `NeedsYouBrokerTests.swift`: the exact kill, the host retry and Wake up on the wire, through the bridge (its trust
  gate and throttle) and in the broker (only the exact, running session of that agent and project, then only its
  pane; a prompt, a turn, a shell left behind, copy mode and an unknown screen refused; Return only when the composer
  holds exactly the line; a pane switch or a session made again between steps; a repeated or late request; the log
  without the line), and `WakeScreenTests` (Codex's and Claude Code's composers, prompts, menus and turns as they draw
  them, and the composer's text); `TmuxTests.swift`: Wake up's tmux arguments; `HostsServiceTests.swift`: host problems
  and a host's retry; `RemoteHostLaunchTests.swift`: the broker's list reports, Wake up of a host's session there, and
  a host that cannot be listed now refusing a wake and an exact stop.
