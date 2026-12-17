# macOS apps

Hivemind ships two native macOS apps next to the npm package. Both are
**Apple Silicon only** (arm64); there is no Intel build. Hivemind.app needs
macOS 13 or later; Hivemind Server.app needs macOS 13.5 or later, the floor of
its bundled Node.js 24. On an Intel Mac, use the npm package instead. They are
separate so the server can keep running with no window open, and so the UI can also reach a
server you started yourself with `hivemind serve`.

| App | What it is |
| --- | --- |
| **Hivemind Server.app** | A menu-bar app with no Dock icon. It runs and supervises `hivemind serve` with its own bundled Node.js, so nothing else needs to be installed. It also runs the [terminal broker](terminal-broker.md), which keeps launched agents in tmux sessions. |
| **Hivemind.app** | The Human UI in native windows. Each window is a WebKit view of `http://127.0.0.1:<port>/`, served by the local server. |

The apps are **unsigned** for now: they carry only an ad-hoc signature (see
[Opening unsigned apps](#opening-unsigned-apps)). Developer ID signing and
notarization come in later changes.

## Hivemind Server.app

The menu shows whether the server is running, stopped or failed, the port it
listens on, and the last error line when there is one. From the menu you can:

- **Start / Stop / Restart** the server. Stop and Quit send SIGTERM, on which
  `hivemind serve` drains its connections and releases `server.lock`; the app
  sends SIGKILL if the server has not exited after 10 s.
- **Open Hivemind** launches Hivemind.app. If it is not installed, the menu
  opens `http://127.0.0.1:<port>/` in the default browser instead.
- Set the **port** (default `7420`) and the **data folder** (default
  `~/.hivemind`, passed to the server as `HIVEMIND_HOME`). Changing either
  restarts a running server on the new setting; a server you stopped stays
  stopped. **Data Folder → Show Backups in Finder** opens the daily backups.
- **Show Logs** opens the server log in Console. It also holds the server's
  [slow-query and event-loop lines](diagnostics.md).
- **Launch at Login** registers the app as a login item. When macOS wants you
  to approve it, the item reads "(needs approval)" and the app opens
  System Settings → General → Login Items.
- **Install command-line tool**: see [Command-line tool](#command-line-tool).
- **Hosts (N)**: each remote host with its status, **Reconnect** and
  **Remove…**, then **Add Host…** and **Show Hosts Log**: see
  [Remote hosts](#remote-hosts).
- **Debug → Save Screen as Test Fixture**: a running session's screen, redacted,
  as a test fixture for the CLI screen patterns, saved under
  `~/Library/Application Support/Hivemind/screen-fixtures` and shown in Finder:
  see [Screen patterns](needs-you.md#screen-patterns).

It also posts the [Needs you](needs-you.md) notifications: one macOS
notification for each new item that waits for Human (a blocked task, a
question, an agent not listening or waiting at a prompt in its terminal, a
session left behind, a host with a problem, daily backups that fail), whether
or not a Hivemind.app window is open, and none while Hivemind.app is in front. macOS asks
for permission on the first one; a refusal is respected. Clicking one opens
Hivemind.app on Needs you with `hivemind://needs-you`. To know which sessions
are still open, the app sends the server the terminal broker's session list
whenever it changes, and whether its daily backups fail
([What Server.app reports](needs-you.md#what-serverapp-reports)),
and once a minute it reads the screens of the agents the server names as
busy but quiet, for a prompt nobody answers
([Waiting at its terminal](needs-you.md#waiting-at-its-terminal)).

Once a day, while its server runs, the app backs up the data folder into a
private folder next to it (`~/.hivemind-backups`), preferring a moment when the
hive is quiet, and keeps the last 7. A status line shows **Last backup: Today
at 03:12** (or **Backing up…**), with **Backup failed: …** and what to do under
it until the next one succeeds, and **Could not remove N old backups** while
older ones could not be removed; each result is also a `[backup]` line in the
server log. While the backups fail, **Try Backup Again** runs one at once and
**Show Backups in Finder** opens the folder, and Needs you lists a **Backup**
card with a notification ([Backup](needs-you.md#backup)): a backups folder that
already holds other files, for one, is refused on every run until you empty it.
Quitting the app cancels a backup in progress and waits for it to exit. See
[Automatic backups](storage-and-backup.md#automatic-backups) and, to go back
to one, [Restoring an automatic backup](storage-and-backup.md#restoring-an-automatic-backup).

It also reads the [pull requests that tasks watch](pull-requests.md): every 2
minutes it runs `gh pr view` for each one with your own `gh` login (Hivemind
stores no token) and sends the server a summary, which tells the task's thread
what changed.

A second status line, **Terminals: …**, shows the [terminal broker](terminal-broker.md):
how many Hivemind tmux sessions run and how many are open in Hivemind.app, or
"tmux not found (brew install tmux)", or why the broker could not start. The
broker runs for the life of the app, whether or not the server does. Quitting
the app detaches every terminal open in Hivemind.app but leaves the tmux
sessions, and the agents in them, running.

The app restarts a server that crashes, waiting longer after each crash: 1 s,
doubling up to 60 s. It gives up after 8 attempts in a row, and a run that lasts
30 s resets the count. It does not retry errors that another attempt cannot
fix. The app will not start a server in these cases:

- The data folder is already owned by a live server. Its `server.lock` names a
  process that is still running.
- The port is taken.

Stop or reconfigure the other server first. The app never takes over a lock
that is still held on its own. One exception is offered, never automatic: if
Hivemind Server.app itself crashed or was force-quit, its server keeps running
and blocks the next start. When the discovery file, the lock (or port) and the
process start time all point at that old server, the menu shows **Stop Previous
Server (pid N)**; clicking it stops that process and starts a new one.

The server is the same program the npm package installs: the packed package
(`bin/`, `dist/` and the production `node_modules`) runs on the app's own Node.js
binary. The Node.js version is pinned in `macos/build.sh`.

## Hivemind.app

Hivemind.app finds the server in this order:

1. The [discovery file](#discovery-file) written by Hivemind Server.app. It is
   used only while its process is alive.
2. The port entered on the connect screen. Hivemind.app keeps it in its own
   settings, separate from the server app's port.
3. The default port `7420`.

Each is checked with `GET /api/health`. The server the discovery file names must
then also pass the [instance challenge](#verifying-the-server); only a verified
server is opened with the whole bridge. A server that answers but is not
verified (it failed the challenge, or no discovery file names it, as with a
`hivemind serve` started by hand) shows the connect screen with **This server
couldn't be verified** and an **Open without terminals** button. If nothing
answers, the window shows a connect screen too. From it you can start Hivemind
Server.app (offered when it is installed), enter another port, or retry; it
also retries by itself every 2 s. **Start Hivemind Server** launches the server
app, or, when it is already running with its server stopped or failed, asks it
to start the server. It does this by opening `hivemind-server://start` with the
server app. The server app accepts only that exact URL, and only does what its
own **Start Server** item does.

All windows share WebKit's default website data store, so they share one Human
session cookie. Links to any other host open in the default browser. The
windows only ever show pages from the local server's origin.

Native parts of the app:

- **Menus**:
  - File: New Window ⌘N, Close ⌘W.
  - View: Reload ⌘R, zoom, and toggle theme.
  - Go: Back ⌘[, Forward ⌘], Jump to… ⌘K, For You ⌘⇧I.
  - Hivemind: About, Settings… ⌘, (opens the web UI's settings menu, or the
    port field on the connect screen).
  - Help: opens the documentation.
- **Notifications**: macOS notifications are used instead of the browser's
  Notification API, and only while the app is in the background. macOS asks for
  permission on the first one, not at launch. Clicking one focuses the window
  and opens the message it refers to. System Settings → Notifications controls
  whether they are shown; the web UI's own notification toggle is hidden in the
  app. Question sets and the rest of [Needs you](needs-you.md) are notified by
  Hivemind Server.app instead, once per item.
- **`hivemind://needs-you`**: the only URL the app opens from outside, which
  Hivemind Server.app's notifications use. It shows Needs you in the frontmost
  window (or a new one); any other `hivemind://` URL is ignored.
- **Dock badge**: shows the same count as the page title: the For you messages
  plus what waits in [Needs you](needs-you.md#the-view), an unread question that
  waits there counted once. When that count is zero, it shows a dot while an
  unmuted channel or a DM has unread messages (see
  [Badges](unread-navigation.md#badges)). The window title is the page's,
  `(5) hivemind · 3 need you`.
- **Start**: when the app starts, each window it opens or restores opens Needs you
  while something waits there (the `start` command below); a route the app was
  asked to open, such as a notification's, goes there instead.
- **Window state**: macOS restores open windows when the app is reopened.

The page and the app exchange a few small messages through a WebKit message
handler named `hivemind`. `web/native-bridge.ts` is active only when that
handler exists, so a normal browser behaves exactly as before. The contract is
`macos/Sources/HivemindKit/Bridge.swift`:

- Page → app: `{type: "ready"}`, `{type: "badge", count, unread}` and
  `{type: "notify", title, body, tag, target}`, where `target` is a `#/…` route.
  Only the main frame of the local server's origin is heard.
- App → page: `window.dispatchEvent(new CustomEvent("hivemind:native", {detail:
  {command, hash?}}))` with `command` one of `jump`, `for-you`, `settings`,
  `toggle-theme`, `navigate` (with `hash`) and `start` (sent once to each window
  the app opens or restores as it starts).
- Terminals: the `terminal-*` and `sessions-*` messages and the
  `hivemind:terminal` event are described in
  [Terminal broker](terminal-broker.md#bridge-hivemindapp--page). See
  [Terminals](#terminals) for what they do.
- The page starts Hivemind Server (for **Start Hivemind Server** on a terminal
  notice) by opening `hivemind-server://start` in its main frame. The app
  cancels that navigation and does what the connect screen's button does; it is
  not a bridge message. Needs you's **Show host log** opens
  `hivemind-server://hosts-log` the same way, which the app forwards to
  Hivemind Server, and so does its **Show backups folder**
  (`hivemind-server://backups`). Needs you's **Retry** of a host is a bridge message
  (`host-retry`), which goes to the broker over its authenticated socket, and
  so is its **Wake up** of an agent that is not listening (`terminal-wake`),
  which types one line and Return into that agent's own session.

### Verifying the server

Anything can listen on `127.0.0.1:7420` while Hivemind is not bound there (not
started yet, restarting, stopped): another macOS user, or a sandboxed app that
cannot read your files. It could answer `/api/health` exactly like Hivemind, and
the page it served would get the native bridge, whose terminals run commands as
you. So Hivemind.app verifies the server before it loads the page:

1. On every start, including restarts, Hivemind Server.app makes a fresh
   256-bit random secret (`InstanceSecret`). It reaches node only in the
   environment variable `HIVEMIND_INSTANCE_SECRET`, which the server reads once
   and deletes from its environment, so agents and anything else it
   spawns never inherit it. It is also written into the
   [discovery file](#discovery-file), and never logged.
2. Hivemind.app reads `server.json` only when it is a regular file (not a
   symlink) owned by you with mode `0600`; the folder is kept at `0700`.
3. It sends a fresh 32-byte nonce to
   `GET /api/health/instance?nonce=<64 hex>`. The server answers
   `{"proof": hex(HMAC-SHA256(secret, "hivemind-instance-v1\n" + nonce + "\n" + port))}`,
   where `port` is the port the request actually arrived on, with
   `Cache-Control: no-store`. It answers 404 when it has no secret and 400 for a
   malformed nonce. The endpoint passes the same Host/Origin checks as
   `/api/health` and needs no Human session
   ([Local Human security boundary](local-human-security.md)).
4. The app compares the proof in constant time (CryptoKit). Only then does the
   page load with terminals.

A server that fails, or that only the configured or default port found (no
discovery file names it), is not trusted with terminals. The connect screen says
**This server couldn't be verified** and why, and offers **Open without
terminals**: the page then loads, notifications and the Dock badge work, but no
`terminal-*` or `sessions-*` message from that window reaches the broker. The
page gets `terminal-status` with broker `unverified` and shows that terminals
are off in this window. The window remembers the choice for that port, so a
reload does not ask again; it never grants terminals.

The app verifies again:

- on every reload (View → Reload, and when the web content process restarts);
- when the page loads a document the app did not load itself right after a
  check (the page reloading itself, back/forward): until the server is verified
  again as the same process, the page's terminal messages wait;
- whenever `server.json` changes (it looks once a second while a page shows, and
  when the app becomes active). A new process, or a new port, means a new
  document: the page is loaded again from the verified server. While the file is
  gone (the server stopped or is restarting), a verified page's terminal
  messages wait and its streams are detached, since nothing proves who answers
  on the port; the app keeps checking, and if something that cannot be verified
  answers meanwhile, the window switches to the connect screen. A window opened
  without terminals is upgraded once Hivemind Server's own server verifies.

### Terminals

Agents launched from Hivemind.app always run in **tmux sessions** that Hivemind
Server.app's [terminal broker](terminal-broker.md) owns, on a tmux server of
Hivemind's own (`tmux -L hivemind`). Your own tmux sessions are never touched.
tmux comes from Homebrew (`brew install tmux`); Hivemind never bundles it. A
browser shows none of this: it has no bridge, and the Launch sheet only says
there that launching needs the macOS app.

**Launch agent sheet.** There are two buttons:

- **Open in Terminal** starts the agent in its own tmux session and opens a
  Terminal.app window attached to it.
- **Start in background** starts the session without a window. Open it later
  from **Terminal sessions** or the agent's **Terminal** tab.

With **Resume same agents** on, they read **Open N terminals** and **Start
N in background** and launch one session per agent of the project (or of all
projects). An agent whose session is still running keeps it, even one first
launched as a new agent: the sheet says "already running" and nothing is
started again. Both buttons are disabled with
a notice while the app connects to the broker, with **Start Hivemind Server to
use terminals** (and a button that starts it) when Hivemind Server is not
running, and with **Install tmux: `brew install tmux`** when tmux is missing.
There is no launch outside tmux.

Once Hivemind Server has a [remote host](remote-hosts.md#launch), the sheet has a
**Host** field: **This Mac** (the default) or a host. A new agent starts on that
host, with its MCP; with **Resume same agents** each card has its own **Host**,
where that agent last ran ([Resume where it ran](remote-hosts.md#resume-where-it-ran)),
and the sheet's is for agents whose host is not known. **Open in Terminal** then
opens a Terminal.app window attached to a host's session over SSH, and the
Terminals sheet lists it "on <host>" and opens it in the app like this Mac's
([Sessions and terminals](remote-hosts.md#sessions-and-terminals)). A launch on a
host whose project folder is missing there asks before cloning it, with its size
and git's progress ([Launch](remote-hosts.md#launch)). With no host there is no
field and nothing changes.

**Permissions** (below Model) is the [permission profile](worker-templates.md#launch-agent)
the agent's CLI runs with: Read-only, Development or Full, whatever the
project's **Permission maximum** (Project settings), which limits brains only,
or Unmanaged, which passes nothing, as before profiles, and is what a project
starts with. The sheet remembers the pick per project, the command preview
shows what it adds, and a CLI flag that sets permissions itself is refused
beside a profile. With **Resume same agents** each card has its own
**Permissions**: a pick of its own, else **As its last launch** (the profile
its last launch started with), else **Same as above**. A running agent's
card shows the permissions its session has, and a task-bound worker's its
template's, with nothing to pick.

**After a restart.** When the Mac (or a remote host) restarted, the agents'
tmux sessions are gone. Hivemind.app then shows **N agents were running before
Hivemind stopped**, each with its open task and when that last changed, when
Hivemind last heard from it and when its session was found gone; brains and
workers with an open task are selected, idle workers are not. **Resume N agents** starts each selected one again where it ran, with
its account, its permissions and its last conversation, **Don't resume** stops offering them, and
**Not now** asks again later ([Restart recovery](terminal-broker.md#restart-recovery)).

**Advanced launch options** have an **Environment variables** field for any
software: one `NAME=value` per line (for example `NO_COLOR=1` or
`TOOL_CONFIG_CONTENT={"snapshot":false}`), blank lines and `#` comments
skipped, the value taken literally after the first `=` (one pair of matching
quotes around it is dropped). A name set twice keeps its last value, with a
warning under the field. Names the shell, the terminal or Hivemind own (`PATH`,
`HOME`, `TERM`, `TMUX`, `LD_*`, `DYLD_*`, `HIVEMIND_*` and the rest of the
[denylist](terminal-broker.md#launch-environment)) are refused, as are more than 32 variables, a value over 8 KiB
or 32 KiB in all; the sheet names the line and the variable, never the value,
and offers no launch until it is fixed. The text is remembered
per software in this browser (the sheet says so under the field, with a
reminder not to put secrets there) and comes back when that software is chosen
again. The command preview shows the variables before the command, each single-quoted
(`cd -- '<path>' && NAME='value' codex …`; for Claude, after Hivemind's settings
step); a launch sends them beside the
command, and the broker hands them to the new session through a
private file, loaded before the `cd`, never on a command line or in
tmux's environment
([Launch environment](terminal-broker.md#launch-environment)). **Resume same
agents** gives each agent the variables kept for its software: the field's
for the Software field's, and for a card that chooses its own **Software**, the
ones last entered with that software. One whose session is still running keeps
the environment it started with.

Each session is named `hm-<project>-<agent>`, or `hm-<project>-new-<n>` for a
new agent whose name is not known yet. It starts in the workspace folder and
runs the command the sheet previews, in a login `zsh`, then stays open in
a login shell after the agent exits. The session's shell carries
`HIVEMIND_TMUX_SESSION=<name>`, which the agent's `hivemind mcp` reports on
join; the UI maps agents to sessions by that label
([Terminal session label](agent-connection.md#terminal-session-label)).

**In the app:**

- **Terminal sessions** (above **Launch agent** in the sidebar, with the number
  running) opens **Terminals**: one row per tmux session of the current project,
  with the agent it maps to (avatar, name, role and seniority), the session
  name, its state (**Running**, **Waiting to join** while no agent has joined
  from it, **Reconnecting** while Hivemind Server is away, **Ended** when its
  pane is dead), start time and attached clients. **Open** shows the session in
  an in-app terminal (the row stays highlighted once you go back),
  **Terminal.app** attaches a Terminal.app window, and the row's **⋯** menu has
  **Copy attach command** (`tmux -L hivemind attach -t <name>`) and
  **Terminate**, which ends the session and everything in it after a
  confirmation. **Terminate all** ends every session of the current project
  after one confirmation (other projects' sessions are not touched). Both end
  each session exactly as it was listed when you confirmed: one that another
  session replaced under its name meanwhile is not ended, and a session just
  started on a remote host waits until that host's list has it. And
  **Launch agent** opens the Launch agent sheet. A session belongs to the
  project its launch recorded (`@hivemind_project`), else to its agent's; the
  footer counts the other projects' sessions, and **Show all projects** lists
  them under their project's name.
- A DM with an agent whose session is running has a **Terminal** tab with the
  same in-app terminal.
- Roster rows show a small terminal icon for an agent with a running session.

The in-app terminal is xterm.js, loaded only when a terminal is first shown. It
takes typing, paste, Ctrl+C and resizes, and keeps tmux's scrollback (50,000
lines). Dragging selects text, and letting go copies it to the Mac's clipboard;
Option+drag selects in the terminal itself, for **⌘C**
([Copying](terminal-broker.md#copying)). A Terminal.app window and any number
of in-app terminals can show one session at once; the one typed in last sets
the size. On a touch screen a row of Esc, Ctrl, Tab, ^C and arrow keys is shown.
Reloading or closing the window detaches its in-app terminals; the sessions
keep running.

**Open in Terminal** writes a `.command` script (mode `0700`) into a private
folder (`0700`) under the user's temporary folder, `$TMPDIR/Hivemind/terminal/`,
and opens it with Terminal.app, as if you had double-clicked it. The script
deletes itself (`rm -f -- "$0"`), sets the window title and runs
`exec tmux -L hivemind … attach-session -t =<name>`. The app builds that line
itself; the page never supplies what the script runs. Opening a file with
Terminal needs no Apple Events, so macOS does not ask for Automation permission.
Closing the window detaches it; the session keeps running.

Processes in the sessions are started by Hivemind Server.app, so macOS privacy
prompts (for example for the Documents folder) name **Hivemind Server**.

An ad-hoc signed app is identified by its exact build, so a rebuilt Hivemind
Server.app loses those grants. Agents then fail in a protected folder:
`ls: .: Operation not permitted`, or brew's "The current working directory must
be readable". Turn **Documents Folder** back on for Hivemind Server in System
Settings → Privacy & Security → Files and Folders. If it is already on, run
`tccutil reset SystemPolicyDocumentsFolder com.maxcorrads.hivemind.server` and
allow the prompt on the next launch. To keep grants across rebuilds, build with
`HIVEMIND_CODESIGN_IDENTITY` set to a signing identity from your keychain
([Building from source](#building-from-source)).

#### Security note

By the user's choice there is **no confirmation dialog** for a launch: one click
starts the sessions and runs the commands. The flip side is that any script
running in the Hivemind page could do the same. The app hears terminal messages
from the page of the local server it connected to, and that server serves the
page, so an XSS in the web UI or a compromised local server could start
sessions running commands of its choosing, as you, read their output, type into
them or terminate them. This is accepted because the page is Hivemind's own UI,
trusted as the UI itself is. What limits this:

- The app accepts terminal messages only from the main frame of the pinned
  loopback origin (`http://127.0.0.1:<port>` of the server it connected to),
  never from another origin or an iframe, and only once that server has
  [proved](#verifying-the-server) it is the one Hivemind Server.app started. A
  process that took the port while Hivemind was not bound gets no terminals.
- Every message is checked strictly and dropped as a whole if any part is off:
  at most 24 launches, each with a project slug, an agent name of at most 64
  characters or none, a command that is non-empty, at most 8 KiB and without NUL
  bytes, a title of at most 200 characters and an absolute folder (`/…` or
  `~/…`). The broker checks everything again, and refuses a launch whose tmux
  command would pass 15 KiB (tmux itself stops at about 16 KiB).
- A launch's environment variables follow the
  [same rules as the sheet](terminal-broker.md#launch-environment) (at most 32,
  shell names off the denylist, values of at most 8 KiB without control
  characters, 32 KiB in all); anything else drops the message. No value
  reaches a command line or a log.
- The app takes at most one `terminal-launch`, one `terminal-open` and one
  kill (`terminal-kill` or `terminal-kill-exact`) per second per window, each
  counted on its own, and answers a refused one with an error. **Terminate all**
  is one `terminal-kill-exact` naming up to 24 sessions (each checked, with its
  host and creation time), which the app kills one after another and counts
  once, so none is refused or dropped by the throttle.
- Streams belong to the page that attached them: another page load in the
  window detaches them, and input goes only to a stream the page attached.
- `.command` scripts are created exclusively in a folder only you can read, and
  delete themselves when Terminal runs them; ones Terminal never ran are
  removed after a day.
- The broker's token and its `0600` socket keep out other users and apps that
  cannot read your files; the page never sees the token.
- The Node server has no terminal API at all, so a client that only talks HTTP
  to it (another app, a browser tab, an agent) cannot reach a terminal; only a
  page loaded in Hivemind.app can. See the
  [broker's security notes](terminal-broker.md#security-notes).

The page itself is the local server's own UI. The protections that keep other
code out of it, and so out of this feature, are the ones in
[Local Human security boundary](local-human-security.md).

### Debugging the page

To debug the page, run
`defaults write com.maxcorrads.hivemind webInspector -bool true` and reopen the
window: it can then be inspected from Safari's Develop menu (macOS 13.3+).

## Remote hosts

A remote host is a second Mac on the local network, reached with SSH, where
Hivemind runs brains and workers ([Remote hosts](remote-hosts.md); step by step in
[Running agents on a second Mac](remote-hosts-guide.md)): launched,
listed, attached and stopped from Hivemind.app as this Mac's are. **Hosts → Add Host…** takes a name, the SSH
destination (`user@mini.local`, or a `Host` from `~/.ssh/config`) and optional
extra forwards in `ssh` syntax (`-R 1080 -L 5432:db.internal:5432`). The host
needs SSH key login without a password and a known host key: Hivemind never
prompts.

For each host the app keeps one SSH connection for as long as it runs,
reconnects it with backoff (2 s doubling to a minute, forever) when it drops,
and installs its own Node.js and server package on the host over that connection
when the host does not have this version yet. The menu shows each host as
online, connecting, offline (with ssh's reason and the next retry), or online
with the runtime being checked, copied or failed. **Reconnect** opens a new
connection at once; **Remove…** closes it and forgets the host, leaving
anything running there alone.

While at least one host exists, the server runs a second, agent-only listener
on `127.0.0.1:7422` (`--agent-port`), which each host's connection forwards to.
Adding the first host and removing the last one restart the server once for it.
With no host there is no listener, no SSH connection and nothing sent to the
server about hosts.

## Files and locations

| What | Where |
| --- | --- |
| Server data (messages, uploads, `server.lock`) | `~/.hivemind/`, or the data folder chosen in the menu |
| Daily backups ([automatic backups](storage-and-backup.md#automatic-backups)) | `~/.hivemind-backups/` (`0700`), or `<data folder>-backups/`: one folder per backup, the last 7 |
| Discovery file | `~/Library/Application Support/Hivemind/server.json` (`0600`, in a `0700` folder) |
| Server log | `~/Library/Logs/Hivemind/server.log`, rotated at 5 MB with 3 old files kept |
| Terminal broker log | `~/Library/Logs/Hivemind/broker.log` |
| Terminal broker socket and token | `~/Library/Application Support/Hivemind/broker.sock` (`0600`) and `broker.token` (`0600`), new on every broker start |
| Hivemind's tmux config | `~/Library/Application Support/Hivemind/tmux.conf`, rewritten on every broker start |
| Session record ([restart recovery](terminal-broker.md#restart-recovery)) | `~/Library/Application Support/Hivemind/sessions.json` (`0600`): the Hivemind sessions that run and the ones a restart took, with their agent, host and account id; no command or secret |
| App settings | Each app's own preferences (`com.maxcorrads.hivemind`, `com.maxcorrads.hivemind.server`) |
| Open in Terminal scripts | `$TMPDIR/Hivemind/terminal/`, each deleted when Terminal runs it |
| Remote hosts ([remote hosts](remote-hosts.md#hosts)) | `~/Library/Application Support/Hivemind/hosts.json` (`0600`) |
| Host connections' control sockets | `~/Library/Application Support/Hivemind/ssh/` (`0700`), or `/tmp/hivemind-ssh-<uid>/` when that path is too long for a socket |
| Host connections log | `~/Library/Logs/Hivemind/hosts.log` (**Show Hosts Log**) |
| Needs you log (failed reports and polls, retried) | `~/Library/Logs/Hivemind/needs-you.log` |
| Pull request watches log (refused or lost posts, skipped watches) | `~/Library/Logs/Hivemind/pull-requests.log` |
| Remote runtime, on each host | `~/Library/Application Support/Hivemind/remote/<version>/` there (`0700`) |

Versions that had remote access for the removed iPhone and iPad app also left
`~/Library/Application Support/Hivemind/devices.json`,
`~/Library/Logs/Hivemind/gateway.log`, a login Keychain item labelled "Hivemind
Server remote access" and the `remoteAccess` and `remoteAccessPort`
preferences. Nothing reads them any more; you can delete them.

Backup and restore of the data folder work the same as for any other server:
see [Storage, backup and restore](storage-and-backup.md). Stop the server from
the menu before copying the folder. The daily backups hold the database, not
the attachment files.

### Discovery file

While its server runs, Hivemind Server.app writes `server.json`: a new file
created with mode `0600` and renamed into place, in the app-support folder it
keeps at `0700`. It removes the file when the server stops.

```json
{ "home": "/Users/you/.hivemind", "instanceSecret": "<64 hex characters>", "pid": 12345, "port": 7420, "startedAt": "2026-01-01T09:00:00Z", "version": "0.5.0" }
```

`instanceSecret` is the server's per-start secret for the
[instance challenge](#verifying-the-server); keep the file private. Hivemind.app
refuses a `server.json` that is a symlink, not a regular file, not yours, or not
mode `0600`. Clients use the file only while `pid` is alive and fall back to the
configured port otherwise, where a server is found but never verified. The Human
session still comes from the browser flow described in
[Local Human security boundary](local-human-security.md).

## Command-line tool

**Install command-line tool** writes a small `hivemind` shell script. It runs
the app's bundled Node.js on the bundled CLI, so `hivemind doctor` and the
other commands work without installing Node or the npm package. There are two
destinations to choose from:

- `/usr/local/bin/hivemind`. If that folder is not writable for you, macOS asks
  for an administrator password, and only when you click the menu item.
- `~/.local/bin/hivemind`. No password is needed; the folder must be on your
  `PATH`.

The app asks before replacing a `hivemind` it did not write (for example the
npm package's link). The script points at the app's current location. If you
move or delete the app, the script says so; install it again from the menu.
While the app's server runs, the script follows its port and data folder from
the discovery file, unless `HIVEMIND_URL` or `HIVEMIND_HOME` is already set.

## Security model

The apps do not change the [Local Human security boundary](local-human-security.md):

- The server still listens on `127.0.0.1` only, and there is no account
  system.
- Hivemind.app loads the UI from `http://127.0.0.1:<port>/`, never from `file://`
  or a custom URL scheme. The Human session therefore passes the same exact
  Origin/Host checks as in a browser. The app does not add or weaken any server
  check.
- The app's App Transport Security exception allows plain http to local network
  addresses only (`NSAllowsLocalNetworking`).
- The health check and the instance challenge the apps make use a cookie-less
  session. They never touch the Human session in the windows.
- Hivemind.app gives a page its terminals only once the server has
  [proved](#verifying-the-server) it is the one Hivemind Server.app started, so
  a process that took the port while Hivemind was not bound cannot use them.
- **Terminals**: the page can start agents in tmux sessions without asking,
  and read and type into them, so whatever controls the page (an XSS, or a
  compromised local server, which serves it) can too; see the
  [security note](#security-note). The
  terminal broker listens only on a Unix socket only you can reach, and checks
  a token on every connection ([Terminal broker](terminal-broker.md#authentication)).
- `hivemind-server://start` can be opened by any app or page (a browser asks
  first). It only starts the server, as the menu's **Start Server** does.
  `hivemind-server://hosts-log` only opens the Hosts log, as the menu's **Show
  Hosts Log** does, `hivemind-server://backups` only shows the backups folder in
  Finder, as **Show Backups in Finder** does, and `hivemind://needs-you` only
  shows the Needs you view in Hivemind.app. No URL reconnects a host, ends a
  session or runs a backup: reconnecting and ending go through the broker's
  socket, and **Try Backup Again** is in the menu only.

- **Pull request watches**: Hivemind Server.app runs `gh pr view` under your
  `gh` login for the pull requests tasks watch, only for a listed watch whose
  id, repository and number it checked and whose repository is a git remote of
  the project's worktree, with an environment of its own and no token from the
  app. Only a summary of each read reaches the server; see
  [Pull request watches](pull-requests.md#security-notes).

Anything that can already talk to the local server can still do so, exactly as
before; see the threat model in the security document.

## Opening unsigned apps

The zips on the GitHub release are ad-hoc signed and not notarized, so Gatekeeper
blocks the first launch. After unzipping, move the apps to `/Applications`. Then
either:

- Control-click (or right-click) the app, choose **Open**, then **Open** again.
  On macOS 15 and later, open **System Settings → Privacy & Security** after the
  first blocked launch and click **Open Anyway**.
- Or remove the quarantine attribute that the browser set when downloading:

  ```bash
  xattr -dr com.apple.quarantine "/Applications/Hivemind.app" "/Applications/Hivemind Server.app"
  ```

Compare the downloads with `SHA256SUMS.txt` from the same release, and with the
GitHub build provenance (`gh attestation verify <zip> --repo maxcorrads/hivemind`),
before bypassing Gatekeeper.

## Building from source

To rebuild and replace a running local install in one step (backup, restart, health check), use `npm run deploy:local`; see [Updating a local install](guide.md#updating-a-local-install).

You need Xcode (Swift 6) and the repo's normal Node.js/npm setup
(`npm ci`). From the repo root:

```bash
HIVEMIND_CODESIGN_IDENTITY="Developer ID Application: Name (TEAMID)" ./macos/build.sh
                                # sign with a keychain identity, so privacy grants survive rebuilds
./macos/build.sh                # both apps into macos/dist/
./macos/build.sh --ui-only      # only Hivemind.app
./macos/build.sh --server-only  # only Hivemind Server.app
./macos/build.sh --skip-node    # server app without Node.js: faster, but it cannot run a server
```

The script:

1. Builds arm64 release binaries with SwiftPM.
2. Renders the app icon from `web/public/icon.svg`.
3. Packs the server with `npm pack`. This runs the normal production build of
   `dist/web` and `dist/node`. The script then installs the production
   dependencies from `package-lock.json` without install scripts.
4. Downloads the official Node.js release for `darwin-arm64`. The tarball is
   checked against the SHA-256 pinned in the script and against the release's
   `SHASUMS256.txt` (fetched again once if a cached copy does not list it).
5. Writes `Info.plist` (bundle identifiers from `HivemindKit/Identity.swift`,
   which the apps also use to find each other; `LSArchitecturePriority` arm64
   and `LSRequiresNativeExecution`, so macOS never offers Rosetta; for the
   server app also the folder privacy strings macOS shows when an agent in one
   of its tmux sessions reaches a protected folder) and signs
   both bundles ad-hoc. It checks with `lipo -archs` that every executable is
   arm64 only.
6. Runs only `node bin/hivemind.mjs --help` from the bundle, and only on an
   Apple Silicon Mac.

Downloads are cached in `macos/.cache/` and bundles land in `macos/dist/`; both
are gitignored. Nothing in the build starts a server or opens an app.

To upgrade the bundled Node.js, change `NODE_VERSION` and `NODE_SHA256_ARM64`
in `macos/build.sh` together. Take the checksum from
`https://nodejs.org/dist/<version>/SHASUMS256.txt`.

The Swift code lives in `macos/`:

- `HivemindKit` holds all the logic that can be tested without AppKit, a network
  or a child process, the terminal broker's included.
- `HivemindApp` and `HivemindServerApp` are thin app shells over it.

Its tests use fake processes, a fake tmux and fake PTYs, and never start node or
tmux, open a PTY or a socket, with one exception: `TmuxClipboardTests` runs the
installed tmux, on a server of its own with its socket in a temporary folder
(never `-L hivemind`), with clients attached in PTYs, to check what tmux sends
them as OSC 52 ([Copying](terminal-broker.md#copying)). It is skipped where
tmux is not installed.

```bash
swift test --package-path macos
```

CI runs those tests and `./macos/build.sh` on every PR in the `macOS apps` job.
The job uploads both bundles as zipped workflow artifacts. Each release attaches
`Hivemind-macOS-<version>.zip` and `Hivemind-Server-macOS-<version>.zip`, lists
them in `SHA256SUMS.txt` and records build provenance for them. See
[Development and releases](development.md).

## Later

- Developer ID signing and notarization. Node.js will need the hardened runtime
  with JIT entitlements.
- Connecting Hivemind.app to a Hivemind Server on another Mac.
- An iPhone and iPad app. An earlier version had one, with a remote gateway in
  Hivemind Server.app; it was removed and may come back.
