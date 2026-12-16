# Needs you

**Needs you** is one view of what waits for Human, in every project, next to what is running there. It replaces asking
agents for status: blocked tasks, questions, agents that stopped listening, sessions left behind and remote hosts with a
problem come to you, in the app and as macOS notifications.

The server computes it from task, agent and message state, and from what Hivemind Server.app reports about its hosts
and the terminal broker's sessions. No model is called and no token is spent.

## The view

**Needs you** is at the top of the sidebar, with a count of everything that waits. It is the same in every project's
sidebar, and there before the first project too: the view spans all projects (`#/needs-you`), and a host problem can
need you in a hive with no project yet. The count updates live, and so does the view: it has no Refresh. When nothing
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
Authorizations, Questions, Blocked, Not listening, Disconnected and Hosts. The server counts the question sets beyond
those listed inline by kind (`moreAuthorizations`), so a project's only authorization request has its chip before it
is loaded. Picking a project shows everything again, and a kind that leaves the view takes its chip with it for good.
Changing the order or a filter loses nothing a card holds: a draft answer, a request on its way, a confirmation and
the pause after Wake up or Retry are kept by the item (its question set, its session, its host).

**By project** has a group per project with something waiting, the project in the sidebar first. **All, oldest first**
lists every item of every project in one list, each card naming its project, and then what runs in each project.
Hosts come after what waits in the projects, in one card. Projects where work runs and nothing waits are named in one
line (**Running, nothing waits: Beta (1 active task, 2 agents online)**), each a link to its Tasks view; a project with
neither is left out.

Each project's header is **one line**: what runs there (the active tasks, paused ones counted apart, and the brains
and workers online), a link to the project's Tasks view; then the newest checkpoint saved by a worker of an open task:
when, by whom, the task it belongs to (a link to its thread) and its next action. A checkpoint saved before its task
was revised or reassigned says so, since its next action may no longer hold; the task is named as it is now, and its
link's tooltip gives the objective the checkpoint was saved for. An agent still marked online but silent for longer
than the threshold (a server that slept or restarted) is not counted: it is listed as disconnected.

Then **what waits for you**, oldest first. Each card has a thin stripe in its kind's colour (the colour of its label)
and its time right after the label: *Blocked for 52m*, *Not listening for 12m*, *Host 25m ago*, *Atlas asked 14m
ago*. Each has one primary action (**Open thread** for a blocked task, **Approve** or **Submit** for a question, **Wake
up**, **Resume…**, **Retry**), drawn as such among the others.

