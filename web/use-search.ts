import { useCallback, useEffect, useRef, useState } from "react";
import { isLiveSearchQuery } from "../src/shared/search-query.ts";
import type { Project, SearchHit } from "../src/shared/types.ts";
import { api } from "./api.ts";

/** Typing pause before a live search: the server answers in milliseconds (docs/search.md), so keep it short. */
export const SEARCH_DEBOUNCE_MS = 150;
/** A search request still unanswered after this long is aborted, so it cannot hold up the ones after it. */
export const SEARCH_DEADLINE_MS = 10_000;

type Flight = { done: Promise<void>; controller: AbortController; project: string };

/**
 * The sidebar query: filters the navigation and, once it is a search (three characters, a seq or a mark, or any query
 * on Enter), pages message hits of the selected project. Single flight, latest wins: while a request runs, the queries
 * typed meanwhile wait, and only the newest is sent when it ends; an answer for an older query is dropped. Enter, a
 * project switch, clearing the query and leaving abort the running request instead of waiting for it, and every
 * request is aborted after `deadlineMs`. Refining the query keeps the previous hits on screen until the new ones arrive.
 */
export function useSearch({ selectedProject, projects, setErr, deadlineMs = SEARCH_DEADLINE_MS }: {
  selectedProject: string;
  projects: Project[];
  setErr: (error: string) => void;
  deadlineMs?: number;
}) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [hitsMore, setHitsMore] = useState(false);
  const [hitsBusy, setHitsBusy] = useState(false);
  const [searchTick, setSearchTick] = useState(0);
  const searchDelayRef = useRef(SEARCH_DEBOUNCE_MS);
  const hitsNeedleRef = useRef("");
  const hitsProjectRef = useRef("");
  const olderLoad = useRef<AbortController | null>(null);
  const flight = useRef<Flight | null>(null);
  const [submitted, setSubmitted] = useState("");
  const searching = isLiveSearchQuery(query) || (submitted !== "" && submitted === query.trim());
  const searchProjectOk = projects.some((p) => p.slug === selectedProject);

  useEffect(() => () => flight.current?.controller.abort(), []);

  useEffect(() => {
    olderLoad.current?.abort();
    olderLoad.current = null;
    if (!searching || !searchProjectOk) {
      flight.current?.controller.abort();
      hitsNeedleRef.current = "";
      hitsProjectRef.current = "";
      setHits([]);
      setHitsMore(false);
      setHitsBusy(false);
      return;
    }
    const needle = query.trim();
    const project = selectedProject;
    let stale = false;
    // Hits of another project never stay on screen; those of the previous query do, until the new page replaces them.
    if (hitsProjectRef.current !== project) {
      hitsNeedleRef.current = "";
      setHits([]);
    }
    setHitsMore(false);
    setHitsBusy(true);
    const delay = searchDelayRef.current;
    searchDelayRef.current = SEARCH_DEBOUNCE_MS;
    const send = () => {
      if (stale) return;
      const controller = new AbortController();
      const deadline = window.setTimeout(() => controller.abort(new DOMException("Search took too long", "TimeoutError")), deadlineMs);
      const done: Promise<void> = api
        .search(needle, project, undefined, undefined, controller.signal)
        .then((page) => {
          if (stale) return;
          hitsNeedleRef.current = needle;
          hitsProjectRef.current = project;
          setHits(page.hits);
          setHitsMore(page.hasMore);
        })
        .catch((e) => {
          if (stale) return;
          hitsNeedleRef.current = "";
          setHits([]);
          setErr(String(e.message || e));
        })
        .finally(() => {
          window.clearTimeout(deadline);
          if (flight.current?.done === done) flight.current = null;
          if (!stale) setHitsBusy(false);
        });
      flight.current = { done, controller, project };
    };
    const timer = window.setTimeout(() => {
      // Typing waits for the running request; Enter (no delay) and another project replace it.
      if (flight.current && delay > 0 && flight.current.project === project) void flight.current.done.then(send);
      else {
        flight.current?.controller.abort();
        send();
      }
    }, delay);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [searching, query, selectedProject, searchProjectOk, searchTick, deadlineMs]);

  /** Editing the query ends a search Enter started for a short one (typing it again does not restart it). */
  const editQuery = useCallback((next: string) => {
    setQuery(next);
    setSubmitted((current) => (current && current !== next.trim() ? "" : current));
  }, []);

  /** Enter searches at once, whatever the query's length. */
  const searchNow = () => {
    searchDelayRef.current = 0;
    setSubmitted(query.trim());
    setSearchTick((n) => n + 1);
  };

  /** One older page at a time; a new query aborts it. */
  const loadOlderHits = () => {
    const needle = hitsNeedleRef.current;
    const project = hitsProjectRef.current;
    const oldest = hits[hits.length - 1]?.seq;
    if (!needle || !project || !oldest || olderLoad.current) return;
    const ac = new AbortController();
    olderLoad.current = ac;
    api
      .search(needle, project, oldest, undefined, ac.signal)
      .then((page) => {
        if (ac.signal.aborted || hitsNeedleRef.current !== needle || hitsProjectRef.current !== project) return;
        setHits((cur) => {
          const seen = new Set(cur.map((x) => x.seq));
          return [...cur, ...page.hits.filter((h) => !seen.has(h.seq))];
        });
        setHitsMore(page.hasMore);
      })
      .catch((e) => {
        if (ac.signal.aborted || e.name === "AbortError") return;
        setErr(String(e.message || e));
      })
      .finally(() => {
        if (olderLoad.current === ac) olderLoad.current = null;
      });
  };

  return { query, setQuery: editQuery, hits, hitsMore, hitsBusy, searching, searchNow, loadOlderHits };
}
