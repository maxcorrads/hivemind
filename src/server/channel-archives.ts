import { randomUUID } from 'node:crypto';
import type { ChannelArchiveDeps } from './services/ports.ts';
import { HiveError, type Agent, type Channel } from '../shared/types.ts';
import type { TaskSnapshot } from '../shared/tasks.ts';

/**
 * The archive state of public and private channels (`channel_archives`) and the Human's auto-archive policy for
 * task channels. An archived channel leaves the sidebar and takes no new work; it and its history stay readable.
 */
export class ChannelArchiveStore {
  constructor(private readonly deps: ChannelArchiveDeps) {}
  private get db() { return this.deps.storage.db; }
  /** Sidebar projection only: retain channels and their history in every other view. */
  archivedChannelIds(visibleChannels: readonly Channel[]): string[] {
    const visible = new Set(visibleChannels.map(channel => channel.id));
    return this.db.prepare('SELECT channel_id FROM channel_archives ORDER BY channel_id')
      .all().map(row => String(row.channel_id)).filter(id => visible.has(id));
  }
  archived(channelId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM channel_archives WHERE channel_id=?').get(channelId));
  }
  /** Carries the archive state so clients update navigation without refetching the snapshot. */
  private changed(channelId: string) {
    this.deps.bus.emit('channel-archive', { channelId, archived: this.archived(channelId) });
  }
  /**
   * The Human's one-click archive closes everything in the channel: its open tasks are cancelled and it takes no
   * new work. Unarchive opens it again; cancelled tasks stay cancelled.
   */
  setArchived(actor: Agent, channel: string, archived: boolean): { archived: boolean } {
    if (actor.role !== 'human') throw new HiveError(403, 'Only Human archives channels');
    const ch = this.deps.channels.getChannel(channel, actor.projectId);
    if (!this.deps.channels.canSeeChannel(actor, ch)) throw new HiveError(403, 'Cannot access this channel');
    if (!['private', 'public'].includes(ch.type)) throw new HiveError(400, 'Only public and private channels can be archived');
    this.deps.storage.transaction(() => {
      if (this.archived(ch.id) === archived) return;
      if (!archived) { this.db.prepare('DELETE FROM channel_archives WHERE channel_id=?').run(ch.id); return; }
      this.db.prepare('INSERT INTO channel_archives(channel_id,archived_at) VALUES(?,?)').run(ch.id, Date.now());
      for (const task of this.unfinished(ch.id)) this.deps.tasks.control(actor, task.id, { requestId: randomUUID(),
        expectedRevision: task.revision, action: { type: 'cancel', reason: 'Channel archived by Human' } });
    });
    this.changed(ch.id);
    return { archived: this.archived(ch.id) };
  }
  /** Human setting: close a task-bound worker's channel once none of its tasks is left open. */
  autoArchiveTaskChannels(): boolean {
    return Boolean(this.db.prepare('SELECT auto_archive_task_channels AS enabled FROM archive_policy WHERE id=1').get()?.enabled);
  }
  setAutoArchiveTaskChannels(actor: Agent, enabled: boolean): void {
    if (actor.role !== 'human') throw new HiveError(403, 'Only Human changes the archive policy');
    this.db.prepare(`INSERT INTO archive_policy(id,auto_archive_task_channels) VALUES(1,?)
      ON CONFLICT(id) DO UPDATE SET auto_archive_task_channels=excluded.auto_archive_task_channels`).run(enabled ? 1 : 0);
  }
  /**
   * Auto-archive, inside the caller's transaction: only under the Human policy and only when every
   * task in the channel is finished, so nothing is cancelled. Clients hear of it after commit.
   */
  archiveFinishedChannel(channelId: string): boolean {
    if (!this.autoArchiveTaskChannels() || this.archived(channelId) || this.unfinished(channelId).length) return false;
    const ch = this.deps.channels.getChannel(channelId);
    if (!['private', 'public'].includes(ch.type)) return false;
    this.db.prepare('INSERT INTO channel_archives(channel_id,archived_at) VALUES(?,?)').run(ch.id, Date.now());
    this.deps.storage.afterCommit(() => this.changed(ch.id));
    return true;
  }
  private unfinished(channel: string): TaskSnapshot[] {
    return this.db.prepare(`SELECT snapshot FROM task_records WHERE channel_id=?
      AND json_extract(snapshot,'$.state') NOT IN ('accepted_complete','rejected','cancelled')`).all(channel).map(r => JSON.parse(String(r.snapshot)));
  }
}
