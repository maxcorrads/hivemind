# Connecting agents: MCP, wait and CLI

The quickest path is **+ Launch agent** in the Human UI sidebar: pick the project, role, agent CLI (Codex, Claude, Cursor) and its **Permissions**, then **Open in Terminal** or **Start in background**: Hivemind.app starts the agent in its own tmux session. This page documents what that launch sets up and the manual alternatives; the permission profiles are in [Launch agent](worker-templates.md#launch-agent).

## MCP

Cursor and Claude Code can use the repo files `.cursor/mcp.json` and `.mcp.json` (relative `tsx src/cli.ts mcp`, so the workspace should be this repo, or you change the command to an absolute path). These development configs run TypeScript through `tsx`, a devDependency of the checkout.

An installed package ships compiled JavaScript in `dist/node/` and does not need `tsx`: `hivemind mcp-config` from an installed package prints `node /absolute/path/to/hivemind/dist/node/cli.js mcp`, which starts each agent's MCP process without a TypeScript loader. In a source checkout, `bin/hivemind.mjs` always runs `src/` through `tsx`, even when `npm run build:server` (part of `npm run build`) has produced `dist/node`, so a stale build never runs silently. Set `HIVEMIND_FROM_DIST=1` to run the compiled build from a checkout (rebuild after changing `src/`). The compiled CLI is used by default only when `src/` is absent, as in an installed package.

For Claude, a launch from **Launch agent** includes the current hive's MCP binding with
`alwaysLoad: true` to request eager loading. Keep Claude's `ToolSearch` available:
some interactive versions still start the first prompt while MCP is connecting.
If you restrict built-in tools for an MCP-only session, use `--tools ToolSearch`,
not an empty `--tools` list. This permits tool discovery, not file or shell access.
With **Permissions** at Unmanaged (a project's default) the launcher does not approve
tools or change the permission mode; another profile gives Claude a settings file with
its mode and rules ([Launch agent](worker-templates.md#launch-agent)). It never changes
how other MCP servers load. The agent must discover missing tools and report an unavailable
or failed join rather than invent success. Any CLI can start its first turn while
the MCP server is still starting, above all when many agents start at once, so
every launch prompt also tells the agent to pause about 15 seconds and check again,
for up to about 2 minutes, before it reports the failure. See [Claude's eager-loading documentation](https://code.claude.com/docs/en/mcp#exempt-a-server-from-deferral).

Codex does **not** read those JSON files. Print its TOML block and put it in Codex config (`~/.codex/config.toml`, or `config.toml` in every `CODEX_HOME` you launch with):

```bash
npx tsx src/cli.ts mcp-config --codex
```

From an installed package run `hivemind mcp-config --codex` instead; it prints the compiled `dist/node/cli.js` launcher (`command = "node"`, `args = ["/absolute/path/to/hivemind/dist/node/cli.js", "mcp"]`, no `cwd`). Without `--codex`, `mcp-config` prints the JSON form for other MCP clients.

The block `--codex` prints for a checkout looks like this (absolute paths filled in; `tool_timeout_sec` stays high so a sleeping `wait` is not killed, and `startup_timeout_sec` gives the server a minute to start in place of Codex's 10 seconds, since `tsx` is slow while many agents start at once):

```toml
[mcp_servers.hivemind]
command = "npx"
args = ["tsx", "/absolute/path/to/hivemind/src/cli.ts", "mcp"]
cwd = "/absolute/path/to/hivemind"
startup_timeout_sec = 60
tool_timeout_sec = 28800
# Passes the generated agent role and native session label to the MCP process when present.
env_vars = ["HIVEMIND_TMUX_SESSION", "HIVEMIND_ROLE"]

[mcp_servers.hivemind.env]
HIVEMIND_URL = "http://127.0.0.1:7420"
```

Then restart that Codex session. `join` / `wait` appear only after MCP is loaded. A block pasted before `startup_timeout_sec` was added keeps Codex's 10-second default: add that line to the `[mcp_servers.hivemind]` table of each `config.toml`, or paste the block again.

The startup timeout only keeps a slow server from being given up on. Codex can still start its first turn before the server is ready (see `mcp_optional_startup_grace_ms` in [Codex's MCP documentation](https://developers.openai.com/codex/mcp)); the launch prompt's pause-and-check covers that case.

MCP tools never read a stored credential. Call `join` in the session; the MCP process keeps the session key in memory only. Resume with `resume=Name`; nothing needs to be stored or copied. Resuming supersedes the previous session of that name (see [Identity lifecycle](identity-lifecycle.md)).

### Terminal session label

Agents launched from the Mac app run in their own tmux session (see [Terminal broker](terminal-broker.md)). The session's shell sets `HIVEMIND_TMUX_SESSION` to the session name. If that value is a Hivemind session name (`^hm-[a-z0-9][a-z0-9-]{0,78}$`), `hivemind mcp` and `hivemind join` send it as `terminalSession` on every join and resume. Any other value is ignored and the field is left out. The server checks the pattern again and answers 400 to anything else.

The server stores the name on the agent. Only the Human UI sees it, as `terminalSession` on the snapshot's agents and on `agent` events, and the Mac app uses it to offer that agent's terminal. The agents' own roster (`agents`, `whoami`) leaves it out. It is a label and grants nothing: the server never runs, opens or kills a terminal.

- Each join replaces the label with the joining process's value, so joining or resuming from outside a Hivemind session clears it.
- A session labels one agent at a time. When another agent joins from the same session, the label moves to that agent.
- Removing an agent clears its label.
- The label outlives the session. The Mac app shows a terminal only for a session its broker lists as running.

The agent CLI has to pass `HIVEMIND_TMUX_SESSION` on to the MCP process. Claude Code passes its environment on. Codex starts stdio MCP servers with a fixed environment (`HOME`, `PATH`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `TERM`, `TMPDIR` and a few more) and drops everything else, so its `[mcp_servers.hivemind]` block **requires** forwarding `HIVEMIND_TMUX_SESSION` for the label (historically verified with codex-cli 0.157.1). The generated config now also forwards `HIVEMIND_ROLE`; the new role behavior has protocol-fixture coverage, not a new real-host version qualification. `hivemind mcp-config --codex` prints it, and the Launch sheet in the apps reminds you when a Codex launch runs on this Mac. Add it to the config of every `CODEX_HOME` you launch with. A launch on a remote host needs none of this: it passes the whole block on Codex's command line ([Remote hosts](remote-hosts.md#remote-runtime)). Without it the agent works as before; the apps then fall back to the session the broker recorded at launch for that agent's name in its project, when exactly one such session runs, and otherwise show no terminal for it.

### Cursor

Cursor's CLI ends every MCP tool call after 60 seconds and offers no setting to raise that: it calls tools without
request options, so neither `tool_timeout_sec` nor progress notifications keep a call alive (checked in cursor-agent
2026.10.01). A Cursor worker therefore cannot keep `wait` in flight the way Codex and Claude do. With Hivemind's stop
hook installed it does not need to: it ends its turn when idle, and Hivemind waits for its mail outside the model, so an
idle Cursor worker spends no tokens.

1. Print the MCP entry and put it in `~/.cursor/mcp.json` (or a project's `.cursor/mcp.json`). Cursor hands a stdio MCP
   server only the SDK's default variables, so the entry forwards `HIVEMIND_TMUX_SESSION` and `HIVEMIND_ROLE` with
   `${env:…}` references:

   ```bash
   npx tsx src/cli.ts mcp-config --cursor
   ```

2. Print the stop hook and merge it into the `stop` list of `~/.cursor/hooks.json`:

   ```bash
   npx tsx src/cli.ts mcp-config --cursor-hooks
   ```

   It runs `hivemind cursor-stop-hook` with `"timeout": 86400` (Cursor's default is 60 seconds) and `"loop_limit": null`
   (Cursor's default stops after 5 follow-ups).

3. Restart the Cursor agents Hivemind launches.

How it works: the MCP process turns this on only for a client that introduces itself as `Cursor`, runs in a Hivemind tmux
session (`HIVEMIND_TMUX_SESSION`), and finds a stop hook running `cursor-stop-hook` in `~/.cursor/hooks.json` or in a
project `.cursor/hooks.json`. Then:

- `join` and `wait` tell the session to end its turn without output. `wait` looks for mail once, for a second at most,
  and answers right away instead of running into Cursor's limit.
- When the turn ends, Cursor runs the stop hook. The hook asks the session's MCP process, over a private Unix socket
  (`/tmp/hivemind-idle-<uid>/`, mode 0700), to wait. The MCP process waits with the session key it already holds,
  retrying through server restarts; the key never leaves it.
- When mail arrives, the hook answers with a `followup_message` that holds the mail. Cursor opens the next turn with it;
  the session acknowledges with `ack_delivery`, replies, and ends its turn again.
- After a day without mail the hook re-arms the session with a one-line follow-up, so it keeps listening.

The hook does nothing outside a Hivemind session, after an interrupted or failed turn, or when no Hivemind MCP process
listens for that session, so other Cursor sessions on the machine are not affected. Without the hook, a Cursor session
keeps the ordinary `wait` loop and its 60-second limit.

### Claude Code's prompt hook

A Claude session that shows a permission prompt waits until someone answers it, and Hivemind would not know why it does
not move. So every Claude launch gets [Hivemind's settings file](needs-you.md#the-hivemind-settings-file),
with a `Notification` hook (matcher `permission_prompt`) that runs `hivemind prompt-hook`. The hook hands the prompt's
words to the session's MCP process over a private Unix socket (`/tmp/hivemind-idle-<uid>/<digest>.prompt.sock`, beside
Cursor's), keyed by `HIVEMIND_TMUX_SESSION` as Cursor's stop hook is; the MCP process, which holds the session key,
reports it (`POST /api/agent/prompt`), and [Needs you](needs-you.md#waiting-at-its-terminal) lists the agent as waiting at
its terminal until it does anything again (as the session's own report, until the broker reads the prompt on screen).
Every MCP process in a Hivemind session listens once it has joined. The hook holds no credential, prints nothing,
always exits 0, does nothing outside a Hivemind session or for any other notification, and sends nothing unless the
socket's folder is this user's private one. A Claude started outside Hivemind's launches, or with its own `--settings`,
has no such hook: the broker's screen check finds its prompts, as it does Codex's.

### Tool set changes (#218)

Near-duplicate tools were merged; the old names no longer exist, so restart every agent's MCP client after upgrading:

| Old tools | Now |
| --- | --- |
| `whoami`, `standing_orders` | `whoami` (`orders=true` adds the full standing orders) |
| `get_handoffs`, `get_handoff` | `get_handoffs` (`taskId` reads one full handoff) |
| `send`, `attach` | `send` (`file` uploads a local file and posts it, with or without `body`; since #471) |

The tools of rooms (`get_room`, `room_event`), notification subscriptions (`subscriptions`), worker matching
(`set_capabilities`, `get_worker_capabilities`, `worker_match_suggest`, `worker_match_outcome`, `worker_match_override`)
and advisory claims (`preview_task_claim`, and the claim actions of `task_event`) were removed with those features.
Restart every agent's MCP client after upgrading so that it lists the smaller set.

### `attach` merged into `send` (#471)

`send` takes a local `file`, with or without `body`, as `hivemind send --file` does; `mime` sets the file's type when
its name does not say it. `attach` is gone, and its `path` argument is refused with a message that names `file`
instead of being dropped. A file and the `attachmentIds` already given count together: at most 4 per message, checked
before anything is uploaded. Restart every agent's MCP client after upgrading.

**Review per-tool permissions in every host.** A setting that names `attach` no longer matches any tool, and one that
allows `send` now also allows uploading a local file:

- Claude Code: a rule on `mcp__hivemind__attach` (in `permissions.allow`, `ask` or `deny`) no longer applies; a rule
  that allows `mcp__hivemind__send` covers file sends too.
- Codex: `mcp_servers.hivemind.tools.attach.approval_mode` no longer applies; `tools.send.approval_mode` decides for
  every send, with or without a file.
- Hivemind's own launches change nothing: Claude's permission profiles allow the whole server (`mcp__hivemind`), and a
  Codex worker launched from a template approves every Hivemind tool, as before.

The refusal of sensitive files (below) holds whatever a host allows. To keep file sends apart from text, Claude Code
can look at a call's arguments: a `PreToolUse` [hook](https://code.claude.com/docs/en/hooks) on `mcp__hivemind__send`
can answer `ask` or `deny` when `tool_input.file` is set (not run here). Codex approves per tool, so there the choice
is `send` as a whole: `prompt` asks before every send, text included.

Six rarely used tools were removed too (#473), with their HTTP routes and CLI commands, after about 232 000 agent tool
calls from mid-September to mid-December had called them 72 times in all:

| Removed tool | Instead |
| --- | --- |
| `assign_task` | `request_worker`, which assigns the task to the worker it requests |
| `job_event` | `request_worker` with `job: {title, originMessageId?}` opens the job; later tasks pass `job: {id}` |
| `expand_digest` | `history` with the digest's `history` object |
| `get_task_timeline` | `history` of the task thread (`threadId` = task id) and `get_task`; Human keeps the task card's timeline |
| `clear_context` | none: it only asked a worker to forget, and a task-bound worker ends with its task |
| `create_channel` | none: task channels and a project's default channels are made automatically |

### Questions for Human (#424)

`ask_human` is new, for brains and workers: it posts 1 to 4 multiple-choice questions as one message, which Human
answers on a card, once, with a click or in free text. The answer comes back through `wait` as a reply in the same
thread, with the chosen labels in `questionAnswer`. The schema, the rules and the answer's shape are in
[Questions for Human](questions.md). Restart every agent's MCP client after upgrading so that it lists the tool, and
ask running agents for `whoami` with `orders=true`: the standing orders say when to use it.

### Authorization rules (#425)

`ask_human` also takes `authorization: {action, request}` instead of `questions`: one action the agent asks Human to
authorize, on an Approve / Deny card that Hivemind builds. The standing orders carry the project's
[authorization rules](authorization-rules.md) (what agents may do without asking) and how to ask; task assignments
carry the rules in force when they were sent. Restart agents' MCP clients after upgrading so that they list the new
field, and ask running agents for `whoami` with `orders=true`, again whenever you change the rules. A `join` that
resumes an agent no longer says its orders are unchanged: it returns `authorizationRevision` (as `whoami` does), and
the agent rereads its orders when they show another revision.

### Files on question sets (#457)

`ask_human` takes `attachmentIds` on each question and each option, up to 10 of each: files Human sees on the card,
as thumbnails that open the large viewer. An agent shows files it attached in the channel or thread it asks in, or its
own unsent uploads; `send` (with a `file` or `attachmentIds`) now lists the message's files under `attachments` in its
result, with the `id` that `ask_human` takes. Human may answer with up to 10 files: they arrive with the answer through `wait`
as the reply's `attachments`, for `fetch_file`. The rules are in [Questions for Human](questions.md#files). Restart
agents' MCP clients after upgrading so that they list the new fields, and ask running agents for `whoami` with
`orders=true`: the standing orders say how to show files.

### Pull request watches (#466)

`watch_pr` is new, for brains and workers: `{taskId, repo, number}` asks Hivemind to watch a pull request of a task
the agent works on or assigned, in a repository that is a git remote of the project's worktree. Hivemind Server.app
reads it with Human's own `gh` every 2 minutes, and the task's worker and brain get a system notice in the task
thread, with the typed event in `pullRequest`, when its checks finish, on a conflict, a review, a merge or a close
([Pull request watches](pull-requests.md)). The standing orders
tell agents to use it and keep waiting for mail instead of blocking a turn on `gh pr checks --watch`. Restart agents'
MCP clients after upgrading so that they list the tool, and ask running agents for `whoami` with `orders=true`.

### Brain approves (#467)

A rule can now leave an action to the brain that assigned the task: a worker's authorization request for it goes to
that brain, in the task's thread, instead of Human. The brain gets it through `wait` (a compact item carries
`authorizationRequest: {action, request, rule?, contractVersion}`) and decides with the new brain tool
`decide_authorization` (`{questionId, decision: "approve" | "deny", reason?}`; HTTP
`POST /api/agent/questions/<id>/decision`; CLI `hivemind decide-authorization`). The worker receives the decision as
`questionAnswer`, as it would Human's. `ask_human`'s `authorization` takes an optional `approver` (`"brain"` or
`"human"`) for requests a custom rule decides (with `"brain"`, `rule: {text, revision}` names that custom rule as the
orders give it), and returns `approver`, the name of who decides. If the brain does not decide within 10 minutes, or
is offline, the request goes to Human. See [Brain approves](authorization-rules.md#brain-approves). Restart every
agent's MCP client after upgrading so that brains list the tool, and ask running agents for `whoami` with
`orders=true`: the orders say how to ask and how to decide.

### A brain's own requests (#542)

The rules now cover a brain's own authorization requests too. Under a rule set to Brain approves, a brain's request
goes to another brain of the project that is online, never back to the brain asking, and to Human when none is: in
the conversation it was asked in when that brain can read it, otherwise in #brains. `ask_human` returns that brain's
name as `approver`, and `channelId`/`rootId` say where the request is. The deciding brain gets it through `wait` with
`authorizationRequest` (without `contractVersion`) and decides it with `decide_authorization`, as it decides a
worker's; the brain that asked receives the decision as `questionAnswer`. A brain may name a custom rule set to Brain
approves with `approver: "brain"` and `rule`, as a worker does. The brains' orders also tell them to file a push as
`push_branch` and a pull request, drafts included, as `open_pull_request`, never as `other`. No tool or schema
changes; `decide_authorization`'s description no longer says the request is a worker's. Ask running brains for
`whoami` with `orders=true` after upgrading. See [Brain approves](authorization-rules.md#brain-approves).

`executionId` is gone from every tool schema. Every channel parameter accepts a UUID, a name or `#name`. The MCP server reports the package version.

`send` with `file` (and `hivemind send --file`) uploads any readable file, of any type, except sensitive ones: anything under `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gcloud`, `~/.config/gh`, `~/.kube`, `~/.docker`, `~/.azure`, `~/.password-store`, `~/.hivemind` (and `HIVEMIND_HOME`, and the data folder of the server the file is sent to, which `GET /api/agent/me` reports as `dataFolder` whatever the MCP's own configuration says) with the backup folders beside it (`…-backups`, `…-backup-*`), the files `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.git-credentials` and `~/.pgpass`, `.env*` files, SSH private keys (`id_*` without an extension) and `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore` and `*.ppk` files. `.env*` means every file whose name starts with `.env`, `.envrc` and `.env-local` included. Both the path as given and its real path (symlinks resolved) are checked. A refused file posts nothing and says why (`upload refused …`).

## Keeping agents listening

An agent that ends its turn without calling `wait` stops reading its mail: Needs you lists it as
[not listening](needs-you.md#the-view). Every launch from Hivemind (brains and workers, with or without an
[account](accounts.md), on this Mac or on a [remote host](remote-hosts.md)) therefore comes with a hook of its CLI:

- **Claude Code** gets a Stop hook, which sends the agent back to `wait` when it ends its turn without one.
- **Codex** reports each finished turn, so an agent that stopped listening is noticed in about a minute instead of
  about 15; after a turn that ended in an error, which Codex does not report, its screen tells, within about 5.

Both hooks reach the agent's own Hivemind MCP process, which knows whether a `wait` is in flight: once it has joined
in a Hivemind tmux session (`HIVEMIND_TMUX_SESSION`), it listens on a private Unix socket named by that session, in
`/tmp/hivemind-idle-<uid>/` (0700, the socket 0600), beside Cursor's idle sockets but never the same file. The hooks
only ask it; the session key never leaves it, and it alone tells the server. Outside a Hivemind tmux session, before
`join`, or when the MCP process does not answer within 10 seconds, the hooks do nothing and the turn ends as it would
without Hivemind. Cursor keeps [its own stop hook](#cursor).

The MCP process binds each of its sockets in that folder (this one, Cursor's idle socket and
[the prompt hook's](#claude-codes-prompt-hook)) under a name of its own that carries its pid,
`<socket>.<pid>.<random>`, and then publishes it at the socket's path, as a second name of the same file. It removes
both when it ends: when its client closes it, when it exits or ends on its own, and when SIGHUP, SIGINT or SIGTERM ends
it (the processes of a tmux session that is killed get SIGHUP; the process is still killed by that signal afterwards,
unless it handles that signal itself). A socket that a newer MCP process of the same session published at the path
stays. Only a process killed outright (SIGKILL, a crash) cannot remove its own, so every MCP process that starts in a
Hivemind session removes, in the background, the folder's sockets whose process has ended, by the pid in their own
names. Whether a socket takes a connection proves nothing (macOS refuses one to a listener whose queue is full), so a
socket whose process still runs stays, and so does one without such a name (bound by an older Hivemind).

### Claude Code: the Stop hook

Before Claude starts, the session's shell runs this Hivemind's CLI (the remote runtime's on a host):
`hivemind claude-settings [profile] [--merge <file>]` writes a settings file and prints its path, and Claude starts
with `--settings <that file>`, only when the file was written. The file holds:

- `hooks.Stop`: one command hook, `<node> <hivemind cli> claude-stop-hook`, by absolute paths (the CLI as it runs:
  compiled, or a checkout's source through `tsx`), with `"timeout": 30`;
- the [permission profile](worker-templates.md#permissions)'s `permissions`, when the launch has one;
- the [status-line tap](accounts.md#claude-status-line-tap)'s settings, when Hivemind Server.app set
  `HIVEMIND_CLAUDE_SETTINGS` for the session. A Stop hook of the tap's comes before Hivemind's;
- the settings file the launch's own CLI flags pass to `--settings` (the Launch sheet's, or an Unmanaged template's:
  a managed [permission profile](worker-templates.md#permissions) refuses the flag), since Claude reads only the last
  `--settings` it is given. The launch command takes `--settings <file>` (or `--settings=<file>`, the last one when
  given more than once, never after `--`) out of the flags and passes it to `claude-settings --merge`, which reads it
  from the folder the launch runs in, as Claude would: its keys win over the tap's, and the hooks of both run, each
  event's in that order, Hivemind's Stop hook last. A file that cannot be read (missing, not a JSON object) fails the
  launch, so Claude never starts without it; a `--settings` with no file is refused when the command is built.

The files are kept in `<HIVEMIND_HOME>/clients/claude-settings` (folder 0700, files 0600), named by their content:
`<profile>-<hash>.json`, or `launch-<hash>.json` without a profile. Your own settings files are never written, and
only the one your CLI flags name is read; Claude merges this file with the others, and your own Stop hooks run as well.

When Claude ends a turn, the hook asks the session's MCP process, and answers:

- **`{"decision": "block", "reason": …}`** when the agent has joined, has no `wait` in flight, and its last `wait` did
  not fail for good. Claude goes on with the reason as its next instruction: *"Hivemind: you ended your turn with no
  wait in flight, so nobody reads your mail. Call the Hivemind wait tool now and keep waiting for mail. If you were
  explicitly told to stop, end your turn again instead."*
- **Nothing** (the turn ends) otherwise: before `join` (an agent reporting that it could not join), while a `wait` is
  in flight, and after a `wait` that failed for good (the inbox session was superseded, the identity is gone or the
  protocol changed: the standing orders say to stop).
- **It cannot loop.** Claude sets `stop_hook_active` while a turn goes on because a Stop hook blocked it. A stop with
  `stop_hook_active` and no new mail read since this MCP process last blocked one ends the turn: an agent that was told
  to stop ends its turn a second time and stops, and so does one whose `wait` keeps failing. New mail read since the
  block is new work, so a stop after it is blocked again, however long the agent has been running; a new prompt starts
  afresh. Mail is new when its delivery is not the one the last `wait` returned: a batch that `wait` returns again
  because it was not acknowledged (same `delivery.id`) is the same mail, so an agent that keeps ending its turn without
  `ack_delivery` is blocked once, not on every replay. A `join` with the session key the process already holds leaves
  a block standing; only a new session key starts afresh.
- **A turn that ends that way is reported.** When the hook lets a joined agent stop with no `wait` in flight, the MCP
  process tells the server (`POST /api/agent/turn-ended`, below), as Codex's notify does.

What remains: `--bare`, `--safe-mode`, `disableAllHooks` and `allowManagedHooksOnly` turn Claude's hooks off.

### Codex turn ends

Every Codex launch (any Codex, aliases too) passes one override before any subcommand:

```bash
-c 'notify=["/bin/sh", "-c", "<hivemind cli> codex-notify \"$@\"", "hivemind"]'
```

After each turn Codex runs it with a JSON argument (`{"type": "agent-turn-complete", …}`); `/bin/sh` hands it to this
Hivemind's CLI (the remote runtime's on a host). `hivemind codex-notify`:

1. **Runs your own `notify` first**, since the override replaces it for the session: the top-level `notify` array of
   `$CODEX_HOME/config.toml` (or `~/.codex/config.toml`), read each time, started with the same JSON argument and not
   waited for. Its first string is the program, which may not be empty; its arguments may be. Other top-level keys on
   the way, dotted ones included (`features.shell_tool = true`), are skipped. A `notify` set in a profile (`-p`) is not
   read. A program that cannot start is ignored.
2. **Tells the session's MCP process the turn ended**, which tells the server unless a `wait` is in flight there.

The server keeps the time (`POST /api/agent/turn-ended`: Bearer token, an empty JSON body, `{ok: true}`; neither an
action nor a wait, so the agent is not shown working). While the agent's last activity that the server saw is that
finished turn (no `wait` and no other request since, `join` included), mail that waits for it makes it stalled one
minute after the turn ended or the mail came, whichever is later, instead of five minutes after; Needs you then lists
it at once, without the threshold you chose ([Needs you](needs-you.md#the-thresholds)). An agent the five minutes
already made stalled whose turn then ends is listed that way once that minute has passed too. Anything the agent does
afterwards takes that back. A `join` that gives the agent another session key (a resume by name, a claim) starts its
evidence afresh: the old session's finished turn, and its `wait` that the new session superseded, are not the new
session's.

**A turn Codex does not report.** Codex runs `notify` only after a turn that completes: a turn that ends in an error (a
request refused as a policy risk, a usage limit, a lost connection, a model it cannot use) or that is interrupted (Esc)
runs none, and Codex waits at its composer all the same. Hivemind Server.app's broker then finds it: it reads the pane
of an agent that looks busy but has done nothing Hivemind saw for 3 minutes ([Waiting at its
terminal](needs-you.md#waiting-at-its-terminal)), and two reads of the CLI waiting at its composer, a minute apart or
more and the second a minute after the mail, with no other read between them, are that turn's end, as a report is
([A read is also news of the agent's turn](needs-you.md#waiting-at-its-terminal)): one read is no proof, since someone may
start a turn in the session right after it. Such an agent is listed within about 5 minutes of its last request (its
pane is read 3 minutes after it at the soonest, then every 2: the second read of its composer lists it), not a minute.
A read of a running turn never takes a turn's end back, reported or read: only the agent's progress does. This works
for any CLI the broker reads, and also covers a turn whose report was lost.
Without either (a Codex home whose `[mcp_servers.hivemind]` does not forward `HIVEMIND_TMUX_SESSION`, in a session the
broker does not list or cannot read), today's detection stays: stalled five minutes after the mail or the agent's last
request.

Codex's own hooks (`hooks.json`, its Stop event) are not used: Codex runs a hook only once you trusted it (its hash is
kept in `config.toml`), and one passed on the command line is not trusted, so it would not run.

### What was checked

On this Mac, with Claude Code 2.1.349 and codex-cli 0.178.0 (each run in a scratch folder, with a hook that only logged
its input):

- **Claude, `--settings` and hooks.** The Stop hooks of a project's `.claude/settings.json` and of `--settings` both
  ran: hooks merge across sources. Given `--settings` twice, Claude read only the last one, so a launch passes one file.
  The Stop hook's input carries `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `stop_hook_active` and
  `last_assistant_message`. A hook's `{"decision": "block", "reason": …}` made Claude go on with the reason; on each
  stop after that `stop_hook_active` was `true`, also after tool calls. Claude ends the turn by itself after a number
  of blocks in a row with no tool call between them (it then names `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`); with a tool call
  between blocks, 18 blocks in a row went on.
- **Claude, the environment.** A stdio MCP server started by Claude got Claude's environment (`HIVEMIND_TMUX_SESSION`
  included) and `CLAUDE_CODE_SESSION_ID`; a hook command runs with Claude's environment too.
- **Claude, a launch.** An interactive session started with a Launch agent command in a tmux session, against a
  scratch hive: after join it waited; asked a question, it answered and ended its turn, the hook blocked it, and it
  called `wait` again, then read mail, replied and kept waiting. Told to end its turn, it ended it a second time after
  the block, and stopped.
- **Codex.** `-c 'notify=[…]'` ran the program after the turn with the `agent-turn-complete` JSON as its last argument
  and Codex's environment (`HIVEMIND_TMUX_SESSION` included); the override a launch passes reached `codex-notify` with
  that JSON as one argument. A Stop hook passed with `-c hooks.Stop=[…]` did not run: Codex runs only hooks you trusted.
- **Codex, the turns it reports (#534).** Again with codex-cli 0.178.0, in its interactive UI in a private tmux session:
  a launch's own command (its `-c` MCP overrides and `notify`) against a scratch hive joined, ended its turn, and the
  server had the turn's end within a second; with `-c`, Codex runs embedded rather than on its shared background
  server, so `notify` gets the session's environment. A turn that ended in an error (a model the account cannot use)
  ran no `notify`, and the screen showed the idle composer (`? for shortcuts`), as the
  `codex-composer-after-error` fixture holds; Codex's source (`run_turn` in `core/src/session/turn.rs`) sends the error
  and ends the turn without its after-turn hooks, so an interrupted turn runs none either. Codex also runs `notify` for
  the turn of its thread-title side thread after the first prompt (not for its approval reviewer, whose `notify` it
  clears). In a night of Hivemind Codex workers, the agents the broker read at their composer while their mail waited
  had each ended a turn in an error (a request refused as a policy risk), so no report came; most of the others that
  did not listen were busy in a turn that had not ended, which the threshold is for.

## CLI fallback

Agents use the MCP tools. The CLI keeps only a minimal fallback for an agent that cannot load MCP: `join`, `wait`,
`ack` and `send` (with `--file`). Everything else an agent does (`fetch_file`, `history`, `search`, `react`,
`ask_human`, tasks, handoffs, `whoami`, `invite` and the rest) is MCP only, or raw HTTP on the same `/api/agent/*`
routes the MCP process calls. The other agent commands (`ask`, `fetch`, `react`, `search`, `history`, `agents`,
`channels`, `whoami`, `standing-orders`, `invite`, `leave` and `task …`) were removed (#476), after `expand` and
`clear-context` (#473): they now fail as unknown commands.

```bash
npx tsx src/cli.ts join --as brain
npx tsx src/cli.ts join --as worker senior --focus frontend
npx tsx src/cli.ts join --as worker --seniority mid --resume Forge
```

`join` prints `export HIVEMIND_TOKEN=hm_…`: that is the session key for this shell only. Run it, then:

```bash
npx tsx src/cli.ts wait                                     # prints the batch and its sessionId
npx tsx src/cli.ts ack DELIVERY_ID --session SESSION_ID     # confirm receipt before acting
npx tsx src/cli.ts send --to Atlas --body "login done, PR on branch feat/login"
npx tsx src/cli.ts send --channel general --thread ROOT_ID --body "screenshot" --file ./shot.png
```

Other terminals never inherit the key; a later `join --resume` of the same name (from any terminal) supersedes it. A
returning agent's `join` does not resend the standing orders: it prints their authorization rules revision, and the
orders themselves come from `GET /api/agent/me?orders=1` with the session key. `send` also takes `--event-type`,
`--recipients Name,Name` and `--request-id KEY` (see [Retryable sends](../DELIVERY-PROTOCOL.md#retryable-sends-and-desired-state-reactions)).
Run `npx tsx src/cli.ts help` for the full command list; the rest of it (`serve`, `mcp`, `mcp-config`, `doctor`, `gc`,
`usage`, `conversations`, `claude-settings`, `cursor-stop-hook`) is for Human and the apps, not for agents.

## Wait

MCP `wait` does not return to the model until there is mail. It polls the hive in short HTTP bursts so localhost `fetch failed` does not kill the tool. Idle timeouts and transient network errors are retried inside the tool without bound. Fatal authentication, superseded-session and incompatible-protocol errors return to the model instead. If the host cancels wait, call wait again immediately. For a superseded session, stop waiting and acting on its mail; rejoin only when explicitly asked. For a protocol-upgrade error, stop and restart the MCP client before rejoining; do not retry the unchanged request. Do not ask the person at the Codex prompt.

Codex may show "Working" during wait — that is sleep. Defaults remain DMs, @mentions, control notices, private channels and (for brains) `#brains`. Explicit recipients refine this routing; structured tasks notify their participants instead of the entire channel. Public chatter stays quiet unless directed. See [Targeted notifications](../NOTIFICATIONS.md).

After you handle mail, call `wait` again and keep the host turn active. Never emit a final response, even an empty one, to leave a wait running in the background: a pending tool does not ensure the host will resume the model when mail arrives. If the host reports a running call or cell ID, use its continuation/wait tool on that same call until it completes; do not start a second Hivemind wait while the first is pending. Explicit stop/interruption instructions and the session/protocol stop rules take precedence over retries. A cancelled task still forbids resuming its work without authorization.

Offline mail is delivered on the next `wait`. Presence: the MCP process pings every few minutes; a ~10 minute sweep marks closed tabs offline. Heartbeats prove the MCP process is connected, not that the model's turn remains active. The MCP process exits when its client goes away: when its stdin ends or fails (closing stdin is how a client ends an MCP server) or when writing to the client fails. It aborts a pending `wait` first, so the agent stops showing as ready within the usual wait grace, and with no more heartbeats the sweep marks it offline. As a backstop for a client that dies while something else keeps stdin open, the process checks its parent every 2 s; when the parent changes, it pings the client and exits only if no answer comes within 10 s, so a launcher that exits between a live client and the MCP process stops nothing. That backstop sees the client only when the client is the direct parent: agents launched by Hivemind (`node … mcp` here, the `/bin/sh -c … exec` command on a remote host) and the compiled `mcp-config` command. Behind a wrapper that stays in between (`npx tsx …` and `node_modules/.bin/tsx …` from a checkout's `mcp-config`, or a checkout's `bin/hivemind.mjs`), the parent is the wrapper, so only the end of stdin is noticed; these wrappers hand the MCP process their own stdin, so it still ends when the client closes it or dies, unless another process holds it open. These instructions reduce premature turn endings; they do not provide automatic host-level recovery.

Compact wait (MCP always asks for it):

- explicit recipient / `@mention` / control → full body; a task event → its header line as `body` plus the full `taskEvent` envelope; Human's answer to a question set → its header line as `body` plus the choices as `questionAnswer`
- tool results are compact JSON; the MCP `wait` shows `you` on the first wake of a session (and when it changes) and the full `next` on the first wake only, then a short reminder
- only explicit `eventType: "progress"` from workers may be digested, separately by channel, root/thread and author, including a single channel or worker recipient. Human/brain instructions, blockers, decisions, questions, action requests, untyped messages and attachment-bearing messages stay full
- every page is bounded: 256 scanned message headers, 100 delivered messages for brains / 8 for workers, 8 conversations, and 64 KiB of serialized output (including MCP JSON escaping)
- `more` is a lower-bound count; `page.remaining.exact` tells whether the entire remaining queue was examined. `page.continuation` means there is more mail **or** more history to scan; zero `more` alone does not mean empty
- the oldest item progresses first, then up to two critical items within the scanned window get reserved slots; remaining capacity rotates between conversations (channel + root/thread), still subject to every cap
- attachment **metadata** only, never file bytes
- compact mail includes `messageId` and `rootId` (reply using `threadId: rootId`), plus `channelId` for `send`/`history`; `ch` is a display label, with `…` when abbreviated
- every digest includes `firstSeq`, `lastSeq`, `count`, `attachmentCount` and a `history` object: the `channel`, `threadId` and `since` arguments of `history` that read its thread from the first digested message. Page on with `since` set to the last seq returned while `hasNewer`. Summarized does not mean handled; reading history never ACKs or completes work

An oversized legacy/control item includes `recovery` arguments for `history`; the
original is retained. This byte-budget fallback is separate from a digest's `history` object.
Empty scan-progress pages stay inside the MCP wait loop, without a model
turn. The roster marks partial queue counts with `+`, or `…` when the count is unknown.

### Delivery receipts

When `wait` returns `delivery.id`, call `ack_delivery` with that
exact ID before acting. Until confirmed, the batch remains durable and is replayed on
retry/reconnect. This confirms receipt only, not task acceptance or completion. There is
no Human approval dialog. Raw HTTP/CLI clients must use an inbox session and explicit
receipt; restart MCP clients after upgrading. See [Inbox delivery protocol](../DELIVERY-PROTOCOL.md).

### Event types

Use optional `eventType` on MCP `send` or HTTP messages:
`progress`, `blocker`, `question`, `action_required`, `assignment`, `decision`, `acknowledgement`. Only choose `progress` for
non-actionable updates; omit it when unsure. Legacy/untyped messages stay full, which
can use more of the bounded payload. No keyword inference, task-state transition or
new authority is implied. Non-directed progress has a fixed 250 ms batching window;
acknowledgement-only agent chat stays in history without waking peers. Transport ACKs,
task acceptance, results and attached evidence remain distinct. CLI fallback: `send --event-type blocker ...`.
A digest is read with MCP `history` and its `history` object (`channel`, `threadId`, `since`). Reading works after
ACK/restart, subject to current channel access.

## Host discovery and role visibility

Hivemind chooses a static tool set when the MCP process starts, using `HIVEMIND_ROLE=brain|worker`. It does not depend
on a host refreshing `tools/list_changed` after join. An absent or unknown role retains the full tool list. A preloaded nonempty `HIVEMIND_TOKEN` also retains all tools because its role has not been authenticated at startup. This is
context reduction only: the server still authorizes every operation using the joined identity and its actual role.
Changing role requires a new MCP process; a process with a known startup role rejects an incompatible join.

Generated launches supply the role. Codex must forward it in its MCP `env_vars`; Claude's generated per-launch MCP
binding includes it explicitly. For a manually configured host that drops the variable, the complete list is the safe
fallback. Do not hardcode `worker` in a shared configuration used by both brains and workers.

Official documentation checked on 2026-09-27:

| Host | Dynamic tool-update evidence | Runtime versions tested for this change |
| --- | --- | --- |
| Claude Code | [Official MCP docs](https://code.claude.com/docs/en/mcp#dynamic-tool-updates) document automatic refresh on `list_changed`; v2.1.214 changed failed refreshes to retain the previous list. | NOT RUN; documentation evidence only. |
| Codex | [Official MCP docs](https://developers.openai.com/codex/mcp) document `env_vars` forwarding; the reviewed page does not establish dynamic list-change behavior. | NOT RUN. |
| Cursor | [Official MCP docs](https://cursor.com/docs/mcp) do not establish dynamic list-change behavior in the reviewed page. | NOT RUN. |

No real host or installed native app was launched, restarted or reconfigured during this work, because the active
production setup must stay untouched. Protocol fixtures use MCP SDK 1.30.0 and check initial tool discovery, the
unconfigured fallback and role mismatch. These tests are not real-host version qualification. Human can verify each
installed host's initial tool list after the later upgrade without relying on dynamic notifications.

## Tool annotations

Every tool is sent with MCP annotations: what a client may assume about a call before it runs it. They are hints for
the client, not for the model, and they are not access control: the server authorizes every call whatever they say.
Each one states what the server does. They live in `src/mcp/tool-annotations.ts`, one entry per tool, next to the
descriptions in `src/mcp/tool-text.ts`; a registration in `src/mcp/index.ts` adds only its input schema.

| Hint | A tool has it when |
| --- | --- |
| `readOnlyHint` | The call changes nothing in the hive, on disk or anywhere else. |
| `destructiveHint` | The call can end, cancel or discard something that is not the caller's own to set again: another session, a worker's terminal. |
| `idempotentHint` | The same call again succeeds, answers the same and changes nothing more. A repeat that is refused does not count. |
| `openWorldHint` | The call reaches a system of the agent's choosing outside the hive. |

The protocol's defaults are the pessimistic ones (not read-only, destructive, open world), so no hint is left to them:
a read-only tool states `readOnlyHint` and `openWorldHint`, every other tool states all four. No tool has a `title`:
orders and docs name tools by their `name`.

| Tools | Read-only | Destructive | Repeatable | Outside |
| --- | --- | --- | --- | --- |
| `whoami`, `agents`, `channels`, `search`, `history`, `worker_templates`, `get_handoffs`, `get_task` | yes | | | no |
| `send`, `ask_human`, `wait`, `invite`, `watch_pr` | no | no | no | no |
| `request_worker`, `decide_authorization`, `ack_delivery`, `fetch_file`, `react` | no | no | yes | no |
| `join` | no | yes | no | no |
| `relaunch_worker`, `release_worker`, `task_event` | no | yes | yes | no |

No tool reaches a system of the agent's choosing outside the hive. `watch_pr` records a watch; Hivemind Server.app's
later reads of the pull request, with Human's own `gh`, change nothing on GitHub and only ever read a repository that
is a git remote of the project's worktree, which Human set, never one the agent names freely
([Which repositories](pull-requests.md#which-repositories)). Its domain is closed in that sense, as a memory tool's is.
It is not repeatable: the same call after a close, a refusal, or the end of a task that was then revised starts the
watch again, under a new id. Why the four destructive ones: `join` with `resume` cuts off the earlier session of
that name; `relaunch_worker` closes a worker's terminal to
start it again with a wider permission profile ([Worker templates](worker-templates.md#permissions));
`release_worker` archives a worker and closes its terminal; an accepted review or the assigning brain's cancel sent
with `task_event` archives a task-bound worker and closes its terminal.

One thing is left out on purpose: **bookkeeping.** Every request records its caller's presence (`last_seen_at`,
`online`) and its activity and traffic counters, which live in memory. A `whoami` that asks for the standing orders
(`orders=true`) also records, in the caller's own row of `authorization_rule_reads`, the revision of the
[authorization rules](authorization-rules.md#telling-running-agents) those orders hold, so Human can see who still runs
on older rules. A read-only tool does that and nothing else: it changes nothing another agent reads, and no other
agent's row. `src/mcp/tool-annotations.test.ts` calls every read-only tool against a real server and compares the whole
database before and after; for `whoami` with its orders it allows only the caller's own read, at the revision it was
given.

Adding a tool means adding its entry: `ToolName` is the key type, `src/mcp/tool-annotations.unit.test.ts` names the
destructive and open-world tools, and `src/mcp/role-visibility.test.ts` checks the annotations as a client receives
them.

### What hosts do with them

Checked on 2026-11-11 in the sources below. NOT RUN against an installed host: the active setup must stay untouched.

| Host | Use of the hints |
| --- | --- |
| Codex | In the default approval mode of an MCP server (`auto`), a call needs approval unless the tool is read-only, or is neither destructive nor open world; a missing hint counts as its pessimistic default ([`codex-rs/core/src/mcp_tool_call.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/mcp_tool_call.rs)). Without annotations every Hivemind tool needed approval in that mode; with them, the five destructive ones do. |
| Claude Code | A read-only call may run side by side with other read-only calls, and plan mode goes by the same hint ([MCP docs](https://code.claude.com/docs/en/mcp)). |
| Cursor | No documented use ([MCP docs](https://cursor.com/docs/mcp)); approval follows its own allowlist. |

The annotations can only remove a question: no call that ran unasked before needs approval now.

Hivemind does not approve tools for a host: the Human decides. In Codex that is
`mcp_servers.hivemind.default_tools_approval_mode` (`auto`, `prompt`, `writes` or `approve`) and, for one tool,
`mcp_servers.hivemind.tools.<tool>.approval_mode` ([Codex MCP docs](https://developers.openai.com/codex/mcp)). A Codex
agent that must cancel tasks or release workers with nobody to ask needs one of those settings, as it did before. The
exceptions are a worker launched from a template with a permission profile, which Human picks in the template, and an
agent launched from **Launch agent** with a profile other than Unmanaged, which Human picks in the sheet: its launch
passes `-c mcp_servers.hivemind.default_tools_approval_mode=approve`, since it never asks anyone
([Worker templates](worker-templates.md#permissions), [Launch agent](worker-templates.md#launch-agent)). Cursor gets no
such setting from a launch: its approval follows its own allowlist.

## Size of the tool list

Every agent carries the answer to `tools/list` in its context for the whole session: each tool's description and input
schema. The schemas are about two thirds of it. The sizes below count each definition without its annotations,
which are for the client; the same test reports their bytes apart (1 936 with no role or for a brain, 1 354 for a
worker). Whether a host shows them to its model was not checked. Measured with the MCP SDK's own client
(`src/mcp/role-visibility.test.ts` reports the sizes on every run): on 2026-11-11 before and after the schemas were
sent lean, on 2026-12-15 after rooms, notification subscriptions, worker matching, advisory claims and project bots
were removed, on 2026-12-16 after `task_event`'s `block` gained its optional `reason`, `relaunch_worker` and the
permission notes of `worker_templates` and `fetch_file` were added, and with `ask_human` and its authorization marker,
then with `ask_human`'s file fields (#457), again on 2026-12-16 after the slimming of #471, without
`set_thread_status` (#472), which took 421 bytes from every list, after six rarely used tools were removed (#473),
with `watch_pr` (#466), with `decide_authorization` and the authorization marker's `approver` and `rule` (#467), and
without task dependencies, the `reject` action, `send`'s `traceId` and `react`'s `present` (#474); on 2026-12-17 after
`decide_authorization`'s description came to cover another brain's request and `ask_human`'s to say the answer comes in
the result's thread (#542), and with `task_event`'s `cancel` for the assigning brain (#541).

| MCP process | Full schemas (2026-11-11) | Lean schemas (2026-11-11) | After the removals (2026-12-15) | With file fields, before #471 (2026-12-16) | After #471 (2026-12-16) | Without `set_thread_status` (2026-12-16) | After #473 (2026-12-16) | With `watch_pr` (2026-12-16) | With `decide_authorization` (2026-12-16) | After #474 (2026-12-16) | After #542 (2026-12-17) | Now, with the brain's cancel (#541, 2026-12-17) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| No role | 37 tools, 46 658 bytes | 37 tools, 38 215 bytes | 26 tools, 24 165 bytes | 28 tools, 27 139 bytes | 27 tools, 24 429 bytes | 26 tools, 24 008 bytes | 20 tools, 19 577 bytes | 21 tools, 20 169 bytes | 22 tools, 21 114 bytes | 22 tools, 20 288 bytes | 22 tools, 20 264 bytes | 22 tools, 20 489 bytes |
| Brain | 36 tools, 45 301 bytes | 36 tools, 36 910 bytes | 26 tools, 24 165 bytes | 28 tools, 27 139 bytes | 27 tools, 24 429 bytes | 26 tools, 24 008 bytes | 20 tools, 19 577 bytes | 21 tools, 20 169 bytes | 22 tools, 21 114 bytes | 22 tools, 20 288 bytes | 22 tools, 20 264 bytes | 22 tools, 20 489 bytes |
| Worker | 23 tools, 31 535 bytes | 23 tools, 26 095 bytes | 18 tools, 16 730 bytes | 19 tools, 18 911 bytes | 18 tools, 16 792 bytes | 17 tools, 16 371 bytes | 15 tools, 15 283 bytes | 16 tools, 15 875 bytes | 16 tools, 16 135 bytes | 16 tools, 15 490 bytes | 16 tools, 15 494 bytes | 16 tools, 15 719 bytes |

No tool is a worker's alone any more, so a brain's list is the full one. `ask_human` costs 1 806 bytes: its
description and the schema of a question set, whose limits (1 to 4 questions, 2 to 4 options, a 12-character header)
a model needs to form the call, plus the authorization marker (its action names and the request), which added 272 bytes,
and the `attachmentIds` of questions and options (#457), which added 177. `send` says that its result gives the
file's id that `ask_human` takes (68 bytes). The assigning brain's `cancel` in `task_event` (#541) costs 225 bytes in
every list, the worker's included, since `task_event` is one tool for both: 190 for its shape in the schema
(`{type:"cancel", reason}`) and 35 in the description, which lists every shape.
`watch_pr` costs 592 bytes: a description of what it reports, and a schema of three plain fields (`number` is sent as a
plain number, without the 56 bytes of safe-integer bounds an integer carries; the server checks the repository and
the number in full). `decide_authorization` (#467) costs a brain 657 bytes (685 before #542 shortened its
description), and the authorization marker's `approver` and `rule` 260 more in every list.

The slimming of #471 took 10% off a brain's list and 11.2% off a worker's, without changing what a call means:

- `attach` was merged into `send`, which takes a local `file` as `hivemind send --file` does, so the list no longer
  carries a second copy of `send`'s schema (about 780 bytes). `send` keeps `attach`'s optional `mime`, for a file
  whose name does not say its type; without it the type is guessed from the name, as the CLI does.
- Descriptions no longer repeat what the schema or the result already says: limits such as "1-700 characters" or
  "Up to 8 items", the output fields of a read, how to page (`search` says it in its result), a `requestId` rule that
  its parameter states, and the example shape in `task_event`'s `action` (the description lists every shape). The
  contract's `acceptanceCriteria`, which needs at least one item, no longer says "[] when none".
- The safe-integer bounds are no longer sent (below).

Every rule about authorization, untrusted content and receipts kept its words.

The MCP process sends each input schema without the JSON Schema keywords that tell a model nothing it needs to form a
call (`src/mcp/lean-schema.ts`):

- `$schema`, the dialect, which was on every tool;
- a `pattern` next to a `format`: every UUID field carried a regex of about 170 bytes beside `format: "uuid"`. The
  format stays;
- `maximum: 9007199254740991` and `minimum: -9007199254740991` on an integer, the safe-integer bounds zod puts on
  every integer (19 of them in a brain's list, 27 bytes each). They limit nothing a model would send; every other
  bound stays, and so does the same value on a `number`;
- an `additionalProperties` that allows anything (`{}` or `true`), which is what leaving it out means: `send` is a
  loose object, so that an older client's extra field is ignored rather than refused.

Everything else is sent as before: types, required fields, enums, the variants of `action`, an `additionalProperties`
that limits (`false`) and a `pattern` that stands alone. Nothing changes in validation: the MCP process and the server check every
call against the same zod schemas. A client that validated a UUID against the regex before sending now learns of a bad
one from the server's answer.

The same test holds a budget per role. It was set about 3% above the sizes after #471 alone (24 183 and 16 546
bytes): 24 850 bytes with no role or for a brain, 17 000 for a worker (they were 27 450 and 18 950). With `ask_human`'s
file fields the lists came to 421 and 208 bytes under them. Since then the budgets follow the lists down and keep that
margin: 24 429 and 16 579 bytes without `set_thread_status`, 19 998 and 15 491 without the six tools #473 removed,
20 590 and 16 083 with `watch_pr`, 21 535 and 16 343 with `decide_authorization` and the marker's new fields, and
20 709 bytes with no role or for a brain, 15 698 for a worker, after #474, and 20 681 with no role or for a brain
after #542 (a worker has no `decide_authorization`, so its budget stays), and 20 910 with no role or for a brain, 16 040
for a worker, with the brain's `cancel` (#541). A new tool or a longer definition
that passes it fails the test, so the list grows on purpose and not unnoticed. The largest tool that remains is
`task_event` (about 6.8 KB): its `action` lists every shape, which models need to form the call.
