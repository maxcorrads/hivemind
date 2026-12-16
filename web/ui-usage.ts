import { useCallback, useEffect, useRef } from "react";
import type { Channel } from "../src/shared/types.ts";
import { UI_USAGE_MAX_BATCH_COUNT, type UiEvent, type UiUsageBatch, type UiUsagePolicy } from "../src/shared/ui-usage.ts";
import { humanSession } from "./human-session.ts";
import type { Sel } from "./selection.ts";

/**
 * The page's side of the local UI usage counter (docs/ui-usage.md). `trackUi` counts one named event in memory; the
 * counts go to this Mac's server together, a few seconds after the first one and when the page is hidden or left.
 * Nothing is sent until `startUiUsage` (web/main.tsx) and Human's setting is known (the snapshot), so a test that mounts
 * the app sends nothing. Nothing is counted while Human has the counter off. An event is its name only: no content, id
 * or text.
 */

/** How long counts wait in the page before they are sent together. */
export const UI_USAGE_FLUSH_MS = 10_000;

export type UiUsageSend = (batch: UiUsageBatch, options: { keepalive: boolean }) => Promise<void>;

const pending = new Map<UiEvent, number>();
/** Human's setting as this page last heard it; null until the first snapshot. */
let policy: UiUsagePolicy | null = null;
let send: UiUsageSend | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function cancel() {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

function schedule() {
  if (send && policy?.enabled && timer === null && pending.size > 0)
    timer = setTimeout(() => { timer = null; void flushUiUsage(); }, UI_USAGE_FLUSH_MS);
}

/** Counts one screen opened or one action taken. */
export function trackUi(event: UiEvent): void {
  if (policy && !policy.enabled) return;
  pending.set(event, Math.min((pending.get(event) ?? 0) + 1, UI_USAGE_MAX_BATCH_COUNT));
  schedule();
}

/**
 * Human's setting, from the snapshot or the `ui-usage` event (web/App.tsx). Off drops what waits and counts nothing
 * more. A new revision drops what waits too: it was counted under an older setting, perhaps while the counter was off
 * in another window and this one had not heard yet (the server would drop it anyway).
 */
export function setUiUsagePolicy(next: UiUsagePolicy): void {
  const changed = policy !== null && policy.revision !== next.revision;
  policy = next;
  if (!next.enabled || changed) {
    pending.clear();
    cancel();
  }
  schedule();
}

/**
 * Sends what waits now, with the revision it was counted under. A batch that fails is dropped: the counts are a
 * measure, never worth a retry loop.
 */
export async function flushUiUsage(keepalive = false): Promise<void> {
  cancel();
  if (!send || !policy?.enabled || pending.size === 0) return;
  const batch = { counts: Object.fromEntries(pending), revision: policy.revision };
  pending.clear();
  try {
    await send(batch, { keepalive });
  } catch { /* best effort */ }
}

async function postUsage(batch: UiUsageBatch, { keepalive }: { keepalive: boolean }): Promise<void> {
  const response = await humanSession.request("/api/ui/usage", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(batch), keepalive });
  await response.body?.cancel();
}

/**
 * Starts sending counts (web/main.tsx); the returned function stops it and forgets the setting, so a later start waits
 * for a snapshot again. `transport` is for tests.
 */
export function startUiUsage(transport: UiUsageSend = postUsage): () => void {
  send = transport;
  // A page being closed or put away sends at once: keepalive lets the request outlive it.
  const leave = () => void flushUiUsage(true);
  const hidden = () => { if (document.visibilityState === "hidden") leave(); };
  window.addEventListener("pagehide", leave);
  document.addEventListener("visibilitychange", hidden);
  schedule();
  return () => {
    window.removeEventListener("pagehide", leave);
    document.removeEventListener("visibilitychange", hidden);
    cancel();
    send = null;
    policy = null;
  };
}

/** For each method of `A` to count: the event one call counts, from its arguments; null counts nothing. */
export type CountedCalls<A> = {
  [K in keyof A]?: A[K] extends (...args: infer P) => unknown ? (...args: P) => UiEvent | null : never;
};

