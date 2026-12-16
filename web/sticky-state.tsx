import { createContext, useCallback, useContext, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

/**
 * State that outlives the component showing it, by key. Needs you mounts its cards again when Human changes the order or
 * a filter, and a draft answer, a request in flight, a confirmation or the pause after Wake up must not go with them: the
 * card reads them back by its item's identity (a question's message, a session's host, name and creation time, a host).
 * Two components with the same key share the value. Outside a StickyScope, each component keeps plain state of its own.
 */
type Store = {
  values: Map<string, unknown>;
  listeners: Map<string, Set<() => void>>;
};

const StickyContext = createContext<Store | null>(null);

/** Holds the sticky state of everything under it; a scope inside another uses the outer one. */
export function StickyScope({ children }: { children: ReactNode }) {
  const outer = useContext(StickyContext);
  const own = useRef<Store | null>(null);
  own.current ??= { values: new Map(), listeners: new Map() };
  return outer ? <>{children}</> : <StickyContext.Provider value={own.current}>{children}</StickyContext.Provider>;
}

type Setter<T> = (next: T | ((current: T) => T)) => void;
const resolve = <T,>(initial: T | (() => T)): T => typeof initial === "function" ? (initial as () => T)() : initial;

/** useState kept in the nearest StickyScope under `key`; plain state without one. */
export function useStickyState<T>(key: string, initial: T | (() => T)): [T, Setter<T>] {
  const store = useContext(StickyContext);
  const [local, setLocal] = useState(initial);
  if (store && !store.values.has(key)) store.values.set(key, resolve(initial));
  const subscribe = useCallback((listener: () => void) => {
    if (!store) return () => {};
    let set = store.listeners.get(key);
    if (!set) store.listeners.set(key, set = new Set());
    set.add(listener);
    return () => { set.delete(listener); if (set.size === 0) store.listeners.delete(key); };
  }, [store, key]);
  const read = () => (store ? store.values.get(key) : local) as T;
  const value = useSyncExternalStore(subscribe, read, read);
  const set = useCallback<Setter<T>>(next => {
    if (!store) { setLocal(next as T); return; }
    const current = store.values.get(key) as T;
    const value = typeof next === "function" ? (next as (current: T) => T)(current) : next;
    if (Object.is(value, current)) return;
    store.values.set(key, value);
    for (const listener of store.listeners.get(key) ?? []) listener();
  }, [store, key]);
  return [value, set];
}
