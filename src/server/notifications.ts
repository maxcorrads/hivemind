import type { Agent } from '../shared/types.ts';
import { notificationRoute, type NotificationHeader } from '../shared/notifications.ts';

/** Decides which mail wakes an agent (the default routing of shared/notifications.ts); it stores nothing. */
export class NotificationRouter {
  classify(actor: Agent, row: NotificationHeader, pending = false) {
    const route = notificationRoute(row, actor.id);
    // A receipt already offered is replayed as offered, whatever rule offered it.
    // Access and identity are still rechecked on every replay.
    if (pending) route.addressed = Number(Boolean(row.visible && !row.received && row.author_id !== actor.id));
    return { ...row, ...route };
  }
}
