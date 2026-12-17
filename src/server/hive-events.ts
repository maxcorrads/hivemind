import type { JobView } from '../shared/jobs.ts';
import { EventEmitter } from "node:events";
import type { Agent, Channel, InboxStatus, Message, QueueEstimate } from "../shared/types.ts";
import type { AgentWork, TaskSnapshot } from "../shared/tasks.ts";
import type { ActivityItem, ReadStateEvent } from "../shared/read-state.ts";
import type { LaunchRequestView } from "./launcher-queue.ts";
import type { NeedsYouSummary } from "../shared/needs-you.ts";
import type { UiUsagePolicy } from "../shared/ui-usage.ts";
import { runEffect, type Storage } from "./storage.ts";

/**
 * Every event published on `Hive.bus`, keyed by name, with its payload type.
 * Most are forwarded verbatim to the web UI's realtime stream by serve.ts;
 * `launcher-queue` is server-internal. HiveBus defers every emit made
 * inside a transaction until the outermost commit (see storage.ts), so
 * subscribers may read the database immediately and never see rolled-back state.
 */
export type HiveEvents = {
  /** A message (chat, system, control or structured task event) was committed. */
  message: Message;
  /** A committed message is in the Human's For you feed (the running server publishes it right after its `message`). */
  activity: ActivityItem;
  /** An agent joined or changed presence: the current Agent row. */
  agent: Agent;
  /** A channel was created or its membership/metadata changed (including task-driven changes). */
  channel: Channel;
  /** A reaction was toggled: the message's seq and its Human-decorated view. */
  reaction: { seq: number; message: Message };
  /** Human answered a question set: the seq of the message that asked and its Human view, now with the answer. */
  question: { seq: number; message: Message };
  /** A brain/worker inbox estimate changed after new mail or an acknowledgement. */
  queued: { agentId: string; n: number; inbox: InboxStatus & { queued: QueueEstimate } };
  /** A project was deleted (`deleted`: slug) or an agent was removed from the hive (`removed`: name). */
  project: { deleted: string } | { removed: string };
  /** A task was assigned, changed state, or recorded a delivery receipt: its Human view. */
  task: TaskSnapshot;
  job: JobView;
  "agent-work": { agentWork: Record<string, AgentWork> };
  /** A channel was archived or unarchived: `archived` is its state after the change (sidebar projection). */
  "channel-archive": { channelId: string; archived: boolean };
  /** Human's read state changed (receipts, a cursor, Mark all read, a mute): clients behind this stamp fetch theirs. */
  "read-state": ReadStateEvent;
  /** Human muted or unmuted a channel: `muted` is its state after the change; clients fetch the read state again. */
  "channel-mute": { channelId: string; muted: boolean };
  /** A project's worker templates were created, edited or deleted; clients refetch them. */
  "worker-templates": { projectId: string };
  /** The account catalog (order, paths, policy) changed; clients refetch it. */
  accounts: Record<string, never>;
  "launch-requests": { request: LaunchRequestView };
  /** What Needs you lists changed (docs/needs-you.md): its new count and revision; clients refetch the view. */
  "needs-you": NeedsYouSummary;
  /** Human turned the local UI usage counter on or off (docs/ui-usage.md): every window follows the new setting. */
  "ui-usage": UiUsagePolicy;
  "launcher-queue": void;
};

type EventMap = { [event: string]: unknown };
export type EventListener<P> = (payload: P) => void;
type EventArgs<P> = [P] extends [void] ? [] : [payload: P];

/** A type-checked facade over node:events: event names and payloads come from `Events`. */
export class TypedEmitter<Events extends EventMap> {
  readonly #emitter = new EventEmitter();

  constructor(maxListeners?: number) {
    if (maxListeners !== undefined) this.#emitter.setMaxListeners(maxListeners);
  }

  on<K extends keyof Events & string>(event: K, listener: EventListener<Events[K]>): this {
    this.#emitter.on(event, listener);
    return this;
  }

  once<K extends keyof Events & string>(event: K, listener: EventListener<Events[K]>): this {
    this.#emitter.once(event, listener);
    return this;
  }

  off<K extends keyof Events & string>(event: K, listener: EventListener<Events[K]>): this {
    this.#emitter.off(event, listener);
    return this;
  }

  emit<K extends keyof Events & string>(event: K, ...args: EventArgs<Events[K]>): boolean {
    return this.#emitter.emit(event, ...args);
  }

  /** A snapshot of the listeners (once-wrappers included) in registration order. */
  listeners<K extends keyof Events & string>(event: K): Array<EventListener<Events[K]>> {
    return this.#emitter.rawListeners(event) as Array<EventListener<Events[K]>>;
  }

  listenerCount(event: keyof Events & string): number {
    return this.#emitter.listenerCount(event);
  }

  /** Total listeners across every event; used to detect subscribers that outlive their owner. */
  totalListenerCount(): number {
    return this.#emitter.eventNames().reduce((sum, event) => sum + this.#emitter.listenerCount(event), 0);
  }

  removeAllListeners(event?: keyof Events & string): this {
    this.#emitter.removeAllListeners(event);
    return this;
  }

  getMaxListeners(): number {
    return this.#emitter.getMaxListeners();
  }
}

/**
 * Per-event listener budget for `Hive.bus`. Production peaks at one per event (the
 * running server's web socket fan-out); the rest is headroom for tests that
 * observe events. Node warns (MaxListenersExceededWarning) past this, which is how
 * a subscriber that is never removed on stop/reconnect shows up.
 */
export const HIVE_BUS_MAX_LISTENERS = 10;

export class HiveBus extends TypedEmitter<HiveEvents> {
  #storage: Storage | undefined;
  #published = 0;
  constructor() { super(HIVE_BUS_MAX_LISTENERS); }

  /**
   * How many events the bus has delivered so far (a deferred one when its commit delivers it, a dropped one never). A
   * caller that publishes tells from it whether its listeners published anything else meanwhile: then they changed
   * something, which may be what the caller reads next (AgentActivityService.sweep).
   */
  get published(): number {
    return this.#published;
  }

  /**
   * Routes every emit through `storage.afterCommit`: inside a transaction the event
   * waits for the outermost commit (and is dropped on rollback); outside one it is
   * delivered synchronously as before. Hive binds its own storage at construction.
   */
  bindStorage(storage: Storage): void {
    this.#storage = storage;
  }

  /**
   * Listeners are infallible: the change they observe is already committed, so a
   * throwing listener is logged and every later listener still runs; the failure
   * never reaches the code (often a request handler) that published the event.
   */
  override emit<K extends keyof HiveEvents & string>(event: K, ...args: EventArgs<HiveEvents[K]>): boolean {
    const deliver = () => {
      this.#published++;
      for (const listener of this.listeners(event)) {
        runEffect(() => (listener as (...payload: unknown[]) => void)(...args), `${event} listener`);
      }
    };
    const storage = this.#storage;
    if (!storage?.active) {
      const listened = this.listenerCount(event) > 0;
      deliver();
      return listened;
    }
    storage.afterCommit(deliver);
    return this.listenerCount(event) > 0;
  }
}
