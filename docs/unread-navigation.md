# Unread badges and the jump to the latest unread message

## Badges

A badge counts only what is **For you**; anything else unread is shown, not
counted.

- **For you** holds: messages that mention Human or are addressed to Human
  (`recipients`), task events addressed to Human, every message in Human's
  DMs, and replies in a thread Human took part in (started it, or replied
  before) when the reply is a `question`, `blocker`, `decision` or
  `action_required`. Progress, chat, acknowledgements, assignments and other
  updates in such a thread stay readable in the thread and in Activity (as
  **Thread update**), but no badge, the Unread tab or **Mark all read** counts
  them. All of these share one definition (`ReadState.reason` in
  `src/server/read-state.ts`).
- **A channel or DM row** is bold with a dot when it has unread messages. A
  number appears only for its unread For you messages. The dot jumps to the
  newest unread message, the number to the newest unread For you message.
- **The project rail**, the project card in the single-sidebar layout and the
  **Dock** follow the same rule: the project's For you count as a number,
  otherwise a dot when an active, unmuted channel or a Human DM has unread
  messages. The browser tab title and the Dock's number add what waits in
  [Needs you](needs-you.md#the-view) to the For you total, an unread question
  that waits there counted once. A Human DM is counted once: its messages are
  For you.

The read state (`GET /api/ui/read-state` and the snapshot) carries `unread`
(per channel), `forYou` (unread For you per channel, only channels that have
some), `mentionCounts` (For you per project slug, the sum of its channels) and
`mutedChannelIds`. One walk over the unread rows computes both per-channel
counts and finds the newest unread For you messages (the first page of the
Unread tab); the snapshot lists the channels once. The server keeps the last
result, with every unread For you message in it, the read revision and the
newest message it saw: while the revision stays, the next read state walks
only the messages that arrived since and adds them in. Human's own read
changes (a receipt, "Mark unread", "Mark all read", a mute) move the kept
result along with the revision: the messages they read are taken out, those
they made unread again are added in, and the next For you messages come up,
with no walk. "Mark all read" writes its receipts in one statement and empties
For you of the channels it marked; "Mark unread" of more than 200 messages
deletes their receipts in one statement and leaves its channel for the next
read state to walk again, so neither reads a long backlog out one message at a
time. Any other change that moves the revision (an archive, a task
that settles or reopens, a moved message, a DM Human joined) and a
different set of channels walk again, each channel from its read floor: its
oldest message that is neither Human's own nor has Human's receipt, as the
last walk found it, since nothing older can count. Only a receipt that goes or
a message moved to another channel can bring such a message below a floor, so
either drops the floors ([migration 79](#migration-79)) and the next walk reads
every channel from its start. The kept result does not expire. Anything that
changes an existing message's unread or For you state without a new message
must move the read revision. Activity's every-entry page
in a project with a long history reads the latest 20,000 messages first, and
every channel only when they do not hold the page: the result is the same.

### When a window fetches the read state

- **Receipts.** The open channel or thread acknowledges the rows it shows: at
  once when it opens or after a quiet spell, then at most one receipt every 5
  seconds while new messages keep arriving (older rows it now shows, after a
  jump or from older history, go at once). Each receipt answers with the whole
  read state. Leaving the pane (another channel or thread, a search) sends what
  it showed and had not acknowledged yet at once; a reconnect drops it. Rows
  Human marked unread are left out until Human reads past them (see
  [Mark unread](#mark-unread)).
- **New messages.** A root message that lands in the open channel's live view
  is acknowledged by that receipt, and Human's own messages change no count:
  neither fetches the read state. Any other message does, paced to one fetch
  every 2 seconds. So does a message the pane was about to show when Human
  left it (another channel, a closed thread) before it showed.
- **For you** loads its page again only when the read state changed (a
  receipt, "Mark all read", a mute, an archive, a settled task), not for every
  new message: new entries arrive live through the `activity` event.
- **Other windows.** A `read-state` event for this window's own receipt waits
  for the receipt's answer, which carries that state, instead of fetching it
  a second time. It waits 3 seconds at most: a receipt that does not answer
  does not hold back what another window changed.
- **The snapshot** loads when the socket says `hello` (on connect and after
  each reconnect), once per load; without a `hello` within 5 seconds it loads
  anyway while the socket retries, and so do the open channel and thread.

## Mark unread

**Mark unread** in a message's toolbar makes that message and every later
message of the channel unread again (`POST /api/ui/unread` with `channelId`
and `fromSeq`, a top-level message). Thread replies keep their read state. The
answer carries the read state and where the "New messages" divider now starts
(`firstUnreadSeq`).

A mark holds until Human reads past it. As in Slack, that takes a deliberate
new read:

- **Opening the channel fresh.** Human comes back to the channel after it
  showed another channel, a search or a DM's Terminal tab. The channel then
  acknowledges what it shows, the messages marked unread included.
- **New activity.** A message posted after the mark shows in the channel,
  at the live end or once Human scrolls down to it. The channel then
  acknowledges what it shows, the messages marked unread included.

Until then, no receipt acknowledges a message marked unread, wherever it
shows again: after it scrolls off the page and back (a jump, older history,
back to live), after a reconnect, or as the root of a thread open beside the
channel. Leaving the channel does not read it either. A receipt in flight when
Human marks a message unread, the channel's or a thread's, lands first: the
mark waits for it, and the messages before the marked one that the channel
showed and had not acknowledged yet go first, so the divider starts at the
marked message. A mark the server refuses holds nothing.

The mark holds in every window, not only the one where Human made it: its
`read-state` event names the channel and `fromSeq`, and another window's
receipts, also one it still owed for those messages, leave them unread until
Human reads past the mark there.

"Posted after the mark" means newer than the newest message when the server
applied the mark (the answer's `readSeq`). A message that existed then stays
marked, also one Human reaches only later, such as with Jump to recent from an
older page.

## Mute

The ··· menu of a channel in the sidebar has **Mute channel** and **Unmute
channel**. A muted channel shows no bold and no dot, only its For you number
(a mention of Human, a question in a thread Human took part in). It also gives
no dot to the project rail or the Dock. Muting is Human's preference, stored in
the database (`channel_mutes`) and kept across restarts:
`POST /api/ui/channels/:id/mute` mutes, `DELETE` unmutes; both answer with the
read state and `muted`. A mute moves the read revision, so an older read state
cannot undo it, and a `channel-mute` event makes other windows fetch theirs.
Direct messages cannot be muted.

## Settled task threads

A task thread whose task ended (accepted, rejected or cancelled) and whose job,
if it has one, is done or cancelled is **settled**: its messages no longer
count as unread anywhere — not the channel's bold and dot, the jump, the "New
messages" divider, For you, the Unread tab, **Mark all read** or Activity's
read flags. Two kinds of message in it still count: one that mentions or
addresses Human, and an agent's `question`, `blocker`, `decision` or
`action_required` message. The task's own lifecycle events (its result,
review, rejection or cancellation) do not, unless they address Human: once the
task has ended they ask nothing more. A message without an event type never
counts there. The same predicate (`unread` in `src/server/read-state.ts`)
decides it everywhere, so Activity shows each settled entry as read unless it
still counts.

Settlement changes without a new message: when a task ends or is revised back
to work, when its job ends or reopens, or when a task joins or leaves a job.
Each moves the read revision in the same transaction, so an older read state
can never replace a newer one; `task` and `job` events make every window fetch
its counts again. The channel draws settled task roots muted
(`settledThreadIds` on the channel page, and `POST /api/ui/settled-threads`
with `rootIds` after a task or job event, for sibling tasks too); they stay
readable. "Mark unread" answers with the divider's new place
(`firstUnreadSeq`), which passes over a settled root.

Threads are one level deep: a reply posted with another reply's id as its
thread joins the root's thread, so it belongs to the task and settles with it.
Migration 70 moves the replies an older build nested under a reply to their
root the same way.

## Archived channels and other windows

An archived channel's messages count nowhere: no counts, no For you, no jump
target, no divider, and Activity lists its entries as read. Archiving and
unarchiving move the read revision and refresh every window's counts.

Each change Human makes to the read state (receipts, a read cursor, "Mark
unread", "Mark all read", a mute) is announced to every window as a
`read-state` event with its stamp, after commit; a window behind that stamp
fetches its read state, so the counts and the Dock agree across windows. The
Dock shows the latest window's report.

## Migration 59

Migration 59 (`meaningful_badges`) adds `channel_mutes`, rebuilds the unread
cover index with `event_type` (a reply now counts by its type) and indexes
each task's state and job (`idx_task_records_settled`), so the predicates read
no message body and no task snapshot. Triggers move the read revision on
mutes, archives and settlement. See [Storage](storage-and-backup.md#schema-migrations)
for its cost and how to go back.

## Migration 79

Migration 79 (`read_floors`, #538) adds `ui_read_revision.floor_revision` and
moves it, with the read revision, when a read receipt is deleted and when a
message moves to another channel, whoever moves it. The server keeps each
channel's read floor only while it stays. See [Storage](storage-and-backup.md#schema-migrations).

## Jump to the latest unread message

The badge beside a channel or direct conversation is a separate button. Click
it (or focus it and press Enter/Space) to open the **newest** unread message in
that conversation, or with a number the newest unread For you message. Replies
open their thread, including old threads and replies beyond the initial page.
The destination is briefly highlighted and receives keyboard focus. Clicking
the conversation name keeps normal navigation. A badge's accessible name starts
with its count ("2 for you in general: jump to the latest message for you",
"4 unread in build: jump to last unread message"), so the number can be named
by what is on screen.

The jump loads a bounded historical page ending at the destination; it does not
load the whole conversation. Use Jump to recent or Refresh thread to resume live
navigation. New messages cannot displace the destination while viewing history.
Repeat the badge action to reach remaining unread messages. If another window
already read them, the UI reports that none remain and refreshes the counts.

## Read state and compatibility

`GET /api/ui/channels/:id/last-unread` is Human-session protected and returns
`{ target: { channelId, threadId, seq } }`, or `{ target: null }`. It applies the
same visibility, author exclusion and individual receipt rules as the badge
count. It returns ordinary unread messages; with `forYou=1` only unread For you
messages. The lookup creates no read receipts.

Existing receipt semantics remain: only pages actually committed to the current
conversation/thread, and on screen, are acknowledged. A DM's messages behind its
Terminal tab stay mounted but are not read; showing Messages again reads them.
This is not Mark all read. Other pages,
unopened threads and later live arrivals remain unread. Loads are cancelled or
ignored after navigation, including a second badge action or a delayed page;
the receipts the left pane still owed for rows it showed are sent then.

A pending jump belongs to the navigation intent, not to one HTTP request.
Reconnect and automatic archive/task refreshes inherit its destination;
only the committed target page triggers focus and highlighting. A second jump,
explicit paging, return-to-live, or a selection change supersedes that intent.
This also cancels the initial `last-unread` lookup, before a destination has
been found. Delayed targets, empty results and errors from that lookup cannot
override a newer navigation action. Automatic refreshes do not cancel it.
The short-lived scroll anchor releases on mouse, touch or keyboard interaction
anywhere in the conversation pane, including its refresh button and composer.
Automatic updates to the same historical page retain the committed target
identity without restarting the highlight timer or stealing focus again.
Cancelling a pending thread jump also clears its owned load/return-to-live
state, including after a failed request. Cleanup cannot clear a newer jump,
send confirmation or explicit live-navigation action.

The jump itself needs no schema migration, agent restart, permission change or
monitor change. Deploy the UI and server endpoint together; a frontend asset
refresh alone cannot add the endpoint to an already-running server.

The split navigation/badge buttons retain the active page's accessibility marker
and work in both the project sidebar and the mobile DM list. The existing
"New messages" divider, message grouping, long-press toolbar, system rows and
archived-channel disclosure remain intact.
A jump also reveals Messages when a DM's Terminal tab was selected,
without discarding the composer's draft. That tab remains selectable afterwards.

Archived channels do not count. Their unread messages leave the per-channel
counts, the For you badge, the Unread tab and its "Mark all read", the jump
and the divider, as the sidebar already left them out of a project's
attention. Their history stays readable, Activity's every-entry view still
lists their For you messages (as read), and unarchiving a channel brings its
unread back. This keeps the counts' cost to
the channels in use: on one hive, finished task channels held two thirds of
every unread walk.

## Verification

Regression coverage includes ordinary roots, old-thread replies, sparse and
legacy receipts, self-message exclusion, visibility, read-only GETs, historical
pages, full live-arrival windows, repeated same-thread jumps, keyboard activation,
navigation races and empty/failed lookups. Follow-up regressions cover in-flight
jumps replaced by reconnect/archive refresh, a second jump, explicit cancellation,
and immediate return-to-live in both panes via mouse and keyboard. Delayed
destination lookups (success, empty and failure) are tested against explicit
live navigation and a subsequent badge click. Further coverage checks completed
anchors through automatic refresh and late reflow, paging during lookup, and
empty/failed replacement lookups after pending/failed target loads. Tests use
isolated fixtures, not real Human receipts. Mobile DM tests cover roots, replies
and system messages; tab-switch tests cover repeated root and reply jumps from a
DM's Terminal tab while preserving drafts. The kept read state is checked
against a walk from scratch, the channel counts and the Unread tab's pages
after every step of random sequences of messages, reads, "Mark unread", "Mark
all read", mutes, archives and settled tasks, and through sequences where
"Mark unread" walks its channel again past a lower row limit
(`src/server/read-state.test.ts`). "Mark all read" and "Mark unread" of a
2,000-message backlog are checked to read only a bounded number of rows out of
SQLite.
