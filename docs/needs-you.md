# Needs you

**Needs you** is one view of what waits for Human, in every project, next to what is running there. It replaces asking
agents for status: blocked tasks, questions, agents that stopped listening, agents waiting at a prompt in their terminal,
launches no agent joined from, sessions left behind, remote hosts with a problem and daily backups that fail come to you, in the app and as macOS
notifications. So do jobs that finished, until you have seen them.

The server computes it from task, agent and message state, and from what Hivemind Server.app reports about its hosts,
the terminal broker's sessions and its daily backups. No model is called and no token is spent.

## The view

**Needs you** is at the top of the sidebar, with a count of everything that waits. It is the same in every project's
sidebar, and there before the first project too: the view spans all projects (`#/needs-you`), and a host problem or a
failing backup can need you in a hive with no project yet. The count updates live, and so does the view: it has no Refresh. When nothing
waits, the header says so once: *Nothing needs you.*

**Statistics**, at the top, opens the [supervision statistics](supervision.md): how long these items took to be resolved
over the last 7, 30 and 90 days.

The count is where you already look, too:

- **The window title and the Dock badge.** The page title (Hivemind.app's window title) counts everything that asks
  for you, the unread For you messages ([badges](unread-navigation.md#badges)) and what waits here, and names this
  part: `(5) hivemind · 3 need you`. The Dock badge shows the same total, or a dot when it is zero and other messages
  are unread. On a phone, the Activity tab's badge adds it to the project's mentions, since Needs you sits there.
  An unread question set that waits here is one thing asking for you, not two: the unread alerts leave it to this
  count (the read state carries how many unread For you messages are open question sets, `questionUnread`), and a
  DM's unread messages count once, as For you counts them.
- **Where you land.** Hivemind.app opens on Needs you when it starts while something waits, whatever window it
  restored (the app says so with the `start` command). A route the window was asked to open (a notification's
  channel or thread) wins over it, whether it came before the page was ready or after; a server still starting (the
  connect screen) does not lose it, and the first page that is ready gets it. A browser does the same when it opens
  with no route. Nothing is marked read before the start has settled where it lands: a conversation restored at
  start loads while the hive opens, and is acknowledged only once it is the view the start settled on. Picking a project in the rail or the project picker opens Needs you while
  something of that project waits there, with that project in the sidebar and its group first; otherwise the
  project's last view, as before. The snapshot and each `needs-you` event carry each project's share of the count
  (`projects`, by project id) for this.

The header says how many things wait and how long the oldest has: **3 things need you · oldest 52 min**. Under it, as
in For you, **By project** or **All, oldest first** (remembered in this browser), and a chip per kind that waits now:
Authorizations, Questions, Blocked, Not listening, At a prompt, Not joined, Disconnected, Hosts and Backup. The server counts the question sets beyond
those listed inline by kind (`moreAuthorizations`), so a project's only authorization request has its chip before it
is loaded. Picking a project shows everything again, and a kind that leaves the view takes its chip with it for good.
Changing the order or a filter loses nothing a card holds: a draft answer, a request on its way, a confirmation and
the pause after Wake up or Retry are kept by the item (its question set, its session, its host).

**By project** has a group per project with something waiting, the project in the sidebar first. **All, oldest first**
lists every item of every project in one list, each card naming its project, and then what runs in each project.
Hosts come after what waits in the projects, in one card, and a failing backup after them. Projects where work runs and nothing waits are named in one
line (**Running, nothing waits: Beta (1 active task, 2 agents online)**), each a link to its Tasks view; a project with
neither is left out.

Each project's header is **one line**: what runs there (the active tasks and the brains
and workers online), a link to the project's Tasks view; then the newest checkpoint saved by a worker of an open task:
when, by whom, the task it belongs to (a link to its thread) and its next action. A checkpoint saved before its task
was revised or reassigned says so, since its next action may no longer hold; the task is named as it is now, and its
link's tooltip gives the objective the checkpoint was saved for. An agent still marked online but silent for longer
than the threshold (a server that slept or restarted) is not counted: it is listed as disconnected.

Under it come the project's open [jobs](#jobs), each with the status of its open tasks, while no filter chip narrows
the view. A project where only work runs, and that has open jobs, gets a section of its own for them; the others are
named in the one line. The header's checkpoint is left out when its task belongs to a listed job, which shows the
task's next action itself.

Then **what waits for you**, oldest first. Each card has a thin stripe in its kind's colour (the colour of its label)
and its time right after the label: *Blocked for 52m*, *Not listening for 12m*, *Not joined started 7m ago*, *Host 25m
ago*, *Atlas asked 14m ago*. Each has one primary action (**Open thread** for a blocked task, **Approve** or **Submit** for
a question, **Wake up**, **Open terminal** for a prompt or a launch that has not joined, **Resume…**, **Retry**), drawn as
such among the others.

| Item | When it is listed | Actions |
| --- | --- | --- |
| **Blocked** | A worker blocked its task (`task_event` with `block`). The card says what the worker needs, in its words, and why when the worker named a reason, as a chip (*Blocked · Permissions*). A worker that gave no words reads "*Forge blocked without saying why. Open the thread to see what it was doing.*" | **Reply to <worker>…** posts one line in the task thread, addressed to the worker (it wakes it; the brain reads it in the same thread); sending the same words again after a failure posts them once. **Open thread**, **Ask <brain>** (opens the brain's DM with a link to the task in the draft; nothing is sent). A permission block shows the project's **permission maximum** with **Change…** (Project settings); an authorization block shows the project's **authorization rules** with a link to them. |
| **Question** | An agent asked a [question set](questions.md) that is still open. An [authorization request](authorization-rules.md) is labelled **Authorization**, and reads as the action, small, over the agent's request. A request the rules leave to a brain (the one that assigned the task, or for a brain's own request another brain of the project) is listed only once it escalates to you: that brain did not answer within 10 minutes, is offline or can no longer read the request ([Brain approves](authorization-rules.md#brain-approves)); its notification starts with why. A set asked in a task thread names the task (its objective opens the thread) and the brain it is from: *Task Ship the importer · task from Atlas*. | Answer it on the card, or **Open thread**. The set sits flat in the card, at its full width, with no frame or state label of its own. An authorization request takes one click (see [Deciding authorization requests](#deciding-authorization-requests)). Each project lists its oldest 20 sets inline; **Show more** loads the next ones, answerable the same way, each in its place by age (in its project, and in the one list). Under a chip, the line says how many of that kind are left to load. A new revision loads them again; if that fails, the line says so and offers to load them again from the inline ones. For you lists an open set in one line (**Forge asks for authorization · Answer in Needs you**; a request still with its brain, **Waiting for Atlas · Open thread**, as it is not here yet); its full card is here and in its thread. For you's badge counts an unread open set once, with Needs you, only when Needs you holds it. |
| **Not listening** | A brain or worker is online, mail waits for it, and it has no `wait` in flight: its activity is *stalled* (the roster shows it too), for longer than the threshold (10 minutes unless you choose another). Hivemind marks an agent stalled once its mail has waited 5 minutes with no `wait` and no other request from it; when its CLI reported that its turn ended (Codex after each turn, Claude Code when its Stop hook let the turn end), a minute after that turn or the mail, or when the broker read its CLI waiting at its composer twice, a minute apart or more and the second a minute after the mail (a turn its CLI did not report, such as a Codex turn that ended in an error), at that second read; and the card is listed at once ([Keeping agents listening](agent-connection.md#keeping-agents-listening)). Its `wait` may have been interrupted (a CLI's MCP host that restarted), or its CLI may sit at a prompt. It still looks online, since its MCP process keeps sending heartbeats, but nobody reads its mail. The card says how many messages wait, since when, and its session. | **Wake up** types one line into the agent's own session, then Return, asking it to call `wait`: only while its CLI waits at its prompt, with nothing on screen asking a question. **Open terminal** shows the session, to see what the agent is doing first. **Resume…** stops that session, then opens Launch agent on its host, which looks up the agent's last conversation and the account that holds it. **Open agent** opens the agent panel. **Stop session…** only ends the session. |
| **Waiting at its terminal** | An agent's CLI shows a prompt that nobody answers: a permission or approval prompt, a trust or update question, a menu. A Claude Code session reports its permission prompts at once; for every CLI, the broker reads the screen of an agent that looks busy but has done nothing Hivemind saw for 3 minutes. Listed at once, with no threshold. The card shows the prompt's words, as plain text, where they come from, since when, and the mail queued meanwhile; once the broker read the prompt on screen, such an agent is not listed as not listening too. See [Waiting at its terminal](#waiting-at-its-terminal). | **Open terminal** shows the session, to answer the prompt there: the card's primary action. **Resume…** stops that session, then opens Launch agent on its host, as a stalled agent's does; right before the stop (Resume or **Stop session…**), the server must still list this very wait on this very session. **Open agent** opens the agent panel. Nothing is ever typed into a prompt from Needs you. |
| **Not joined** | The terminal broker lists a session launched for a project (its launch's project label) that no agent has joined from, 5 minutes after tmux created it: its CLI stopped before it called `join` (not logged in, a prompt, an exit), so its agent was never online and nothing else lists it. The launch was for a reserved worker (a brain's request, a template), for an agent resumed, or for a new agent. The card names the agent (or *A new agent*), the exact session and when it started, and why when the broker read it on its screen: a login problem with the CLI's words, a prompt with its words, or a CLI that exited and left its shell. See [Not joined](#not-joined). | **Open terminal** shows that exact session, to see why and fix it there (or end it from the Terminals sheet's row menu): the card's primary action. **Open agent** opens the agent the launch was for, when it had one. Nothing is typed from here. |
| **Disconnected** | The terminal broker lists a session whose agent has not been seen by Hivemind for longer than the threshold (6 hours unless you choose another). The CLI may have exited and left its shell, or hung. The card says what the agent leaves behind: its open tasks (up to three by name, each a link to its thread, the rest counted), for a brain those it delegated and whose results it reviews too (**delegated · waiting for its review**), and the mail queued for it: exactly, or **at least** so many when the inbox could not count it all, and never "no mail" when it could not count any. | **Open terminal** shows the session. **Resume…** stops the stale session, then opens Launch agent to resume the same agent on the host the session ran on. **Open agent** opens the agent panel. **Stop session…** only ends the session. |

Hosts belong to no project. Every host with a problem is in one card, after what waits in the projects, each with its
own **Retry**; where hosts are set up, and **Show host log**, are said once:

| Item | When it is listed | Actions |
| --- | --- | --- |
| **Host** | A [remote host](remote-hosts.md) cannot be reached, its Hivemind runtime failed to install, or the broker cannot list its sessions, for at least 2 minutes (a short drop raises nothing). The card says what went wrong in fixed words (the connection timed out, the login was refused, the sessions could not be listed…); ssh's and tmux's own lines, which can name the host's address, a user or a path, stay in Hivemind Server's Hosts log. | **Retry** retries this host only: a failed list is asked again over the connection the host has, a host that cannot be reached or whose runtime failed reconnects (as its **Reconnect** in the Hivemind Server menu does). **Show host log** opens the details. Hosts are set up in the Hivemind Server menu, under **Hosts**. |

A failing daily backup has a card of its own after the hosts: see [Backup](#backup).

Jobs that finished have a group of their own, **Finished**, after the projects (while no filter chip narrows the view):
see [Finished jobs](#finished-jobs).

Resume, Stop session, Wake up, Open terminal and Retry need Hivemind.app; in a browser the view shows the same items,
with Stop session, Wake up, Open terminal and Resume disabled, each saying why, and no Retry, Show host log or Show
backups folder.

### Backup

Hivemind Server.app [backs up](storage-and-backup.md#automatic-backups) the data folder once a day. When that fails, a
**Backup** card comes after the hosts, belonging to no project either:

| Item | When it is listed | Actions |
| --- | --- | --- |
| **Backup** | Hivemind Server reports that its daily backups fail, from the first failed run (a failed run is tried again only an hour later, and a backups folder in use fails every run until you act). It stays one item while the backups keep failing, whatever the reason of each run, and leaves once a backup succeeds; backups that fail again later are a new item. The card says what went wrong, the command's own reason (a folder in use is said in fixed words), what to do, how long the backups have failed and when the last backup was made, or that none was. | Nothing is fixed from the card: you fix the folder, then choose **Try Backup Again** in the Hivemind Server menu, which runs a backup at once. **Show backups folder** (Hivemind.app only) opens it in Finder, as the menu's **Show Backups in Finder** does; no URL runs a backup. |

What to do depends on why:

- **The backups folder holds other files** (`folder-in-use`): Hivemind keeps its backups only in a folder of its own,
  new, empty, or one it marked as its backups folder, and never writes into a folder of other files. The card reads
  *No backup: ~/.hivemind-backups holds other files* and asks you to empty that folder (move its files elsewhere),
  then to choose **Try Backup Again**. This is what happens on the first run when the default folder,
  `<data folder>-backups`, was already in use: the first backup runs 2 minutes after the server is ready, and its
  refusal is listed and notified at once.
- **The backups folder cannot be one** (`folder`): a symbolic link, a file, or another user's folder. The card gives the
  reason and asks you to replace it with an empty folder of your own, or to remove it so that Hivemind creates it.
- **Any other failure** (`failed`): the command's own error, such as a full disk. Hivemind Server tries again an hour
  later, or at once with **Try Backup Again**; **Show Logs** in its menu has the details.

The Hivemind Server menu says the same under **Last backup**: **Backup failed: …** with what to do, and **Try Backup
Again** and **Show Backups in Finder** while the backups fail.

### Agent actions

Needs you's cards, the [agent panel](guide.md#the-agent-panel) and [restart recovery](terminal-broker.md#restart-recovery)
offer one set of agent actions, under the same labels and in the same order: **Open terminal** · **Resume…** ·
**Open agent** · **Stop session…**, the destructive one last. An agent that is not listening has **Wake up** first; the
panel adds **Message**, and has no Open agent since it is that agent's panel.
They are one implementation (`web/session-actions.tsx`): the same rules, the same confirmation and the same stop. A
launch no agent joined from has no agent at work to resume or stop: its card offers **Open terminal**, by the same rule
(the exact session, listed alone under its name), and **Open agent** when the launch was for one.
Restart recovery, whose sessions are gone, offers **Resume** (that agent alone, where it ran, with its account and
its last conversation, as **Resume N agents** does) and **Open agent** on each row, and says once under the list that
Open terminal and Stop session are not offered because those sessions ended.

An action that cannot run now is disabled, and the reason is written under the buttons, not only in a tooltip, one
line per reason naming the actions it holds back: **Open terminal, Stop session: only in Hivemind.app, which has the
terminal broker.** The reasons are the same everywhere: Hivemind.app only, the terminal broker not connected, no
terminal session known for the agent, the broker not listing the session running, or not as the agent's, a session of
the agent still running (Resume), a task-bound worker (its session ends when the worker is removed, from its agent
panel: Stop session, and Resume while its session runs), and a removed or archived agent.

- **Resume** needs Hivemind.app's broker, and its list of sessions: until the broker has reported it, whether the
  session still runs is unknown, so Resume is off. While the broker lists the agent's session running, Resume stops it
  first, after the confirmation below, as Stop session would, and needs what Stop session needs; another session of the
  same name holds it back. An agent online with no session Hivemind knows runs somewhere else, so Resume is off rather
  than start it twice. Otherwise it opens Launch agent at once, where the agent last ran.

Stop session and Resume ask first, the same way everywhere: **Stop hm-alpha-quill? The broker ends the session and
whatever runs in it.** with **Keep running** and **Confirm stop**; **Resuming stops hm-alpha-quill first, then opens
Launch agent for Quill, which looks up its last conversation and the account that holds it: check them there before
you launch.** with **Keep running** and **Stop and resume**. Launch agent opens on the session's host and looks them up
at once, as **Find last conversations** does; nothing launches until you choose to.

- **Stop and Resume** go through the terminal broker, and only for the exact session the card names: its host, name
  and the time tmux created it. On a host, the broker lists the host afresh first, and stops nothing when that list
  fails: the last list it has proves nothing about which session holds the name now. The broker must list that session as the agent's, as the agent panel's **Stop
  session…** asks. A session launched from Launch agent as a new agent has no agent name in the broker's record; when
  the agent reported it on join, the confirmation says Hivemind cannot vouch that it is the agent's and shows when it
  started, and you decide. A confirmation lasts only while the session, its record and the agent's presence stay as
  they were: if any changes, it is withdrawn and you are asked again. The broker lists the session again right before
  the kill and refuses it (nothing is stopped) when the session of that name is another one; it then kills it in one
  tmux call bound to its pane, its name and its creation time, so a session made again under the name in between is
  never killed either (`kill.exact`, see [Terminal broker](terminal-broker.md)). A session just started on a host is
  not offered until the host's list gives its creation time. A card that leaves the view while its action is under way
  stops nothing; for an agent waiting at its terminal the page also asks the server right before the kill, and stops
  nothing once the prompt is answered (the agent may work on in that same session).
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
- **Which mail.** The inbox estimate reads only the messages of the channels the agent is in, since mail reaches an
  agent only in a channel it can see: chatter elsewhere never fills its window. For the stall, an agent's queued mail is
  counted on the server's 15-second sweep past the first window of 256 of those messages (up to 8192), so mail behind
  the chatter of its own channels still makes a stall; between sweeps, a window that does not reach the end only
  bounds the count from below and never lowers it. The first sweep after a server start counts every agent's mail, so
  mail already waiting dates from then; after that the sweep counts only for an agent that is online and has been
  heard from in the last 10 minutes: any other cannot be stalled, so it keeps the count it has (new mail still raises
  it) until it is back. The sweep counts all those agents' mail together, in a few statements however many there are
  ([Diagnostics](diagnostics.md#sweeps)).
- **Open terminal** opens the Terminals sheet on the agent's session, as the agent panel's Open terminal does. The sheet
  opens a session by its name, so the button is on only while the broker lists exactly one live session of that name,
  the card's (the same host and creation time); a session made again under the name, or one of the same name on
  another host, turns it off. The sheet closes when the broker no longer lists
  that session so: a session replaced under the same name never receives what you type for the old one.
- **Resume** of an agent that is not listening needs its session to be stopped first, since the agent still runs
  there: it is the Disconnected card's Resume (the same confirmation and checks), and needs the broker to list the
  session as the agent's: a session the broker does not list keeps Resume off, and never opens Launch agent beside the
  agent still running. Without a session Hivemind knows of (an agent started outside Hivemind's terminals), the card
  only shows what waits: Wake up, Resume and Open terminal say why they are off.
- **Launch agent after a Resume** (from either card) starts on the host the session ran on, and looks up the agent's
  last conversation and the account whose folder holds it at once, as its **Find last conversations** does; its card
  then says whether that account reaches the conversation there before anything launches. Check them before you
  launch: the newest conversation found is the one it resumes.

### Deciding authorization requests

[Authorization requests](authorization-rules.md#authorization-requests) are the decisions you make most often, so each
takes one step:

- **Approve** and **Deny** send the decision at once. **Reply in words…** opens a field with its own **Send**, for an
  answer such as "Yes, after the release tag".
- **Approve and always allow in <Project>** (for a merge, push, pull request or deploy) sends the approval, then adds
  a rule that allows the action from then on, saved against the revision of the rules it has just read (see
  [Rules from the card](authorization-rules.md#rules-from-the-card)). A merge is allowed only when its CI checks are
  green and the assigning brain accepted the result; widen it in the rules if you want. A line at the top of the view
  says **Rule added**, with **Undo** (puts the rules back as they were, unless they changed since) and **Edit rules**.
  When a rule already allows the action, or you changed the rule for it meanwhile, nothing is added and the line says so.
- **Approve and add a rule…** (for another action) sends the approval, then opens the project's rules with a custom
  rule in the request's words, ready for you to check and save (a request too long for a rule is shown whole beside it).
- A muted line on each request says why it came, as the project's rules stood when it arrived: *No rule for merges in
  Alpha*, *Rule: Ask first*, or *A rule allows this when CI is green; Forge asked anyway*.
- When two or more open requests of a project are about the same action, they are listed together under
  **3 merge requests · Approve all**, the requests loaded with **Show more** included. Approve all approves each one on
  its own, in order, so each is its own decision in its thread and on its task's timeline; one that was closed or
  answered meanwhile is reported at the top. It approves exactly the requests it shows: when they change (one answered
  elsewhere, a new one), it is a new bar, which needs a new click. A request decided on its own card leaves the bar at
  once, and while Approve all runs, the cards of its requests decide nothing.
- A project without rules says so under its name: *Alpha asks you for every merge, push and PR · Set up rules*.

### Keyboard

Needs you is a queue: **j** and **k** move to the next and previous card, **a** and **d** approve or deny the focused
authorization request, and **o** opens the focused card's thread. A key held down repeats **j** and **k** only, so it
never decides the card the focus moved on to. When a card is resolved the focus moves on to the next one (or the one
before it when it was the last), if it was still on that card: a decision that lands while you type elsewhere leaves
the focus where you type. A focused card that leaves the view hands the focus to the card in its place, unless you were
typing in it: then the focus goes to the view itself, where no key decides anything until **j** or **k** picks a card.
The keys do nothing while you type in a field or a sheet is open.

An item leaves the view as soon as it is resolved: the task is accepted again or revised, the set is answered or
closed, an agent that was not listening has a `wait` in flight again, its mail is read or withdrawn, or it goes
offline, is archived or removed, an agent waiting at its terminal does anything Hivemind sees or the broker no longer
reads a prompt on its screen, an agent joins from a launch that had not joined (or its session ends), a disconnected agent
reconnects or its session ends, the host is fine again, a backup succeeds, a finished job is closed or its thread opened.

### Finished jobs

A [job](task-orchestration.md) groups the tasks of one Human request. Once every task of it is finished, the job is
**done** (at least one task was accepted) or **cancelled** (none was), and Needs you tells you so instead of you having
to ask: the job is listed under **Finished** until you open its thread.

| Item | When it is listed | Actions |
| --- | --- | --- |
| **Done** or **Cancelled** | A job became done or cancelled, and Human has not opened its thread since. The card says "Job Release 2.0 finished · Alpha", the brain that opened it, and the outcome in one line: how many of its tasks were accepted, each one a link to its task's thread (where its result is; hover for the result's summary), and how many were cancelled. | **Open thread** opens the thread of the Human request the job was opened for, or, for a job opened without one, the thread of its task updated last. |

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
- **After the upgrade** (migration 65), jobs that had finished before it are taken as seen: none of them is listed.

### The thresholds

At the end of the view:

- **Show an agent that is not listening (mail queued, no wait in flight) here after** 2, 5, 10 (the default), 30 or 60
  minutes. It counts from when Hivemind marked the agent stalled, itself 5 minutes after the mail or the agent's last
  request: with 10 minutes, an agent is listed about 15 minutes after it stopped listening.
  The threshold is for an agent that may still be at work without calling Hivemind (a long build): one whose last
  activity was a finished turn, as its CLI reported it ([Keeping agents listening](agent-connection.md#keeping-agents-listening))
  or as the broker read it on its pane (its CLI waiting at its composer, [below](#waiting-at-its-terminal)), is not
  working, so it is marked stalled a minute after that turn or its mail, whichever is later (for a turn read on its
  pane, at a read that finds it so), and listed at once.
  One already marked stalled by the 5 minutes whose turn then ends is listed once that minute has passed too, not as
  the turn ends. An agent launched from Hivemind with Codex is listed that way about a minute after it stopped listening,
  or within about 5 minutes when its turn ended in an error (Codex then reports nothing, and the broker reads its pane
  once it has been quiet for 3 minutes, then every 2: the second read of its composer lists it); a Claude Code agent
  is sent back to `wait` by its Stop hook first, and listed that way only when it ends its turn again.
- **Show a disconnected agent's session here after** 1, 2, 3, 6 (the default), 12, 24 or 48 hours.

Each is stored in the hive and applies at once; *Saved.* beside it says so, and the select shows the value the server
took even before the view reloads. One save runs at a time: both selects wait for it. A save that fails puts the select
back to the value last saved, says why, and choosing the value again retries it.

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
   - a prompt or an overlay is near the bottom (see [Screen patterns](#screen-patterns));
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

**The patterns** that tell a composer from a prompt or a turn are data, shared with the prompt check: see
[Screen patterns](#screen-patterns). The agent's own words above the composer may ask anything: they are not read. The
broker log names the rule that decided, for each read (`[broker] wake-up of hm-alpha-atlas: the screen reads prompt (rule
prompt.do-you-want, patterns v2)`), never the screen or the line.

**What remains.** The read before Return and Return itself are two tmux calls: a prompt that appears in between (tens of
milliseconds on this Mac, an SSH round trip on a host) takes the Return. A CLI version that draws its composer or its
prompts otherwise is read as unknown (nothing typed) or, for a prompt worded like none of the patterns, could be taken
for a ready composer only if it also shows a composer with its footer; the patterns are checked against the screens
these CLIs draw today, not against every version. A turn's question asked in the agent's own words, above an idle
composer, is not a prompt: the line then answers the conversation, as if you had typed it. The checks bind the session
and its pane; they cannot tell what a TUI does with keys beyond what its screen shows.

### Waiting at its terminal

An agent whose CLI shows a prompt does nothing until someone answers it: a permission prompt ("Do you want to
proceed?"), Codex's approval of a command, a folder trust question, an update offer, a menu. Its MCP process keeps
sending heartbeats, so it looks online, and nothing else says why it does not move. Hivemind learns of such a prompt in
two ways, and lists the agent as **Waiting at its terminal** at once.

**Claude Code reports it.** Every Claude launch gets Hivemind's settings file (`hivemind
claude-settings`, [below](#the-hivemind-settings-file)), which has a `Notification` hook with matcher
`permission_prompt`. When Claude shows a permission prompt, the hook runs `hivemind prompt-hook` with Claude's own words
("Claude needs your permission to use Bash"). The hook holds no credential: it hands the words to the MCP process of the
same Hivemind session (`HIVEMIND_TMUX_SESSION`) over a private Unix socket (`/tmp/hivemind-idle-<uid>/<digest>.prompt.sock`,
mode 0600 in a 0700 folder, as Cursor's [stop hook](agent-connection.md#cursor)), and the MCP process tells the server
with its session key (`POST /api/agent/prompt`). The hook sends nothing unless that folder is this user's own (no
link, no one else let in) and the socket is this user's: the folder's name is predictable, and another user who made
it first gets no prompt's words. The hook prints nothing, always exits 0, and does nothing outside a Hivemind session,
for any other notification, or when no MCP process listens. Claude still raises its own terminal notification as
before.

The server cannot tell the hook from anything else that holds the agent's session key (the agent itself could make the
same request), so a report is the agent session's own word until the broker reads the prompt on screen: the card says
"Reported by its session, not read on its screen yet", the notification "Its session reports: …", and it does not keep
the agent from being listed as not listening.

**The broker reads the screen.** For every CLI (Codex first of all, which has no such hook), Hivemind Server.app asks the
server once a minute which agents look busy but went quiet (`GET /api/launcher/prompt-checks`): a brain or worker online
(its MCP process heard from), not reserved, with no `wait` in flight, that has done nothing Hivemind saw for 3 minutes,
whose pane was not read in the last 2 minutes, and whose session the broker lists (matched as a stalled agent's is, and
created before the agent went quiet; while a stall or a prompt of it is listed, only the session its card is bound
to). The hook's prompts to confirm come first, then the agents never read, then the least recently read, the quietest first among
equals, 16 at most: with more agents quiet than that, each one's turn comes all the same. For each, the broker runs
Wake up's readiness check
on that session's pane, by the same steps (the active pane by name once, then by its id, only while it is still the
session created at that time; on a host, over its connection) and the same [screen patterns](#screen-patterns), and types
nothing. It reads the visible screen, of which the patterns look only at the bottom 24 lines, and reads any session at
most once a minute whatever the server asks. It reports `prompt` with the prompt's words, `clear` (no prompt: the CLI
waits at its composer, runs a turn, or exited and left its shell) or `unknown` (a screen it does not recognize, copy
mode, another session under the name, a host or tmux that could not be asked), each with the rule that decided
(`PUT /api/launcher/prompts`), dated when the read began: a read that took a while (an SSH round trip) is never dated
after something the agent did meanwhile. A pane smaller than 16 rows or 60 columns may hide a running turn's status
(above its top row, or cut at its right edge): its idle composer is reported as `clear` with the rule `pane.small`,
which says nothing of the turn. The broker log names the session, the outcome and the rule, never the screen.

**A read is also news of the agent's turn.** A `clear` read whose rule is an idle composer's (`footer.*`, or Claude
Code's input box, `composer.box`) shows the CLI waiting at its composer: its turn has ended, whether or not its CLI said
so. Codex runs no `notify` after a turn that ended in an error (a refused request, a usage limit, a lost connection)
or was interrupted, so these reads are how the server learns of that turn's end
([Keeping agents listening](agent-connection.md#codex-turn-ends)). One read is no proof: someone may start a turn in the
session right after it. Reads of the idle composer one after the other (each within 5 minutes of the last) make a run,
which any other read ends (a running turn, a prompt, copy mode, a screen it cannot read, `pane.small`), as does anything
the agent does. A read of the run at least a minute after its first, and at least a minute after the mail came, confirms
the turn's end for that mail: the agent is marked stalled at that read and listed as not listening at once, instead of
after the threshold. So the listing is always a fresh read's, never an old read's: mail that comes after the last read
waits for a read a minute after it, and so does newer mail once that mail is gone. A turn's end known already, reported
by its CLI or confirmed so, is never taken back by a read, only by the agent's progress: a busy word on screen may be
the conversation's own text ("press Esc to interrupt the command"), so a card stays listed, with its session and its
episode, whatever the reads after it. Reads that count for a prompt count here alike: begun after the agent's last
progress, not before a read that already counted, and only of the session a listed stall or prompt of the agent is
bound to.

A prompt the hook reported is also read on the screen once it is a minute old, to see that it is still there, and
gives the card the screen's words.

**The prompt's words** are the lines of the screen from the line where a prompt rule matched, with the dialog's box
around it (the command or the file it asks about) or up to three lines of its paragraph above (a menu's question one
blank line above it), down to the bottom: box borders, blank lines and runs of spaces dropped, at most 12 lines and 1000
characters, plain text. The hook's words are Claude's notification message. The card shows the newest words Hivemind
has, the screen's or the hook's, and says which.

**Since** is when Hivemind first learned of the wait; another prompt before the agent does anything, whoever tells of
it, is the same wait and keeps it (and its one notification). A read counts only when it began after the agent's last
progress, and not before a read that already counted: a late answer from a slow host neither brings back an answered
prompt nor ends a newer one.
**It leaves** when the agent does anything Hivemind sees (any request but its heartbeat and the prompt report itself, a
`wait`, or a join: a launch claiming its reserved worker, a resume, its process joining again), when a read finds no
prompt (`clear`, after the hook's report; `unknown` only ends what the screen showed), or when the agent goes offline,
is archived or removed. Going offline forgets the prompt: an agent that comes back starts afresh, and a prompt found
then is a new item. So a prompt answered at the terminal leaves with the agent's next Hivemind call, or at the next
read of its pane, within a few minutes. A join is also where an agent's quiet time starts: a launch or a resume that
stops at a prompt (a trust question, say) before it calls anything else is read once it has been quiet 3 minutes. An
agent the broker saw waiting at its terminal with mail queued is listed as waiting at its terminal only, with the
count: that is why it does not listen, and Wake up would refuse to type into a prompt. With only the hook's report, it
is listed as not listening too.

**What remains.** What the server knows of a prompt lives in its memory, as a stall does: a restart forgets it, and the
screen check finds it again once the agent has been quiet for 3 minutes. A session Hivemind did not launch and a version
of Claude Code that does not run the hook are found by the screen check only. A prompt the patterns do not know reads as
unknown, so it is not listed; and the agent's own words above an idle composer are never a prompt, not even a numbered
line with a pointer before it (`menu.above-composer`).

#### The Hivemind settings file

The launch command of every Claude launch (Launch agent, Resume, a template's Start, a brain's request, on this Mac or a
host) runs `hivemind claude-settings [profile] [--merge <file>]` with this Hivemind's own CLI (the remote runtime's on a
host) before Claude starts, and passes the file it prints to `--settings`. Claude does not start when the file could
not be written. The file holds Hivemind's `Notification` hook for `permission_prompt` (`<this CLI> prompt-hook`,
timeout 10 s), beside its [Stop hook](agent-connection.md#claude-code-the-stop-hook); the
[permission profile](worker-templates.md#permissions)'s `permissions` when the launch has one; the
[status-line tap](accounts.md#claude-status-line-tap)'s settings when the broker gave the session one; and the
`--settings` file of the launch's own CLI flags, when they pass one (only an Unmanaged template may), since Claude
reads only the last `--settings`. Claude merges it with your own settings and hooks. The files are in
`<HIVEMIND_HOME>/clients/claude-settings`, named by their content (`launch-<hash>.json` without a profile).

### Not joined

A launch whose CLI stops before it calls `join` leaves a session at its error: Claude Code that cannot read its login
("Not logged in · Please run /login", as when the login keychain of a remote Mac is locked in an SSH session), Codex at
its sign-in screen, a trust question, a CLI that exited. Its agent was never online, so it is never "not listening",
and nothing else would say so: Needs you lists the session as **Not joined**.

**Which sessions.** Every session the broker lists (`PUT /api/launcher/sessions`) whose launch recorded a project of the
hive, 5 minutes (`UNJOINED_AFTER_MS`) after tmux created it, unless an agent of that project joined from it, as far as
Hivemind can tell. What counts is the agent's last join, as the join itself records it (`agents.joined_at`, whatever
the heartbeat's throttle left of its last contact), never a heartbeat: an agent heard from on one host says nothing of a
session made since on another under the same name. Certainly joined:

- an agent whose last join reported the session's name (`agent.terminalSession`), when this is the only session of that
  name the broker lists that its record allows to be that agent's (its project, no other agent's name) and that tmux
  created before that join;
- the agent the launch recorded, reporting no session (a CLI that does not pass the label on), when this is the only
  session recorded for it that tmux created before its last join.

A guess lists nothing either, and is never remembered: the agent the launch recorded, reporting no session, joined after
several of its sessions started; or, for a new agent's launch (`hm-<project>-new-<n>`, recorded for no agent), an agent
new to the project since tmux created the session, reporting no session, that no listed session's launch was for and no
template reserved: it may be the one it started.

A session of this Mac's tmux reads the server's clock, so it gets no allowance: a relaunch made just after its agent was
last heard from, or after an agent joined, is no join. A host's session reads its host's clock, and gets five minutes,
as the disconnected match allows. A session certainly joined is never listed afterwards while the server runs, whatever
its agent does since; that is kept while the session may still run: a session of this Mac that is no longer listed has
ended, a host's goes once its host lists another session under its name, or after a week without being listed (a host
that cannot be reached lists none of its sessions meanwhile). A session recorded for an agent the project does not have
(removed, archived, a name it does not know), or for no project of the hive, is not listed: nobody is to join from it.
A session listed here is not also listed as a disconnected agent's.

**Why.** From the moment such a session is 3 minutes old, Hivemind Server.app's broker reads its pane with the prompt
check's steps (the active pane by name once, then by its id, only while it is still the session created at that time;
once a minute per session at most), types nothing, and reports what it found apart from the agents' checks
(`unjoined`, see [What Server.app reports](#what-serverapp-reports)): a **login** problem, by the
[login rules](#screen-patterns), anywhere in the bottom lines, also on what a CLI that exited left above its shell (the
words of a sign-in menu, else the lines that show the problem); a **prompt** with its words; a CLI that **exited** (only
a shell is left); or nothing telling (`clear`: its composer or a turn; `unknown`). The server asks for each such
session again 2 minutes after its last read, the never read first, then the least recently read, 16 at most per round.
The card shows the newest telling read: a read that cannot tell keeps it, one with no problem on screen clears it, and
a read that began before the one kept is dropped. So the card listed at 5 minutes says why already. A key or a ticket
on screen is never reported: the launch's join call may show its reserved worker's ticket in a permission dialog before
it is used, so the broker writes every Hivemind session key and ticket (`hm_`, `hmc_`) and the common API keys and tokens
as `[key]`, also one a dialog wrapped onto the next line, and the server does the same with any words it keeps
(`redactKeys`). The agents' results are posted first, then the launches' apart, after at most 45 seconds of reads in a
round, each post under 120 KiB: a host that answers slowly never holds the agents' results back.

**It leaves** when an agent joins from the session, when the broker no longer lists it (stopped from the Terminals
sheet, or its reserved worker withdrawn after 30 minutes, which stops it), or when the agent it was launched for is
removed or archived. The notification says who has not joined and why: "Forge has not joined · Alpha" with the CLI's
words ("Its terminal shows a login problem: Not logged in · Please run /login").

**Older pages.** A Human page opened before the upgrade runs the old bundle, which would take a Not joined item for a
disconnected agent's card and fail on it. The view (`GET /api/ui/needs-you`) lists Not joined only to a page that names
it in the `x-hivemind-needs-you-kinds` header (`unjoined`), as this release's pages do; an older page gets the view
without it, its count too. Its sidebar count still counts it until it reloads. Server.app notifies of it from the first
answer that holds its session list, as of a disconnected session (a launch that had not joined then is learned, not
notified), once per launch, and withdraws it when an agent joins from it.

**Open terminal** shows exactly the session the card names: the page asks for that session with its host and creation
time (`terminal-attach` with `expect`, the broker's `attach.exact`), and the broker lists it afresh first. One made
again under its name after the page's last list is refused, not shown in its place.

**What remains.** What the server knows of a launch's reads, and the sessions it saw an agent join from, live in its
memory: a restart forgets them, and reads the session again; a session whose agent joined from it and has since joined
from another is then listed again. A launch into a session that already ran its agent (a running session reused by Launch agent) is not told
apart from that agent's own: its agent was heard from since the session started. A session launched as a new agent whose
CLI does not pass the session label on is not listed once any agent joined the project since it started. A command that
is not an agent CLI, launched in a project's session, is listed too: it never joins. Not joined is not counted in the
[supervision statistics](supervision.md).

### Screen patterns

Wake up's readiness check and the prompt check read a pane with the same patterns, which are data:
[`src/shared/cli-screen-patterns.json`](../src/shared/cli-screen-patterns.json), versioned (`version`, bumped with every
change). The macOS build embeds that very file (`macos/Sources/HivemindKit/Resources/cli-screen-patterns.json` links to
it), so the apps, the tests and the fixtures read one copy. It holds:

- `bottomLines` (24): how many lines from the bottom are read. The conversation above is the agent's own text.
- `characters`: the composer's prompt characters (`>`, `›`, older Codex `▌`, `❯`), box borders, box and rule characters,
  and a menu's pointers.
- `words`: each rule with its `id`, its `kind`, the CLIs it is for and its texts, matched anywhere in a line, lowercased.
  `prompt.*` rules are prompts' words (`do you want`, `would you like`, `do you trust`, `allow command`, `don't ask
  again`, `press enter`, `esc to cancel`, `(y/n)`, `update available`, `select model`…); `busy.interrupt` a running turn
  (`esc to interrupt`); `footer.*` an idle composer's footer (Codex's `context left`, `? for shortcuts`, `⏎ send`, Claude
  Code's mode line). `login.*` rules (version 3) are the CLIs' login problems, read only for a launch no agent has joined
  from ([Not joined](#not-joined)): `not logged in`; Claude Code's `run /login` and `select login method`; Codex's
  `sign in again`, `sign in with chatgpt`, `sign in with device code`; Cursor's `press any key to log in`, `please log
  in again`, `log in first with`. Whole phrases of a login problem, never a command's name (a shell's history shows
  `codex login status` above "Logged in using ChatGPT") nor a common word (`to log in` is in "to log information"). They
  decide no readiness: an agent at work may quote such words in its conversation, and Wake up and the prompt check read
  its screen as before.
- `structural`: the rules decided by the screen's shape, named so a log line can name them: `menu.pointer-number` (a
  pointer then an option number at the bottom), `menu.above-composer` (the same above an idle composer),
  `prompt.numbered-option` (a numbered option from the composer's box down), `composer.box` (a `>` line between two
  rules), `composer.unrecognized`, `composer.none`, and the steps before the screen (`pane.shell`, `pane.copy-mode`,
  `session.changed`, `host.unreachable`, `check.rate-limited`), and `pane.small` (the prompt check's idle composer on a
  pane too small to show a running turn's status).

The reading, in order: a prompt word or a numbered option from the composer's box down (or anywhere at the bottom with
no composer), or a menu's pointer from there down, is a **prompt**; a menu's pointer above the composer's box is a
**prompt** too, unless that composer is idle (a footer word within 8 lines below it, or a rule above and below it):
then it may well be the conversation's own numbered line ("› 1. …"), so the screen reads **unknown**
(`menu.above-composer`): not reported as a prompt, and Wake up types nothing. Else a busy word is a **turn** (a line is
read with the next one too, for a status whose words the pane's width wrapped); else a
composer line with a footer word within 8 lines below, or between two rules, is **ready**; else **unknown**. Each
answer names the rule that decided it.

A **login problem** is read apart (`WakeScreen.login`): every bottom line a login rule matches, its borders dropped and
its runs of spaces (a no-break space too) made one, each once, at most 12 lines and 1000 characters, with the rule of the
lowest. A launch check takes it over the readiness: the prompt's words when the screen reads as a prompt (a sign-in
menu), else those lines.

**Fixtures.** [`src/shared/cli-screen-fixtures/`](../src/shared/cli-screen-fixtures) holds screens of Codex and Claude
Code as JSON (Cursor's login screen too): the bottom lines, what the patterns decide (`expect.readiness`, `expect.rule`),
for a prompt its words (`expect.text`), and the login problem the screen shows (`expect.login`: its rule and words), if
any. The login screens are those the CLIs draw today with no login (Claude Code 2.1's error and login method picker,
Codex 0.178's sign-in screen, Cursor's "Press any key to log in…"). The Swift tests read every fixture with the current patterns; the TypeScript tests check that each
names a rule of the file that fits what it expects and keeps nothing private. To add one from a live pane, use
Hivemind Server's **Debug → Save Screen as Test Fixture**, then the session: the broker reads that session's pane and
saves `~/Library/Application Support/Hivemind/screen-fixtures/screen-<time>.json` (0600, named by its time only, never by
the session), shown in Finder. It keeps
only the bottom lines the patterns read, redacted: your home folder becomes `~`, other users' folders, addresses, links,
network addresses (IPv4 and IPv6, whose parts are short numbers), ids and keys are replaced, and every word that is
neither a word of the patterns nor a common word of the CLIs' dialogs becomes as many `x` (so the layout, the key words
and the short numbers stay, and no project, file, command, person or machine name does), with your login, this Mac's
and the hosts' names and addresses, and the session's project and agent, masked whatever they are. `expect` is what the
current patterns decided: check it, describe the screen in `note`, read the file once more for anything private, and
move it into the fixtures folder. When the patterns were wrong, correct `expect` and the patterns together.

## Jobs

Human asks agents "how is it going?" a lot. Each open job answers it where Human already looks, in Needs you and at the
top of the brain's DM, from tasks, task events and checkpoints alone: no model is called, and no agent is asked.

A job is open from when its brain opens it (before its first task too) while it is active and Human has not
closed it: once every task is finished, it leaves. Each project lists its open jobs, oldest first:

- **The job**: its title, how many of its tasks were accepted out of all of them (and how many were cancelled or
  rejected), and the brain that runs it.
- **Each open task**, in the order they were assigned: the worker, the task's state and for how long, its objective
  (click it to open the task's thread), what the worker needs when it is blocked or the result's summary when it waits
  for review, the checkpoint's next action (**Next**) and its last completed step (**Last**).

| State | When |
| --- | --- |
| **waiting for launch** | Sent to a worker whose launch has not joined yet, or relaunched with its launch under way. |
| **not accepted yet** | Sent to a worker that has joined but has not accepted it. |
| **working** | Accepted, or the brain requested changes. |
| **blocked** | The worker blocked it; it is also a **Blocked** item above. |
| **in review** | Its result waits for the brain's review. |

The time in a state counts from the change that put the task there. A change that keeps the state does not reset it: a
checkpoint, another block (what the worker needs is updated), a relaunch. A task sent to a
reserved worker is **not accepted yet** from when that worker joined, not from when it was sent.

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

**What it reads.** Each task of a job has a status row (migration 64): what the status shows of it, its state (or how
it finished) and since when, and the job's status seq at its last change, written in the same transaction as the change.
The view reads the open jobs and their open tasks by index; each job's counts, newest change and newest finished tasks
(at most 50, newest first, for what finished since) come from an index of the status rows, aggregated in SQL: a finished
task is never read row by row, however long the job ran. An open task opened before migration 64 has no row until its
next change: its time in its state is read from its task events other than checkpoints, by their own index. Measured on
a hive of 200,000 finished tasks, 20,000 finished jobs and 100,000 more task events, with 10 open jobs of 12 open tasks
of 41 events each and one open job with 20,000 finished tasks of its own: Needs you computes in about 11 ms, a brain's
DM summary in about 7 ms, and the roster's status lines in under 1 ms (the open-task index of migration 64 also serves
them, and the rest of Needs you).

## Notifications

Hivemind Server.app posts a macOS notification when a new item needs you: one per item, never again for the same item.
It runs as long as the server does, with or without a Hivemind.app window, so nothing is missed while the app is
closed. These are the only notifications Needs you sends; there are no other channels.

- **What it says.** "Forge is blocked · Alpha" with what Forge needs; "Atlas asks · Beta" with the first question;
  "Forge asks for authorization · Alpha" with the action and the request; "Atlas is not listening · Alpha" with how
  many messages wait for it; "Forge is waiting at its terminal · Alpha" with the prompt's words (after "Its session
  reports:" while they are only the hook's); "Forge has not joined · Alpha" (or "A new agent has not joined · Alpha")
  with why, when the broker read it, else its session; "Quill is disconnected · Alpha" with its session; "Build Mac is
  unreachable" with what went wrong, in fixed words; "No backup: ~/.hivemind-backups holds other files" with what to
  do ("The daily backup failed" with its reason and what to do for any other failure); "Job Release 2.0 finished ·
  Alpha" with its outcome ("1 of 2 tasks accepted: Write the changelog. 1 cancelled.", or "Cancelled: none of its 2
  tasks was accepted.").
- **Once per item.** Each item has an id that changes only when the item happens again: a task blocked a second time,
  an agent that listened again and stopped again, an agent that reconnected and left again, a host that failed again,
  backups that fail again after a success, a job that ran again and finished again. A launch that has not joined is one
  item per session (`unjoined:<host>/<name>@<created>`). Backups that keep failing are notified once, not at each
  hourly try.
  The items that already waited when Hivemind Server started are not notified: you see them in the view. That holds
  for disconnected sessions, launches that have not joined and host problems too, which the server only learns once
  Hivemind Server has reported its sessions and hosts: until then their absence is not taken for a resolution, and once
  they are known, those already there are not new. A failing backup is Hivemind Server's own: it reports its backups to
  every server it starts (that they work, too), and a server it restarts withdraws nothing before that report.
- **A stall is what the running server saw.** Whether an agent has a `wait` in flight lives in the server's memory, so
  a server restart forgets it (and a turn its CLI reported ending): the stall's notification is removed, and an agent
  still not listening is marked stalled again 5 minutes after the restart, listed once the threshold passes, and
  notified again as a new stall. A prompt is the same: notified once per prompt (`prompt:<agent>:<since>`), and found
  again by the screen check after a restart.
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

Four pieces of Hivemind Server.app's state reach the server over the signed [launcher channel](terminal-broker.md#launcher-channel),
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
- **What the broker read on the panes the server asked about.** `PUT /api/launcher/prompts`: `{results: [{agentId,
  session: {name, host?, createdAt}, state: "prompt"|"clear"|"unknown", rule, text?, at}]}`, at most 32, with `text` the
  prompt's words for `prompt` and `at` when the pane's read began (Unix ms). A result counts only for the session Needs
  you matches to the agent now (its host, name and creation time; while a prompt of it is listed, the session its card
  is bound to), and only when its read began after the agent's last progress and not before a read that already
  counted; anything else is dropped. See [Waiting at its terminal](#waiting-at-its-terminal). Apart, and only when the
  server asked for such reads, `unjoined: [{session, state: "login"|"prompt"|"exited"|"clear"|"unknown", rule, text?,
  at}]` (at most 32): what the broker read on sessions no agent has joined from, `text` the words of a login problem or
  a prompt. One counts only for a session that is such a session now (the very one), and not when it began before the
  read already kept. Server.app posts the agents' results and the launches' apart (`{results: [], unjoined}`), each
  post under 120 KiB, split as it needs. See [Not joined](#not-joined).
- **Its daily backups.** `PUT /api/launcher/backup` sends `{problem, lastBackupAt}`: `problem` is null while the backups
  work, else `{kind, message, folder, since}`, with `kind` one of `folder-in-use`, `folder` and `failed` (`hivemind
  backup --json`'s `problem`), `message` the command's error line (at most 300 characters, one line, the home folder as
  `~`), `folder` the backups folder as the menu shows it (at most 512), and `since` the first failure since the last
  success (Unix ms); `lastBackupAt` is when the newest backup was taken, null when there is none. Server.app sends it
  when it changes and to every new server, also while the backups work. Until it arrives, a failing backup cannot be
  listed (`backupKnown` is false). See [Backup](#backup).

An agent's session is the one its last join reported (`agent.terminalSession`), but only when the broker's record of
it agrees: the same project, no other agent's name, created before the agent was last seen (give or take five minutes
for a remote host's clock), and on one host only. A
label the broker contradicts claims nothing, so it never hides the session from the agent it was launched for. An
agent that reported none is matched, as in the Sessions sheet, to the only unclaimed session launched for its project
and name.

## API

Human UI (Human only; agents get 403):

- `GET /api/ui/needs-you` returns the view. The item kinds added since pages were first served (`unjoined`) are listed
  only when the request names them in `x-hivemind-needs-you-kinds` (a comma list); without it, the view leaves them
  out, and `count` with them (see [Not joined](#not-joined)):

  ```json
  { "count": 3, "revision": "3f9a1c2e.17", "at": 1765900000000, "sessionsKnown": true,
    "settings": { "disconnectedAfterMs": 21600000, "stalledAfterMs": 600000 },
    "hosts": [ { "kind": "host", "id": "host:<host id>:unreachable:<ms>", "since": 0, "host": { "id": "…", "label": "Build Mac" },
      "problem": { "kind": "unreachable", "message": "The SSH connection timed out." } } ],
    "backup": { "kind": "backup", "id": "backup:<since ms>", "since": 0, "lastBackupAt": null,
      "problem": { "kind": "folder-in-use", "folder": "~/.hivemind-backups", "message": "~/.hivemind-backups holds other files …" } },
    "projects": [ { "project": { "id": "…", "slug": "alpha", "name": "Alpha" }, "moreQuestions": 0, "rules": { "revision": 0, "count": 0 },
      "running": { "tasks": 2, "brains": 1, "workers": 2,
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
        { "kind": "blocked", "id": "blocked:<task id>:<block revision>", "since": 0, "needed": "…", "reason": "permission",
          "task": { "id": "…", "channelId": "…", "objective": "…", "revision": 5 },
          "worker": { "id": "…", "name": "Forge" }, "brain": { "id": "…", "name": "Atlas" } },
        { "kind": "question", "id": "question:<message id>", "since": 0, "message": { "…": "the set's message" },
          "task": { "id": "…", "channelId": "…", "objective": "Ship the importer", "brain": { "id": "…", "name": "Atlas" } } },
        { "kind": "stalled", "id": "stalled:<agent id>:<stalled since ms>", "since": 0, "agent": { "…": "…" }, "queued": 2,
          "session": { "name": "hm-alpha-atlas", "host": null, "createdAt": 0 } },
        { "kind": "prompt", "id": "prompt:<agent id>:<since ms>", "since": 0, "agent": { "…": "…" },
          "text": "Do you want to proceed?\n❯ 1. Yes", "source": "screen", "queued": 0,
          "session": { "name": "hm-alpha-forge", "host": null, "createdAt": 0 } },
        { "kind": "unjoined", "id": "unjoined:<host id or empty>/<session name>@<created ms>", "since": 0, "agent": null,
          "session": { "name": "hm-alpha-new-1", "host": { "id": "…", "label": "Build Mac" }, "createdAt": 0 },
          "reason": { "state": "login", "text": "⎿ Not logged in · Please run /login" } },
        { "kind": "disconnected", "id": "disconnected:<agent id>:<last seen ms>", "since": 0, "agent": { "…": "…" },
          "session": { "name": "hm-alpha-quill", "host": null, "createdAt": 0 } } ] } ],
    "finished": [ { "kind": "done", "id": "done:<job id>:<finished revision>", "since": 0,
      "project": { "id": "…", "slug": "alpha", "name": "Alpha" },
      "job": { "id": "…", "title": "Release 2.0", "state": "done", "revision": 8, "finishedRevision": 7 },
      "brain": { "id": "…", "name": "Atlas" },
      "accepted": [ { "id": "<task id>", "channelId": "…", "objective": "Write the changelog", "summary": "…" } ],
      "cancelled": 1, "total": 2, "thread": { "channelId": "…", "threadId": "…" } } ] }
  ```

  A `blocked` item's `reason` is the block's reason when the worker named one (`authorization`, `permission`,
  `environment`, `decision`, `other`). A `question` item's `task` is the task whose thread the set was asked in, with
  its objective and the brain that assigned it; absent for a set asked elsewhere. A project's `rules` are its
  authorization rules in brief: their revision and how many there are (0 when none, so every merge, push and PR comes
  to you). A `stalled` item's `since` is when the server marked the agent stalled, `queued` how many messages wait for it, and
  `session` the session matched as a disconnected agent's is (below), or null when none is known. A `prompt` item's
  `since` is when Hivemind first learned of the prompt, `text` its words (plain text, one screen line per line),
  `source` where they come from (`hook`: Claude Code's hook; `screen`: the broker's read), and `queued` and `session` as
  a stalled agent's. An `unjoined` item's `since` is when tmux created its session, `agent` the agent its launch was for
  (a reserved worker, or an agent resumed; null for a new agent), `session` that exact session, and `reason` why it has
  not joined as the broker last read it (`login` or `prompt` with the screen's `text`, `exited` with a null `text`), or
  null.
  Each project's `jobs` are its open jobs (see [Jobs](#jobs)): `phase` is one of `launching`, `assigned`, `working`,
  `blocked` and `review`; `since` when the task entered its state; `note` what a blocked task's worker needs or
  a reviewed task's result summary; `checkpoint` the newest one, with the worker that saved it, the objective it was
  saved for and its `freshness` (`current`, `task_changed` or `contract_changed`); `seq` the job's status seq at a
  task's last change, or the job's newest; `finished` the job's finished tasks that changed last (at most 50, newest
  first), each with its `outcome` (`accepted` or `cancelled`) and seq; `seenSeq` the job's seen marker (null when never
  shown). Jobs are not counted: they wait for nobody.
  A `done` item's `since` is when the job finished, `job.revision` its current revision and
  `job.finishedRevision` the revision it finished at (the one in its id, which opening its thread marks seen);
  `accepted` lists its accepted tasks, oldest assigned first, with their result's summary; `cancelled` counts its
  cancelled and rejected tasks; `thread` is the job's thread, where Open thread goes, null when neither the request
  nor a task is left. `finished` is oldest first, every project's.
  `backup` is the daily backups while they fail (see [Backup](#backup)), null otherwise: its `id` names the first
  failure since the last success, `problem` why (as Server.app reports it, without `since`), and `lastBackupAt` when the
  newest backup was taken (null for none).
  `count` is every project's items and unlisted questions, plus the hosts and a failing backup; never the finished jobs. `revision` changes whenever anything the
  view shows changes (a host's message, a project's name, a session's host as much as an item that comes or goes), and
  whenever the set of open question sets changes; never with time alone. A new server starts a new series.
- More question sets of a project: `GET /api/ui/questions?project=<slug>&afterSeq=<seq of the last listed set>`. Each
  item has the same `task` as a `question` item.
- One brain's open jobs, for its DM: `GET /api/ui/jobs/status?brain=<agent id>` answers `{jobs}`, each as in the view
  (every brain's without `brain`).
- `POST /api/ui/jobs/seen` with `{ "jobs": [{ "id": "<job id>", "seq": 12 }] }` (1 to 200 jobs) moves each job's seen
  marker to `seq`, never back and never past the job's newest change; a job that no longer exists is skipped. A marker
  that moves is a new revision. The answer is `{ok: true}`.
- `POST /api/ui/jobs/:id/seen` with `{ "finishedRevision": 7 }` marks that finish of the job seen: it leaves Needs you.
  The app sends it once it shows the job's thread (see [Finished jobs](#finished-jobs)). The job itself does not
  change (its revision stays). 409 when the job has not finished at that revision (it runs again, or finished again
  since); seeing it twice changes nothing. (Closing a job went in #475.)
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
  active, truncated, sessionsKnown, hostsKnown, backupKnown}`: `notices` are the newest 100 items that wait and, apart, the newest
  100 finished jobs, with their text, oldest first (finished jobs stay listed until seen and can pile up: their own
  bound keeps them from pushing out an item that waits, whose `since` can be older, as a disconnected agent's is);
  `active` every item, by id (the newest 4096; `truncated` when some were cut, and then Server.app withdraws
  nothing); `sessionsKnown`, `hostsKnown` and `backupKnown` whether the server holds Server.app's session list, host
  catalog and backup state yet (a server with no agent listener knows it has no host: Server.app runs one while it has
  a host).
  With `after` the revision the caller holds, the answer waits (up to `timeoutMs`, at most 30 000) until the view
  changes; with any other revision, or none, it is answered at once.
- `PUT /api/launcher/sessions` and `PUT /api/launcher/backup` (an 8 KiB body): see above. Each answers `{ok: true}`, and
  400 for a body that does not validate, which changes nothing.
- `GET /api/launcher/prompt-checks` answers `{checks: [{agentId, session: {name, host?, createdAt}}], unjoined:
  [{session: {name, host?, createdAt}}]}`: the agents whose panes the broker should read, at most 16 (see
  [Waiting at its terminal](#waiting-at-its-terminal)), and apart the sessions no agent has joined from, at most 16 (see
  [Not joined](#not-joined)); none before the session list is known. `PUT /api/launcher/prompts` takes what it read
  (see above; a 128 KiB body), and answers `{ok}`. A Server.app that predates `unjoined` ignores it and sends none.

Agent API (an agent's MCP process, with its session key):

- `POST /api/agent/prompt` with `{text}` (the prompt's words, at most 8000 characters, kept as at most 12 lines and
  1000 characters of plain text; 400 when nothing is left) records that the agent's session reports a permission prompt
  (Claude Code's hook, through its MCP process; the server takes it as the session's own word). It does not count as
  the agent's activity. Answers `{ok: true}`.

The server recomputes the view (coalesced) after task, job, question, agent, channel and project events (an agent's
activity changing is an agent event: a `wait` that starts or ends, mail that queues or drains), on every report from
Server.app (the prompt checks' results and the backup state included), after each prompt report of an agent, and on its 15-second sweep,
which first sweeps the agents' activity and catches thresholds that pass with time alone. A snapshot taken after such
an event and before the coalesced recomputation computes the count itself, so a window opening then never sees an
unread question set its Needs you count leaves out.

## Storage

The thresholds are the one row of `needs_you_policy` (migration 55; `stalled_after_ms` from migration 57, null until
set); without a row, or with a null, the default applies. Each job's seen marker is its row of `job_seen` (migration
64), deleted with the job; a job without one was never shown. Each task of a job has its row of `job_task_status`
(migration 64: what its status shows, its state and since when, and the job's status seq at its last change), deleted
with the task or the job. A job's finish is three columns of `jobs` (migration 65): `finished_revision` and
`finished_at`, the revision and time at which it last became done or cancelled (null while it runs), and
`seen_revision`, the finish Human saw; the partial index `idx_jobs_finished` holds the jobs listed. Everything else is computed: the view is not stored, the
sessions, host problems, prompt checks and backup state Server.app reports live in the server's memory, and so does each
agent's activity and the prompts it waits at, and what the broker read on the launches that have not joined; no
migration comes with Waiting at its terminal or Not joined. For the
[supervision statistics](supervision.md#what-is-recorded), the items that have no other history (not listening,
disconnected, host) are recorded as episodes when they are listed and when and how they leave (`needs_you_episodes`,
migration 61: their problem over, their agent or host gone, a threshold raised, or a restart), only when the episodes
change and never waiting for a busy database; and each click of Wake up with its time and outcome
(`needs_you_wake_ups`): Hivemind.app sends it once the broker answered (`POST /api/ui/needs-you/wake-ups`). See
[Storage, backup and restore](storage-and-backup.md).

## Verification

- `src/server/needs-you.test.ts`: blocked tasks with their reason (the worker's words and the block reason) and a
  stable id per block, the task a question set was asked in, each project's rules in brief, question sets and their
  count beyond the inline limit, agents not listening (the threshold and its settings, the queued count and the
  revision it moves, the session and a replacement made under its name, a host's clock, the notice, a new item per
  stall, mail behind a full window of chatter through an hour of heartbeats and a snapshot, and leaving when listening
  again, read, offline, archived or removed; never Human, a reserved worker or an agent with no mail; one whose turn
  ended listed a minute after its mail, threshold or not, as one item read before any sweep, and a minute after a turn
  that ends once already stalled), running work and the newest checkpoint (its own worker, stale after a
  reassignment),
  disconnected sessions (threshold, reported list, host labels, the fallback match, removed agents, contradicted and
  ambiguous labels, a name on two hosts, a row left online by a server that slept, the presence sweep), host problems
  and their grace period, a failing backup (listed at once, counted and notified with what to do for each kind, one
  item while it keeps failing, the revision moved by a new reason, gone once a backup succeeds, a new item after it, a
  report refused whole), notices (every open set, the active ids, the known catalogs) and their order and bound, the
  revision and its events (also on a change of what is shown alone), the HTTP routes, the launcher endpoints and their
  long poll (the backup state too), and the running server's recomputation.
- `src/server/backup.test.ts`: `hivemind backup --json` says why it made no backup (a folder in use, busy or not; a
  link, a file or a folder inside the data folder; bad arguments; no database), and prints nothing without `--json`
  or for a cancelled run.
- `web/needs-you.test.tsx`: the Backup chip and the oldest wait; mounted, the backup card after the hosts with its
  headline, fixed words for a folder in use, what to do and the last backup, its chip, Show backups folder opening
  `hivemind-server://backups`, a new reason, and the card leaving once a backup succeeds.
- `macos/Tests/HivemindKitTests/BackupServiceTests.swift` and `NeedsYouTests.swift`: a backups folder in use, one that
  cannot be one and any other failure, each with the menu's lines and what Needs you is told, one failure since the
  first through the hourly tries, Try Backup Again (at once, on a busy hive, one at a time, only while the server
  runs), the bounded report with both keys; the report sent once per change and to every new server; a failing backup
  notified once and withdrawn only once the server knows the backups; and the backups URL.
- `src/server/supervision.test.ts`: the episodes Needs you records (listed, left, interrupted by a restart, waiting for
  Server.app's evidence) and the wake-ups (docs/supervision.md).
- `src/server/job-status.test.ts`: each open job and its open tasks (the phases and since when, a checkpoint or another
  block that does not reset it, what a blocked worker needs, a result in review, the next action and last step), the
  jobs listed (before the first task; not once finished; a removed brain's label), the seen marker (never shown, what
  changed since, a view's baseline, never back or past the newest change, a job gone, Human only), changes without a
  task event (a reserved worker joining, from its join; a removed worker's task cancelled), the time in a state (a
  failed relaunch then a started one, a task read from its history), tasks finished since
  counted task by task (one reopened, another cancelled), a checkpoint's worker, objective and freshness after a
  reassignment, the HTTP routes, and a large hive with a long open job where every read of jobs, tasks, events and
  status rows uses an index and no finished task is read row by row.
- `src/server/needs-you.test.ts` also covers finished jobs: listed apart and not counted, the outcome and its notice,
  the thread of the Human request or of the last task, a late write that keeps the finish, seen (and refused for another
  finish), a job that runs and finishes again as a new item, closed, the partial index, the HTTP route, the summary's
  finished threads, the notices' own bound for finished jobs (a backlog of them leaves a newly listed disconnected
  agent its notice), and the running server's recomputation after a job event alone.
- `src/server/services/agent-activity.test.ts`: the stall Needs you reads, and since when the agent was quiet, without
  moving the projection, and with one start from its first read; a finished turn's minute, also after the five
  minutes, taken back by anything after it (a join too); a join with another session key starting afresh (the
  superseded wait's end fenced out, the old session's turn forgotten); `POST /api/agent/turn-ended`; and reads of the
  CLI at its composer as a turn's end its CLI did not report (confirmed at a read a minute after the first and the mail,
  never on one read; a run ended by any other read, a gap, the agent's progress or another session; mail after the last
  read, or newer mail, waiting for a fresh read; a read of a running turn taking back no end, reported or confirmed).
- `src/mcp/session-hooks.unit.test.ts` and `src/mcp/session-hooks.test.ts`: Claude Code's Stop hook (blocked once per
  new mail: not again for a redelivery or a repeated join) and Codex's notify (its own `notify` read past dotted keys,
  with empty arguments) ([Keeping agents listening](agent-connection.md#keeping-agents-listening)).
- `src/mcp/codex-turn-end.test.ts`: end to end, a real server over HTTP and real MCP processes joined in Hivemind
  sessions: the `notify` on a Codex launch's command, run as Codex runs it (on this Mac, and on a host through the
  remote runtime's layout under its home), gets the agent listed as not listening a minute after its mail; for a turn
  that ended in an error (no notify), the broker's reads of the agent's composer over the signed launcher channel do, at
  the second, and a read of a running turn does not.
- `src/server/needs-you-unjoined.test.ts`: Not joined: a reserved worker's launch listed 5 minutes on with its session
  and host, counted, published and notified, and gone once it joins (and never again once seen joined); a relaunch of a
  known agent listed, not taken for its own session nor listed as disconnected too, gone when it resumes from it; a CLI
  that passes no label; a new agent's launch listed with no agent until an agent joins from it, and nothing listed on a
  doubt; no project, another hive's project, a removed or unknown agent's launch, an agent at work, and nothing before
  the sessions are known; the reads asked from 3 minutes on (oldest first, not again too soon, never read first) and
  what they say (a login problem with its words, a prompt, an exit, a read that cannot tell, an older one, one with no
  words, a clear one, another session's); every one of 33 sessions read in turn; and the signed launcher endpoints
  (an older Server.app's body without `unjoined` still taken).
- `src/server/needs-you-prompts.test.ts`: Waiting at its terminal: a hook's report listed at once with its words and
  notice (said to be the session's), kept by another prompt, gone when the agent acts, waits, or resumes through the
  API (the old key reporting nothing); a prompt that goes published though the activity stays; the report's plain text
  and its session key; listed instead of not listening once the broker saw it, and forgotten offline; the checks
  Server.app is asked for (quiet long enough, the session, the host, not in a wait, not again too soon, not a session
  made since), a claimed reservation and a resume read with no other request, every one of 33 quiet agents read in
  turn; the hook's prompt read a minute later; what a read lists, keeps or ends (the newest words, the wait's one id,
  unknown and copy mode, a late read older than one taken, a read from before the report or the agent's progress,
  another session's or agent's, a namesake replacing a bound session, a prompt with no words); reads of the CLI at its
  composer (Codex's footer, Claude Code's input box) listing an agent not listening at the second, a minute after the
  first and the mail, before the threshold, and never on one read, a turn begun right after it, or an old read before
  copy mode; a busy word after a turn's end keeping the card; a stall keeping its session while listed or hidden by a
  threshold, a namesake's reads saying nothing of its agent; its episode ending when the agent listens, crediting the
  wake-up, not when a prompt hides it; and the signed launcher endpoints.
- `src/mcp/prompt-hook.test.ts`: the hook takes only a permission prompt's notification, does nothing outside a Hivemind
  session, and reaches its session's socket, never one in an open or linked folder; the listener (one prompt per
  connection, a failed report, malformed requests, nobody listening); and end to end, a Claude session's MCP process and `hivemind prompt-hook` putting the
  agent in Needs you until it acts.
- `src/client/claude-settings.test.ts`, `src/shared/launch-permission-profiles.test.ts`: the prompt hook in the
  Hivemind settings file beside the Stop hook, with and without a profile, a tap and a launch's own `--settings`.
- `src/shared/cli-screen-patterns.unit.test.ts`: the patterns file (one id per rule, no text twice, every rule the reading
  names), the macOS build linking that very file, and every fixture naming a rule that fits and keeping nothing private
  (in its screen, its words, its login problem and its note, and in its file's name); which `clear` reads show the CLI
  at its idle composer following the patterns (the ready rules only, for every rule and fixture: Codex's composer after
  a turn that ended in an error, not a running turn's status wrapped by the pane's width, a busy word in the
  conversation, an exited CLI or `pane.small`); every login rule with a fixture, and sharing no words with a prompt, a
  turn or a footer.
- `web/terminal.unit.test.tsx`: a wake's token and time per request, its outcome, and no answer in time.
- `src/server/migrations/runner.test.ts`: migration 57 keeps a saved disconnected threshold and leaves the stalled one
  unset; migration 64 follows each job's finished tasks, adds the seen markers, unset, and the indexes the status reads;
  migration 65 records when settled jobs finished and takes them as seen.
- `web/job-status.test.tsx`: the one-line summary, the time in a state, what changed from a view's baseline, a
  checkpoint's note, and a stream kept at its newest message; the mounted app on a real hive: a job in Needs you with
  its tasks, what changed marked and kept marked through a live change, the job marked seen, nothing seen while the page
  is hidden, a task's thread opened; a new job new for the whole visit, with its first task and its completion marked;
  a brain's DM with its line, opened to the summary (marking the jobs seen), nothing seen behind another tab, and marked
  again by a change; a summary that fails to load with Retry, a reconnect that reloads it, and a failed marker sent
  again after the next load.
- `web/needs-you.test.tsx`: the mounted app on a real hive in Hivemind.app: the sidebar count, every card and its action
  (Retry of one host, Show host log, an inline answer, Open thread, Stop and Resume of the exact session through the
  broker, a confirmation that goes stale, the broker's refusal, a session launched as a new agent, Resume on the
  session's host; a stalled agent's one-click Wake up with its line, token and time, a prompt's refusal, the broker's
  refusal, sent and typed-but-not-sent, the pause, a replaced or ambiguous session, its Resume with the conversation
  looked up in Launch agent, Open terminal, and why each is off without a session, each click recorded with its outcome;
  an agent waiting at its terminal with the hook's words, then the screen's, Open terminal, a Resume that stops nothing
  once the prompt is answered, Resume, and no Wake up; a launch that has not joined with why, its chip, Open terminal on
  that very session and not on one made again under its name, no Open agent for a new agent, and the card leaving once
  an agent joins),
  Statistics, each card's tone, time and one primary action, the empty state
  said once, both thresholds and their saved confirmation (beside the value saved when the view cannot reload, and
  put back after a failed save), an empty hive with a host problem, an event during
  a snapshot fetch, and live updates; the keyboard queue (j, k, a, d, o, the focus handed on when a card is resolved or
  leaves), Approve all (one decision per request), a blocked card's reason, fix, reply to its worker and Ask <brain>,
  a block without words, the project without rules, and Approve and always allow with its notice kept at the top; a
  held key that decides one request only, a decision landing while Human types elsewhere and a field that leaves the
  view, Approve all bound to the requests it shows and never deciding a request a card decides, and requests loaded
  with Show more under the same bar and keys while the list moves; the Finished group (not counted, the outcome and its
  links, a finish marked seen only once its thread is shown, whether opened by Open thread, its address or a
  result link, a lost answer reported and marked again, a finish that came while its thread was open left for the next
  opening).
- `web/question-card.test.tsx`: one-click Approve and Deny, Reply in words, why a request came, Approve and always
  allow (the rule saved against the revision read, Undo, a rule that already allows, Undo refused after a later change,
  asking running agents to reread) and Approve and add a rule.
- `tests/browser/needs-you.spec.ts`: the view in a browser (a stalled agent's actions off there, and those of an agent
  waiting at its terminal, with the prompt's words), its live count, both
  thresholds, a hive with no project, the keyboard queue and one-click decisions on authorization requests, an open
  job and a brain's DM summary, a long DM kept at its newest message while the summary opens and a message arrives
  live, a finished job (Open thread and the mark once the thread is shown), and accessibility checks.
- `macos/Tests/HivemindKitTests/NeedsYouTests.swift`: the session report, the notices (the first answer only learns
  what waits, each new item once, what waited before the sessions and hosts were known, resolved ones withdrawn, a cut
  list, a restarted server), the notification poster (a withdrawal during the permission prompt or while adding, a
  finished job posted while Hivemind.app is in front and nothing else), malformed notices, the URLs, the host problems'
  fixed words, a stall notified once per stall and withdrawn, a prompt notified once and withdrawn, a finished job
  notified once per finish and withdrawn;
  `NeedsYouBrokerTests.swift`: the exact kill, the host retry and Wake up on the wire, through the bridge (its trust
  gate and throttle) and in the broker (only the exact, running session of that agent and project, then only its
  pane; a prompt, a turn, a shell left behind, copy mode and an unknown screen refused; Return only when the composer
  holds exactly the line; a pane switch or a session made again between steps; a repeated or late request; the log
  without the line), and `WakeScreenTests` (Codex's and Claude Code's composers, prompts, menus and turns as they draw
  them, and the composer's text); `CLIScreenPatternsTests.swift`: the build embeds the file of `src/shared`, every rule
  the reading names is in it, every fixture reads as it says (readiness, rule, the prompt's words and the login
  problem), the reading follows the data, a prompt's words are bounded, login rules decide no readiness (an agent quoting
  such words stays ready), and a login problem's words are the bottom lines that show it, each once and bounded; `ScreenFixtureTests`: the redaction (network addresses, the
  session's names), a saved fixture and its file's name;
  `PromptCheckTests.swift`: the broker's prompt check (a prompt with its words, a composer, a turn, a shell, copy mode,
  another session, an unknown host, the log naming the rule and not the screen, nothing ever typed, once a minute per
  session; an idle composer on a pane too short or too narrow to show a running turn's status reported as `pane.small`,
  a status wrapped by the pane's width read as a turn), the Debug menu's fixture, and the round that reports to the server (each result dated when its read began);
  `BrokerLaunchCheckTests` there: the launch check (a login problem, a sign-in menu's words, a prompt, a login problem a
  CLI left above its shell, an exit, a composer, copy mode, another session, an unknown host, the log naming the rule,
  the rate limit shared with the prompt check, nothing ever typed) and the round's `unjoined` reads, reported apart and
  only when the server asked; `TmuxTests.swift`: Wake up's tmux
  arguments; `HostsServiceTests.swift`: host problems and a host's retry; `RemoteHostLaunchTests.swift`: the broker's
  list reports, Wake up and a prompt check of a host's session there, and a host that cannot be listed now refusing a
  wake and an exact stop.
