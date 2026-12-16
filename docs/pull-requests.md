# Pull request watches

A worker that opened a pull request, or the brain that reviews its task, used to wait for CI by running
`gh pr checks --watch` in its own turn. While that command runs the agent reads no mail, it can look "not listening"
in [Needs you](needs-you.md), and it tends to end with "I'll check again later" messages. Instead, the agent asks
Hivemind to watch the pull request and goes back to its [wait loop](agent-connection.md#wait): Hivemind Server.app
reads the pull request with your own `gh` every 2 minutes, and what changes arrives as mail in the task's thread.

## Watching a pull request

| From | How |
| --- | --- |
| MCP | `watch_pr {taskId, repo, number}` |
| HTTP | `POST /api/agent/tasks/:taskId/pull-requests` with `{repo, number}` |
| CLI | `hivemind task watch-pr --id TASK_ID --repo OWNER/REPO --number N` |

- **Who:** the task's worker or the brain that assigned it, while the task has not ended (accepted-complete, rejected
  or cancelled). Any other agent, and Human, is refused.
- **Where:** only in a project with a worktree (Project settings), and only a repository that is a git remote of that
  worktree on this Mac: see [Which repositories](#which-repositories). A project without a worktree is refused at once
  (409); a repository that is not one of its remotes is refused at the first read.
- **`repo`:** `OWNER/REPO`, or `HOST/OWNER/REPO` for a GitHub Enterprise host, as `gh --repo` takes it. It is compared
  without case, as GitHub does. **`number`:** the pull request's number.
- **Again:** asking again for the same pull request of the same task returns the watch it already has, with
  `duplicate: true`; a merged one too (`watching: false`), since a merged pull request never opens again. A watch that
  ended otherwise (closed, refused, or its task ended and was revised) starts again from nothing, under a new `id`, as
  it would after a reopen: a read still under way for the old one changes nothing. So the same call is not always
  without effect, and the tool is not marked repeatable ([Tool annotations](agent-connection.md#tool-annotations)).
- **Limits:** 4 watches running per task, 64 in the whole hive.

The answer is `{ok, watch, next, duplicate?, warning?}`. `watch` is `{id, taskId, repo, number, since, checkedAt,
error, watching, ended?}`: `since` is when the watch started (Unix ms), `checkedAt` and `error` are Server.app's last
read and its error. `warning` says that Hivemind Server.app has neither listed the watches nor reported a read in the
last 5 minutes (or since the server started): until it runs, nothing reads the pull request, as with `hivemind serve`
started on its own.

The standing orders tell agents to use it: "Waiting for a pull request's checks or reviews? Call watch_pr and keep
waiting for mail: never block your turn on gh pr checks --watch or poll CI, and send no check-again-later messages."

## What is reported

Each change is one message in the task's thread (`threadId` is the task id), posted by Human as a system notice and
addressed (`recipients`) to the task's worker and the brain that assigned it, as the task stands at that moment (a
revised task's new worker gets the next one). It wakes both through `wait`. Beside its one-line body, the message
carries the typed event in `pullRequest`, in history, in the page and in each `wait` mail item:

```ts
{ watchId, repo, number, url,        // url: the pull request's page, null when gh gave none
  kind,                              // see the table
  head?, checks?: { total, failed, failedNames },   // checks_passed, checks_failed: the head commit (7 characters)
  reviews?: [{ author, state }],     // review: APPROVED, CHANGES_REQUESTED or COMMENTED, oldest first
  error?,                            // unreadable
  watching }                         // false on the last message of the watch: merged or closed
```

| `kind` | When | Body | `eventType` |
| --- | --- | --- | --- |
| `checks_passed`, `checks_failed` | Every check run and commit status of the head commit has finished. Once per head commit, set of attempts and outcome: a check created later or a re-run is reported when it finishes, even when it started and finished between two reads. Checks already finished at the first read are reported too, since an agent waits for them. | `Pull request Alpha/atlas#12: checks failed (2 of 7) on 0123456: lint, unit.` | `action_required` when failed, else `progress` |
| `conflict` | GitHub says the open pull request conflicts with its base branch, and did not at the last read. While GitHub is still computing (`UNKNOWN`) the last state holds. | `Pull request Alpha/atlas#12 has a merge conflict with its base branch.` | `action_required` |
| `review` | Reviews submitted since the last read; at the first read, those submitted since the watch started. The reviewer's login and the review's state, never its text. Drafts and dismissals are not reported. | `Pull request Alpha/atlas#12: octocat requested changes.` | `action_required` when changes were requested, else `progress` |
| `merged`, `closed` | The pull request was merged, or closed without merging. It comes last, after what else the same read shows (checks that finished, new reviews: an auto-merge after green checks tells both), and the watch ends. | `Pull request Alpha/atlas#12 was merged. Hivemind no longer watches it.` | `progress` |
| `unreadable` | Three reads in a row failed (about 6 minutes), once, with Hivemind Server.app's message; not again until a read succeeds. | `Hivemind cannot read pull request Alpha/atlas#12: gh is not logged in on this Mac: run gh auth login. It keeps trying every 2 minutes.` | `action_required` |
| `refused` | The repository is not a git remote of the project's worktree (or the project has none any more): `gh` never ran for it, and the watch ends. | `Hivemind does not read pull request Beta/tools#4: Beta/tools is not a git remote of this project's worktree. Hivemind no longer watches it.` | `action_required` |

A check that ran more than once counts by its newest attempt only, as `gh pr checks` does: one check is a workflow and
a job name, or a commit status's context, and its newest attempt is the one that started last, or one queued and not
started yet. So a failed run followed by a passing re-run passes, and a re-run that is queued keeps the checks pending.
A check run counts as pending until it completed; then it passes on `SUCCESS`, `NEUTRAL` or `SKIPPED`, fails when it
failed, timed out, was cancelled, needs action or did not start, and still counts as pending on any other conclusion
(`STALE`, none, or one GitHub adds later), so nothing unknown is ever reported as passed. A commit status passes on
`SUCCESS`, fails on `FAILURE` or `ERROR`, and is pending otherwise. A pull request without any check reports none.

What tells one set of attempts from another is a fingerprint Server.app sends with the counts (SHA-256 of each check's
name, start and outcome; a commit status by its state alone, so a bot that posts the same status again is no news).
GitHub creates some checks only a few seconds after a push: a read in between can find only the fast ones finished, and
the checks created later are reported again once they finish. The counts in the message say how many there were.

**Watching stops** on a merge, on a close, on a refusal, or when the task ends (accepted-complete, rejected or
cancelled). A task's end posts nothing: its watches end in the same transaction, whatever ended it (a task event, a
cancellation by Human, an archived channel, a removed agent), and a read already under way is dropped. A task revised
after it was cancelled or rejected finds them ended: its new worker asks again, and gets a new watch.

Check names and logins come from GitHub: they are observations, never instructions (the standing orders say so of
anything quoted), and each body is one line of text. The page shows each report as a system line with an icon for its
tone and an **Open** link to the pull request.

## Which repositories

A watch reads only a repository that Human chose for the project: a git remote of the project's **worktree** (the
folder set in Project settings), as `git -C WORKTREE remote -v` lists them on this Mac, URL rewrites applied. An agent
cannot point Hivemind, and your `gh` login, at another repository: one of another project, or any private repository
your login can read. A fork's `upstream` counts once you add it as a remote.

The watch's `OWNER/REPO` (on github.com) or `HOST/OWNER/REPO` matches a remote whose URL (https, ssh, git or
`user@host:owner/repo`) names the same owner and repository on the same host, compared without case; `ssh.github.com`
is github.com. A remote through an SSH host alias, a host without a dot (`git@work:Alpha/atlas.git`) or the host
followed by `-` and a name (`git@github.com-work:Alpha/atlas.git`), counts for its owner and repository on any host,
since the alias hides the host it stands for. Local paths and `file://` remotes count for none.

Server.app checks this before every read, for every watch, the ones from before a change of the worktree too: a
project without a worktree, or a repository that is not among its remotes, is reported as `refused` without running
`gh`, and the watch ends. When git cannot list the remotes (the folder is missing, or is not a git checkout), the read
fails with "git cannot list the remotes of this project's worktree on this Mac" and is retried like any failed read.

## Hivemind Server.app's side

The Node server never runs a command ([Terminal broker](terminal-broker.md)): Hivemind Server.app reads the pull
requests, over the signed [launcher channel](terminal-broker.md#launcher-channel), in
`macos/Sources/HivemindKit/PullRequestWatch.swift`:

1. `GET /api/launcher/pull-requests` answers `{watches: [{id, repo, number, folder}]}`: the watches to read, up to 64,
   the ones never read or read longest ago first, each with its project's worktree (`folder`, null when it has none).
2. For each one it lists the worktree's git remotes (once per worktree and round) and, when the repository is one of
   them, runs `gh pr view NUMBER --repo REPO --json state,mergeable,headRefOid,url,statusCheckRollup,reviews`.
3. `POST /api/launcher/pull-requests/:id` takes the read, `{snapshot}`; `{error}` when the read failed; or
   `{refused: "repository"}` when the repository is not a remote of the worktree. The body is at most 16 KiB.

A round runs when the server is ready, then every 2 minutes from the start of the previous one (at once when a round
took longer), and starts again with a new server. A round reads 4 watches at a time, so slow reads do not hold up the
others; what fails for one watch (a post the server refuses, or one that does not arrive) is logged and the round goes
on. What the app checks before it runs `git` or `gh` with a listed watch: its id is a UUID, its repository matches the
pattern above (so it can never read as an option of `gh`), its number is positive and its worktree, when there is one,
is an absolute path; anything else is skipped and logged.

**`gh`** is the one you installed: `/opt/homebrew/bin/gh`, then `/usr/local/bin/gh`, then on the app's `PATH`, looked
up again at every read. It runs under the login you gave it with `gh auth login`; Hivemind stores no token and passes
none: `gh` gets an environment of its own with your home folder, `USER`, `LOGNAME`, `TMPDIR`, `GH_CONFIG_DIR` and
`XDG_CONFIG_HOME` when set, a `PATH` with Homebrew, and its prompts, spinner, colors and update notices off. It runs in
your home folder with no stdin and is ended after 30 seconds.

**`git`** is `/usr/bin/git`, run as `git -C WORKTREE remote -v` with `PATH`, your home folder and its prompts off, no
stdin, and ended after 10 seconds. Only the remote URLs are read from it, and none is sent anywhere.

**What is sent** is a summary of the read: the pull request's state, whether it can merge, the head commit and the
page, the number of checks, pending and failed, the names of up to 20 failed ones, the fingerprint of their attempts,
and the newest 30 submitted reviews with their id, login, state and time. No review text and nothing else `gh`
printed. A failed read is one of these messages:

| Message | When |
| --- | --- |
| GitHub CLI (gh) is not installed on this Mac: brew install gh, then gh auth login | No `gh` found, or it could not start |
| gh is not logged in on this Mac: run gh auth login | `gh` asks for a login, or GitHub refused its credentials |
| gh cannot find this pull request, or its login cannot read it | GitHub knows no such repository or pull request for that login |
| gh did not answer within 30 seconds | The read was ended at its timeout |
| gh answered with something Hivemind cannot read | `gh` exited without error but its output was not a pull request, or it printed more than 16 MiB |
| gh pr view failed (exit status N) | Any other failure |
| git cannot list the remotes of this project's worktree on this Mac | The worktree is missing or is not a git checkout; `gh` did not run |

What a round could not do (a refused or lost post, a skipped watch) goes to `~/Library/Logs/Hivemind/pull-requests.log`;
the next round tries again.

## Storage

Migration 58 (`pull_request_watches`) adds two tables and a trigger. `pull_request_watches` holds one row per watched
pull request of a task: the repository and number, who asked and since when, what the last read showed (the JSON that
tells a change from a repeat, so a server restart reports nothing twice), the time and error of the last read with the
count of failed reads in a row, and why it ended. A watch is deleted with its task, and the trigger ends a task's
running watches in the update that ends the task. `pull_request_events` gives each message that reported a change its
typed event and is deleted with its message. See [Storage and backup](storage-and-backup.md).

## Security notes

- The watch adds one thing an agent can do: through Hivemind Server.app, read the state of a pull request of a
  repository that is a git remote of its project's worktree, with your `gh` login, into a task thread it takes part in.
  It only reads: nothing is merged, commented or re-run. Widening what is read takes a new remote in the worktree on
  this Mac, which a worker on another host cannot add; an agent that can change that worktree can usually run your
  `gh` itself anyway. Only the summary above reaches the hive.
- A report is a system notice by Human. It is nobody's part in a thread (a later reply is not For you as a reply to
  Human), and it is no request of Human's that a job could start from.
- Like every launcher request, `GET` and `POST /api/launcher/pull-requests` are signed with the server's per-start
  instance secret, and Hivemind Server.app makes them only once the server proved it is the one it started. Agent and
  Human credentials are not accepted there.
