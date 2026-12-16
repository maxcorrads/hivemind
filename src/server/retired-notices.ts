import type { Message } from "../shared/types.ts";

// What the server wrote for rooms, source links and capability cards, exactly: an ordinary message that only
// mentions one of these tools is left alone.
const ROOM = /^(Room [a-z]+ · revision \d+ \/ contract \d+\n)Read get_room for the effective rules and task fences\.(?= |$)/;
const SOURCE = /^(Source lifecycle report · [^\n]+ · generation \d+\nRequested [a-z]+; bot reports [a-z]+\.\n)Read get_room for status\. This is a bot claim, not independent verification or new authority\.$/;
const CAPABILITY = /^CONTROL capability_changed: Human edited your capability card\. Call whoami with orders=true, then get_worker_capabilities with workerId=[0-9a-f-]{36} before using the card\.$/;
/** Task actions removed in #474 whose event asked a participant to act: the worker's reject is still a finished task. */
const RETIRED_TASK_ACTIONS = new Set(["pause", "resume", "hard_stop_requested", "hard_stopped"]);
/** Shorter than the line each of those events had under its header. */
const TASK_PAUSE_REMOVED = "Task pause was removed; get_task has the task's state.";

/**
 * A notice of a feature that migration 48 removed can still be unread, or offered and not yet acknowledged, when a
 * hive upgrades. Each sent its reader to a tool that is gone (`get_room`, `get_worker_capabilities`), and the
 * capability notice is a control message without an action, which a compact wait reports as `clear_context`.
 *
 * An agent receives such a notice as history: the sentence that asked for the tool says what replaced it, and the
 * capability notice arrives as a system message, not as control. Only the delivered copy differs. The stored
 * message, its sequence and its receipt are untouched, so `history` and the Human UI show the original, and the
 * shown body is never longer than the stored one.
 *
 * Task pause, resume and the hard stop that followed a hard pause were removed in #474, and migration 58 settled each
 * paused task without an event. A pause event still unread would have its worker stop until a resume that no longer
 * exists, and a resume event would send it back to work the migration may have cancelled. Such an event arrives as its
 * header line and the note below, without its task event, which a compact wait would show in place of the body.
 */
export function retiredNotice(message: Message): Message {
  if (message.taskEvent && RETIRED_TASK_ACTIONS.has(message.taskEvent.action.type)) {
    const { taskEvent: _retired, ...rest } = message;
    return { ...rest, body: `${message.body.split("\n", 1)[0]!}\n${TASK_PAUSE_REMOVED}` };
  }
  if (message.kind === "control") {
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
