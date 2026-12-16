import { useCallback } from "react";
import type { Message } from "../src/shared/types.ts";
import { Msg } from "./Msg.tsx";

/**
 * Binds stream-wide handlers to one message. The handlers must be stable (one per
 * stream, taking the message), so memo(Msg) skips every row whose message did not
 * change when the stream re-renders. `grouped`, `threadOpen`, `taskRoute`, `settled` and `actions` are primitives.
 */
export function MessageRow({ m, replies, grouped, threadOpen, taskRoute, settled, onThread, actions, onMarkUnread }: {
  m: Message;
  replies: number;
  grouped?: boolean;
  threadOpen?: boolean;
  taskRoute?: string;
  settled?: boolean;
  onThread?: (m: Message, anchor: HTMLElement) => void;
  actions?: boolean;
  onMarkUnread?: (m: Message) => void;
}) {
  const thread = useCallback((anchor: HTMLElement) => onThread?.(m, anchor), [m, onThread]);
  return <Msg m={m} replies={replies} grouped={grouped} threadOpen={threadOpen} taskRoute={taskRoute} settled={settled}
    onThread={onThread && thread} actions={actions} onMarkUnread={onMarkUnread} />;
}
