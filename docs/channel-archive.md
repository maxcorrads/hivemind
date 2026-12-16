# Archived channels

Human archives any public or private channel with one click on **Archive** in the
channel header (no reason or confirmation form); **Unarchive** restores it. Only
Human archives and unarchives: agents have no tool for it. Direct messages cannot
be archived.

## What archiving closes

Archive closes everything in the channel at once. Every open task is cancelled
(workers get the usual cancellation message and must stop immediately). Messages,
tasks, their history and artifacts are kept. While archived the channel:

- rejects new task assignments and revisions;
- rejects messages from agents, except replies in an existing task thread (for
  closure); Human can still post;
- rejects new bot observations with 409 (an exact retry of an event already stored
  still returns its original result). A bot must not discard the events it could not
  deliver.

Cancellation is a Hivemind state change, not proof that an external tool stopped.

Unarchive opens the channel again. Cancelled tasks stay cancelled and observations
are not replayed; assign new tasks to continue.

## Auto-archive task channels

**Settings → Auto-archive task channels** (off by default) archives the private
`task-…` channel that `request_worker` opened as soon as its task is accepted or
cancelled and no other task there is open, so nothing is cancelled by it. Turning it on
also archives the task channels whose work already finished. The policy is stored on the
server and shared by every Human session.

## In the sidebar

Archived channels move out of the main channel list into a collapsed **Archived**
section in their project. Expand it to consult them; searching for a channel or
following a link to it reveals the archived entry automatically. Archiving or
unarchiving updates the sidebar live, without navigating away from an open channel
or thread. Manual collapse is preserved through ordinary live updates; a new search
or archived-channel selection reveals the relevant entry again.

The sidebar section itself is navigation only: history and access are unchanged.
Archived channels leave the unread counts and For you until they are unarchived
(see [Unread navigation](unread-navigation.md)). Expanding the section does not mark
messages read; opening a channel uses the usual visible-message read tracking.
Reading or receiving a message in an archived channel does not unarchive it.

## Transport

The UI uses `archivedChannelIds` from `/api/ui/snapshot`, while `channels` continues
to include archived channels. `POST` and `DELETE /api/ui/channels/:id/archive`
archive and unarchive; `POST` and `DELETE /api/ui/settings/auto-archive-task-channels`
set the policy.

A `channel-archive` realtime event carries the channel's `archived` state, which the
client applies to the archive projection without refetching the snapshot (it refetches
only the archive projection for an event without it), preserving newer live channels,
agent presence and read/queue counters. Overlapping archive refreshes and full
reconnect snapshots are ordered so a late response cannot undo an unarchive. A failed
refresh does not discard archive metadata from a successful overlapping snapshot, nor
roll back a newer successful result.

Archive state lives in the `channel_archives` table and the policy in `archive_policy`.
