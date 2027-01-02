# Storage, backup and restore

## Where data lives

Node server runtime state is under `~/.hivemind/` (or `HIVEMIND_HOME`): `hive.db` (plus its `hive.db-wal` / `hive.db-shm` sidecars while running), `files/` (attachment blobs) and `pending-sends/` (the local send retry journal). Agent downloads go to `<cwd>/.hivemind-inbox/`. The [automatic backups](#automatic-backups) go next to the data folder, in `~/.hivemind-backups/`. Nothing in those paths belongs in git.

The launcher queue also keeps a private `launcher-queue.key` in that home.
It encrypts queued claim-bearing commands and must stay with the matching
database across a restore; the per-start instance secret cannot replace it.
Hivemind Server.app keeps its separate at-most-once execution journal in
`~/Library/Application Support/Hivemind/launcher-journal/`. Preserve that
directory alongside a stopped-home backup when recovering pending launches
on another installation. Neither the queue key nor journal belongs in git.

Only one `hivemind serve` may run per home. A running server holds `server.lock` (its pid); a second server on the same home exits at once with an error naming that pid. The lock is removed on shutdown, and a lock left by a crashed server (its pid no longer running) is reclaimed automatically on the next start. To run several servers, give each its own `HIVEMIND_HOME`.

Brains and workers have no stored credentials: their session keys live only in memory (see [Identity lifecycle](identity-lifecycle.md)). Legacy `identities/`, `identities-v2/` or `last-join.json` files from earlier releases are no longer read.

## Backing up and restoring local storage

Hivemind Server.app also backs up the database once a day while its server runs:
see [Automatic backups](#automatic-backups) and [Restoring an automatic backup](#restoring-an-automatic-backup).
That backup leaves out the attachment files; the procedure below copies everything.

Stop **all** Hivemind servers and CLI operations that use the home directory before making a filesystem backup. Copy the complete `HIVEMIND_HOME` (normally `~/.hivemind`), including `files/`, configuration files, `hive.db`, and any remaining `hive.db-wal` / `hive.db-shm` files. Protect the backup: it contains private messages and agent token hashes.

Restore into an empty home directory while Hivemind is stopped. Restore the database and any WAL/SHM sidecars as the same set; never combine a restored database with sidecars from another database. Keep `files/` with the matching database so attachments retain their content. Start Hivemind only after the restore is complete. Agents then rejoin with `resume=Name`; nothing agent-specific has to be restored.

Do **not** copy only a running `hive.db`: committed data can still be in its WAL. `hivemind backup` takes a consistent snapshot of a running database with SQLite's online backup API ([Automatic backups](#automatic-backups)), but backing up the attachment files as well would require coordinating writes and garbage collection, so it leaves them out. The stopped-home procedure above is the tested full-storage backup procedure.

## Automatic backups

While its server runs, Hivemind Server.app makes a backup of the data folder once a day. It runs `hivemind backup` with
its bundled Node.js; anyone can also run that command by hand (see [By hand](#by-hand)).

**Where.** Into a private folder next to the data folder: `~/.hivemind-backups/` for `~/.hivemind`, `<folder>-backups/`
for a data folder chosen in the menu (mode `0700`). A `.hivemind-backups` file in it marks it as Hivemind's backups
folder. Each backup is a folder named by the UTC time of its snapshot, such as `2026-12-16T03-12-45Z/`, holding:

- `hive.db` (mode `0600`): the whole database as it was at that moment, one self-contained file in rollback-journal
  mode, with no `-wal` or `-shm` file beside it.
- `backup.json` (`0600`): when the snapshot was taken (`createdAt`) and when the backup was complete (`finishedAt`), the
  Hivemind version and database schema version that made it, the database's size, and the data folder it came from.

A backup counts only when it is complete: a `backup.json` that says so (format 1, naming `hive.db` and its size) and a
`hive.db` of exactly that size, a regular file. A damaged one (a manifest that is empty or not one, a database missing,
cut short or a link) is neither the newest backup nor one of those kept, and is never removed. The **last 7** complete
backups are kept: once a new one is complete, older ones are removed. One that cannot be removed is reported (a
`[backup]` line in the log, and **Could not remove 1 old backup** in the menu) and tried again by the next backup.
Nothing else in the folder is touched. A backup being written is a `<name>.<pid>.partial` folder; it becomes `<name>`
only once complete, checked and flushed to disk, and a run removes the partial folders that a run which no longer exists
left behind.

**What is in it.** The database: messages, threads, tasks and their events, agents, channels, projects, worker
templates, accounts, authorization rules, question sets, settings. Hivemind keeps all of its configuration there, so
the database is the whole backup.

Never in it: any other file or folder of the data folder. Not `launcher-queue.key` (the launcher queue's encryption
key) or `server.lock`; not the files that older releases or other tools left at the top of the data folder (such as
`adaptive-routing.json`, `telegram.json` or `last-join.json`), which can hold a key or a token, whatever their names; not
the attachment files (`files/`), `clients/` (written again when missing) or `pending-sends/`. Hivemind Server.app's own
files under `~/Library/Application Support/Hivemind` (remote hosts, launch secrets, accounts) and its Keychain items are
not in it either. For a complete copy, use the stopped-home procedure [above](#backing-up-and-restoring-local-storage).

**When.** The first backup runs 2 minutes after Hivemind Server.app's server is ready. After that, a backup is due 24
hours after the newest one in the folder; the app looks every 10 minutes. It prefers a **quiet hive**: no message (task
events included) for 10 minutes. A run that finds the hive busy copies nothing; the app tries again 10 minutes later,
and 6 hours after the backup fell due it makes the backup anyway. That time comes from the newest backup, so quitting
and reopening the app does not start the wait over, and a backup days overdue runs at once. A failed run is tried again
an hour later. A backup runs only while the app's server runs: stopping or restarting the server, changing the data
folder or quitting the app cancels one in progress, which removes what it wrote, and it runs again later. Quitting
waits for the cancelled backup to exit, and kills it after 5 seconds.

**How it stays consistent without stalling agents.** The backup opens `hive.db` read-only and holds one read snapshot
for the whole copy. The server's database is in WAL mode, where a reader never blocks a writer: the server keeps
committing during the copy, and what it commits is simply not in this backup. Without the held snapshot SQLite would
restart the copy after every commit from the server's connection, and on a busy hive it would never finish. The copy
uses SQLite's online backup API, 256 pages (1 MiB) at a time with a 20 ms pause after each, so the server's commits never
queue behind a long burst of backup I/O. Afterwards the copy is switched to a self-contained file and checked with
`PRAGMA quick_check`; only a copy that passes becomes a backup. While the snapshot is held the server's WAL cannot start
over, so it grows by what the hive writes during the copy; checkpoints catch up once the snapshot ends.

Measured on a copy of a real database (573 MB, about 180,000 messages), next to a process committing a small write
transaction 50 times a second as the server does: a backup took about 15 s, of which about 1 s for the check. During it,
commits took 0.24 ms at the median, 0.75 ms at the 95th percentile and 11 ms at the 99th, no slower than before it; reads
did not change. The same backup without the pauses took 8 s, and commits took up to 200 ms at the 95th percentile while
it ran.

**Disk space.** Each backup is about as large as `hive.db`, so seven of them take about seven times its size.

**Log and menu.** Each result is a `[backup]` line in the server log (**Show Logs**): `saved <folder> (size, seconds)`,
`due; waiting for a quiet hive`, `failed: <reason>; next try in 60 minutes`, or `cancelled`. The Hivemind Server menu
shows **Last backup: Today at 03:12** (or **Backing up…**, or **none yet**), **Backup failed: <reason>** with what to do
until the next backup succeeds, and **Could not remove N old backups** while older backups beyond the last 7 could not
be removed. **Data Folder → Show Backups in Finder** opens the backups folder.

**When backups fail.** A failure is shown where you look, not only in the log, and stays until a backup succeeds: in
the menu, and in [Needs you](needs-you.md#backup) as a **Backup** card with a macOS notification, once while the
backups keep failing. Each says why and what to do. A backups folder that already holds other files (the default
`~/.hivemind-backups` used by something else, say) is refused on every run, so no backup is made until you empty it:
the menu reads **Backup failed: ~/.hivemind-backups holds other files** and **Empty it (move its files elsewhere),
then Try Backup Again**. A folder that cannot be one (a symbolic link, a file, another user's) asks you to replace it
with an empty folder of your own; any other failure gives the command's reason, and is tried again an hour later. While
the backups fail, the menu offers **Try Backup Again**, which runs a backup at once (on a busy hive too), and **Show
Backups in Finder**. Hivemind Server tells the server whether its backups fail over the launcher channel
([What Server.app reports](needs-you.md#what-serverapp-reports)); the times and the reason are kept in memory only.

**Protect the backups** as you protect the data folder: they hold private messages and agent token hashes. An agent's
file upload (`send` with `file`, or `hivemind send --file`) refuses every file under the backups folder of its server's data folder and of `~/.hivemind`, and the
Read-only and Development [permission profiles](worker-templates.md#permissions) keep Claude's file tools out of
`~/.hivemind-backups`.

### By hand

```bash
hivemind backup [--to FOLDER] [--keep 7] [--quiet MINUTES] [--json]
```

It backs up `HIVEMIND_HOME` (default `~/.hivemind`) whether or not a server is running. It never changes the database or
takes the server's lock; with no server running, SQLite leaves an empty `hive.db-wal` and a `hive.db-shm` beside the
database, which the next start uses as usual. `--to` chooses another backups folder: a new folder, an empty one, or one
an earlier run marked as a backups folder. It refuses a symlink, a folder inside the data folder or holding it (symlinks
resolved), another user's folder, and a folder of other files, and changes nothing in a folder it refuses. `--keep` sets
how many backups that folder keeps (1–366, default 7); `--quiet` makes it copy nothing, create nothing, and exit with
status 75 when the hive had a message in the last that-many minutes; `--json` prints the result as one JSON line, as
Hivemind Server.app reads it. A run that makes no backup still exits with status 1 and its error on stderr; with
`--json` it first prints `{"status":"failed","problem":…,"error":…}`, where `problem` is `folder-in-use` (the folder
holds other files and is not a backups folder), `folder` (it cannot be one) or `failed` (anything else). A cancelled
run prints nothing.
It needs a Node.js whose `node:sqlite` has `backup()`: Node.js 24 has it, and Hivemind Server.app bundles it; on an
older Node.js the command stops with an error. SIGTERM or Ctrl+C cancels a backup and removes what it wrote, up to the
moment the backup is complete.

### Restoring an automatic backup

`hivemind restore` puts a backup's database in place of the data folder's. Install the `hivemind` command from the
Hivemind Server menu if it is not on your `PATH`. For a data folder chosen in the menu, run it with
`HIVEMIND_HOME=<data folder>`.

1. **Choose the backup.** In the Hivemind Server menu, **Data Folder → Show Backups in Finder** (or open
   `~/.hivemind-backups`). Folder names are UTC times. `backup.json` shows the `schemaVersion`: a backup made by a newer
   Hivemind than the one installed is refused, and nothing is changed.
2. **Stop Hivemind.** Quit Hivemind Server from its menu (that also cancels a backup in progress), and stop every other
   `hivemind serve` and CLI command that uses the data folder. Agents in tmux keep running; they reconnect once the server
   is back.
3. **Restore:**

   ```bash
   hivemind restore ~/.hivemind-backups/2026-12-16T03-12-45Z
   ```

   It holds the data folder's server lock throughout, so it refuses to run while a server does and no server starts
   during it. It checks the backup first (complete, a schema this Hivemind can open). It then moves the current
   database, with its `-wal`, `-shm` and `-journal` files, into a new private folder of its own,
   `~/.hivemind-backups/before-restore-<UTC time>/`, so that no file of another database stays beside the restored one
   (SQLite would apply it to the restored file and damage it) and no earlier restore's folder is touched. If a move, a
   folder sync or the copy fails, it puts back what it moved and nothing is restored; a file it cannot put back is
   named, with the folder it is still in. Then it copies the backup's `hive.db` in, private
   (`0600`), and opens it once as the server will. It prints where the replaced database went: keep that folder until the
   restored hive works as you expect; no backup run removes it.
4. **Leave the rest of the data folder as it is**, `launcher-queue.key` and `files/` above all: the attachments of
   restored messages are still in `files/`. Messages posted after the backup are not in it, and their attachment files
   are removed by the first maintenance pass, about a minute after the start: if you may want to go back to the
   set-aside database, set aside a copy of `files/` first.

   Restoring into an **empty data folder** (another Mac, a lost disk) works the same way: `hivemind restore` creates it.
   Attachment files are not in the backup, so restored messages keep their attachments' names but not their content.
   Launches and session closes that were waiting when the backup was taken were encrypted with the old folder's
   `launcher-queue.key`, which no backup holds. The restore settles them as Hivemind Server.app's failure report would,
   and says how many: a waiting launch fails, with its request, its task's launch or relaunch and its reserved worker;
   a session close is queued again under the new key. The server then makes a new key at its start.
5. **Start Hivemind Server.** The server applies any pending [migration](#schema-migrations) and checks the schema, as at
   every start. Agents rejoin with `resume=Name`; nothing agent-specific has to be restored.

## Schema migrations

The schema has a single source: the ordered, versioned migrations in `src/server/migrations/`. Stores only prepare statements. `PRAGMA user_version` is the number of the last applied migration. At startup, before any store is constructed, Hivemind applies each pending migration in its own `BEGIN IMMEDIATE` transaction together with its version bump, so a crash or failure rolls back only that step and the next start retries it. Afterwards the schema is checked against what the migrations produce on an empty database (every table, column, index and trigger) plus the core key invariants.

- A database with a `user_version` newer than this build is refused with a clear error before anything writes to it. Upgrade Hivemind rather than lowering `user_version`.
- Migration 28 (`performance_retention`, #217) adds indexes on `threads(channel_id)` and `attachments(sha256)` (and one on a table that migration 48 drops). It also adds the per-message `inbox_receipts` table, backfilled from the delivery ledger and kept current by triggers, and recomputes the upload quota over distinct blobs.
- Migration 30 (`drop_decision_requests`) drops `decision_requests` and `decision_mutations`: the Human decision queue was removed. Messages posted by decision requests, and replies in their threads, stay as ordinary history. The migration deletes the request records (options, recommendation, state), so back up first if you need them.
- Migration 31 (`agent_terminal_session`) adds the optional terminal-session label. Migration 32 (`bot_capabilities`) adds Bot access records. It also completes the terminal column for databases from the local Bot preview that used version 31 for Bot access: existing capabilities, subscriptions, definition bindings and revisions are preserved. Do not lower the schema version to switch between these builds; keep a backup before upgrading.
- Migration 46 (`drop_jev`) drops `jev_calls`, `adaptive_topology_executions`, `adaptive_topology_events`, `adaptive_evidence_runs` and `adaptive_evidence_attempts`, with the trigger that cleaned them up: the Jev routing advice was removed. Messages and tasks are untouched. The migration deletes the call log, the routing audit and the evidence runs, so back up first if you need them. The server no longer reads `adaptive-routing.json`; delete that file from the home directory, as it holds the provider API key.
- Migration 47 (`drop_telegram`) drops every table of the Telegram bridge with its rows: the polling state, the topic and message mappings, held updates, the outbox, outbound failures and the inbound quarantine, and the per-bot routing tables the bridge added on its first start. Telegram was removed. Messages the Human sent from Telegram stay, as messages from Hivemind. The server no longer reads `telegram.json`; delete that file from the home directory, as it holds the bot token.
- Migration 48 (`drop_unused_coordination`) drops `rooms`, `room_events`, `room_tasks`, `room_acks`, `source_links`, `notification_subscriptions`, `worker_capabilities` and `routing_outcomes` with their rows: rooms and channel contracts, source links, notification subscriptions, worker capability cards and matching were removed. It also removes the advisory claim lease and any cached room data from task snapshots, and the capability edits from the agent lifecycle log. Messages and task events are untouched: a claim event stays in its thread as history, and archived channels stay archived. A stop that a room recorded moves to the task itself, without a new task event: a task whose worker had confirmed the stop is cancelled (its brain can revise it into new work), and a task whose stop was only requested is soft-paused until Human resumes or cancels it (migration 72 later cancels it, keeping the stop). A finished task stays as it is, and so does a task that Human had already paused when its stop was only requested. `task_request_aliases` is kept: it holds the request IDs that room assignments consumed, and reusing one still returns 409 (until migration 73 drops it). The migration deletes contracts and their audit history, subscription rules, capability cards and match outcomes, so back up first if you need them.
- Migration 49 (`drop_project_bots`) drops `bot_events`, `bot_credentials` and `bot_access`: project bots were removed. Bot identities become removed workers (signed out, out of every channel, unsent uploads discarded); the messages they posted stay with their author as ordinary history. The migration deletes the observation metadata, credential history and access grants, so back up first if you need them. It only ends the bots' access to Hivemind: it cannot stop a running monitor or revoke what a bot holds at its provider. Follow [Retiring project bots](#retiring-project-bots) before you upgrade.
- Migration 50 (`drop_launch_approval_and_name_aliases`) removes the Approval launch mode, agent rename and OpenCode: it drops `agents.launch_mode`, `launch_requests.decided_by` and `decided_at`, and the `agent_name_aliases` table. Every brain launches workers automatically from then on. A launch request that was waiting for Human's approval joins the launcher queue, behind the requests already in it, and a rejected one reads as cancelled. Approval checked a template's limit only when Human approved, so more requests may have waited than the template allows: the queue starts one only while its template has a free slot, and the others wait for a slot or expire with their reservation. Agents keep their current names. A former name no longer resumes its agent, and it moves to `retired_agent_names`, which only keeps a new agent from being given it: a terminal session started under that name may still be running. A worker template whose Software is OpenCode is turned off with its other settings kept, and a launch queued from it expires; edit the template to choose another Software, then turn it on again.
- Migration 51 (`agent_account_command`, #428) adds `agent_accounts.command`: the command an [account](accounts.md#command) runs in place of its driver's own `codex` or `claude`, such as a CLI wrapper. Every existing account gets `''`, the driver's own, so it launches as before. Nothing is deleted.
- Migration 52 (`template_statistics`) adds `agents.template_snapshot` (JSON, NULL for every existing agent) and two indexes for [worker template statistics](worker-templates.md#statistics): `idx_agents_template` on `agents(template_id)` for workers started from a template, which also serves the template limit checked at every reservation and launch, and `idx_task_events_assignee` on the worker each `assign` and `revise` task event names. It changes no rows. From this release on, a reserved worker records in `agents.template_snapshot` the template revision, Software, model and effort it was reserved from, and `launch_requests.template_snapshot` records the same for each launch (a JSON field, no column), at request and again at dispatch. Earlier workers and launches recorded no revision: statistics show them with the template's current settings.
- Migration 53 (`permission_profiles`) adds the [CLI permission profiles](worker-templates.md#permissions): `projects.max_permission_profile` (how far a brain may widen a worker's profile without asking Human; every project starts at `read-only`, which widens nothing), `launch_requests.permission_profile` (the profile a relaunch gave its worker; `NULL` for every other launch) `launch_requests.launched_profile` (the profile a launch was handed to Hivemind Server.app with, `unmanaged` included; `NULL` for launches before the upgrade, whose sessions count as unmanaged) and `launch_requests.block_event_id` (the task event of the permission block a relaunch answers; `NULL` for every other launch). Every existing worker template gets `permissionProfile: "unmanaged"` in its spec, so its launches keep the CLI's own settings and its CLI flags exactly as before; its revision is unchanged. Claude launches write their settings files to `<HIVEMIND_HOME>/clients/claude-settings` (every launch since #463, for its Stop hook; before, only launches with a profile): they hold no secret and are written again when missing, so a backup may leave them out.
- Migration 54 (`question_sets`) adds the `question_sets` table, with two indexes, for [multiple-choice questions to Human](questions.md): one row per question set, keyed by its message, with the questions, the agent that asked and, once answered, Human's choices. It adds no row and changes no existing table. A row is deleted with its message. An older build refuses the upgraded database, as it does after any migration, so keep a backup if you may go back.
- Migration 55 (`needs_you_policy`) adds the one-row `needs_you_policy` table for [Needs you](needs-you.md): how long an agent must have been disconnected before its still-open session is listed. It adds no row (the default, 6 hours, applies until Human picks another) and changes no existing table.
- Migration 56 (`authorization_rules`) adds the `authorization_rules` table for [authorization rules](authorization-rules.md): one row per project with its whole list and a revision, deleted with its project. It adds no row, so no project has rules and nothing is allowed until Human saves some. It also adds the nullable `question_sets.authorization` column, which marks a question set that asks Human to authorize one action; existing sets stay ordinary question sets.
- Migration 57 (`needs_you_stalled`) adds the nullable `needs_you_policy.stalled_after_ms` column for [Needs you](needs-you.md): how long an agent must have been not listening (mail queued, no wait in flight) before it is listed. It writes no value, so the default (10 minutes) applies until Human picks another, and a disconnected threshold already saved keeps its value.
- Migration 58 (`attachment_positions`, #457) adds the nullable `attachments.position` column: a file's place among its message's files, from 0, in the order the send or Human's answer to a question set listed them. Files already sent get their upload order, the order they were sent in; an upload never sent has none. Every read of a message's files orders by it.
- Migration 59 (`meaningful_badges`, #461) adds the `channel_mutes` table (the channels Human muted; empty after the upgrade) and indexes for [unread badges](unread-navigation.md#badges): it drops and rebuilds `idx_messages_unread_cover` with `event_type`, and adds `idx_task_records_settled` on each task's id, state and job. Rebuilding the index reads every message once: on a hive of about 180,000 messages the whole migration took 5 to 10 seconds, during which the server does not start. It also adds triggers that move the read revision when a channel is muted, archived or unarchived, when a task ends or reopens, when a job ends or reopens, and when a task joins or leaves a job. It changes no rows. An older build refuses the upgraded database: to go back, stop Hivemind and restore the home backed up before the upgrade (see [Backing up and restoring local storage](#backing-up-and-restoring-local-storage)); mutes and everything else written since are lost.
- Migration 60 (`authorization_request_context`, #452) adds the nullable `question_sets.rule_state` column, the project's rule for the action an [authorization request](authorization-rules.md#why-a-request-came) names when it arrived, and the `authorization_rule_reads` table, one row per agent with the revision of the authorization rules in the standing orders it was last given (deleted with its agent). It writes no value: existing requests record no rule state, and no agent has a read until it is next given its orders.
- Migration 61 (`supervision_statistics`, #470) adds two tables for [supervision statistics](supervision.md#what-is-recorded):
  `needs_you_episodes` (each not-listening, disconnected or host item Needs you listed, with when it was listed, when it
  left and how; deleted with its project) and `needs_you_wake_ups` (each click of Wake up, when it was made and its
  outcome, deleted with its episode). It also adds the indexes the statistics read: `idx_question_sets_created` on
  `question_sets(created_at)`, `idx_needs_you_wake_ups_at` on the wake-ups by time, and three partial ones, `idx_messages_human_chat` on Human's chat messages by time, `idx_task_events_review` on review
  events (with each decision) and `idx_task_events_block` on block events. It writes no row and changes no existing
  one. Building the index on messages reads the whole `messages` table once, so the upgrade of a large hive takes a few
  seconds more.
- Migration 62 (`drop_thread_status`, #472) drops the `threads` table with its index `idx_threads_channel`: the status (open, in progress, blocked, done) of every free-form thread is deleted for good. It held nothing else, since a thread's root and channel are on its messages, so messages, replies, reactions, attachments and tasks are kept as they are. Nothing in Hivemind can restore the statuses: to go back to a release that has them, restore a backup taken before the upgrade.
- Migration 63 (`ui_usage`, #477) adds the [UI usage counter](ui-usage.md): `ui_usage`, one count per UI event name per local day, and the one-row `ui_usage_policy`, Human's on/off with the revision each change moves on. It adds no row (the counter is on until Human turns it off) and changes no existing table.
- Migration 64 (`job_status`, #462) adds two tables for [each open job's status](needs-you.md#jobs). `job_task_status` follows each task of a job: what the status shows of it, its state (or how it finished) and since when, and the job's status seq at its last change, deleted with its task or its job; the migration fills it in for every finished task of a job, as of seq 0 (an open task gets its row at its next change), with the index `idx_job_task_status` the counts are read from. `job_seen` holds one row per job Human was shown, with the newest status seq shown, deleted with its job; it adds no row, so every open job starts as new. It also adds three partial indexes that keep the status (and Needs you's other open-task reads) off finished work: `idx_jobs_open` on the open jobs, `idx_task_open` on the open tasks and `idx_task_events_state` on the task events other than checkpoints. It changes no existing row.
- Migration 65 (`job_finishes`, #464) adds three nullable columns to `jobs` for [finished jobs in Needs you](needs-you.md#finished-jobs): `finished_revision` and `finished_at` (the revision and time at which a job last became done or cancelled) and `seen_revision` (the finish Human saw by opening the job's thread), and the partial index `idx_jobs_finished` on the jobs Needs you lists. A job already done or cancelled gets its current revision and last update as its finish, and is taken as seen, so the upgrade lists none of them; active and paused jobs get nulls. No other table changes.
- Migration 66 (`pull_request_watches`, #466) adds the `pull_request_watches` table, with a partial index of the watches still running, and the `pull_request_events` table for [pull request watches](pull-requests.md): one row per pull request a task watches, with what Hivemind Server.app last read of it, deleted with its task; and the typed event of each message that reported a change, deleted with its message. Its trigger on `task_records` ends a task's running watches in the update that moves the task to accepted-complete, rejected or cancelled. It adds no row and changes no existing table or row.
- Migration 67 (`brain_approvals`, #467) adds five nullable columns to `question_sets` for [Brain approves](authorization-rules.md#brain-approves): `approver_id` (the brain that assigned the task, when the rules leave a worker's authorization request to it), `escalated_at` and `escalation` (when and why such a request went to Human instead: `timeout` or `offline`), `decision_reason` (the reason the brain gave with its decision) and `contract_version` (the task contract a worker's request in its task's thread was asked under; the request closes when that contract is replaced). It writes no value, so every existing set stays Human's and bound as before.
- Migration 68 (`message_search_index`, #460) adds `messages_fts`, the FTS5 index of [message search](search.md), with its shadow tables and the triggers on messages, attachments, reactions, agents and channels that keep it current, and `message_search_backfill`, one row recording that the messages stored before the upgrade are not indexed yet. It changes no existing row and takes milliseconds. The server then indexes those messages in the background, in batches of at most 256 KB of text, merges the index and deletes the row; search works meanwhile, without the index. On a copy of a real hive with 182,000 messages (573 MB) the backfill was done about 40 seconds after the start and the index 105 MB. The index needs SQLite with FTS5: Hivemind needs Node 24, and on a Node whose SQLite has no FTS5 (22.15 and older) it refuses to start before writing anything.
- Migration 69 (`launch_session_created_at`, #481) adds the nullable `launch_requests.session_created_at` column: the tmux creation time of the session a launch started, as Hivemind Server.app reports it, so the launch's [session close](task-orchestration.md#human-actions) stops exactly that session and never a later one that took its name. It writes no value: a launch from before the upgrade is closed by its session name, as before. Nothing is deleted.
- Migration 70 (`flatten_nested_replies`, fix-readstate) moves each reply an older build stored under another reply (any depth down) to
  its thread's root, as replies are posted since #461 ([threads are one level deep](unread-navigation.md#settled-task-threads)):
  such a reply now settles with its root's task and opens in the root's thread, where the jump to it lands. Only
  `messages.thread_id` changes, and the read revision when a reply moved; ids, sequence numbers, read receipts and the
  timeline's provenance stay. It changes no schema. An older build refuses the upgraded database: to go back, stop Hivemind and restore the home backed up
  before the upgrade.
- Migration 71 (`agent_resumed_launch`, #482) adds the nullable `agents.resumed_launch` column for [resuming a template worker](worker-templates.md#resuming-a-template-worker): what Human's latest resume from the apps started the worker with (JSON `{at, settings}`), so its next resume, `whoami` and its standing orders read the profile it runs with. It writes no value. From this release on, `template_snapshot` also records the template's CLI flags, permission profile and account (JSON fields, no column).
- Migration 72 (`drop_task_pause_and_dependencies`, #474) cleans what task pause, resume and the hard stop, the `reject` action and task dependencies left: they were removed. A task Human had paused goes back to the state its pause held, with its revision raised and no new task event; the pause events stay in its thread. A pause that does not say which state it held gives the state of the task's last assign, revise, accept, block, result or review event, or `sent`, so the worker accepts again rather than being taken to have accepted. Two pauses held a stop, and their task is cancelled instead, with the reason in its cancellation: the soft pause migration 48 put on a task whose room had asked to stop it, and a hard pause whose grace period had ended, so the worker's session was closed or being closed. That task-bound worker is archived, as a cancel does: it cannot join again, and a close still on its way ends nothing else. Its brain replaces it with `request_worker` and the task's ID, a launch the template counts and a cancel closes. A resume after a hard pause that was still queued fails, with its launch command called off; one that Hivemind Server.app was already starting ends like a relaunch, in the task's thread, and the task goes on. An event of a pause, a resume or a hard stop that an agent had not yet acknowledged is delivered as history: its header line, then `Task pause was removed; get_task has the task's state.`, without its task event; `history` and the Human UI keep the original. Each task's current contract loses `dependencies`; task events keep their contracts as history. A task its worker rejected stays rejected. A job that was paused follows its tasks again (active while one is unfinished). The CHECK on `jobs.state` still lists `paused`; no row holds it and nothing writes it. No table or column changes.
- Migration 73 (`drop_unused_configuration`, #475) removes features nobody used. It drops the per-channel read cursor table `reads` after turning each cursor into read receipts in `message_reads` (every message of the channel up to the cursor, replies included, except the reader's own; a cursor of a removed agent or channel is dropped), so the unread counts stay as they were. It drops `task_request_aliases`: a request ID a room assignment consumed can be used again. It drops `jobs.closed_at` with job closing: a closed job keeps its state. It drops `agents.identity_revision`, `seniority_overridden` and `focus_overridden` with identity editing; agents keep their focus and seniority, and an `identity_edited` entry stays in the lifecycle log as history. It takes `environment` and `secretNames` out of every worker template's spec; a template that had a variable or a secret name gets a new revision, so an open editor reloads it. The secret values stay in the macOS Keychain (service `com.maxcorrads.hivemind.server.template-secrets`, labelled "Hivemind worker template secret <name>"), unused: delete them in Keychain Access if you want them gone. It drops `agent_accounts.shadow_path` with shadow accounts: a shadow account becomes an account whose `homePath` is its shadow folder, with a new revision, so it keeps its login (see [Accounts](accounts.md#decisions) for a shadow whose folder another account also used). It stops, changing nothing, when `message_reads` is not keyed by reader and message, since its receipts would then be dropped; startup checks that key too. Migrations 41, 48 and 72 skip, on a legacy rerun, the parts that need a column this migration dropped.
- Migration 74 (`hot_query_indexes`, #478) only changes indexes; no row changes. It adds `task_open` (the unfinished tasks, newest first, beside migration 64's `idx_task_open` of them by job: its WHERE is the open-task term the stores write as `OPEN_TASK_SQL`, which must stay identical for SQLite to use it), `idx_launcher_commands_request` (a launch request's commands), `idx_agents_token` and `idx_agents_live` (live agents only) and `idx_agents_lname` (a name without case). It rebuilds `idx_task_updated_page` with `channel_id`, replaces `idx_tasks_job` with `idx_tasks_job_state`, and drops `idx_messages_thread` and `idx_messages_channel_seq`, whose columns start `idx_messages_thread_author_seq` and `idx_messages_unread_cover`. On a hive of about 180,000 messages and 5,000 tasks it takes a second or two and frees about 19 MB inside the database file.
- Migration 78 (`agent_joined_at`) adds `agents.joined_at`: when the agent last joined (a new agent, a reserved worker's claim, a resume, a process joining again), written by the join itself whatever the heartbeat's throttle leaves of `last_seen_at`. [Needs you](needs-you.md#not-joined) takes a session for an agent's own launch only when that join came after tmux created it. An agent that never joined has none; every other brain and worker gets its `last_seen_at`, the nearest the database knows of its last join.
- Migration 75 (`question_sets_escalated`) only adds an index; no row changes. `idx_question_sets_escalated` on `question_sets(escalated_at)`, partial to the requests that escalated from a brain, lets [supervision statistics](supervision.md) time an escalated request in the window it escalated in, one asked before the longest window included.
- Migration 76 (`authorization_brain_rule_state`, #535) corrects `question_sets.rule_state`, [why an authorization request came](authorization-rules.md#why-a-request-came): a rule set to Brain approves was recorded as one that allows the action, so the card said the agent asked anyway and offered no Approve and always allow. A request the rules sent to a brain without naming a custom rule, and a request asked under the revision of the rules its project still has whose rule for the action is Brain approves (whoever decides it, a brain under a custom rule it named included), now record `{revision, decision: "brain"}`. Any other request keeps what it recorded, since the rules of an older revision are not stored. No schema change.
- Migration 77 (`question_sets_task`, #542) adds the nullable `question_sets.task_id` column: the task an [authorization request](authorization-rules.md#brain-approves) is about, apart from where it is posted. A brain's own request that another brain decides is posted in #brains when that brain cannot read the task's thread, and stays bound to the task all the same: it closes once the task is cancelled or rejected, or goes to another agent. An existing request was posted in its task's thread, so it takes that thread's task; every other set keeps NULL. An older build ignores the column.
- Migration 79 (`read_floors`, #538) adds the column `ui_read_revision.floor_revision` (0) and moves it, with the read revision, in two triggers: `ui_read_message_reads_delete`, recreated to move both, when a read receipt is deleted ("Mark unread", or a message or an agent deleted with its receipts), and the new `ui_read_floor_message_move` when a message moves to another channel (a task thread moved to a replacement channel, or any other writer). The [unread walk](unread-navigation.md#badges) starts each channel at its read floor and drops the floors it kept once the column moves. It changes no row and takes milliseconds. An older build refuses the upgraded database: to go back, stop Hivemind and restore the home backed up before the upgrade.
- Versions 0 (unversioned) and 2 (the project-storage marker of earlier releases) are legacy: such a database runs the whole baseline (versions 3–26). Every baseline step is idempotent and detects what already exists, so databases from any earlier release upgrade without data loss; version 2 must first pass the core-table checks.
- To change the schema, append a migration with the next version; never edit or reorder a shipped one. A unit test rejects `CREATE`/`ALTER`/`DROP` statements outside `src/server/migrations/`.

Unknown versions and inconsistent keys/partial schemas are rejected without repair-by-data-loss. Retain the original home and investigate the error rather than deleting tables or lowering `user_version`.

### Retiring project bots

The server no longer reads `bot-definitions.json`, `project-bots.json` or the `profiles/` folder, and nothing in Hivemind can reach a bot's monitor or profile once you upgrade. Do the first three steps with the old build, in this order:

1. **Take an inventory.** `project-bots.json` lists every project binding with its profile directory (`home`). A profile bound with `hivemind bots bind --config-home` can live outside the Hivemind home. `bot-definitions.json` lists the manifest path of every registered bot package. Write them down: once these files are gone, nothing records where the profiles are.
2. **Stop every monitor.** In **Bots**, stop each running monitor, then check its status again until it reports stopped: a stop request is not proof that the process exited, and disabling a service or revoking its credentials never stopped one. A monitor left running keeps polling its provider after the upgrade, even though it can no longer post. If you already upgraded, stop it with the bot package's own tools or end its process.
3. **Revoke provider credentials.** A profile may hold service credentials, such as an access token for the provider the bot watched. Deleting the profile does not revoke them: revoke them at the provider unless something else still uses them. A custom bot's Hivemind token stops working with migration 49; remove it from the service that used it.
4. **Delete the files.** After the upgrade, delete every profile directory in your inventory, including those outside the home, then `profiles/`, `project-bots.json` and `bot-definitions.json`. Bot packages were installed separately; remove them the same way.

## Retention and maintenance

`hivemind serve` runs a maintenance pass about a minute after startup and then every 6 hours. It never blocks startup. A failed pass (for example, a busy database) is logged and retried on the next interval. Each pass:

1. **Prunes operational logs older than the retention window.** Only append-only logs are pruned:
   - acknowledged inbox delivery batches, and superseded ones (the pending batch of each agent is never touched);
   - agent lifecycle events, in bounded write batches (identity aliases and tombstones remain).

   Per-message delivery receipts (`inbox_receipts`) and the acknowledgement totals are kept, so per-message receipt stages ("offered", "acknowledged") and inbox status do not change when a batch is pruned. After pruning, acknowledging a pruned batch id returns 404, like any unknown delivery.
2. **Collects abandoned uploads**, as `hivemind gc` does. It removes uploads never attached to a message after 24 hours, then blobs no attachment references.
3. **Refreshes the planner statistics SQLite considers stale, except those of `messages`**, then **analyzes the small tables read on every sweep and request**. `PRAGMA optimize` lists the tables it would analyze (those with an index never analyzed, or whose size changed tenfold since) without analyzing any, and the server analyzes each of them but `messages` from at most 2,000 rows per index, the limit `PRAGMA optimize` applies itself. Then it analyzes `launch_requests`, `agents`, `task_records`, `launcher_commands` and `channels` from at most 400 rows per index (`PRAGMA analysis_limit`), which takes milliseconds: `PRAGMA optimize` waits for a tenfold change, so these tables kept the row counts of when they were small, and the planner scanned them instead of using their indexes. **`messages` is never analyzed by the server**, even within the row limit: on a copy of a real hive (about 182k messages) that blocked for 1.4–10 s (0.2–0.6 s of CPU), and the plans of its queries do not need it. Its statistics stay as they are: a hive keeps those it has, a new one never gets any.

**Retention never deletes messages, threads, tasks or their events, nor question sets and their answers, nor the
Needs you episodes and wake-ups that supervision statistics read** (they are small, and go with their project). Other logs keep their own bounds: the coordination timeline (30 days, unfinished task traces kept) and the [UI usage counter](ui-usage.md), whose counts each pass deletes after 90 days whatever `HIVEMIND_RETENTION_DAYS` says.

The window is **30 days** by default. Configure it with `HIVEMIND_RETENTION_DAYS` in the environment of `hivemind serve`:

| Value | Effect |
| --- | --- |
| unset or empty | 30 days |
| `N` (a whole number, up to 36500) | prune logs older than `N` days |
| `0` | retention disabled: no log is pruned; upload collection and the planner statistics still run |

Any other value (negative, fractional, text) stops `serve` at startup with an error that names the variable.

## Slow queries

The database is synchronous: a slow statement holds up every agent and the UI while it runs. `hivemind serve` logs each statement that takes 50 ms or longer (`HIVEMIND_SLOW_QUERY_MS`) with its caller and the first line of its query plan, and each event-loop block of 100 ms or longer (`HIVEMIND_STALL_MS`), and writes a summary every 10 minutes. See [Diagnostics](diagnostics.md).

## SQLite settings

Node's SQLite is synchronous: while a statement runs, the server answers nothing else. These settings keep reads and commits short (#480).

- **Memory map and page cache.** Each connection reads `hive.db` through a memory map of up to 1 GiB (`PRAGMA mmap_size`) and keeps a page cache of up to 64 MB (`PRAGMA cache_size = -65536`; SQLite's default is 2 MB). Pages then come straight from the operating system's file cache, without a copy and a system call each, and the large indexes no longer evict each other. The server may use up to about 64 MB more memory. With a memory map, an I/O error while reading the file (a failing disk, a network volume that disappears) ends the server process instead of failing one request: keep `HIVEMIND_HOME` on a local disk.
- **Commits do not wait for the disk.** With `PRAGMA synchronous = NORMAL` a commit goes to the write-ahead log without an `fsync`, which on a busy disk took up to seconds and held up every request; checkpoints still sync, from their own thread. In WAL mode this cannot corrupt the database. After a power cut or a system crash the last messages sent may be missing; if only the server stops or crashes, nothing is lost.
- **WAL checkpoints off the event loop.** SQLite copies the write-ahead log (`hive.db-wal`) back into `hive.db` in a checkpoint, by default inside the commit that fills the log to 1,000 pages: about one message send in 50 waited 20–70 ms, and every request with it. `hivemind serve` instead checkpoints from a worker thread with its own connection, every 500 ms (`PRAGMA wal_checkpoint(PASSIVE)`, which waits for no reader or writer and blocks none). The server's own connection still checkpoints inside a commit once the log holds 40 MiB (`wal_autocheckpoint`, 10,240 pages of 4 KiB), which happens only when the worker falls behind, as under a sustained burst of many sends per second. Every connection cuts the log file back to 64 MB when it starts over (`journal_size_limit`), so a log that grew during a burst does not keep its size. At shutdown the worker closes its connection before the server closes the database, which then checkpoints and removes the log as before. If the worker cannot start, stops, or a checkpoint fails other than because another connection holds a lock (an I/O error, a file it cannot write), the server logs it in lines starting with `hivemind WAL checkpointer:`, stops the worker and commits checkpoint as SQLite does by default; a lock held elsewhere just skips that checkpoint. The worker runs only on SQLite 3.51.3 or later, or the 3.50.7 and 3.44.6 backports, the releases with the fix of the [WAL-reset bug](https://sqlite.org/wal.html#walresetbug): before it, a commit that starts the log over while another connection checkpoints can, rarely, leave part of that commit out of the database. On a Node release whose bundled SQLite is older (Node 22.13.0 has 3.47.2), `hivemind serve` prints `hivemind WAL checkpointer: off; …` on standard output and commits checkpoint as SQLite does by default. At shutdown the server keeps the home's lock (`server.lock`) until the worker has stopped and the database is closed, also when connections outlast the shutdown deadline. `hivemind gc` and the other commands keep SQLite's default.

### Compacting the database

`hivemind gc --compact` rebuilds `hive.db` with 16 KiB pages instead of SQLite's 4 KiB (`VACUUM`). It is optional and offline: run it once, when you choose. Message bodies and task snapshots longer than about 1 KB no longer continue on overflow pages scattered through the file, free pages are dropped and each table is stored in order. On a copy of a real hive (about 182k messages) the file went from 546.5 to 451.5 MiB, rebuilding took about 2 s, and reads that find the file outside the operating system's cache (after a restart, or after macOS evicted it) took half the time or less: unread counts 0.39 to 0.08 s, the agents' work status 0.32–0.62 to 0.05–0.09 s, a scan of message bodies 0.92 to 0.43 s. Reads already in the cache got up to 17% faster, and nothing they return changes. The cost: each commit writes whole pages to the write-ahead log, about 250 KiB per message send instead of about 60 KiB, and a send takes 10–20% longer.

1. **Stop the server**: quit Hivemind Server.app, or stop `hivemind serve`. The command refuses while a server holds the home (`server.lock`) and changes nothing. It also stops, changing nothing, if another process has the database open, such as another `hivemind gc`, if the volume lacks free space of about three times `hive.db`, or if the database is at an older schema than this Hivemind's: start the server once so it upgrades the database, stop it, then compact.
2. **Run `hivemind gc --compact`** with the server's `HIVEMIND_HOME`. It copies `hive.db` to `hive-before-compact-<date>-<time>.db` in the home (with `0600` permissions; on APFS the copy is a clone, instant until the rebuild rewrites the blocks), rebuilds the database, turns WAL back on, and then collects abandoned uploads as `hivemind gc` does. From the copy to the end of the rebuild no other process can read or write the database: the copy runs in a child process, because a process that opens and closes the file itself releases SQLite's lock on it. While it runs it holds the home's lock: a server that starts meanwhile exits with the lock error.
3. **Start the server.** Once Hivemind runs well, delete the backup it printed: like `hive.db`, it holds private messages and agent token hashes.

To undo it, stop the server and put the backup back in place of `hive.db` (remove any `hive.db-wal` and `hive.db-shm` first). Anything written since the compaction is lost. Compacting a database already at 16 KiB keeps that size and only drops its free pages.

## Files and attachments

Messages can have 0–4 attachments (empty body is allowed); Human's answer to a [question set](questions.md#files) up to 10, and a question set's message holds the asking agent's own uploads for its questions and options. A message lists its files in the order they were sent (`attachments.position`), in history, `wait` and `fetch_file` by index. Caps: 512 MB per file, 60-second upload deadline, two active uploads per actor/four per hive, a 32 GiB attachment-and-reservation quota, sha256 blob reuse under `~/.hivemind/files`. Any type is accepted and stored with the sender's type. Only PNG, JPEG, WebP and GIF images, MP4, WebM and QuickTime video, MP3 (`audio/mpeg`), MP4, WAV, Ogg and WebM audio, PDF and plain text are served inline, video and audio with byte ranges; every other type (HTML and SVG included) downloads as `application/octet-stream` with `Content-Disposition: attachment`, `nosniff` and a `sandbox` CSP, and carries its stored type in `X-File-Mime` ([details](remote-hosts.md#attachments-of-any-type)). The quota counts each stored blob once: attachments with identical content share one file and one quota charge. Orphan uploads expire; the `serve` maintenance pass and `hivemind gc` sweep them.

MCP `send` uploads a local `file`. `fetch_file` writes into `<cwd>/.hivemind-inbox/` (gitignored), or for a worker with the Read-only [permission profile](worker-templates.md#permissions) into a private folder under the system's temporary folder, and, for images, also returns a small preview (not the original).

## File resource and recovery policy

Blob publication and attachment metadata insertion share the database writer transaction. GC acquires that same cross-process lock before reading the referenced hashes and holds it through deletion. Metadata expiration commits before any blob deletion, so a failed commit cannot restore references to removed files. Use one `hive.db` per `HIVEMIND_HOME`; do not share its `files/` directory between independent databases.

Preview conversion is asynchronous, cancellation-aware and limited to two concurrent previews per MCP process, with a single five-second default deadline across fallback converters. Input is at most 32 MiB, 12,000 pixels per dimension and 40 million pixels; output is at most 1,600 pixels per dimension and 1,500,000 bytes. Actual bounded PNG/JPEG headers and a private snapshot are used instead of caller-supplied metadata. Unsupported, malformed, oversized, overloaded or unavailable previews return attachment metadata; originals remain downloadable. GIF/WebP files remain accepted as attachments but are not decoded for model previews. Decoder-specific limits supplement these budgets; this is not an operating-system-wide RSS or concurrency quota. `previewMetrics()` exposes process-local request/success/active/elapsed-time counters without file contents or credentials; filesystem disk usage can be inspected separately.

Uploads, preview workspaces and downloads use unique temporary paths. Failure/cancellation removes owned partial files; downloads replace their final path only after completion. Cleanup preserves live or reused process IDs even when a temporary file is old. Known dead-owner leftovers become eligible after 24 hours; preview/download sweeps inspect at most 256 entries per invocation. Legacy temporary names without an owner must be cleaned only after stopping all Hivemind/MCP processes; age alone does not prove inactivity. Symlink entries are never followed by publication, blob reads or garbage collection.

## Project-scoped query validation

Roster queries scope non-Human agents by project before hydration, using indexed role and project lookups. Channel membership, search scope and inbox queries share a constant-parameter authorization subquery rather than an `IN` placeholder for every visible channel. Message authors, attachments and reactions use batches of at most 400 bindings; compact wait formatting reuses one label lookup per channel. Query indexes are created by the migration that follows the project migration. Null-project non-Human identities fail closed in both list and point authorization.

The regression suite also exercises 33,000 visible channels, 600-message waits, an unrelated 10,000-message backlog, fresh/legacy/repeated startup, private/brains/project isolation, invitation and restart. Recipient ledgers, bounded delivery/ACK semantics, whole-snapshot queue projections and p50/p95 latency measurement remain separate work; this change does not introduce a competing inbox ledger or change history pagination semantics.

Message search reads an FTS5 index of every message (`messages_fts`, migration 68) kept current by triggers; its
shadow tables are part of `hive.db` and are copied, restored and backed up with it. See [Message search](search.md).

API and transport input bounds, deadlines and upgrade compatibility are documented in [API boundaries](api-boundaries.md).
