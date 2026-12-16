import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { createRequestGate } from "../src/shared/read-client.ts";
import type { ActivityItem, ActivityPage } from "../src/shared/read-state.ts";
import type { Message, Project } from "../src/shared/types.ts";
import { boundActivity, filterReasons, markedByMarkAllRead, mergeActivity, receiveActivity, updateActivity,
  type ActivityFilter, type ActivityView } from "./activity.ts";
import { api } from "./api.ts";
import type { InboxBox, Sel } from "./selection.ts";
import type { HiveSnapshot } from "./use-hive-snapshot.ts";

/** A loaded For you view; `keep` is how many entries it holds at most (see `boundActivity`). */
type LoadedPage = ActivityPage & ActivityView & { key: string; keep: number };

/** The legacy browser-only "All" log (before the server-backed Activity feed). */
const LEGACY_MAIL_LOG_KEY = "hivemind-for-you-log";
/** The most entries the server returns in one Activity page. */
const ACTIVITY_PAGE_MAX = 200;
/** The entries one Activity page holds when no limit is asked (the server's default). */
const ACTIVITY_PAGE = 30;

/**
 * `page` bounded to what it keeps (`boundActivity`). While a Load older is on its way (`paging`), only past that plus
 * the most one page adds: what goes beyond is out of the list the page lands in anyway, so it leaves no gap.
 */
function bound(page: LoadedPage, paging: boolean): LoadedPage {
  return paging ? { ...boundActivity({ ...page, keep: page.keep + ACTIVITY_PAGE_MAX }), keep: page.keep } : boundActivity(page);
}

/**
 * Activity from its newest entry down to `through` (the oldest entry loaded), in pages of at most ACTIVITY_PAGE_MAX:
 * the read state of every loaded entry again, not only of the newest page's.
 */
async function activityThrough(view: ActivityView, through: number, loaded: number, signal: AbortSignal) {
  const pages: ActivityPage[] = [];
  const limit = Math.min(ACTIVITY_PAGE_MAX, Math.max(ACTIVITY_PAGE, loaded));
  for (let beforeSeq: number | undefined; ;) {
    const page = await api.activity({ ...view, beforeSeq, limit }, signal);
    pages.push(page);
    const last = page.items.at(-1)?.message.seq;
    if (!page.hasMore || last === undefined || last <= through) return pages;
    beforeSeq = last;
  }
}

/**
 * The For you page of the selected project, from the server: Unread (the same rows
 * the sidebar badge counts) or Activity (every entry with its read state), filtered
 * by type, paged by the Human and appended in realtime.
 */