| Item | When it is listed | Actions |
| --- | --- | --- |
| **Blocked** | A worker blocked its task (`task_event` with `block`). The card says what the worker needs, in its words, and why when the worker named a reason, as a chip (*Blocked · Permissions*). A worker that gave no words reads "*Forge blocked without saying why. Open the thread to see what it was doing.*" | **Reply to <worker>…** posts one line in the task thread, addressed to the worker (it wakes it; the brain reads it in the same thread); sending the same words again after a failure posts them once. **Open thread**, **Ask <brain>** (opens the brain's DM with a link to the task in the draft; nothing is sent). A permission block shows the project's **permission maximum** with **Change…** (Project settings); an authorization block shows the project's **authorization rules** with a link to them. |
| **Question** | An agent asked a [question set](questions.md) that is still open. An [authorization request](authorization-rules.md) is labelled **Authorization**, and reads as the action, small, over the agent's request. A set asked in a task thread names the task (its objective opens the thread) and the brain it is from: *Task Ship the importer · task from Atlas*. | Answer it on the card, or **Open thread**. The set sits flat in the card, at its full width, with no frame or state label of its own. An authorization request takes one click (see [Deciding authorization requests](#deciding-authorization-requests)). Each project lists its oldest 20 sets inline; **Show more** loads the next ones, answerable the same way, each in its place by age (in its project, and in the one list). Under a chip, the line says how many of that kind are left to load. For you lists an open set in one line (**Forge asks for authorization · Answer in Needs you**); its full card is here and in its thread. |
| **Not listening** | A brain or worker is online, mail waits for it, and it has no `wait` in flight: its activity is *stalled* (the roster shows it too), for longer than the threshold (10 minutes unless you choose another). Hivemind marks an agent stalled once its mail has waited 5 minutes with no `wait` and no other request from it; when its CLI reported that its turn ended (Codex after each turn, Claude Code when its Stop hook let the turn end), a minute after that turn or the mail, and the card is listed at once ([Keeping agents listening](agent-connection.md#keeping-agents-listening)). Its `wait` may have been interrupted (a CLI's MCP host that restarted), or its CLI may sit at a prompt. It still looks online, since its MCP process keeps sending heartbeats, but nobody reads its mail. The card says how many messages wait, since when, and its session. | **Wake up** types one line into the agent's own session, then Return, asking it to call `wait`: only while its CLI waits at its prompt, with nothing on screen asking a question. **Open terminal** shows the session, to see what the agent is doing first. **Resume…** stops that session, then opens Launch agent on its host, which looks up the agent's last conversation and the account that holds it. **Open agent** opens the agent panel. **Stop session…** only ends the session. |
| **Disconnected** | The terminal broker lists a session whose agent has not been seen by Hivemind for longer than the threshold (6 hours unless you choose another). The CLI may have exited and left its shell, or hung. The card says what the agent leaves behind: its open tasks (up to three by name, each a link to its thread, the rest counted), for a brain those it delegated and whose results it reviews too (**delegated · waiting for its review**), and the mail queued for it: exactly, or **at least** so many when the inbox could not count it all, and never "no mail" when it could not count any. | **Open terminal** shows the session. **Resume…** stops the stale session, then opens Launch agent to resume the same agent on the host the session ran on. **Open agent** opens the agent panel. **Stop session…** only ends the session. |

Hosts belong to no project. Every host with a problem is in one card, after what waits in the projects, each with its
own **Retry**; where hosts are set up, and **Show host log**, are said once:

| Item | When it is listed | Actions |
| --- | --- | --- |
| **Host** | A [remote host](remote-hosts.md) cannot be reached, its Hivemind runtime failed to install, or the broker cannot list its sessions, for at least 2 minutes (a short drop raises nothing). The card says what went wrong in fixed words (the connection timed out, the login was refused, the sessions could not be listed…); ssh's and tmux's own lines, which can name the host's address, a user or a path, stay in Hivemind Server's Hosts log. | **Retry** retries this host only: a failed list is asked again over the connection the host has, a host that cannot be reached or whose runtime failed reconnects (as its **Reconnect** in the Hivemind Server menu does). **Show host log** opens the details. Hosts are set up in the Hivemind Server menu, under **Hosts**. |

Resume, Stop session, Wake up, Open terminal and Retry need Hivemind.app; in a browser the view shows the same items,
with Stop session, Wake up, Open terminal and Resume disabled, each saying why, and no Retry.

### Agent actions

Needs you's cards, the [agent panel](guide.md#the-agent-panel) and [restart recovery](terminal-broker.md#restart-recovery)
offer one set of agent actions, under the same labels and in the same order: **Open terminal** · **Resume…** ·
**Open agent** · **Stop session…**, the destructive one last. An agent that is not listening has **Wake up** first; the
panel adds **Message**, and has no Open agent since it is that agent's panel.
They are one implementation (`web/session-actions.tsx`): the same rules, the same confirmation and the same stop.
Restart recovery, whose sessions are gone, offers **Resume** (that agent alone, where it ran, with its account and
its last conversation, as **Resume N agents** does) and **Open agent** on each row, and says once under the list that
Open terminal and Stop session are not offered because those sessions ended.

An action that cannot run now is disabled, and the reason is written under the buttons, not only in a tooltip, one
line per reason naming the actions it holds back: **Open terminal, Stop session: only in Hivemind.app, which has the
terminal broker.** The reasons are the same everywhere: Hivemind.app only, the terminal broker not connected, no
terminal session known for the agent, the broker not listing the session running, or not as the agent's, a session of
the agent still running (Resume), a task-bound worker (its session ends when the worker is removed, from its agent
panel: Stop session, and Resume while its session runs), and a removed or archived agent.

- **Resume** needs Hivemind.app's broker. While the broker lists the agent's session running, Resume stops it first,
  after the confirmation below, as Stop session would, and needs what Stop session needs; another session of the same
  name holds it back. An agent online with no session Hivemind knows runs somewhere else, so Resume is off rather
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
  another host, turns it off. The sheet closes when the broker no longer lists
  that session so: a session replaced under the same name never receives what you type for the old one.
- **Resume** of an agent that is not listening needs its session to be stopped first, since the agent still runs
  there: it is the Disconnected card's Resume (the same confirmation and checks), and needs the broker to list the
  session as the agent's. Without a session Hivemind knows of (an agent started outside Hivemind's terminals), the card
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
offline, is archived or removed, a disconnected agent reconnects or its session ends, the host is fine again.

### The thresholds

At the end of the view:

- **Show an agent that is not listening (mail queued, no wait in flight) here after** 2, 5, 10 (the default), 30 or 60
  minutes. It counts from when Hivemind marked the agent stalled, itself 5 minutes after the mail or the agent's last
  request: with 10 minutes, an agent is listed about 15 minutes after it stopped listening.
  The threshold is for an agent that may still be at work without calling Hivemind (a long build): one whose last
  activity was a finished turn, as its CLI reported it ([Keeping agents listening](agent-connection.md#keeping-agents-listening)),
  is not working, so it is marked stalled a minute after that turn or its mail, whichever is later, and listed at once.
  One already marked stalled by the 5 minutes whose turn then ends is listed once that minute has passed too, not as
  the turn ends. An agent launched from Hivemind with Codex is listed that way about a minute after it stopped listening; a Claude Code
  agent is sent back to `wait` by its Stop hook first, and listed that way only when it ends its turn again.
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
  went wrong, in fixed words.
- **Once per item.** Each item has an id that changes only when the item happens again: a task blocked a second time,
  an agent that listened again and stopped again, an agent that reconnected and left again, a host that failed again.
  The items that already waited when Hivemind Server started are not notified: you see them in the view. That holds
  for disconnected sessions and host problems too, which the server only learns once Hivemind Server has reported its
  sessions and hosts: until then their absence is not taken for a resolution, and once they are known, those already
  there are not new.
- **A stall is what the running server saw.** Whether an agent has a `wait` in flight lives in the server's memory, so
  a server restart forgets it (and a turn its CLI reported ending): the stall's notification is removed, and an agent
  still not listening is marked stalled again 5 minutes after the restart, listed once the threshold passes, and
  notified again as a new stall.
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
    "projects": [ { "project": { "id": "…", "slug": "alpha", "name": "Alpha" }, "moreQuestions": 0, "rules": { "revision": 0, "count": 0 },
      "running": { "tasks": 2, "paused": 0, "brains": 1, "workers": 2,
        "checkpoint": { "taskId": "…", "channelId": "…", "workerName": "Forge", "objective": "…", "nextAction": "…", "savedAt": 0,
          "stale": false } },
      "items": [
        { "kind": "blocked", "id": "blocked:<task id>:<block revision>", "since": 0, "needed": "…", "reason": "permission",
          "task": { "id": "…", "channelId": "…", "objective": "…", "revision": 5 },
          "worker": { "id": "…", "name": "Forge" }, "brain": { "id": "…", "name": "Atlas" } },
        { "kind": "question", "id": "question:<message id>", "since": 0, "message": { "…": "the set's message" },
          "task": { "id": "…", "channelId": "…", "objective": "Ship the importer", "brain": { "id": "…", "name": "Atlas" } } },
        { "kind": "stalled", "id": "stalled:<agent id>:<stalled since ms>", "since": 0, "agent": { "…": "…" }, "queued": 2,
          "session": { "name": "hm-alpha-atlas", "host": null, "createdAt": 0 } },
        { "kind": "disconnected", "id": "disconnected:<agent id>:<last seen ms>", "since": 0, "agent": { "…": "…" },
          "session": { "name": "hm-alpha-quill", "host": null, "createdAt": 0 } } ] } ] }
  ```

  A `blocked` item's `reason` is the block's reason when the worker named one (`authorization`, `permission`,
  `environment`, `decision`, `other`). A `question` item's `task` is the task whose thread the set was asked in, with
  its objective and the brain that assigned it; absent for a set asked elsewhere. A project's `rules` are its
  authorization rules in brief: their revision and how many there are (0 when none, so every merge, push and PR comes
  to you). A `stalled` item's `since` is when the server marked the agent stalled, `queued` how many messages wait for it, and
  `session` the session matched as a disconnected agent's is (below), or null when none is known.
  `count` is every project's items and unlisted questions, plus the hosts. `revision` changes whenever anything the
  view shows changes (a host's message, a project's name, a session's host as much as an item that comes or goes), and
  whenever the set of open question sets changes; never with time alone. A new server starts a new series.
- More question sets of a project: `GET /api/ui/questions?project=<slug>&afterSeq=<seq of the last listed set>`. Each
  item has the same `task` as a `question` item.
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
  nothing); `sessionsKnown` and `hostsKnown` whether the server holds Server.app's session list and host catalog yet (a
  server with no agent listener knows it has no host: Server.app runs one while it has a host).
  With `after` the revision the caller holds, the answer waits (up to `timeoutMs`, at most 30 000) until the view
  changes; with any other revision, or none, it is answered at once.
- `PUT /api/launcher/sessions`: see above.

The server recomputes the view (coalesced) after task, question, agent, channel and project events (an agent's activity
changing is an agent event: a `wait` that starts or ends, mail that queues or drains), on every report from Server.app,
and on its 15-second sweep, which first sweeps the agents' activity and catches thresholds that pass with time alone.

## Storage

The thresholds are the one row of `needs_you_policy` (migration 55; `stalled_after_ms` from migration 57, null until
set); without a row, or with a null, the default applies. Everything else is computed: the view is not stored, the
sessions and host problems Server.app reports live in the server's memory, and so does each agent's activity. For the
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
  and their grace period, notices (every open set, the active ids, the known catalogs) and their order and bound, the
  revision and its events (also on a change of what is shown alone), the HTTP routes, the launcher endpoints and their
  long poll, and the running server's recomputation.
- `src/server/supervision.test.ts`: the episodes Needs you records (listed, left, interrupted by a restart, waiting for
  Server.app's evidence) and the wake-ups (docs/supervision.md).
- `src/server/services/agent-activity.test.ts`: the stall Needs you reads, and since when the agent was quiet, without
  moving the projection, and with one start from its first read; a finished turn's minute, also after the five
  minutes, taken back by anything after it (a join too); a join with another session key starting afresh (the
  superseded wait's end fenced out, the old session's turn forgotten); and `POST /api/agent/turn-ended`.
- `src/mcp/session-hooks.unit.test.ts` and `src/mcp/session-hooks.test.ts`: Claude Code's Stop hook (blocked once per
  new mail: not again for a redelivery or a repeated join) and Codex's notify (its own `notify` read past dotted keys,
  with empty arguments) ([Keeping agents listening](agent-connection.md#keeping-agents-listening)).
- `web/terminal.unit.test.tsx`: a wake's token and time per request, its outcome, and no answer in time.
- `src/server/migrations/runner.test.ts`: migration 57 keeps a saved disconnected threshold and leaves the stalled one
  unset.
- `web/needs-you.test.tsx`: the mounted app on a real hive in Hivemind.app: the sidebar count, every card and its action
  (Retry of one host, Show host log, an inline answer, Open thread, Stop and Resume of the exact session through the
  broker, a confirmation that goes stale, the broker's refusal, a session launched as a new agent, Resume on the
  session's host; a stalled agent's one-click Wake up with its line, token and time, a prompt's refusal, the broker's
  refusal, sent and typed-but-not-sent, the pause, a replaced or ambiguous session, its Resume with the conversation
  looked up in Launch agent, Open terminal, and why each is off without a session, each click recorded with its outcome),
  Statistics, each card's tone, time and one primary action, the empty state
  said once, both thresholds and their saved confirmation (beside the value saved when the view cannot reload, and
  put back after a failed save), an empty hive with a host problem, an event during
  a snapshot fetch, and live updates; the keyboard queue (j, k, a, d, o, the focus handed on when a card is resolved or
  leaves), Approve all (one decision per request), a blocked card's reason, fix, reply to its worker and Ask <brain>,
  a block without words, the project without rules, and Approve and always allow with its notice kept at the top; a
  held key that decides one request only, a decision landing while Human types elsewhere and a field that leaves the
  view, Approve all bound to the requests it shows and never deciding a request a card decides, and requests loaded
  with Show more under the same bar and keys while the list moves.
- `web/question-card.test.tsx`: one-click Approve and Deny, Reply in words, why a request came, Approve and always
  allow (the rule saved against the revision read, Undo, a rule that already allows, Undo refused after a later change,
  asking running agents to reread) and Approve and add a rule.
- `tests/browser/needs-you.spec.ts`: the view in a browser (a stalled agent's actions off there), its live count, both
  thresholds, a hive with no project, the keyboard queue and one-click decisions on authorization requests, and
  accessibility checks.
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
