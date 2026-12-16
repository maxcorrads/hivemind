# Terminal broker

Agents launched from Hivemind run in **tmux sessions**. Hivemind Server.app runs
a **terminal broker** inside its own process. The broker owns a dedicated tmux
server and the PTYs attached to it, and it serves clients over a small,
versioned JSON protocol. Hivemind.app is its client. It relays the
broker to the page (the Launch sheet, the Sessions panel and the in-app
terminal) through the WebKit bridge.

The Node server never runs a command or touches a terminal. It stores the
session name an agent reports on join as a label (`agent.terminalSession`),
and queues template-based launch requests for Hivemind Server.app. It also
serves the page that drives the terminals, so it is trusted as the UI is; see
[Security notes](#security-notes) and [Launcher channel](#launcher-channel).

## Launcher channel

Hivemind Server.app's `LauncherService` consumes the Node server's durable
`launch_requests` and `launcher_commands` queue. The Node server builds each
command from a Human-defined project template, the reserved worker identity,
and its one-time claim ticket. A brain supplies no executable command. The
Swift service executes through its in-process broker, including the template
identifier so the Keychain vault adds template secrets through the private
launch file. Template secret values never enter the Node queue or database.

The channel uses the per-start instance secret, independently of Human
cookies and agent bearer tokens:

- `GET /api/launcher/next?timeoutMs=25000` long-polls one command.
- `POST /api/launcher/:id/result` reports `launched`, `killed`, or `failed`.
- `GET /api/launcher/accounts` reads the [account](accounts.md) catalog as
  launches carry it, and `POST /api/launcher/usage` stores up to 16 usage
  snapshots (a 64 KiB body; every other route but the next one takes at most
  4 KiB). Both are for Server.app's `UsageProbeService`, which asks a server
  only after its instance proof; see [Usage](accounts.md#usage).
- `PUT /api/launcher/hosts` replaces the [remote host](remote-hosts.md#hosts)
  catalog the server holds in memory: up to 16 `{id, label, online, problem?}` (a 32 KiB
  body), `problem` being what [Needs you](needs-you.md) lists for the host. Server.app's `HostsService` sends it, after the instance proof, only
  once a host exists. A put wakes `next`: a launch or kill command for a host
  waits, queued, while that host is not online, and the commands behind it go
  first ([Launch](remote-hosts.md#launch)). A launch for a host carries `host`;
  a kill stays `{id, kind, session}`. A launch also waits, the same way, while
  its template has no free slot ([Brain requests](worker-templates.md#brain-requests)).
- `PUT /api/launcher/sessions` replaces the broker's session list the server
  holds in memory (up to 512 `{name, host?, project, agent}`, a 256 KiB body),
  and `GET /api/launcher/needs-you` long-polls what Hivemind Server.app notifies
  of: both for [Needs you](needs-you.md#what-serverapp-reports), sent by
  `SessionReportService` and `NeedsYouNotices` after the instance proof.
- `GET /api/launcher/prompt-checks` names, once a minute, the agents whose panes
  the broker reads for a prompt, and `PUT /api/launcher/prompts` (a 128 KiB body)
  takes what it read: for [Waiting at its terminal](needs-you.md#waiting-at-its-terminal),
  sent by `PromptWatchService` after the instance proof. The broker's
  `checkPrompt` reads a pane as Wake up does, by the same
  [screen patterns](needs-you.md#screen-patterns), types nothing, and reads a
  session at most once a minute; its log names the rule that decided. The
  Debug menu's **Save Screen as Test Fixture** reads a pane the same way and
  saves it redacted.
- `GET /api/launcher/pull-requests` lists the [pull request watches](pull-requests.md) to read, and
  `POST /api/launcher/pull-requests/:id` takes one read of `gh pr view` (a 16 KiB body): sent every 2 minutes by
  `PullRequestWatchService` after the instance proof. Server.app runs `gh` itself; the Node server still runs nothing.

Each request carries `X-Hivemind-Timestamp` (Unix seconds), a 32-byte lowercase
hex `X-Hivemind-Nonce`, and `X-Hivemind-Signature`. The signature is the hex
HMAC-SHA256 of the following UTF-8 text, with no final newline:

```text
hivemind-launcher-v1\nMETHOD\n/path?query\nTIMESTAMP\nNONCE\nSHA256_HEX_OF_RAW_BODY
```

The verifier accepts a clock difference of at most 60 seconds and retains
used nonces for the entire acceptance window, including future-dated
timestamps. A server without an instance secret returns 404. Signing a
request does not authenticate the server's answer: the Swift service also
checks the existing instance-proof challenge before accepting commands.
A request is queued when a brain makes it: there is no approval step, and no
page or app decides a launch.

Commands keep a stable ID across polling and Node restarts. Server.app writes
a private journal entry before a broker side effect and records its result
afterwards. Redelivery returns the saved result. An incomplete journal entry
is reconciled with the existing session and its ownership; if a launch may
have happened but its session is gone, the launcher reports an uncertain
failure and requires a new explicit request. It never launches again merely
because a previous command's session disappeared. This is at-most-once
execution with an explicit uncertain outcome, rather than an atomic
transaction spanning SQLite and tmux.

The queue needs to recover a pending claim ticket after a Node restart.
Its private payload is encrypted using a durable per-home key, separate
from the rotating instance secret; the identity and public request record
retain only a ticket hash. Settled payloads are cleared. Human/agent API
responses and errors never contain a claim-bearing command. Back up the
whole Hivemind home, including its queue key, while every server is stopped.

This extends the existing trust boundary: Server.app trusts the Node server
it started and verified. Any local process can impersonate a brain under
Hivemind's existing identity model. With Auto enabled, that process could
request workers from Human's enabled templates, subject to their individual
concurrency caps. It cannot supply a command or retrieve Keychain values.

The contract lives in `macos/Sources/HivemindKit`:

| File | What it holds |
| --- | --- |
| `BrokerProtocol.swift` | Messages (`BrokerRequest`, `BrokerEvent` and their `…Frame`s), `BrokerLimits`, `BrokerErrorCode`, validation, and `BrokerLineReader` framing |
| `SessionName.swift` | Session naming and validation |
| `TmuxCommand.swift` | Every tmux argv, the `list-sessions` parser and the tmux config text |
| `TmuxLocator.swift` | Finding tmux |
| `BrokerPaths.swift` | The socket, token and config paths, and `BrokerToken` |
| `LaunchSecrets.swift` | The private file that hands a launch's environment variables and template secrets to a session (`LaunchSecretStore`, `LaunchEnvironmentFile`); see [Launch file](#launch-file) |
| `LaunchEnvironment.swift` | A launch's environment variables (`LaunchEnvironment`: the rules, the denylist and the limits); see [Launch environment](#launch-environment) |
| `LaunchAccount.swift` | A launch's [account](accounts.md) (`LaunchAccount`: its path and command rules, its variables and the names it controls); see [Launch environment](#launch-environment) |
| `ShadowHome.swift`, `ShadowHomePreparing.swift`, `ClaudeLiveSessions.swift` | Building and checking a Codex or Claude shadow (`ShadowHome`, `ShadowLayout`, `FileShadowHomes`) and the open-transcript check; Codex's open-thread check is `CodexThreadLock` in `BrokerServer.swift` |
| `ClaudeStatusTap.swift`, `ClaudeUsage.swift`, `CodexUsage.swift`, `UsageProbeService.swift` | Usage: the Claude status-line tap, the parsers of each source, and the probe that posts every account's snapshot ([Usage](accounts.md#usage)) |
| `SessionRecord.swift`, `BrokerRecovery.swift` | [Restart recovery](#restart-recovery): the record of the sessions that run and of the ones a restart took (`SessionRecord`, its file `SessionRecordStore`), and the broker's side of it |
| `Bridge.swift` | The page ↔ app terminal messages (`BridgeMessage`, `BridgeTerminalEvent`) |
| `BrokerServer.swift`, `BrokerIO.swift`, `BrokerOutput.swift`, `BrokerFiles.swift`, `BrokerStatus.swift` | The broker itself (`TerminalBroker`, `BrokerConnection`) behind injectable tmux, PTY and transport seams, output batching and backpressure, its files, and the menu's status line |
| `ClientBroker.swift`, `ClientTransport.swift`, `ClientTerminalRouter.swift` | The client (`BrokerClient`), the Unix-socket transport, and the per-window relay to the page (`TerminalBridgeRouter`) |

The live pieces are in `macos/Sources/HivemindServerApp`: `BrokerSocket.swift`
(the listener), `PseudoTerminal.swift` (`forkpty`), `TmuxProcessRunner.swift`
and `TerminalBrokerService.swift`. Everything in HivemindKit is Foundation only
and tested with fakes.

The page side is in `web/native-bridge.ts` (messages and validation) and
`web/use-terminal.ts` (requests, streams and the session list), with the
session-name pattern in `src/shared/terminal-session.ts`. The broker is the authority on every limit
below. Clients check the limits first only so they can show a better message.

## tmux

Hivemind uses the user's own tmux and never bundles one. The broker looks for it
at `/opt/homebrew/bin/tmux`, then `/usr/local/bin/tmux`, then on `PATH`. It
looks again on every `hello`, so installing tmux needs no restart. Without tmux,
`welcome.tmuxPath` is `null`, and the page disables the launch buttons with
**Install tmux: brew install tmux**. There is no launch without tmux.

### A tmux server of its own

Every tmux call looks like this:

```text
tmux -u -L hivemind -f ~/Library/Application Support/Hivemind/tmux.conf <command> …
```

- `-L hivemind` gives the broker its own server socket, `hivemind`, in tmux's
  per-user socket folder. The user's default tmux server and their own sessions
  are never listed, attached or killed.
- `-f` loads Hivemind's own config instead of `~/.tmux.conf`. The broker writes
  that config (mode 0600) before its first tmux call. tmux reads it only when
  the Hivemind tmux server starts.
- `-u` makes tmux treat the client as UTF-8, so non-ASCII text is not replaced
  with `_`.

The config (`TmuxCommand.configText`):

```text
set -g default-terminal "tmux-256color"
set -as terminal-features ",xterm-256color:RGB"
set -g history-limit 50000
set -g mouse on
set -g window-size latest
set -g status off
set -g set-titles on
set -g set-titles-string "#{session_name}"
set -g allow-rename off
set -g focus-events on
set -s escape-time 10
set -g remain-on-exit off
set -g exit-empty on
```

`window-size latest` sizes each window to the client that was active most
recently. When a Terminal.app window and an in-app terminal share a session,
the one being typed in wins.

### Session names

A session name always matches `^hm-[a-z0-9][a-z0-9-]{0,78}$` (at most 82
characters):

- `hm-<project>-<agent>` for a named agent. With an unchanged project/name, a
  relaunch resolves to the same generated session (for example with **Resume same agents**).
  The fixed-agent panel detects the agent's verified live session and asks Human to stop it before resuming.
  A launch that names the agent's running session (`session`, from
  `agent.terminalSession`) reuses that one instead, whatever its name, but
  only when the broker launched that session for the same project and for no
  agent yet or for this agent: the label is whatever an agent reported on
  join, so it never makes one agent's resume report another agent's session
  as its own.
- `hm-<project>-new-<n>` for a new agent the server has not named yet. `n` is
  the lowest number free at launch. The broker runs launches one at a time,
  across all connections (`TerminalBroker.launching`), so two new agents
  launched at once from two windows never pick the same `n`.

Each part is lowercased, accents are folded, every run of other characters
becomes one `-`, and there is no `-` at either end. The project part is cut to
32 characters and the agent part to 46. An empty part becomes `project` or
`agent`. An agent whose own name would read `new-<n>` gets `a-new-<n>`, so it
cannot take a new agent's name. Two agent names that differ only in case or
punctuation ("Anne Marie" and "anne-marie") share one session. The broker picks
every name (`BrokerLaunch.sessionNames`); a client never builds one.

Names are only labels. A name reaches tmux as one argv element, and every
target is an exact `-t =<name>` (`=<name>:` for `set-option`, whose target is
a pane: tmux refuses a bare `=<name>` there), so `hm-acme` never matches
`hm-acme-atlas` by prefix.

### What tmux runs

A launch is created detached, unless a session with that name is already
running, in which case it is reused and its command is not run again:

```text
tmux … new-session -d -s <name> -n <window name> -e HIVEMIND_TMUX_SESSION=<name> \
  -- /bin/zsh -lic "[<one line loading the launch file>]
[builtin unset -v <an account's other controlled names>]
cd -- '<cwd>' || exit 1
<command>

exec /bin/zsh -l" \
  ; set-option -t =<name>: @hivemind_project <project> \
  ; set-option -t =<name>: @hivemind_agent <agent>
```

- The shell is a login *interactive* zsh (`-lic`), so the command sees ~/.zshrc as in a
  terminal: aliases (e.g. `codex2`), nvm, rbenv. Anything in ~/.zshrc that prompts or prints runs
  at every launch too.
- tmux runs the shell from argv directly. No shell is ever assembled from
  strings on the broker side. The folder is single-quoted inside the script,
  not passed with `-c`, because tmux expands formats (`#{…}`, and `#(…)`, which
  runs a command) in `-c`. The window name loses its `#` characters for the same
  reason.
- tmux ends a command at any argument that ends in `;`. Every free-form value
  therefore goes through `TmuxCommand.argument`, which turns a trailing `;` into
  `\;`.
- The command and then a blank line come before `exec /bin/zsh -l`. A trailing
  comment or backslash in the command cannot swallow the exec, and the session
  stays open in a login shell after the agent exits.
- `/bin/zsh -l` sources the user's `.zprofile`, so Homebrew and the rest of
  their `PATH` are there even though launchd started the app.
- `HIVEMIND_TMUX_SESSION` reaches the agent and its `hivemind mcp`. The MCP
  client checks the value against the same pattern and sends it on join. The
  server stores it and returns it as `agent.terminalSession` (see
  [The session label](#the-session-label)).
- The two user options record the project and the agent for `sessions`.
- A launch with [environment variables](#launch-environment),
  [template secrets](#template-secrets) or an
  [account](accounts.md#choosing-an-account) that sets a variable starts its
  script with one line that loads them from a private file and deletes the
  file. Only the file's path is in the script; no value ever is. A launch with
  an account then unsets the account's controlled variables that it does not
  set, before the `cd` ([Launch environment](#launch-environment)).

The other calls:

| Call | argv after the common prefix |
| --- | --- |
| Is it running? | `has-session -t =<name>` |
| List | `list-sessions -F '#{session_name}\|#{session_created}\|#{session_attached}\|#{pane_dead}\|#{@hivemind_project}\|#{@hivemind_agent}'` |
| Kill | `kill-session -t =<name>` |
| Exact kill (`kill.exact`) | `display-message -p -t =<name>: '#{pane_id}\|#{session_name}\|#{session_created}\|…'` once, then `if-shell -F -t %<pane> '#{&&:#{==:#{pane_id},%<pane>},#{&&:#{==:#{session_name},<name>},#{==:#{session_created},<seconds>}}}' 'kill-session -t %<pane> ; display-message -p hivemind-kill-killed' 'display-message -p hivemind-kill-changed'` |
| Attach (in a PTY, one per stream) | `attach-session -t =<name>`, with `TERM=xterm-256color` |
| Terminal.app | a self-deleting `.command` file containing `exec '<tmux>' '-u' '-L' 'hivemind' '-f' '<conf>' 'attach-session' '-t' '=<name>'` (`TmuxCommand.attachShellLine`) |
| On a [remote host](remote-hosts.md#sessions-and-terminals) | the stream's PTY and the Terminal.app line run `ssh … -tt <host> /bin/sh -c 'exec <host's tmux> … attach-session -t =<name>'` over the host's master; kill and the check before an attach run there too |

The list parser skips lines that are not Hivemind sessions. The agent field
comes last, so an agent name containing `|` still reads back whole. When the
tmux server is not running yet, `list-sessions` fails with "no server running"
(`TmuxCommand.isNoServer`), which means an empty list.

## Transports

The protocol is the same over every transport. It is a byte stream carrying
newline-delimited JSON, and nothing in HivemindKit's protocol code knows which
transport carries it.

- **A local Unix socket** at `~/Library/Application Support/Hivemind/broker.sock`
  (`HivemindPaths.brokerSocket`). The broker creates the folder at mode 0700 and
  the socket at 0600, and replaces a stale socket file on start. It refuses to
  start when the path is not a socket, or when another broker still answers on
  it; such a start leaves that broker's `broker.token` and `tmux.conf` as they
  are. On Quit it removes only the socket file it created. A path longer than
  `sockaddr_un` allows (103 bytes, `BrokerPaths.fitsSocketAddress`) is reported
  as an error, never truncated. Each accepted connection must come from the
  same user (`getpeereid`); any other is closed at once.

## Authentication

There are two layers:

1. **Socket permissions.** Only the user can reach the socket (0600 in a 0700
   folder).
2. **A capability token** in `broker.token` (0600, `HivemindPaths.brokerToken`):
   32 random bytes as 64 lowercase hex characters (`BrokerToken`). The broker
   writes a new one each time it starts, and only once the socket is its own
   (`BrokerFiles.start`): it binds and listens first, then writes `tmux.conf`
   and the token, each to a temporary 0600 file renamed into place. A start
   that cannot listen fails before it writes either, so it never replaces the
   token of a broker that is still running. A client reads it before every
   connection and sends it in `hello`. The broker compares it in constant time
   (`BrokerToken.matches`) and never logs it.

Until a valid `hello` arrives, the broker answers every other message with
`error unauthorized` and closes the connection. It also closes a connection
that has not said `hello` within 5 s.

## Protocol

Each message is one JSON object on one line. Every message has a `type`. A
request may carry an `id` (1–64 characters, no control characters). The broker
echoes that `id` on the reply, or on the error, so the client can match them.
Pushed events have no `id`. Binary terminal data is standard base64.

The broker checks every frame completely and refuses it as a whole if anything
is wrong. Unknown keys are ignored, so a later minor addition does not break an
older peer. An unknown `type` is an error.

Version: `BrokerProtocol.version` = **1**. A client sends the highest version it
speaks. The broker answers with `min(client, broker)`, or with
`unsupported-version` below `BrokerProtocol.minimumVersion`.

### Client → broker

| type | fields | answer |
| --- | --- | --- |
| `hello` | `version` int, `token` string (≤256 B), `client` string? (≤64, a label for the log) | `welcome` |
| `sessions.list` | none | `sessions` |
| `sessions.subscribe` | none | `sessions` now, and again after each change |
| `sessions.unsubscribe` | none | none |
| `launch` | `launches`: 1–24 of `{project, agent, title, cwd, command, session?, secrets?, environment?, account?, host?}` | `launched` |
| `attach` | `session` name, `cols` 2–1000, `rows` 1–500 | `attached`, then `output`… until `exit` |
| `input` | `stream` int ≥1, `data` base64 (1 B–64 KiB decoded) | none |
| `resize` | `stream`, `cols`, `rows` | none |
| `detach` | `stream` | `exit` |
| `kill` | `session` name | `killed`: whichever session holds the name now. A `kill` with `createdAt` or `host` is refused (`bad-message`): those name one exact session, which only `kill.exact` ends. |
| `kill.exact` | `session` name, `createdAt` (Unix ms), `host`? (a host id) | `killed`. Only that exact session: the agent panel's **Stop session…**, [Needs you](needs-you.md)'s Stop and Resume, Terminals' **Terminate** and **Terminate all**, and the launcher queue's close of a worker it launched. The broker lists its host (or this Mac) afresh and answers `no-such-session`, killing nothing, when the session of that name has another creation time or is gone; a host whose list fails now is refused (`internal`), its last list notwithstanding. It then finds the session's active pane by name once and kills the session in one tmux call guarded by `if-shell -F` on that pane's id, its session's name and its creation time (the table above), as [Wake up](needs-you.md#wake-up) binds its steps: a session made again under the name since is never killed (`no-such-session`). A host lost during that call is `internal`, its outcome unknown. tmux gives creation times to the second, so a session ended and made again under the same name within the same second before the pane's lookup would pass as the expected one. A broker older than this request answers `unknown-type` and kills nothing. |
| `attach.command` | `session` name | `attach.command`: the line a Terminal.app window runs to attach to the session wherever it runs. Hivemind.app asks only for a [remote host](remote-hosts.md#sessions-and-terminals)'s session. Refused as `attach` is, with the same codes. |
| `secrets.list` | `template` id | `secrets` |
| `secrets.set` | `template` id, `name`, `value` | `secrets` |
| `secrets.delete` | `template` id, `name`? (absent or null: every secret of the template) | `secrets` |
| `account.prepare` | `account`: as a launch's `account` below, required; `host`?: a [remote host](remote-hosts.md#accounts) id | `account.prepared` |
| `conversations.find` | `host`?: a remote host id ([Find last conversations on a host](remote-hosts.md#conversations)); absent or null: this Mac ([Conversation size](#conversation-size)). `agents`: up to 1000 of `{id, name, worktree}`. `homes`?: up to 32 account homes to read too, each `{driver, path}` with `driver` `claude` or `codex` and `path` as an account stores it (absolute or `~/…`, expanded where the scan runs). `accounts`?: up to 16 of `{id, driver, homePath, shadowPath}`, the [account](accounts.md#resuming-a-conversation) catalog's paths as stored. `since`?: Unix ms, to look further back than the last week ([Restart recovery](#restart-recovery), at most 90 days) | `conversations` |
| `recovery.list` | none | `recovery`: the sessions a restart took ([Restart recovery](#restart-recovery)) |
| `recovery.dismiss` | `sessions`: 1–64 session names | `recovery`: what is still offered |
| `clone` | `host`: a remote host id; `cwd`: the absolute project folder (≤1024 bytes); `tag`: 1–64 characters, no control characters | `cloned` once the folder is there, after `clone.progress` pushes; an `error` when it failed or was stopped ([Clone](remote-hosts.md#launch)) |
| `clone.cancel` | `tag` | none: the clone's own answer says it stopped |
| `host.retry` | `host`: a remote host id ([Needs you](needs-you.md)'s Retry) | `host.retried`. A ready host (only its list can have failed) is listed again over its connection; any other is reconnected by Server.app's HostsService when it cannot be reached or its runtime failed. An unknown host is `bad-message`. |
| `wake` | `session` name, `createdAt` (Unix ms), `host`? (a host id), `project` (a project slug), `agent` (1–64 characters, not blank, no control characters), `text` (1–300 printable ASCII characters), `token` (8–64 lowercase letters, digits and dashes: this request), `issuedAt` (Unix ms, when the page sent it) | `woken` with its `outcome`. [Needs you](needs-you.md#wake-up)'s Wake up: the broker lists the session's host (or this Mac) afresh, and types nothing, answering `no-such-session`, unless the session of that name still has that creation time, its pane runs, and its launch recorded `project` and `agent` (any case) or no agent; a host whose list fails is refused (`internal`). It then binds every step to the session's active pane id, types the line through a tmux buffer and presses Return only while the pane is still that session's, its CLI waits at its composer and no prompt shows, and Return only once the composer holds exactly the line. A prompt, a turn, a shell left behind, copy mode or a screen it does not recognize is `not-ready` with the reason; so is a `token` seen before, a wake of the same session under way, or one more than 10 s past `issuedAt` when the line would go. The log names the session and the outcome only. |

A launch is:

| field | rule |
| --- | --- |
| `project` | a project slug: `^[a-z0-9][a-z0-9-]{0,31}$` |
| `agent` | string or null (null for a new agent); 1–64 characters, not blank, no control characters |
| `title` | at most 200 characters, no NUL. It becomes the tmux window name (one line, no `#`, at most 60 characters). |
| `cwd` | absolute (`/…`), at most 1024 bytes, no NUL. The broker refuses a folder that is not a directory with `cwd-missing`. |
| `command` | not blank, at most 8 KiB (8192 bytes), no NUL |
| `session` | optional session name: the session this agent last reported (`agent.terminalSession`). When it is running and was launched for the same project and for no agent or this one, the launch reuses it, so an agent first launched as `hm-<project>-new-<n>` keeps that session on resume. Otherwise it is ignored: the broker never creates a session under a name the client picked. |
| `environment` | optional object of 1–32 environment variables for the agent, `{"NAME": "value", …}`: the Launch agent sheet's **Environment variables**. Each name matches `^[A-Za-z_][A-Za-z0-9_]{0,63}$` and is not on the [denylist](#launch-environment); each value is at most 8 KiB with no control character but tab (so no NUL, CR or LF), 32 KiB of `NAME=value` in all. Anything else refuses the whole frame with `bad-message`; the error names the field and, for a denied name, the variable, never a value. See [Launch environment](#launch-environment). |
| `account` | optional object `{id, driver, label, homePath, shadowPath, command?}`: the account the server resolved for this launch ([accounts](accounts.md)), every field a string. `driver` is `codex` or `claude`, `id` 1–64 bytes, `label` 1–80 characters and not blank; each path is `""` or follows the [path rules](accounts.md#an-account), and a `shadowPath` is not the shared tree. Paths travel as stored: the client never expands their `~/`. `command` is there only when the account names the [command](accounts.md#command) it runs: one name or an absolute path under the command rule, at most 200 characters. The launch's `command` already runs it (the page or the server built it so); the broker never rewrites a launch's command, and uses the account's only to recognize a resume and for its login hints, the usage probe and the same-account check. Anything else refuses the whole frame with `bad-message`, naming the field (`launches[0].account.homePath`). |
| `host` | optional [remote host](remote-hosts.md#launch) id, a lowercase UUID from Server.app's hosts: the session starts on that host, over its connection. Absent or null: this Mac, as before hosts. Anything else refuses the whole frame with `bad-message` (`launches[0].host`). A host that is not configured or not ready fails that item alone (`internal`, `launches[i].host: … is offline`). |
| `profile` | optional: `read-only`, `development`, `full` or `unmanaged`, the [permission profile](worker-templates.md#launch-agent) the launch's `command` was built with. A label only: the broker records it with a session it creates, for [Restart recovery](#restart-recovery), and runs nothing by it. Anything else refuses the whole frame with `bad-message` (`launches[0].profile`). |

### Broker → client

| type | fields |
| --- | --- |
| `welcome` | `version` int, `tmuxPath` string or null |
| `sessions` | `items`: `[{name, project?, agent?, alive, attached, createdAt, host?, provisional?}]`, sorted by name. `project` and `agent` are what the launch recorded, or absent. `alive` is false when the pane is dead. `attached` counts clients (Terminal.app windows and streams). `createdAt` is Unix milliseconds. `host` is present only on a [remote host](remote-hosts.md#sessions-and-terminals)'s session: its host id. `provisional: true` marks a session the broker just started on a host and has not listed there yet: its `createdAt` is the broker's estimate, which no exact action (`kill.exact`, `wake`) ever matches, so the pages offer none until a list has it; absent otherwise. |
| `launched` | `names`: one per launch, the session name or null when that launch failed. `created`: the sessions this launch started; the others were reused. `errors`: `[{index, code, message, clone?}]`; a `clone-required` failure carries `clone`: `{host, cwd, bytes}` (`bytes` an estimate, or null). |
| `attached` | `stream` int, `session` |
| `output` | `stream`, `data` base64 (1 B–64 KiB decoded) |
| `exit` | `stream`, `status` int or null. The stream is over: detached, the session ended, or its tmux client exited. |
| `killed` | `session` |
| `attach.command` | `session`, `command`: shell text for a `.command` file, 1 B–8 KiB, no NUL: `exec '<tmux>' … 'attach-session' '-t' '=<name>'` for this Mac's session, `exec '/usr/bin/ssh' … '-tt' '<ssh>' '/bin/sh -c …'` for a host's |
| `secrets` | `template`, `names`: the template's secret names after the request, sorted; never a value |
| `account.prepared` | `ok` boolean, `loggedIn` boolean, `error` string exactly when `ok` is false. See [Preparing an account](#preparing-an-account). |
| `conversations` | `conversations`: `{<agent id>: {cli, software, id, cwd, at, size?, host?, folder?, accounts?}}`, each agent's last conversation where it was asked for. `host` is on a host's conversation only, its host id. `size` is the transcript file's size in bytes, absent when the scan gives none ([Conversation size](#conversation-size)). `folder` is the CLI home it was found in (`~/…`) and `accounts` the ids of the accounts whose folder holds it ([Resuming a conversation](accounts.md#resuming-a-conversation)) |
| `recovery` | `items`: up to 64 `{name, project, agent, host?, account?, driver?, profile?, createdAt, lostAt?}`, oldest first: the answer to `recovery.list` and `recovery.dismiss`, and pushed (no `id`) to every subscriber whenever it changes |
| `cloned` | `host`, `cwd` |
| `clone.progress` | `tag`, `text`: one line of git's progress (≤300 characters), pushed at most twice a second |
| `host.retried` | `host` |
| `woken` | `session`, `outcome`: `sent` (the line in the composer, Return pressed), `not-sent` (typed, Return held back: the composer did not hold exactly the line, or a prompt appeared), `unknown` (a host stopped answering while the line or its Return went) |
| `error` | `code`, `message`, `stream`? |

Error codes (`BrokerErrorCode`):

| code | meaning |
| --- | --- |
| `bad-message` | Not JSON, not an object, or a field that is missing, has the wrong type or is out of range. The message names the field, for example `launches[3].cwd: must be an absolute path`. |
| `too-large` | A line over the limit. The connection is closed. |
| `unknown-type` | An unknown `type` |
| `unsupported-version` | No common version. The connection is closed. |
| `unauthorized` | No valid `hello`. The connection is closed. |
| `tmux-missing` | tmux was not found |
| `no-such-session` | The session is not running |
| `no-such-stream` | Not a stream of this connection |
| `too-many-streams` | More than 16 streams on this connection |
| `cwd-missing` | A launch's folder is not a directory |
| `tmux-failed` | tmux ran and failed; the message has its first stderr line |
| `clone-required` | A launch on a remote host whose project folder is missing there, while this Mac's copy has an origin: nothing ran. The failure carries what a clone would take; the client asks Human, then sends `clone` ([Clone](remote-hosts.md#launch)) |
| `not-ready` | A `wake` typed nothing: the agent's terminal was not ready for its line (a prompt on screen, a turn running, its CLI gone, copy mode, a screen not recognized), or the request was repeated, overlapped another of the same session, or came too late. The message says which, in words a card shows |
| `internal` | Anything else. A client also reads an error code it does not know as this. |

### Limits and flow control (`BrokerLimits`)

| Limit | Value |
| --- | --- |
| One client → broker line | 1 MiB. `BrokerLineReader` refuses a longer line before buffering all of it. |
| One broker → client line | 4 MiB |
| Launches per message | 24 |
| Lost sessions | 64 offered at most (`SessionRecord.maxRecoverable`, the oldest go first), 512 running sessions recorded; `recovery.dismiss` names at most 64 |
| A clone | At most 60 minutes (`RemoteHostScripts.cloneTimeout`); one at a time per host and folder; a heartbeat on its stdin every 10 s, and the host stops it after 45 s without one; after `clone.cancel` the host has 15 s (`SSHProcessRunner.cancelGrace`) to stop it before ssh is ended |
| One tmux command | A launch's `new-session` arguments (with the folder, title, project and agent) may take at most 15 KiB (`TmuxCommand.maxCommandLineBytes`); tmux refuses a command over about 16 KiB. The field limits above keep every valid launch under it, and the broker still checks each one before running tmux: a longer one fails alone with `bad-message` ("too long for tmux"). |
| Streams per connection | 16 |
| Connections at once | 32 |
| `hello` deadline | 5 s |
| Session list poll | every 2 s (`tmux list-sessions`) while any connection subscribes, every 15 s otherwise (for the menu's count), and at once after a launch, kill or stream change; `sessions` is pushed only when the list changed |
| Waiting requests | `sessions.list`, `sessions.subscribe`, `sessions.unsubscribe`, `launch`, `attach`, `attach.command`, `kill`, `kill.exact` and `wake` run one at a time per connection, in order, at most 64 waiting; more get `error internal`. `launch`es also run one at a time across all connections. `input`, `resize` and `detach` never wait behind them. |
| Output batching | PTY output is gathered for about 16 ms, then sent in `output` messages of at most 64 KiB |
| Backpressure | When a connection's unsent bytes exceed 1 MiB, the broker stops reading that connection's PTYs, and resumes below 256 KiB. tmux keeps the session's scrollback meanwhile, so nothing the agent prints is lost. A client with more than about 9 MiB unsent (1 MiB plus two maximal lines) is closed. |
| Input | A PTY queues at most 1 MiB of input it has not read yet; `input` beyond that gets `error internal` with its `stream`. |

Stream ids are assigned by the broker per connection, from 1, and never reused
on that connection. `attached` always comes before the stream's first `output`,
and a stream's last output comes before its `exit`. `detach` drops the stream's
unsent output, hangs up its PTY and answers `exit` with `status: null` (and the
`detach`'s `id`, if it had one). `status` is also null when the attach process
was killed by a signal. Closing a connection detaches all its streams. The
sessions keep running.

Quitting Hivemind Server.app hangs up every PTY and closes every connection. It
never runs `kill-session`: the tmux server, its sessions and the agents in them
keep running, and the next broker finds them. The broker logs to
`~/Library/Logs/Hivemind/broker.log`, never with the token.

## Restart recovery

tmux sessions do not survive a restart of the Mac, and a remote host's do not
survive that host's. So the broker keeps a record of the Hivemind sessions that
run, on this Mac and on each [remote host](remote-hosts.md), and after a
restart Hivemind.app offers to resume the ones that are gone
(`SessionRecord.swift`, `BrokerRecovery.swift`).

**The record.** `~/Library/Application Support/Hivemind/sessions.json`
(`HivemindPaths.sessionRecord`, written 0600 through a rename in the 0700
folder, as `hosts.json`). For each session it keeps its name, the project and
agent tmux recorded at launch (labels, as in `sessions`), its host (absent on
this Mac), its creation time and, for a session this broker created, the
[account](accounts.md) it started under (id and driver) and the
[permission profile](worker-templates.md#launch-agent) its launch said its
command was built with (kept as its name; a record from before profiles has
none). Every list of a host
updates it, and so does every launch that creates a session (at once, so a
crash before the next list still finds it) and every `kill`. It is saved only
when it changed. A file that cannot be read is set aside in the log and
replaced: losing it costs only the offer to resume. Nothing in it is a secret;
no command, prompt, variable or path is recorded.

**What counts as lost.** The first list of a host after the broker started, or
after that host was unreachable (offline, or its list failed), compares the
host's sessions with the record: a recorded session that is gone there was
lost to a restart of Server.app's Mac or of the host, and is offered. On every
later list a session that is gone ended while the broker watched (a kill, a
shell that exited, Terminate in the app) and is only forgotten. So:

- Server.app alone restarted: the tmux server kept running, every session is
  still listed, and nothing is offered;
- the Mac restarted: this Mac's sessions are offered; a host's sessions that
  survived are listed there and are not;
- a host restarted while this Mac kept running: its sessions are offered once
  the host is back.

A lost session stops being offered when Human resumes or dismisses it
(`recovery.dismiss`), when a launch through the broker starts the same agent
(by project and agent name) or reuses its name, when a list shows the same
agent running again anywhere (resumed by hand, say), or when its host is
removed from Hivemind Server. A session the broker never saw run (one started
while it was not running and gone before it started) is not known. The record
keeps at most 512 running sessions and the 64 most recent lost ones; past 64
the oldest lost session is dropped (and logged).

**Names that are not confirmed.** Until a host is listed (Server.app just
started and the host is not connected yet, or it was unreachable), its recorded
sessions may still run there, so their names stay reserved
(`SessionRecord.reservedNames`): a new agent never takes one, and a launch on
another host for that agent is refused with "`hm-acme-atlas` ran on Build Mac,
which Hivemind Server has not listed since it started, so it may still run
there. Launch again once Build Mac is connected". The record of that session
keeps its host and account. A new agent's lost session
(`hm-<project>-new-<n>`) stays reserved too until it is resumed or dismissed, so
a new launch does not take its name and its offer.

**No offer missed.** `recovery.list` is answered at once, so an answer before
the first list of the sessions may be empty. The broker therefore pushes the
lost sessions to a connection as its `sessions.subscribe` completes, after that
first list, and to every subscriber whenever they change; the page asks again
on every new connection.

**In Hivemind.app.** Once the broker is connected and has listed its sessions,
the page asks `recovery-list` and listens for the pushes. Each lost session is
mapped to its agent by what the broker recorded: the agent of its project
and agent name (a brain or a worker that joined, not archived or removed). A
session recorded for no agent (a new agent's `hm-<project>-new-<n>`) is the
agent's that reported it (`agent.terminalSession`). The label alone never
maps a session recorded for another agent: any agent can report any session
name. A reserved worker that never joined is not offered (only its launch, with
its ticket, can join it), and an agent that runs again is left out. When any remain, the app shows **N agents were running before
Hivemind stopped**, with a checklist and **Don't resume**, **Not now** and
**Resume N agents**. Each row names the agent, its role, project, host and
account, its open task (the task it holds, with its state when it is blocked,
in review or not started, else how many tasks it coordinates and results it
has to review, else "No open task") and when that open work last changed, by
anyone (`AgentWork.updatedAt` of the snapshot's `agentWork`), and on every row
when it stopped, as two facts: when Hivemind last heard from it (`lastSeenAt`,
its last contact, with "before this session started" when that came before the
lost session's creation) and, when the broker recorded it, when the broker found
the session gone (`lostAt`, after its restart, so later than the stop itself).
Brains, and workers with an open task, are selected; idle workers are offered
unselected. A choice is about one lost session, by its name, host, creation and
loss: a later session that reuses the name is offered afresh, with its own
default.
Each row also has the agent actions every view shares
([Agent actions](needs-you.md#agent-actions)) that apply to a session that is
gone: **Resume** resumes that agent alone, as Resume N agents does, and
leaves the others offered; **Open agent** opens its panel above the offer. A
line under the list says why Open terminal and Stop session are not offered:
these sessions ended when Hivemind stopped.

- **Resume N agents** resumes each selected agent where it ran, through the
  same path as **Resume same agents** ([Resuming conversations](#resuming-conversations)):
  its last conversation is looked for on the host it ran on only (this Mac's
  scan on the server, a host's through `conversations.find`), as far back as a
  day before its session started (`since`, at most 90 days) rather than the
  last week, so a session that ran for weeks is still found; its account is the
  one it started under (else the one it last ran under), unless the
  conversation lives in another account's folder
  ([Resuming a conversation](accounts.md#resuming-a-conversation)); its
  software, model, effort and environment variables are its Resume card's,
  else the Launch sheet's; and its
  [permission profile](worker-templates.md#launch-agent) is the one its lost
  session started with, as the broker recorded it, else as its card recorded
  it, else the one picked on its card, else the sheet's pick for its project,
  never capped at the project's permission maximum, which limits brains only.
  A worker started from a template resumes with the settings it was running
  with (its template's Software, model, effort, CLI flags and account as its
  latest launch ran them, and its session's permission profile), never its
  card's or the sheet's: the list says so, offers **Use the template's
  current settings** when the template changed since, keeps **Resume N
  agents** off while it reads them, and launches exactly what it showed; once
  its session is created the app records what it started with
  ([Resuming a template worker](worker-templates.md#resuming-a-template-worker)).
  One whose recorded settings cannot be read or rebuilt, or whose last
  conversation is another CLI's, does not start, and says why. Only a session
  the resume created updates its Resume card. They start in the background, each in its own
  session on its host, in batches the app takes at once (at most 24, one batch
  a second), a missing project folder on a host cloned once Human agrees
  ([Clone](remote-hosts.md#launch)). The Resume cards of the sessions the broker
  created remember where they now run, the account they started under and the
  permission profile they started with; one the broker found running (another
  window resumed it meanwhile) is no longer offered, and its card is left as
  it was. A session dismissed instead leaves its card its host, account and
  profile as the record has them. One that cannot start says why and
  stays offered, still selected; the others, and the ones left unchecked, are
  dismissed. Nothing starts in place of what was lost: an agent whose last
  conversation is not found there ("Its last conversation was not found on This
  Mac. Choose one, or a new conversation, in Launch agent → Resume same
  agents.") never starts a new one, nor one a card remembers; and one whose
  account cannot be checked (the account catalog cannot be read, the account
  was removed, or its config folder changed since) does not start without it.
  Its host offline, its account used up, its conversation in no account's
  folder are refused the same way.
- **Don't resume** stops offering all of them; nothing starts. The dialog says
  so, and that Launch agent → Resume same agents can still start them: each
  agent's Resume card keeps where it ran, so it starts there.
- **Not now** (or the close button, or Escape) hides the dialog until the offer
  changes (another session lost, even under the same name) or the app opens
  again.

Every window of the app shows the same offer, and a choice in one closes it in
the others (the broker pushes `recovery` to every subscriber). A plain browser
has no broker, and no offer.

## Launch file

A launch hands its session variables without putting a value on a command
line: the sheet's [environment variables](#launch-environment), the variables
of its [account](accounts.md#choosing-an-account) and, for a worker template,
its [template secrets](#template-secrets). Hivemind never puts one in tmux's
environment or in a log.

1. **File.** For a session it is about to create, the broker writes one
   `NAME=value` line per variable, the launch's
   [environment variables](#launch-environment) first and then the template's
   secrets, to a new file named `<random UUID>.env` in
   `~/Library/Application Support/Hivemind/launch-secrets/`
   (`HivemindPaths.launchSecrets`, `LaunchSecretStore`). One launch, one file. The folder is created
   at `0700`, checked with `lstat` (a real folder, never a symlink, owned by the
   user) and tightened to `0700` if needed. The file is opened with
   `O_CREAT | O_EXCL | O_NOFOLLOW` and `fchmod`ed to `0600`, so it never
   replaces or follows anything already there.
2. **Script.** The session's `zsh -lic` script starts with one line (shown
   here folded) that loads the file:

   ```sh
   if builtin test -r '<file>'; then while IFS= builtin read -r hivemind_env_line; do
     hivemind_env_name=${hivemind_env_line%%=*};
     case ${(tP)hivemind_env_name-}:$hivemind_env_name in
       *readonly*:*|array*:*|association*:*|*:UID|*:EUID|*:GID|*:EGID)
         builtin print -ru2 -- "Hivemind: $hivemind_env_name is a zsh parameter of its own; not set" ;;
       *) builtin export -- "$hivemind_env_line" ;; esac;
   done < '<file>'; fi; builtin unset hivemind_env_line hivemind_env_name; /bin/rm -f -- '<file>'
   ```

   before the `cd` and the command (`TmuxCommand.environmentLine`). The path is
   single-quoted. Each line is read raw (`read -r` with an empty `IFS`: no
   backslash, quote, `$` or space is interpreted, leading and trailing spaces
   stay) and exported as one quoted word, so nothing in a value is expanded or
   run. zsh parameters that an assignment would abort the whole script on
   (read-only ones like `status`, arrays and associations like `argv` or
   `options`, and the user and group ids) are skipped with a line in the
   terminal naming them. `builtin` and `/bin/rm`, because the shell is
   interactive and `~/.zshrc` aliases and functions apply. The two helper
   variables are `hivemind_*`, which no launch may set, and are unset after. A
   file that cannot be read sets nothing and the launch goes on. The variables are exported in the
   session's shell, so the agent and the login shell the session stays in
   afterwards have them. They are never in tmux's global or session environment
   (`tmux show-environment` does not list them): the only `-e` is
   `HIVEMIND_TMUX_SESSION`.

**Why not argv.** A command line is readable with `ps` by other processes:
the tmux client's for the moment it runs, and the pane's `zsh -lic <script>`
for as long as the agent runs under it. tmux also keeps a session's `-e`
values in its session environment for as long as the session lives, where
`show-environment` and every new window get them. A file only the
user can read, deleted as soon as it is read, is visible for well under a
second and only to what could read the user's files anyway.

**Cleanup.** A file is deleted by the script that reads it. When the session's
shell never runs (tmux fails, the folder is missing, another launch took the
name meanwhile), the broker deletes it at once. Any file left in the folder for
more than 10 minutes (`LaunchSecretStore.maxAge`), for example because a
`~/.zshrc` exited early, is deleted when the broker starts and before every
launch (`sweep`). A broker without a store (none in the app) refuses a launch
with environment variables or a template (`internal`) rather than start it
without them.

**Reused sessions.** A launch that reuses a running session (the same agent's,
or the `session` hint on **Resume same agents**) starts nothing, so its
variables are ignored and no file is written: that session keeps what it
started with. To change it, terminate its session and launch it again.

## Launch environment

The Launch agent sheet's **Advanced launch options** have an **Environment
variables** field (see [Launch agent sheet](macos.md#terminals)): one
`NAME=value` per line, for example

```text
NO_COLOR=1
TOOL_CONFIG_CONTENT={"snapshot":false}
```

Blank lines and lines starting with `#` are skipped, and leading spaces
before a name are ignored. The value is the whole rest of the line after the
first `=`, taken literally: no escapes, no expansion, no quotes needed. A value
wrapped in one pair of matching single or double quotes loses that pair. A
name set twice keeps its last value, and the sheet says so under the field.

**Rules** (`src/shared/launch-environment.ts` on the page, `LaunchEnvironment`
in the app and the broker; both read the cases in
`src/shared/launch-environment.vectors.json` in their tests):

| Rule | Value |
| --- | --- |
| Name | `^[A-Za-z_][A-Za-z0-9_]{0,63}$` |
| Value | Any UTF-8 without control characters but tab: no NUL, CR, LF, other C0 characters, DEL or C1. Empty is allowed. |
| Variables | At most 32 |
| One value | At most 8 KiB (UTF-8 bytes) |
| In all | At most 32 KiB of `NAME=value` |
| Denied | `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `PWD`, `OLDPWD`, `IFS`, `ENV`, `BASH_ENV`, `ZDOTDIR`, `CDPATH`, `FPATH`, `PS1`–`PS4`, `PROMPT_COMMAND`, `TERM`, `TMUX`, `TMUX_PANE`, `LD_*`, `DYLD_*` and `HIVEMIND_*` (Hivemind's own). Names are compared without case: zsh ties lowercase `path`, `cdpath` and `fpath` to the uppercase ones. |

The sheet names the line and the variable that broke a rule and never quotes a
value; it offers no launch until the field is fixed.

**Where it is kept.** The field's text is remembered per software (the
Software field, trimmed) in this browser's `localStorage`, under
`hivemind-launch`, and comes back when that software is chosen again. It is
never sent to the Node server. Because it is stored, the sheet says under the
field not to put secrets there: a worker template keeps its secrets in the
Keychain ([Template secrets](#template-secrets)).

**The command preview** puts the variables before the command, each value
single-quoted:

```sh
cd -- '<path>' && NO_COLOR='1' TOOL_CONFIG_CONTENT='{"snapshot":false}' codex …
```

A Claude launch's command starts with Hivemind's settings step
([The Hivemind settings file](needs-you.md#the-hivemind-settings-file)); the
variables then come after it, right before the CLI they are for.

That text is for a person to read; nothing runs it.

**A launch** carries the variables as `environment`, beside its
`command` and never in it. The app checks them again (`TerminalSessionLaunch`,
`LaunchEnvironment`) and drops the whole `terminal-launch` if any is off; the
broker checks the frame again and refuses it with `bad-message`.
`LaunchEnvironment` prints as `LaunchEnvironment(NAME: <redacted>, …)` in every
description, debug description and `dump`, and the broker logs names, counts
and paths only. For a session it is about to create, the broker writes them
to the launch's private `0600` file, which the script loads before the `cd`
and deletes ([Launch file](#launch-file)). They are
never in argv (tmux's or the shell's), never in `tmux -e` or tmux's
environment, and never in the script text.

**Resume same agents** gives each agent it launches the variables of its
own software (a card can choose its own **Software**). The whole `terminal-launch` has to fit in one broker line (1 MiB), so
the sheet refuses to send one that would not (24 agents with the largest
variables full of characters JSON escapes), and asks to launch fewer at once.

**Reused sessions.** A launch that reuses a running session starts nothing, so
its variables are ignored and no file is written: the session keeps the
environment it started with. To change it, terminate the session and launch
again.

**The tmux command stays bounded.** Only the file's path reaches tmux, so the
variables add nothing to a launch's `new-session` arguments beyond the loader
line; the largest valid launch, with every field and variable at its limit,
stays under `TmuxCommand.maxCommandLineBytes` (checked in
`LaunchEnvironmentTests`).

**The account variable.** A launch with an [account](accounts.md#choosing-an-account)
(its `account` field, already chosen by the server) also gets that account's
variables, listed under [Variables](accounts.md#variables): `CODEX_HOME` and
`CODEX_SQLITE_HOME` for a Codex shadow, `CODEX_HOME` for a Codex primary with a
home path, and `CLAUDE_CONFIG_DIR` for Claude when it has a path. They join the
same launch file as the environment variables and secrets, and the rules above
for that file apply. `HOME` is never set.

**`~` in account paths.** The client sends an account's paths as stored and
never expands them. The broker expands a leading `~/` with the Mac's home
directory (`TerminalBroker.Dependencies.home`, through
`LaunchAccount.environment(home:)`) before it writes the file, so
`~/.codex-work` reaches the session as an absolute path. A path that does not
start with `~/` is used as written.

**The conflict rule.** An account controls these names: `CODEX_HOME`,
`CODEX_SQLITE_HOME`, `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN` for Codex;
`CLAUDE_CONFIG_DIR`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
`CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_SECURESTORAGE_CONFIG_DIR` for Claude. A
launch with an account may not carry one of them in its environment variables
or, for a template, its template secret names, compared without case, even when the account sets no variable. Such an
item is refused alone: its `names` entry is `null`, and `errors` gets
`{index, code: "bad-message", message: "launches[<i>].account: <NAME> is managed
by the account <label>; remove it."}`. The message names the variable, never a
value, and nothing runs for that item. Other items in the same `launch` go on.

**The unset line.** After the launch file is loaded (first, when the launch
has no file), the script runs `builtin unset -v` naming the account's
controlled names that the account does not set, before the `cd`. A login
shell's `~/.zshrc` could export one of them, and a token variable outranks the
directory's login. A primary Claude account with no path sets no variable, so
it unsets all five Claude names.

**Shadow accounts.** Before the session of a created launch starts, the broker
prepares the account's own directory (`ShadowHomePreparing`). A failure refuses
that item alone, with `internal` and `launches[<i>].account: <reason>`. A Codex
or Claude shadow is built from its shared home (`FileShadowHomes`); its messages
and fixes are in [Codex shadow](accounts.md#codex-shadow) and
[Claude shadow](accounts.md#claude-shadow), which also has the checks of a
Claude project's settings and of an open transcript. A primary account launches
as above.

**The Claude status-line tap.** For a created launch with a Claude account, once
its shadow is ready, the broker writes the account's tap settings and adds
`HIVEMIND_CLAUDE_SETTINGS=<settings file>` to the same launch file (a primary
with no path now gets a file for it alone). Every Claude launch's command
writes Hivemind's own settings file first (`hivemind claude-settings`), which
takes the tap's settings in when the variable is set. A tap that
cannot be written is logged and the session starts without it. Server.app gives
the broker `ClaudeStatusTap` (`TerminalBroker.Dependencies.claudeTap`); without
one nothing changes. See [Claude status-line tap](accounts.md#claude-status-line-tap).

**Known Claude accounts.** The open-transcript check reads every config folder
of the launch's shared tree that the broker knows. It learns them from launches
and `account.prepare`, and from Server.app's usage probe, which passes the
catalog's Claude accounts at start and every 5 minutes
(`TerminalBroker.learnClaudeAccounts`). See [Usage probe](accounts.md#usage-probe).

**Reused sessions with an account.** A reused session is not checked against
its account: nothing runs, nothing is written, and it keeps the account it
started with.

## Template secrets

Worker templates ([Worker templates](worker-templates.md)) may declare secret names; their values are kept here, not in
the Node server. `secrets.set`, `secrets.delete` and `secrets.list` are answered at once (they run no tmux) with
`secrets`: the template's secret **names**. No request returns a value.

- **Rules** (`TemplateSecrets.swift`): `template` is a lowercase UUID (the server's template id); a `name` is an
  environment variable name a launch may set ([Launch environment](#launch-environment) rules);
  a `value` is 1–512 printable ASCII characters (`0x21`–`0x7E`), no whitespace. A
  template keeps at most 8 secrets; a ninth name is refused with `bad-message`, replacing a value is not. Errors name
  the field, never the value; `TemplateSecretValue` prints as `<redacted>`; the broker logs the template and the name.
- **Vault** (`TemplateSecretVault`): the app passes `KeychainTemplateSecretVault`, one generic password per secret in
  the login Keychain, service `<Hivemind Server bundle id>.template-secrets`, account `<template id>/<NAME>`. A broker
  without a vault answers `internal` ("this broker cannot keep template secrets"); a Keychain failure is `internal`
  with its reason. Tests use a fake; nothing in `swift test` touches the Keychain.
- **Launches.** A launch may carry `template` (a template id; the page's `terminal-launch` item too). For a session it
  is about to create, the broker reads that template's secrets from the vault and writes them to the launch's private
  file after its environment variables and before its own `secrets` (so a secret typed for the launch wins). A
  template with no kept secret still gets the (empty) file; a vault failure fails that launch with `internal`
  (`launches[i].template: …`). A reused session starts nothing and reads nothing. The broker logs the names only.
- **Older brokers** answer these types with `unknown-type`; the page then says to update Hivemind Server.
- **Trust.** Any process that holds `broker.token` can list names, replace or delete a template's secrets, but not read
  them over the broker. The values leave the app only in a launch's private file. A launch names a template and a
  command separately, so whoever may launch (anything holding the token, or a page the app trusts; see
  [Security notes](#security-notes)) can start any command with a template's secrets in its environment: the same
  trust the broker already gives such a client over every terminal.

## Preparing an account

The Accounts sheet's **Prepare** ([accounts](accounts.md#sheet)) sends `account.prepare` before Human runs an
account's login command. It is answered at once (it runs no tmux) with `account.prepared`:

- a Codex or Claude shadow is checked and built as before a launch, except that its folder is created (0700) when
  missing and no login is required yet; `error` is the reason it is not ready, naming the fix, and `loggedIn` is the
  driver's login check on the shadow: a regular `auth.json` for Codex, a regular `.credentials.json` or a top-level
  `oauthAccount` key in `.claude.json` for Claude ([Codex shadow](accounts.md#codex-shadow) and
  [Claude shadow](accounts.md#claude-shadow) have the rules and every message);
- a primary account is only checked: nothing is created, and `loggedIn` is the same login check on its home;
- a broker that builds no shadows answers `ok: false` with "this broker cannot prepare accounts".

With a `host`, the same Prepare runs on that [remote host](remote-hosts.md#accounts) over its connection, in a task of its
own (it may copy plugins), so the connection's other requests are not held up: the account's directories there get this
Mac's configuration, a shadow its folder and links, and a login there is compared with this Mac's. Without one, Prepare
is this Mac's, as before hosts.

For Codex the only file read is the shared `config.toml`, up to its first table. For Claude only the top-level
`cleanupPeriodDays` of each `settings.json` is read, and whether `.claude.json` has a top-level `oauthAccount` key.
`error` never holds a token or file contents.
A bad `account` is refused with `bad-message`, as in a launch.

## Clients

`BrokerClient` (HivemindKit, `ClientBroker.swift`) is the client Hivemind.app
uses, over `UnixSocketBrokerConnector` (`ClientTransport.swift`).

- It reads `broker.token` before every connection (refusing a symlink or a file
  over 256 bytes) and sends `hello{version: 1, token, client: "Hivemind.app"}`
  without an `id`. It gives up on a connection with no `welcome` after 5 s, and
  on a broker whose version it does not speak.
- It never gives up: it retries after 0.5 s, 1 s, 2 s, 4 s, then every 5 s,
  starting over after each `welcome`. A retry happens at once when the page
  subscribes to sessions, when the app becomes active, and when the page asks
  to start Hivemind Server. While the last `welcome` said tmux was missing,
  those also reconnect, so a newly installed tmux is found.
- `sessions.list`, `launch`, `attach`, `attach.command` and `kill` carry ids (`c1`, `c2`, …) and
  their answers are matched by id; everything else is sent without one, and
  events without a matching id are pushes. Requests made while connecting are
  held (at most 64) and sent after `welcome`.
- It subscribes again after every reconnect. When the connection drops, every
  open stream gets `exit` with `status: null` and every unanswered request gets
  `error internal` ("Lost the connection to Hivemind Server.").
- It can stop reading the socket (`setReading(false)`) while the page is behind
  on output, and keeps that across a reconnect until told to read again; see
  [Flow control to the page](#flow-control-to-the-page). Independently, the
  socket transport stops reading while more than 1 MiB it read has not been
  handed to the main thread yet.

Hivemind.app keeps one client per primary window, started by the page's first
terminal message, and stops it when the window closes.

## The session label

The Node server knows one thing about terminals: the session name an agent
reported on join, stored as `agent.terminalSession` (migration 31,
`agents.terminal_session`). It is a label and grants nothing.

- The MCP client (`hivemind mcp`, and `hivemind join`) sends `terminalSession`
  only when `HIVEMIND_TMUX_SESSION` matches the pattern; otherwise it leaves
  the field out. The server checks the pattern again and answers 400 to
  anything else.
- Each join replaces the label, so a join or resume from outside a Hivemind
  session clears it. The latest agent to join from a session takes the label
  over from any other agent. Removing an agent clears it.
- Only the Human UI sees it (snapshot agents and `agent` events). The agents'
  own roster leaves it out.
- The label outlives the session, so the page shows a terminal only for a
  session the broker lists as alive.
- The agent CLI must pass `HIVEMIND_TMUX_SESSION` on to its MCP server. Claude
  Code passes its environment on. Codex passes only a fixed set of variables
  unless the server's config lists more: add
  `env_vars = ["HIVEMIND_TMUX_SESSION"]` to `[mcp_servers.hivemind]` (verified
  with codex-cli 0.157.1; `hivemind mcp-config --codex` prints the block, see
  [Agent connection](agent-connection.md)). Without it the agent still works,
  but reports no label.
- An agent with no label is mapped to a live session whose recorded project
  and agent name (`@hivemind_project`, `@hivemind_agent`) match its own, the
  name compared case-insensitively, but only when exactly one session matches.
  The recorded names are labels too, so this grants nothing either.

## Bridge (Hivemind.app ↔ page)

Only Hivemind.app on the Mac has the bridge. In a browser none of this exists,
and the page shows no terminal UI. The app takes these messages only from the
main frame of the pinned loopback origin, parses them strictly, and drops a message as a
whole if any part is wrong. Each window keeps its own broker connection, so the
page's stream ids are that connection's ids. Input, resize and detach go only to
streams this page attached, and a reload, navigation or the connect screen
detaches them and ends the page's subscription. Closing the window closes the
connection. The app keeps a map from the page's request ids to its own, and
answers with the page's `id`. The old `launch-terminal` message, which ran a
command in Terminal.app outside tmux, is gone; the app drops it like any unknown
message.

Page → app (`window.webkit.messageHandlers.hivemind.postMessage`):

| type | fields | notes |
| --- | --- | --- |
| `terminal-launch` | `id`?, `launches`: `[{project, agent, title, cwd?, command, session?, environment?, template?, account?, host?, profile?}]`, `openInTerminal` boolean | `agent` is null for a new agent; `host` is a remote host's id ([Launch](remote-hosts.md#launch)), and with `openInTerminal` a launch on a host opens its window with the broker's `attach.command` line; `session` is the agent's `terminalSession` on resume. `environment` follows the broker's rules ([Launch environment](#launch-environment)), and a message with anything off in it is dropped whole. `cwd` may be `~` or `~/…`, or absent for home; the app expands it. With `openInTerminal`, the app then opens a Terminal.app window attached to each session the broker returned, even if the page has moved on. At most 1 per second per window. |
| `terminal-open` | `session` | Opens Terminal.app attached to a running session (the app checks with `sessions.list` first; a [remote host](remote-hosts.md#sessions-and-terminals)'s session runs the broker's `attach.command` line). No answer on success. At most 1 per second per window. |
| `terminal-attach` | `id`?, `session`, `cols`, `rows` | Until `terminal-attached`, the page holds the viewer's resizes (the latest size) and keys (in order, at most 64 KiB, the oldest dropped beyond), and sends them once attached; held keys are discarded if the attach fails or the viewer leaves first |
| `terminal-input` | `stream`, `data` base64 ≤64 KiB | `encodeTerminalInput` splits a paste into chunks |
| `terminal-resize` | `stream`, `cols`, `rows` | |
| `terminal-detach` | `stream` | |
| `terminal-ack` | `stream`, `bytes` int ≥1 | The page drew `bytes` (decoded) of the stream's `terminal-output`; see [Flow control to the page](#flow-control-to-the-page) |
| `terminal-kill` | `id`?, `session`; or `id`?, `sessions`: 1–24 names | A kill by name, kept for pages of earlier releases; this page no longer sends it. One with an `expect` is dropped, never taken as a kill by name. The app sends the broker `kill` for each and answers as below. |
| `terminal-kill-exact` | `id`?, `sessions`: 1–24 `{name, host, createdAt}` (`host` null for this Mac) | Stop (the agent panel, Needs you) and **Terminate** / **Terminate all**, after the page's confirmation: each session exactly as the page saw it listed. Every item must have exactly those three keys and valid values or the message is dropped; repeats are dropped. The app sends the broker one `kill.exact` after another (a failure does not stop the rest) and answers once with `terminal-killed` carrying `sessions` and `errors`; an older Hivemind Server.app's `unknown-type` becomes "Hivemind Server.app is too old to stop exactly this session: update it. Nothing was stopped". The batch counts as one request against the kill throttle; the page sends more than 24 in batches a second apart (`TerminalHub.killAll`). An app that does not know this message drops it, so the page hears nothing and kills nothing by name. |
| `sessions-subscribe` / `sessions-unsubscribe` | none | Subscribing also sends `terminal-status` |
| `template-secrets-list` / `-set` / `-delete` | `id`?, `template`, and `name`, `value` / `name`? as the broker's `secrets.*` | [Template secrets](#template-secrets); answered with `template-secrets`. A page of an unverified server is answered `unauthorized`. |
| `account-prepare` | `id`?, `account`: `{id, driver, label, homePath, shadowPath, command?}`, `host`? | [Preparing an account](#preparing-an-account); answered with `account-prepared`. The account is checked as a launch's and its paths go as stored; `command`, when the account names one, is the word its login hints and the same-account check run. `host`, a host id, prepares it on that [remote host](remote-hosts.md#accounts). A page of an unverified server is answered `unauthorized`. |
| `conversations-find` | `id`?, `host`?, `agents`: `[{id, name, worktree}]`, `homes`?: `[{driver, path}]`, `accounts`?: `[{id, driver, homePath, shadowPath}]` (up to 16), `since`?: Unix ms, a whole number | [Find last conversations](remote-hosts.md#conversations) on a remote host, or with no `host` (absent or null) on this Mac, which the agent panel asks for its [conversation size](#conversation-size), with the account homes as the broker's `homes`; answered with `conversations-found`. With the catalog's accounts each conversation names the ones whose folder holds it there. A page of an unverified server is answered `unauthorized`. |
| `recovery-list` | `id` | [Restart recovery](#restart-recovery); answered with `recovery`. A page of an unverified server is answered `unauthorized`. |
| `recovery-dismiss` | `id`, `sessions`: 1–64 session names | Repeats are dropped; answered with `recovery`, what is left. |
| `project-clone` | `id` (required), `host`, `cwd` (absolute) | A clone Human confirmed ([Clone](remote-hosts.md#launch)): answered with `project-cloned` or `terminal-error`, git's progress coming as `clone-progress` with the same `id`. At most 1 per second per window. A reload, navigation or the window closing stops it. |
| `project-clone-cancel` | `id` | Stops that clone; its own answer follows. |
| `host-retry` | `id`?, `host` | [Needs you](needs-you.md)'s Retry of one host: the broker's `host.retry`; answered with `host-retried`. A page of an unverified server is answered `unauthorized`. |
| `terminal-wake` | `id`?, `session`, `expect`: `{host, createdAt}` (`host` null for this Mac), `project`, `agent`, `text`, `token`, `issuedAt` | [Needs you](needs-you.md#wake-up)'s Wake up, one click: the broker's `wake`; answered with `terminal-woken`. The page makes a new `token` and `issuedAt` for each click, and waits 75 s for the answer before calling the outcome unknown. A message with anything off in it is dropped whole. At most 1 per second per window. A page of an unverified server is answered `unauthorized`. |
| `terminal-copy` | `text`: 1 byte to 1 MiB of UTF-8 | A copy tmux made in an in-app terminal, which the app puts on the Mac's clipboard ([Copying](#copying)). The page sends it only right after the user's copy gesture in that view. Never relayed to the broker and never answered; from a page of an unverified server it is dropped. |

App → page: `window.dispatchEvent(new CustomEvent("hivemind:terminal", {detail}))`
(`TERMINAL_EVENT`; `parseTerminalEvent` reads the detail):

| type | fields |
| --- | --- |
| `terminal-status` | `tmux`: `available` \| `missing` \| `unknown`; `broker`: `connected` \| `connecting` \| `unavailable` \| `unverified` |
| `sessions` | `items` as the broker sends them, with `null` for a missing project or agent, and `host` only on a host's session |
| `terminal-launched` | `id`, `names`, `created`, `errors` (a `clone-required` one with its `clone` offer) |
| `terminal-attached` | `id`, `stream`, `session` |
| `terminal-output` | `stream`, `data` base64 |
| `terminal-exit` | `stream`, `status` |
| `terminal-killed` | `id`, `session`; or, answering a batch `terminal-kill` or a `terminal-kill-exact`, `id`, `sessions` (the names that ended, in order) and `errors`: `[{session, code, message}]` (`no-such-session` for one that had already ended or, for an exact kill, that another session replaced under its name). The page takes off its list only the sessions its own request named, as it named them: a later session of the same name, already listed when the answer comes, stays. |
| `template-secrets` | `id`, `template`, `names` |
| `account-prepared` | `id`, `ok`, `loggedIn`, and `error` when `ok` is false |
| `conversations-found` | `id`, `conversations`: by agent id, each `{cli, software, id, cwd, at}`, with `host` on a host's conversation only, `size` (bytes) when the scan gave one, and `folder`?, `accounts`? |
| `recovery` | `id` (null on a push, which reaches a page that subscribed to sessions), `items`: the lost sessions, each `{name, project, agent, createdAt, host?, account?, driver?, profile?, lostAt?}`; the page leaves out a `profile` it does not know |
| `project-cloned` | `id`, `host`, `cwd` |
| `clone-progress` | `id`, `text` |
| `host-retried` | `id`, `host` |
| `terminal-woken` | `id`, `session`, `outcome` (`sent`, `not-sent` or `unknown`) |
| `terminal-error` | `id`, `code`, `message`, `stream` |

`terminal-status` is sent on every `sessions-subscribe`, and then on every
change once the page has sent any terminal message.

### Reconnecting a terminal

A stream that ends without an exit status the page did not ask for is
**lost**, not ended: the app's broker connection dropped (Hivemind Server
restarted), or the broker no
longer knows the stream (`no-such-stream`). The in-app terminal then keeps its
screen under **Reconnecting…** and, once `terminal-status` says the broker is
`connected` again and the session list shows the session alive, attaches the
same screen to the **same** tmux session again, at its current size (after
250 ms, then 1, 2 and 5 s between attempts, 5 s from then on); tmux redraws it
on attach. An attach refused while the broker settles is retried; only
`no-such-session` stops it. An exit **with** a status is real: the terminal says
**Session ended.** once the broker no longer lists the session, and
**Detached from <name>.** (with **Reconnect**) while it still runs. While a
terminal reconnects, the panel and a DM's **Terminal** tab stay; only a broker
that is `unverified`, or a session list without the session, replaces them.
This is the page's behavior in both apps (`web/use-terminal.ts`, handler
`lost`; `web/TerminalView.tsx`); `BrokerClient` reconnects the broker by itself
([Clients](#clients)).

### Copying

A drag in an in-app terminal is a tmux selection (tmux runs with `mouse on`).
Letting go of the button copies it to the Mac's clipboard, for a session on this
Mac and on a [remote host](remote-hosts.md#sessions-and-terminals) alike:

- **tmux sends its copy to its clients.** tmux copies the selection into its
  paste buffer and, since `set-clipboard` is `external` and the client's
  terminal is `xterm-256color` (terminal feature `xterm*:clipboard`), also
  writes it as OSC 52, `ESC ] 52 ; ; <base64> BEL`, to every client showing
  the pane: the in-app terminal the user dragged in, but also another window or
  Terminal.app on the same session. Both settings are tmux's defaults, so
  Hivemind's config sets neither, and a running Hivemind tmux server already
  has them. On a remote host the sequence comes back through the `ssh -tt`
  attach.
- **tmux is not what keeps the clipboard safe.** With `set-clipboard external`
  tmux drops an OSC 52 that a program prints in a pane, but that is all. Any
  process that reaches tmux's socket, a program in a pane included (it has it
  in `$TMUX`), can send one to the clients with `tmux set-buffer -w`. DCS
  passthrough (`ESC P tmux; … ESC \`) can carry a raw one to the client: tmux
  3.3 and later pass it only with `allow-passthrough` on, which is off by
  default and Hivemind's config leaves off, while older tmux passes it always.
  And a remote host's output reaches the page before its tmux even starts.
  `TmuxClipboardTests` runs the real tmux with Hivemind's config and two
  clients attached in PTYs as the broker attaches them, wherever tmux is
  installed: tmux drops a pane's own OSC 52, sends a drag's copy to both
  clients, and sends one for `set-buffer -w`.
- **Only right after your own copy gesture in that view.** So each in-app
  terminal takes an OSC 52 only within 3 seconds (`COPY_GESTURE_MS`) after the
  user's own copy gesture in it, and only the first one: a mouse-up that ends a
  drag, or a double or triple click (tmux copies a word or a line 0.3 s
  later), begun in the terminal with the main button, or a key other than a
  modifier alone while it has focus (tmux's copy mode takes keys too). Every
  other OSC 52 is dropped: a copy made in another view of the session, one
  nobody asked for, a second one. What remains is one write within those 3
  seconds after your own action in that view, by whatever can send the client
  an OSC 52 then (above), such as a program in the session you are typing in.
- **The page takes a set, never a query.** xterm.js has no OSC 52 handler of
  its own; `web/terminal-clipboard.ts` adds one. It takes a set whose
  selection is empty (as tmux sends it) or any of `c`, `p`, `q`, `s` and `0`–`7`,
  and whose data is base64 of 1 byte to 1 MiB of UTF-8 text. It never answers a
  query (`?`), so nothing can read the clipboard through a terminal. Malformed
  data, text that is not UTF-8, and a larger copy (dropped whole, never cut)
  change nothing and do not use up the gesture. xterm never shows the sequence.
  When a stream is lost, the view writes CAN (`0x18`) to its screen before it
  reconnects: a sequence the stream cut short is dropped, rather than ended by
  tmux's redraw (which starts with `ESC`) and copied half.
- **The app writes the clipboard.** WebKit lets a page write the clipboard only
  during a user gesture, and tmux's copy arrives after the mouse-up, so the page
  sends `terminal-copy` and Hivemind.app puts the text on the general pasteboard.
  The app checks its type and size again. It passes the same
  [trust gate](macos.md#verifying-the-server) as every terminal message, so a
  page of an unverified server cannot write the clipboard. In a browser, which
  shows no in-app terminal, the page would use `navigator.clipboard.writeText`
  and ignore a refusal.
- **Option+drag** makes a selection in xterm.js itself, copied with **⌘C**. It
  is also how to select while the program in the pane takes the mouse (mouse
  reporting): a plain drag then goes to the program, and tmux copies nothing.

### Flow control to the page

The page draws output more slowly than a busy agent can print it, so the app
does not hand the page everything as fast as the socket delivers it
(`TerminalBridgeRouter`, `TerminalOutputFlow`):

- **One event per stream per frame.** The app gathers a stream's output for
  about 16 ms (`TerminalBridgeRouter.outputInterval`) and sends it as one
  `terminal-output`, split at 256 KiB (decoded); a stream that gathers 256 KiB
  goes at once. Any other event first sends what was gathered, so the page
  sees events in the broker's order, and a stream's last output still comes
  before its `terminal-exit`.
- **The page acks what it drew.** When xterm has processed an output (its
  write callback), the page sends `terminal-ack{stream, bytes}` with that
  output's decoded length (`terminalDataLength`), once per output.
- **The app pauses the broker above a high-water mark.** The app counts, per
  stream, the bytes it sent or gathered and the page has not acked. When the
  window's total goes over 1 MiB (`TerminalOutputFlow.pauseAboveBytes`), the
  app stops reading its broker socket; below or at 256 KiB
  (`resumeAtBytes`) it reads again. While it does not read, the broker's own
  [backpressure](#limits-and-flow-control-brokerlimits) stops reading that
  connection's PTYs, and tmux keeps the output meanwhile. Other windows have
  connections of their own and are not held back.
- **Nothing waits for an ack that cannot come.** A stream's count is dropped
  when it exits, when the page detaches it (its output until the `exit` is then
  dropped too, and so are its acks), and on a reload, navigation or the
  connect screen. An ack for a stream that is not the page's, or for more than
  is pending, changes nothing beyond zero.

A pause holds back everything on that window's connection, not only output:
answers and session pushes wait with it. That is bounded by how fast the page
draws, and it keeps memory in the app, WebKit and the page bounded. The page ends its streams
itself when the broker leaves `connected`; the app also sends `terminal-exit`
with `status: null` for each.

Besides the broker's own errors, the page can get `terminal-error`s that the app
makes:

| code | when | message |
| --- | --- | --- |
| `internal` | a `terminal-launch`, `terminal-open`, `terminal-kill` or `terminal-kill-exact` over its throttle (with the request's `id`, if any) | "Hivemind is still handling the last request. Try again in a moment." |
| `internal` | the broker is unreachable | "Hivemind Server is not running. Start Hivemind Server to use terminals." |
| `internal` | the connection dropped before the answer | "Lost the connection to Hivemind Server." |
| `no-such-session` | `terminal-open` on a session that is not running | "<name> is not running" |
| `tmux-missing` | Terminal.app would attach, but tmux is missing | "Install tmux: brew install tmux" |
| `bad-message` | a folder too long once `~` is expanded | names the launch |
| `unauthorized` | any `terminal-launch`, `terminal-open`, `terminal-attach`, `terminal-kill` or `terminal-kill-exact` in a window opened on a server the app could not verify | "Terminals are off in this window: Hivemind couldn't verify that Hivemind Server started this server." |

With the broker `unavailable`, the page shows **Start Hivemind Server to use
terminals** with a **Start Hivemind Server** button. The button opens
`hivemind-server://start` in the page's main frame; the app cancels that
navigation, launches Hivemind Server.app (or asks the running one to start its
server, as the connect screen does) and retries the broker at once. There is no
bridge message for it. With tmux `missing`, the page shows **Install tmux: brew
install tmux**.

With the broker `unverified`, the window was opened with **Open without
terminals** on a server Hivemind.app could not verify
([Verifying the server](macos.md#verifying-the-server)). No terminal message
from that page reaches the broker: `sessions-subscribe` is answered with this
status and every request with the `unauthorized` error above. The page says
that terminals are off in this window and offers no button.

## Security notes

- **Whoever controls the page can run commands through terminals.** Hivemind.app
  accepts `terminal-*` messages from the main frame of the local origin it
  connected to, and the Node server serves that page. So a compromised Node
  server (anything that can change what it serves), or an XSS in the web UI,
  can launch sessions running commands of its choosing as you, read their
  output, type into them and kill them. This is accepted: the page is
  Hivemind's own UI and holds the Human session, so it gets the same trust as
  the UI itself, and by the user's choice a launch needs no confirmation
  ([security note](macos.md#security-note)). What bounds it:
  - **Origin pinning.** Only the main frame of the pinned loopback origin
    (`http://127.0.0.1:<port>` of the server the window connected to and
    verified; see the next note) is heard;
    another origin or an iframe is not. A browser has no bridge, so no web page
    in a browser can reach a terminal.
  - **Strict validation and limits.** Every message is parsed strictly and
    dropped whole if any part is off, with the sizes of
    [Limits](#limits-and-flow-control-brokerlimits); the broker checks
    everything again. `terminal-launch`, `terminal-open` and `terminal-kill`
    (with `terminal-kill-exact`) are each throttled to one per second per
    window (a batch of at most 24 sessions counts once). Streams belong to the
    page that attached them.
  - **The broker token and the socket's mode** keep out other local users and
    anything that cannot read the user's files; the page never sees the token.
  - **No terminal API in the Node server.** It gains nothing that runs
    commands, opens a PTY or reaches the broker, so a client that only talks
    HTTP to it (another app, a browser tab, an agent over MCP) cannot reach a
    terminal without a page loaded in Hivemind.app. The only terminal field
    the server knows is `agent.terminalSession`, a pattern-checked label.
- **Squatting the server's port.** Hivemind.app finds its server on a
  loopback port. While Hivemind is not bound there (not started yet,
  restarting, stopped), anything else can bind `127.0.0.1:7420` — another macOS
  user, or a sandboxed app that may not read your files — and answer
  `/api/health` exactly like Hivemind. Without more, the app would load its page
  and give it the whole bridge, and so terminals: commands as you. What closes
  it is the **instance challenge**: Hivemind Server.app starts every server with
  a fresh 256-bit secret, passed to node only in `HIVEMIND_INSTANCE_SECRET`
  (which the server deletes from its environment at once, so nothing it spawns
  inherits it) and written into `server.json`, `0600` in the `0700`
  app-support folder. Before a window loads a page, the app sends a fresh
  32-byte nonce to `GET /api/health/instance` and compares
  `HMAC-SHA256(secret, "hivemind-instance-v1\n" + nonce + "\n" + port)` in
  constant time. A squatter cannot read the secret, and a replayed or relayed
  answer is for another nonce or port. A server that fails, or one the
  discovery file does not name (a `hivemind serve` started by hand), is only
  ever opened on request with **Open without terminals**, and then no terminal
  message reaches the broker. The app checks again on every reload, on every
  page load it did not start itself, and whenever `server.json` changes; while
  the file is gone, a verified page's terminal messages wait. See
  [Verifying the server](macos.md#verifying-the-server).
- **Another local process running as the user** can read `broker.token` and
  use the broker. Processes of other users are refused by the socket's mode and
  by the peer check. It could already run commands as the user, so the token only
  keeps out processes that cannot read the user's files. For example, a sandboxed app can read
  neither the token nor the folder.
- **No shell built from strings.** Every tmux call is an argv array. The only
  shell text is the launch command itself, which is the agent's command by
  design, with the folder single-quoted before it, and before that the line
  that loads a launch's environment variables and template secrets from its
  single-quoted file.
- **No secret in argv or a log.** The sheet's environment variables travel in
  the launch message, and they and a template's secrets in a `0600` file that
  the session deletes on reading it, never in tmux's arguments, the script text
  or tmux's environment, and nothing prints a value
  ([Launch file](#launch-file), [Launch environment](#launch-environment)). Whoever controls the page can
  of course read what the user types into it, as with any field. tmux format expansion and
  its `;` command separator are handled as described in
  [What tmux runs](#what-tmux-runs).
- **No login is read for an account.** A shadow's checks and Prepare look only
  at whether a login is there (a regular `auth.json` or `.credentials.json`, or
  a top-level `oauthAccount` key in `.claude.json`), never at its value. The
  Claude tap keeps the status-line input in the account's own `0700` folder
  under the app-support folder, and its `limit-error` keeps only a time. The
  usage probe decodes only the quota keys of `.claude.json` (with the login's
  `accountUuid`, to compare) and of `codex app-server`'s replies, and posts
  fixed error messages, never a
  command's output ([What never appears](accounts.md#what-never-appears)).
- **The clipboard is written, never read.** A page that may use terminals can
  put text on the clipboard (`terminal-copy`, at most 1 MiB). The in-app
  terminal sends one only for an OSC 52 that arrives within 3 seconds after the
  user's own copy gesture in that view, once per gesture, since tmux passes on
  copies from other views and from anything that reaches its socket
  ([Copying](#copying)). Nothing gives the page, or a program in a session, the
  clipboard's contents.
- **The user's tmux is never touched.** Everything goes to `-L hivemind` with
  Hivemind's own config, and only `hm-*` sessions are listed.
- **Bounded everything**: line sizes, launches, one tmux command, streams,
  connections, input and output chunks, and buffered output with backpressure,
  from the PTY to the page. A PTY stops being read while more than 1 MiB of its
  output waits for the main queue, and again below 256 KiB (`PTYReadGate`), on
  top of the per-connection backpressure. A misbehaving client can slow only its
  own streams.

## Resuming conversations

A **Resume same agents** card has a **Conversation** field: the session or
chat ID of the agent's CLI conversation to continue. Empty starts a new one.
The launch adds it the CLI's way: `codex … resume <id> '<prompt>'`,
`claude --resume <id>`, `agent --resume <id>` for Cursor. Other software cannot
resume from here.

**Find last conversations** fills every card from this Mac's transcripts
(`GET /api/ui/agents/conversations`) and, in the apps, each online remote host's
([Conversations](remote-hosts.md#conversations)). It reads only the files written in the last
7 days (restart recovery looks back further: [Restart recovery](#restart-recovery)):

- Claude: `~/.claude*/projects/*/<session>.jsonl`, and the `projects` folder of
  each Claude [account](accounts.md)'s config folder. A shadow's `projects` is a
  link to its shared tree's, so a transcript counts once, under the first home
  that has it (`~/.claude` first);
- Codex: `~/.codex*/sessions/**/rollout-*.jsonl`, and each Codex account's
  `sessions`. Homes that share one sessions folder count it once, under the
  first home;
- Cursor: `~/.cursor/chats/*/<chat>/store.db`.

An agent's conversation is the newest transcript whose first agent name is its own
and whose folder, when the transcript records one, is in the agent's project. The
first name comes only from what Hivemind writes there for that agent: the launch
prompt (`Call the hivemind MCP tool join with role=…, resume=<name>`, or "You are
the Hivemind worker <name>, reserved for one task"), join's answer
(`{"name":"<name>","describe":…}`, the first answer of a new agent, whose prompt
names no one), or whoami's or wait's (`"you":{"name":"<name>"…}`). A name merely
mentioned, `resume=Atlas` in a message about these docs, names no one. A later
name is one the agent talked about. Nothing else of a transcript is read or
returned, but the file's size ([Conversation size](#conversation-size)).

Each conversation also says the folder it was found in (`~/.claude2`) and the
accounts whose config folder holds it. The card says where it was found, with
the transcript's size and when it was last written ("Last conversation on This
Mac, in ~/.claude (Team). 2.1 MB · last written 3h ago"; information only, as
the agent panel's [Conversation size](#conversation-size)), keeps both with its
Resume card in this browser, and follows it
([Resuming a conversation](accounts.md#resuming-a-conversation)):

- **Host.** The card's **Host** becomes the host whose transcripts hold it
  (This Mac or a [remote host](remote-hosts.md#conversations)), whatever the
  sheet's Host says. The sheet's Host is for new launches and for agents
  whose host is not known; a card with no conversation found keeps the host it
  last ran on, else the one a restart took its session on
  ([Restart recovery](#restart-recovery)). Where an agent last ran is kept
  on its card whatever launched it: every agent Hivemind.app sees running
  in its own session leaves its host there, a launch from the sheet or a
  template leaves its host and account, and a new agent's launch is kept
  under its session's name (this browser's `hivemind-launch-sessions`, for a
  week at most) until the agent that joined from it reports it.
  A card's known host stays while the hosts are read (it waits: "Reading the
  hosts…"), and when that host is no longer configured the card says so and
  only Human picks another; it never falls back to This Mac by itself.
- **Account.** When an account's folder holds it, the card's **Account** pins
  that account (of several, the one it last ran under) and its Software is the
  driver's own command (`claude`, `codex`), which reaches that folder through
  the account, so the account's variables and [command](accounts.md#command)
  apply. In no account's folder, the card takes the command named after
  the home instead, `claude2` for `~/.claude2` or `codex2` for `~/.codex2`,
  because only that home can continue it. Either way the command is on the
  card itself, so changing the sheet's Software later never sends the
  conversation to another CLI.
- **Checks.** A card whose Host or Account cannot reach its conversation says
  so under the card and blocks the launch: "This conversation is on Build Mac:
  pick that Host, or clear Conversation to start a new one.", "This
  conversation is in `~/.claude-personal`, which Work does not use: pick
  Personal, …", and on Auto when only some accounts hold it, "pick the account
  that holds it (Personal) instead of Auto." The card also keeps the CLI the
  conversation belongs to ("This is a Claude conversation: set this card's
  Software to claude, …") and each holder's config folder when it was found:
  an account whose folder changed since no longer holds it ("Find last
  conversations again"), checked again when Launch resolves the account. While
  the account catalog cannot be read, a conversation whose account matters is
  not launched. A conversation typed by hand, or found by an older Hivemind that
  did not say where it was, is not checked.
- **Running.** A card's agent runs when the broker lists a live session
  recorded for it (its project and name), or recorded for no agent and reported
  by it: that session is reused and keeps its host and account. A session
  recorded for another agent is never this one's, whatever it reported.

A fixed agent's **Resume** (its panel) starts from an empty card, but still on
the host it last ran on.

## Conversation size

The agent panel shows an agent's CLI conversation and how large it has grown,
in its **Overview**:

```text
Conversation   11.8 MB · last written 5m ago · claude2 · Build Mac
               c1a2b3c4-0000-4000-8000-000000000001  Copy
```

It is the size of its transcript file, when that file was last written, the
command of the CLI home that holds it, and where it is (**This Mac** or the
remote host), then the conversation ID, smaller, with **Copy**. This is
information only: nothing warns, no size is a limit, and Hivemind never starts
a new conversation for an agent by itself.

- **Which conversation.** The agent's last one, found as
  [Find last conversations](#resuming-conversations) finds it: the newest
  transcript written in the last 7 days whose first agent name is the agent's
  own, in its project's folder. For an agent with a session, it must also have
  been written since that session started: an older one is not the session's,
  and the line says `Unknown · nothing written since its session started` (a
  session whose CLI has written nothing yet, or one launched outside the
  project's folder, below).
- **Which session.** The one the agent reported on its latest join, when the
  broker lists it as launched for the agent's project, and for this agent or for
  a new one (a fresh launch records no name), and no other agent holds it: the
  report is the agent's own word, so another agent's session is never asked
  for. Else the one live session recorded for the agent's project and name.
  When the reported session is no longer listed, because its host went offline,
  the panel goes by where it last saw that session listed.
- **Which size.** The bytes of that transcript file: Claude's
  `projects/<folder>/<session>.jsonl` under the account's config folder, Codex's
  `sessions/…/rollout-*.jsonl`. It reads as `B`, `KB`, `MB` or `GB` (1024 each).
  A Cursor chat is a database, not a transcript file: the line says
  `Size unknown`. The CLI homes read are the `~/.claude*` and `~/.codex*`
  folders of the user's home and, from the server's account catalog, every
  account's `homePath` and `shadowPath` as stored, a `~/` one in the home of the
  Mac that has the conversation ([Accounts](accounts.md)).
- **Where it is read.** Where the conversation lives. The page asks the broker
  (`conversations-find`, then `conversations.find`, with the account homes as
  `homes`) for this one agent: on the remote host that runs the agent's session,
  or on this Mac (no `host`) when the session runs here. When that host is
  offline it is still the one asked, and the line says
  `Unknown · Build Mac is offline` until it is back, never another Mac's older
  conversation. An agent with no session is looked for on this Mac and on every
  online host, and its newest conversation is shown; a host that cannot be
  asked is skipped.
- **How the broker reads it.** It runs `hivemind conversations`, the server's
  own scan (`lastConversations`, `src/server/cli-conversations.ts`), with the
  agents on stdin: on a host with the host's
  [runtime](remote-hosts.md#remote-runtime) (`conversationsOnHost`), on this Mac
  with the Node.js and the server Hivemind Server.app bundles
  (`ConversationScan`, `conversationsHere`), which is what a host's runtime is a
  copy of. The command gets the user's home and `PATH=/usr/bin:/bin`, nothing
  else of the app's environment, and 30 s. The broker reads no transcript itself
  and logs only how many conversations were found.
- **When.** Once, when the panel opens, and again when the agent's session
  changes: another session, the same name created anew, a session that ends, a
  host that goes offline or comes back, the agent's join (it comes online or
  reports its session), or a reconnect of Hivemind Server. Meanwhile the line
  says `Looking…`, never the previous answer. It is not refreshed otherwise
  while the panel stays open: close and reopen the panel for the current size.
- **Unknown.** `Unknown` when no transcript of the last 7 days
  names the agent (an agent that has not joined yet, or one whose CLI keeps no
  such file), while Hivemind Server is not connected, or when the lookup failed:
  the line then adds why (`Unknown · Build Mac is offline`). An agent launched
  outside its project's folder (another Workspace path, or with **cd into
  workspace path** off) is `Unknown` too: the transcript's folder is how a
  same-named agent of another project is told apart, and Hivemind records no
  launch folder. When Hivemind Server has not listed its sessions after 10 s
  (a listing that failed answers nothing), the line says
  `Unknown · Hivemind Server did not list its sessions`, until a list comes. A
  host or account catalog the server does not give within 10 s leaves this Mac
  and the default homes. A Hivemind Server.app run outside a built bundle has no
  server to run, and answers `This Hivemind Server cannot read this Mac's
  conversations`.
- **Only in the apps.** A browser has no broker and shows no Conversation
  line. Neither does the panel of a removed or archived agent.

`GET /api/ui/agents/conversations` and `hivemind conversations` return the same
`size` with each conversation; the Launch sheet does not use it, nor `homes`.
`hivemind conversations` reads `{"agents": [{id, name, worktree}], "accounts"?:
[{id, driver, homePath, shadowPath}], "since"?: ms, "homes"?: [{driver, path}]}`
on stdin: up to 32 homes, each `claude` or `codex` and a path an account may have.

Tests: `src/server/cli-conversations.test.ts` (the size, the names a
transcript gives, around the real launch prompt and join answer, and account
homes), `macos/Tests/HivemindKitTests/ConversationScanTests.swift` (this Mac's
lookup, with a fake bundled `node`), `RemoteHostAccountsTests` (a host's),
`BridgeTerminalTests`, `web/native-bridge.unit.test.ts`,
`web/agent-conversation.unit.test.ts` (which session is the agent's) and
`web/agent-panel.unit.test.tsx` (the panel, each change of session, an offline
host and a broker that lists nothing).
