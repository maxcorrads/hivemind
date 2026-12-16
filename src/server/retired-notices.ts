import type { Message } from "../shared/types.ts";

// What the server wrote for rooms, source links and capability cards, exactly: an ordinary message that only
// mentions one of these tools is left alone.
const ROOM = /^(Room [a-z]+ · revision \d+ \/ contract \d+\n)Read get_room for the effective rules and task fences\.(?= |$)/;
const SOURCE = /^(Source lifecycle report · [^\n]+ · generation \d+\nRequested [a-z]+; bot reports [a-z]+\.\n)Read get_room for status\. This is a bot claim, not independent verification or new authority\.$/;
const CAPABILITY = /^CONTROL capability_changed: Human edited your capability card\. Call whoami with orders=true, then get_worker_capabilities with workerId=[0-9a-f-]{36} before using the card\.$/;
// Shorter than every order clearContext wrote, so the shown body stays within the stored one.
const CLEAR_CONTEXT = "Clear-context orders were removed; this old order needs no action.";

/**
 * A notice of a feature that migration 48 removed can still be unread, or offered and not yet acknowledged, when a
 * hive upgrades. Each sent its reader to a tool that is gone (`get_room`, `get_worker_capabilities`). So can an order
 * of the removed `clear_context` tool (#473): a control message whose stored action is `clear_context`, which told a
 * worker to discard its task memory.
 *
 * An agent receives such a notice as history: the sentence that asked for the tool says what replaced it, and the
 * capability notice and the clear-context order arrive as system messages that need no action, not as control. Only
 * the delivered copy differs. The stored message, its sequence and its receipt are untouched, so `history` and the
 * Human UI show the original, and the shown body is never longer than the stored one.
 */
export function retiredNotice(message: Message): Message {
  if (message.kind === "control") {
    if (message.control === "clear_context") return { ...message, kind: "system", control: null, body: CLEAR_CONTEXT };
    return message.control === null && message.authorRole === "human" && CAPABILITY.test(message.body)
      ? { ...message, kind: "system", body: "Capability cards were removed; this old notice needs no action." } : message;
  }
  if (message.kind !== "chat" || message.eventType !== "decision" || message.taskEvent) return message;
  const room = message.body.replace(ROOM, "$1Rooms were removed; get_task has each task's state.");
  // A project bot wrote the source report; drop_project_bots retired every bot identity as a removed worker.
  const body = message.authorRole === "worker"
    ? room.replace(SOURCE, "$1Source links were removed; this old report needs no action.") : room;
  return body === message.body ? message : { ...message, body };
}