export function useInbox({ sel, selRef, projects, hive, setErr }: {
  sel: Sel;
  selRef: MutableRefObject<Sel>;
  projects: Project[];
  hive: Pick<HiveSnapshot, "readFence" | "readRefresh" | "acceptRead" | "readTick" | "reconnectTick"> & Partial<Pick<HiveSnapshot, "snap">>;
  setErr: (error: string) => void;
}) {
  const { readFence, readRefresh, acceptRead, readTick, reconnectTick } = hive;
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [inboxPage, setInboxPage] = useState<LoadedPage | null>(null);
  const [inboxBusy, setInboxBusy] = useState(false);
  /** View key whose first page failed to load, so the view can say so instead of "loading" forever. */
  const [inboxFailed, setInboxFailed] = useState<string | null>(null);
  const inboxLoad = useRef(createRequestGate());
  /** Load older's own requests: a read-state refresh of the loaded pages and Load older do not cancel each other. */
  const olderLoad = useRef(createRequestGate());
  const [olderBusy, setOlderBusy] = useState(false);
  const pageRef = useRef(inboxPage);
  pageRef.current = inboxPage;
  const reconnected = useRef(reconnectTick);
  /**
   * The `activity` entries received while the view's page loads: one newer than the page is not in it, and before the
   * first page there is no list to take it in. Null while nothing loads.
   */
  const arrived = useRef<ActivityItem[] | null>(null);
  /**
   * The `question` and `reaction` updates received while a page loads, by message id, one journal per request: the
   * page may have been read before them, and they change no read revision that would load it again.
   */
  const journals = useRef(new Set<Map<string, Message>>());
  const journal = () => { const updates = new Map<string, Message>(); journals.current.add(updates); return updates; };
  /** `items` with the updates `updates` journaled replayed over them. */
  const replay = (items: ActivityItem[], updates: Map<string, Message>) =>
    [...updates.values()].reduce((list, message) => updateActivity(list, message), items);
  /**
   * Whether a page's read flags are this window's read state. A page older than the newest message still is: what came
   * after it comes as `activity` events (`arrived`). Rejecting it left For you loading for good when a message landed
   * during its first request, and while agents post steadily nearly every page is older than the newest message.
   */
  const readCurrent = (page: ActivityPage, ticket: number) => readFence.current.matches({ ...page, readSeq: Infinity }, ticket);
  /**
   * The Load older on its way. Until it lands, live entries push out only what its page could not reach any more (past
   * `keep` plus a whole page), so it lands without a gap; then the list is bounded again (`bound`).
   */
  const loadingOlder = useRef<object | null>(null);
  const inboxBox: InboxBox = sel.kind === "inbox" && sel.box === "all" ? "all" : "unread";
  const project = sel.kind === "inbox" && projects.some((p) => p.slug === sel.project) ? sel.project : null;
  const view: ActivityView | null = project ? { project, unreadOnly: inboxBox === "unread", reasons: filterReasons(filter) } : null;
  const key = view ? JSON.stringify([view.project, view.unreadOnly, filter]) : null;
  const viewRef = useRef(view);
  viewRef.current = view;
  const inboxItems = inboxPage && inboxPage.key === key ? inboxPage.items : [];

  useEffect(() => { try { localStorage.removeItem(LEGACY_MAIL_LOG_KEY); } catch { /* storage unavailable */ } }, []);

  useEffect(() => {
    const load = inboxLoad.current.begin();
    arrived.current = null;
    const stopOlder = () => { olderLoad.current.cancel(); loadingOlder.current = null; setOlderBusy(false); };
    if (!view || !key) { stopOlder(); setInboxPage(null); setInboxBusy(false); return; }
    // Unread reloads on every read change, so it always lists what the badge counts.
    // Activity reloads every page already loaded, down to its oldest entry, and takes what the server says of them now:
    // a read change (a receipt, an answer, Mark all read in another window) may touch an older page too, and one that
    // classifies entries again (Human joining a DM between agents) adds, removes or retypes entries anywhere in them.
    const fresh = reconnected.current !== reconnectTick;
    reconnected.current = reconnectTick;
    const merge = !view.unreadOnly && !fresh && pageRef.current?.key === key;
    const ticket = readFence.current.ticket();
    const received: ActivityItem[] = arrived.current = [];
    // A page loaded anew replaces the list a Load older would go on from; a refresh of the loaded pages does not.
    if (!merge) { stopOlder(); setInboxBusy(true); setInboxFailed(null); }
    let updates: Map<string, Message> | null = null;
    const timer = window.setTimeout(() => {
      updates = journal();
      const journaled = updates;
      const loaded = merge ? pageRef.current?.items ?? [] : [];
      const through = loaded.at(-1)?.message.seq;
      (through === undefined ? api.activity(view, load.signal).then((page) => [page])
        : activityThrough(view, through, loaded.length, load.signal)).then((pages) => {
        const page = pages[0]!;
        if (!load.valid() || !pages.every((each) => readCurrent(each, ticket))) return;
        const items = pages.flatMap((each) => each.items);
        // What the server committed after reading the page came live meanwhile (a loaded list already took it in).
        const late = received.filter((item) => item.message.seq > page.readSeq);
        const paging = Boolean(loadingOlder.current);
        setInboxPage((previous) => {
          // The reload is the server's word on every entry it reached: of the loaded list only what came live after it
          // stays. Entries it no longer lists leave, ones new past the oldest loaded entry come in up to what the view
          // keeps, and Load older shows when the server has more. Updates journaled meanwhile are replayed over it.
          if (merge && previous?.key === key) {
            const live = previous.items.filter((item) => item.message.seq > page.readSeq);
            return bound({ ...previous, ...page, items: replay(mergeActivity(live, items), journaled), hasMore: pages.at(-1)!.hasMore }, paging);
          }
          const loaded: LoadedPage = { ...page, ...view, key, keep: Math.max(ACTIVITY_PAGE, page.items.length) };
          return boundActivity({ ...loaded, items: replay(late.reduce((list, item) => receiveActivity(list, loaded, item), loaded.items), journaled) });
        });
      }).catch((error) => {
        if (!load.valid() || error?.name === "AbortError") return;
        if (!merge) setInboxFailed(key);
        setErr(String(error));
      }).finally(() => {
        journals.current.delete(journaled);
        if (arrived.current === received) arrived.current = null;
        if (load.valid()) setInboxBusy(false);
      });
    }, 16);
    return () => {
      window.clearTimeout(timer);
      if (updates) journals.current.delete(updates);
      inboxLoad.current.cancel();
    };
  }, [key, readTick, reconnectTick]);
  useEffect(() => () => olderLoad.current.cancel(), []);

  /** A realtime For you entry (the server's `activity` event). */
  const receive = useCallback((item: ActivityItem) => {
    const buffer = arrived.current, shown = viewRef.current;
    // Only what the view shows waits for its page, and no more of it than a page keeps.
    if (buffer && shown && receiveActivity([], shown, item).length && buffer.push(item) > ACTIVITY_PAGE_MAX) buffer.shift();
    const paging = Boolean(loadingOlder.current);
    setInboxPage((previous) => {
      // The server publishes an entry once, when its message is committed: a page read after that (`readSeq`) already
      // says whether it is listed and read. A late event must not list again what a receipt took out of Unread.
      if (!previous || item.message.seq <= previous.readSeq) return previous;
      const items = receiveActivity(previous.items, previous, item);
      return items === previous.items ? previous : bound({ ...previous, items }, paging);
    });
  }, []);

  /** A message again in a fresher state (the server's `question` and `reaction` events), in the pages already loaded. */
  const update = useCallback((message: Message) => {
    for (const updates of journals.current) updates.set(message.id, message);
    setInboxPage((previous) => {
      if (!previous) return previous;
      const items = updateActivity(previous.items, message);
      return items === previous.items ? previous : { ...previous, items };
    });
  }, []);

  /** Marks the loaded entries `read` picks as read: Unread drops them, Activity flags them. */
  const markRead = (read: (item: ActivityItem) => boolean) => setInboxPage((previous) => previous && {
    ...previous,
    items: previous.unreadOnly
      ? previous.items.filter((item) => !read(item))
      : previous.items.map((item) => read(item) ? { ...item, read: true } : item),
  });

  const markMessage = async (item: ActivityItem) => {
    const ticket = readFence.current.ticket();
    const { message } = item;
    const read = await api.markMessagesSeen(message.channelId, message.threadId, [message.seq]);
    if (acceptRead(read, ticket)) markRead((entry) => entry.message.id === message.id);
    else readRefresh.current?.request();
  };

  const loadOlder = () => {
    const current = pageRef.current;
    const oldest = current?.key === key ? current.items.at(-1)?.message.seq : undefined;
    if (!current || !oldest || inboxBusy || loadingOlder.current) return;
    const load = olderLoad.current.begin();
    const ticket = readFence.current.ticket();
    const updates = journal();
    loadingOlder.current = load;
    setOlderBusy(true);
    api.activity({ ...current, beforeSeq: oldest }, load.signal).then((page) => {
      if (!load.valid() || !readCurrent(page, ticket)) return;
      if (selRef.current.kind !== "inbox" || selRef.current.project !== current.project) return;
      setInboxPage((previous) => {
        if (previous?.key !== current.key) return previous;
        // The page goes on from the oldest entry shown at the click: what live entries pushed out since (also in the
        // same render as the click) comes back from there, or the page would leave a gap that no Load older fills.
        const last = previous.items.at(-1)?.message.seq ?? Infinity;
        const has = new Set(previous.items.map((item) => item.message.id));
        const added = [...current.items.filter((item) => item.message.seq < last), ...page.items]
          .filter((item) => !has.has(item.message.id) && has.add(item.message.id));
        // What the Human loaded stays: live entries push the oldest out only past it. What came live meanwhile is not.
        const keep = Math.max(previous.keep, current.items.length + page.items.length);
        return boundActivity({ ...previous, hasMore: page.hasMore, items: replay([...previous.items, ...added], updates), keep });
      });
    }).catch((error) => { if (load.valid() && error?.name !== "AbortError") setErr(String(error)); })
      .finally(() => {
        journals.current.delete(updates);
        if (loadingOlder.current !== load) return;
        loadingOlder.current = null;
        setOlderBusy(false);
        // Failed or dropped too: the list is bounded again.
        setInboxPage((previous) => previous && boundActivity(previous));
      });
  };

  /**
   * Mark all read marks what the server marked: this project's For you entries outside archived channels. Thread
   * updates, which For you does not count, and archived channels' entries keep their read state.
   */
  const markAllSeen = () => {
    if (!project) return;
    const ticket = readFence.current.ticket();
    const archived = new Set(hive.snap?.archivedChannelIds ?? []);
    api.markMentionsSeen(project).then((page) => {
      if (acceptRead(page.readState, ticket)) markRead((item) => markedByMarkAllRead(item, project, archived));
      else readRefresh.current?.request();
    }).catch((error) => setErr(String(error)));
  };

  // Nothing to show yet for the selected view: never say "all caught up" before its first page arrived.
  const inboxLoading = key !== null && inboxPage?.key !== key && inboxFailed !== key;

  return { inboxPage, inboxBusy: inboxBusy || olderBusy, inboxLoading, inboxFailed: key !== null && inboxFailed === key, inboxLoad, inboxBox, inboxItems, filter, setFilter, receive, update, markMessage, loadOlder, markAllSeen };
}