/**
 * Counts calls of `target`'s methods (web/api.ts): each listed method is replaced, in place, by one that counts its
 * event and then makes the call unchanged.
 */
export function countCalls<A extends object>(target: A, actions: CountedCalls<A>): A {
  const methods = target as Record<string, (...args: unknown[]) => unknown>;
  for (const [name, action] of Object.entries(actions) as Array<[string, (...args: unknown[]) => UiEvent | null]>) {
    const call = methods[name]!;
    methods[name] = (...args: unknown[]) => {
      const event = action(...args);
      if (event) trackUi(event);
      return call(...args);
    };
  }
  return target;
}

/** What the desk shows: the route, whether the search results cover it, and the open channel's type. */
export type RouteView = { sel: Sel; searching: boolean; channelType?: Channel["type"] };

function screenOf({ sel, channelType }: RouteView): UiEvent {
  switch (sel.kind) {
    case "inbox": return sel.box === "all" ? "screen.for-you.activity" : "screen.for-you.unread";
    case "tasks": return sel.project === null ? "screen.tasks.all" : "screen.tasks";
    case "needs-you": return "screen.needs-you";
    case "supervision": return "screen.supervision";
    case "home": return "screen.home";
    case "dms": return "screen.dms";
    case "channel": return channelType === "dm" ? "screen.dm" : "screen.channel";
  }
}

const place = ({ sel }: RouteView) => sel.kind === "channel" ? `channel:${sel.id}`
  : `${sel.kind}:${sel.project ?? ""}:${sel.kind === "inbox" ? sel.box ?? "unread" : ""}`;
const threadOf = (view: RouteView | null) => view?.sel.kind === "channel" ? view.sel.thread ?? null : null;

/**
 * The screens a route change opens: the new place (another channel, project, box or view), a thread opened in it, and
 * the search results when they appear. Closing a thread or the search, or the same route again, opens nothing.
 */
export function routeEvents(previous: RouteView | null, next: RouteView): UiEvent[] {
  const events: UiEvent[] = [];
  if (next.searching && !previous?.searching) events.push("screen.search");
  const moved = !previous || place(previous) !== place(next);
  if (moved) events.push(screenOf(next));
  const thread = threadOf(next);
  if (thread && (moved || thread !== threadOf(previous))) events.push("screen.thread");
  return events;
}

/**
 * Counts each route change of the app. `view` is null while the route is not what the desk shows: before the first
 * snapshot (which names the channel types), while a selection waits for its repair (a deleted channel, a project the
 * hash does not name) and while there is no project. The route repaired is counted once, as the screen it lands on.
 */
export function useRouteUsage(view: RouteView | null): void {
  const last = useRef<RouteView | null>(null);
  useEffect(() => {
    if (!view) return;
    for (const event of routeEvents(last.current, view)) trackUi(event);
    last.current = view;
  }, [view?.sel, view?.searching, view?.channelType]);
}

/** Counts a sheet or panel once each time it is shown (web/Modal.tsx and the panels that name their screen). */
export function useScreenUsage(screen: UiEvent | null): void {
  useEffect(() => { if (screen) trackUi(screen); }, [screen]);
}

/**
 * Counts a section of a sheet once per opening, the first time any element given the returned ref comes into view:
 * the agent panel's Lifecycle, the Accounts sheet's usage of whichever account shows some first. Refreshes, more rows
 * and scrolling back count nothing more. Without IntersectionObserver, being shown is coming into view.
 */
export function useSeenUsage(screen: UiEvent): (element: Element | null) => void {
  const seen = useRef(false);
  const observer = useRef<IntersectionObserver | null>(null);
  useEffect(() => () => { observer.current?.disconnect(); observer.current = null; }, []);
  return useCallback((element: Element | null) => {
    if (!element || seen.current) return;
    const count = () => {
      if (seen.current) return;
      seen.current = true;
      observer.current?.disconnect();
      observer.current = null;
      trackUi(screen);
    };
    if (typeof IntersectionObserver === "undefined") { count(); return; }
    observer.current ??= new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) count(); });
    observer.current.observe(element);
  }, [screen]);
}
