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
    // A count that cannot be read is left out of the header.
    api.channelTasks(id, controller.signal).then(value => setTasks({ channelId: id, value })).catch(() => undefined);
    return () => controller.abort();
  }, [id, taskTick]);

  return { tasks: tasks && tasks.channelId === id ? tasks.value : null };
}
