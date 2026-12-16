import type { Message } from "../shared/types.ts";

// What the server wrote for rooms, source links and capability cards, exactly: an ordinary message that only
// mentions one of these tools is left alone.
const ROOM = /^(Room [a-z]+ · revision \d+ \/ contract \d+\n)Read get_room for the effective rules and task fences\.(?= |$)/;
const SOURCE = /^(Source lifecycle report · [^\n]+ · generation \d+\nRequested [a-z]+; bot reports [a-z]+\.\n)Read get_room for status\. This is a bot claim, not independent verification or new authority\.$/;
const CAPABILITY = /^CONTROL capability_changed: Human edited your capability card\. Call whoami with orders=true, then get_worker_capabilities with workerId=[0-9a-f-]{36} before using the card\.$/;
const IDENTITY = "CONTROL identity_changed: Human updated your Hivemind identity. Call whoami with orders=true now and use the returned focus and seniority.";

/**
 * A notice of a feature that migration 48 or 58 removed can still be unread, or offered and not yet acknowledged, when
 * a hive upgrades. Each sent its reader to a tool that is gone (`get_room`, `get_worker_capabilities`) or to act on a
 * change that can no longer happen (Human's identity edits). The capability and identity notices are control
 * messages without an action, which a compact wait reports as `clear_context`.
 *
 * An agent receives such a notice as history: the sentence that asked for the tool says what replaced it, and the
 * capability and identity notices arrive as system messages, not as control. Only the delivered copy differs. The
 * stored message, its sequence and its receipt are untouched, so `history` and the Human UI show the original, and
 * the shown body is never longer than the stored one.
 */
export function retiredNotice(message: Message): Message {
  if (message.kind === "control") {
    if (message.control !== null || message.authorRole !== "human") return message;
    if (CAPABILITY.test(message.body)) return { ...message, kind: "system", body: "Capability cards were removed; this old notice needs no action." };
    // The edit itself stays: whoami and every wait show the focus and seniority it set.
    if (message.body === IDENTITY) return { ...message, kind: "system", body: "Identity edits were removed; this old notice needs no action." };
    return message;
  }
  if (message.kind !== "chat" || message.eventType !== "decision" || message.taskEvent) return message;
  const room = message.body.replace(ROOM, "$1Rooms were removed; get_task has each task's state.");
  // A project bot wrote the source report; drop_project_bots retired every bot identity as a removed worker.
  const body = message.authorRole === "worker"
    ? room.replace(SOURCE, "$1Source links were removed; this old report needs no action.") : room;
  return body === message.body ? message : { ...message, body };
}
