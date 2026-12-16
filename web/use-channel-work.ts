import { useEffect, useState } from 'react';
import type { ChannelTaskPage } from '../src/shared/tasks.ts';
import type { Channel } from '../src/shared/types.ts';
import { api } from './api.ts';

type Keyed<T> = { channelId: string; value: T };

/** The channel's tasks, for a DM header's open-task count. They reload on `taskTick` (task and archive events of this channel). */
export function useChannelWork(channel: Channel | undefined, taskTick: number) {
  const [tasks, setTasks] = useState<Keyed<ChannelTaskPage> | null>(null);
  const id = channel?.id;

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    // A count that cannot be read is left out of the header, also when an earlier one could: it may be stale now.
    // An aborted request (another channel, a newer tick) changes nothing.
    api.channelTasks(id, controller.signal).then(value => setTasks({ channelId: id, value })).catch(() => {
      if (!controller.signal.aborted) setTasks(current => current?.channelId === id ? null : current);
    });
    return () => controller.abort();
  }, [id, taskTick]);

  return { tasks: tasks && tasks.channelId === id ? tasks.value : null };
}
