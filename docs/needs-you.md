# Needs you

**Needs you** is one view of what waits for Human, in every project, next to what is running there. It replaces asking
agents for status: blocked tasks, questions, sessions left behind and remote hosts with a problem come to you, in the
app and as macOS notifications.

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
| **Disconnected** | The terminal broker lists a session whose agent has not been seen by Hivemind for longer than the threshold (6 hours unless you choose another). The CLI may have exited and left its shell, or hung. | **Resume…** stops the stale session, then opens Launch agent to resume the same agent on the host the session ran on. **Stop…** only ends the session. **Open agent** opens the agent panel. |

Hosts have a group of their own, since they belong to no project:

| Item | When it is listed | Actions |
| --- | --- | --- |
| **Host** | A [remote host](remote-hosts.md) cannot be reached, its Hivemind runtime failed to install, or the broker cannot list its sessions, for at least 2 minutes (a short drop raises nothing). The card says what went wrong in fixed words (the connection timed out, the login was refused, the sessions could not be listed…); ssh's and tmux's own lines, which can name the host's address, a user or a path, stay in Hivemind Server's Hosts log. | **Retry** retries this host only: a failed list is asked again over the connection the host has, a host that cannot be reached or whose runtime failed reconnects (as its **Reconnect** in the Hivemind Server menu does). **Show Hosts Log** opens the details. Hosts are set up in the Hivemind Server menu, under **Hosts**. |

Resume, Stop and Retry need Hivemind.app; in a browser the view shows the same items, with Stop disabled and no Retry.

- **Stop and Resume** go through the terminal broker, and only for the exact session the card names: its host, name
  and the time tmux created it. The broker must list that session as the agent's, as the agent panel's **Stop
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

An item leaves the view as soon as it is resolved: the task is accepted again or revised, the set is answered or
closed, the agent reconnects or its session ends, the host is fine again.

### The threshold

At the end of the view, **List an open session once its agent has been disconnected for** sets the threshold: 1, 2, 3,
6 (the default), 12, 24 or 48 hours. It is stored in the hive and applies at once.

## Notifications

Hivemind Server.app posts a macOS notification when a new item needs you: one per item, never again for the same item.
It runs as long as the server does, with or without a Hivemind.app window, so nothing is missed while the app is
closed. These are the only notifications Needs you sends; there are no other channels.

- **What it says.** "Forge is blocked · Alpha" with what Forge needs; "Atlas asks · Beta" with the first question;
  "Forge asks for authorization · Alpha" with the action and the request;
  "Quill is disconnected · Alpha" with its session; "Build Mac is unreachable" with what went wrong, in fixed words.
- **Once per item.** Each item has an id that changes only when the item happens again: a task blocked a second time,
  an agent that reconnected and left again, a host that failed again. The items that already waited when Hivemind
  Server started are not notified: you see them in the view. That holds for disconnected sessions and host problems
  too, which the server only learns once Hivemind Server has reported its sessions and hosts: until then their absence
  is not taken for a resolution, and once they are known, those already there are not new.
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
    "settings": { "disconnectedAfterMs": 21600000 },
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
        { "kind": "disconnected", "id": "disconnected:<agent id>:<last seen ms>", "since": 0, "agent": { "…": "…" },
          "session": { "name": "hm-alpha-quill", "host": null, "createdAt": 0 } } ] } ] }
  ```

  `count` is every project's items and unlisted questions, plus the hosts. `revision` changes whenever anything the
  view shows changes (a host's message, a project's name, a session's host as much as an item that comes or goes), and
  whenever the set of open question sets changes; never with time alone. A new server starts a new series.
- More question sets of a project: `GET /api/ui/questions?project=<slug>&afterSeq=<seq of the last listed set>`.
- `PUT /api/ui/needs-you/settings` with `{ "disconnectedAfterMs": 43200000 }` sets the threshold; only the whole hours
  above are accepted (400 otherwise).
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

The server recomputes the view (coalesced) after task, question, agent, channel and project events, on every report
from Server.app, and on its 15-second sweep, which catches thresholds that pass with time alone.

## Storage

The threshold is the one row of `needs_you_policy` (migration 55); without a row the default applies. Everything else
is computed: items are not stored, and the sessions and host problems Server.app reports live in the server's memory.
See [Storage, backup and restore](storage-and-backup.md).

## Verification

- `src/server/needs-you.test.ts`: blocked tasks with their reason and a stable id per block, question sets and their
  count beyond the inline limit, running work and the newest checkpoint (its own worker, stale after a reassignment),
  disconnected sessions (threshold, reported list, host labels, the fallback match, removed agents, contradicted and
  ambiguous labels, a name on two hosts, a row left online by a server that slept, the presence sweep), host problems
  and their grace period, notices (every open set, the active ids, the known catalogs) and their order and bound, the
  revision and its events (also on a change of what is shown alone), the HTTP routes, the launcher endpoints and their
  long poll, and the running server's recomputation.
- `web/needs-you.test.tsx`: the mounted app on a real hive in Hivemind.app: the sidebar count, every card and its action
  (Retry of one host, Show Hosts Log, an inline answer, Open thread, Stop and Resume of the exact session through the
  broker, a confirmation that goes stale, the broker's refusal, a session launched as a new agent, Resume on the
  session's host), an empty hive with a host problem, an event during a snapshot fetch, and live updates.
- `tests/browser/needs-you.spec.ts`: the view in a browser, its live count, a hive with no project, and accessibility
  checks.
- `macos/Tests/HivemindKitTests/NeedsYouTests.swift`: the session report, the notices (the first answer only learns
  what waits, each new item once, what waited before the sessions and hosts were known, resolved ones withdrawn, a cut
  list, a restarted server), the notification poster (a withdrawal during the permission prompt or while adding),
  malformed notices, the URLs, the host problems' fixed words; `NeedsYouBrokerTests.swift`: the exact kill and the
  host retry on the wire, through the bridge and in the broker; `HostsServiceTests.swift`: host problems and a
  host's retry; `RemoteHostLaunchTests.swift`: the broker's list reports.
