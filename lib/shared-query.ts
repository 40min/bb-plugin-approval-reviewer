// One read shared by every component that asks for the same key: the header
// row, the composer segment and the Approvals tab all show the same thread's
// state, so they share one request, one poll timer and one answer instead of
// each asking the server on its own.
//
// - Calls made while a read runs (several components, realtime events in a
//   burst) fold into one more read after it, so answers never arrive out of order.
// - A failed read keeps the last value; `error` says what failed.
// - The poll interval follows the latest value (fast while something waits).
// - The entry goes away when its last component unmounts.
import { useCallback, useEffect, useSyncExternalStore } from "react";

interface Snapshot<T> {
  value: T | null;
  error: string | null;
}

interface Entry<T> {
  snapshot: Snapshot<T>;
  listeners: Set<() => void>;
  read: (() => Promise<T>) | null;
  pollMs: ((value: T | null) => number | null) | null;
  running: boolean;
  again: boolean;
  scheduled: ReturnType<typeof setTimeout> | null;
  timer: ReturnType<typeof setInterval> | null;
  timerMs: number | null;
  /** Bumped by every read and every set(); a read's answer counts only if nothing newer came since it started. */
  version: number;
}

const EMPTY: Snapshot<never> = { value: null, error: null };
const entries = new Map<string, Entry<unknown>>();

function entryFor<T>(key: string): Entry<T> {
  let entry = entries.get(key) as Entry<T> | undefined;
  if (!entry) {
    entry = { snapshot: EMPTY, listeners: new Set(), read: null, pollMs: null, running: false, again: false, scheduled: null, timer: null, timerMs: null, version: 0 };
    entries.set(key, entry as Entry<unknown>);
  }
  return entry;
}

function publish<T>(entry: Entry<T>, next: Snapshot<T>) {
  entry.snapshot = next;
  for (const listener of entry.listeners) listener();
}

function schedulePoll<T>(entry: Entry<T>) {
  const ms = entry.listeners.size > 0 && entry.pollMs ? entry.pollMs(entry.snapshot.value) : null;
  if (ms === entry.timerMs) return;
  if (entry.timer) clearInterval(entry.timer);
  entry.timer = ms === null ? null : setInterval(() => request(entry), ms);
  entry.timerMs = ms;
}

function run<T>(entry: Entry<T>) {
  if (!entry.read || entry.listeners.size === 0) return;
  entry.running = true;
  const version = ++entry.version;
  entry.read().then(
    (value) => {
      // A set() with the server's answer to a write came in meanwhile; it is newer than this read.
      if (version === entry.version) publish(entry, { value, error: null });
    },
    (cause: unknown) => {
      if (version === entry.version) publish(entry, { value: entry.snapshot.value, error: cause instanceof Error ? cause.message : String(cause) });
    },
  ).finally(() => {
    entry.running = false;
    schedulePoll(entry);
    if (entry.again) {
      entry.again = false;
      request(entry);
    }
  });
}

/** Asks for a fresh read; calls in the same tick, or while one runs, fold into one. */
function request<T>(entry: Entry<T>) {
  if (entry.running) {
    entry.again = true;
    return;
  }
  if (entry.scheduled) return;
  entry.scheduled = setTimeout(() => {
    entry.scheduled = null;
    run(entry);
  }, 0);
}

function release<T>(key: string, entry: Entry<T>) {
  if (entry.listeners.size > 0) return;
  if (entry.timer) clearInterval(entry.timer);
  if (entry.scheduled) clearTimeout(entry.scheduled);
  if (entries.get(key) === entry) entries.delete(key);
}

export interface SharedQuery<T> {
  value: T | null;
  error: string | null;
  /** Read again now (folded with other calls). */
  refresh: () => void;
  /** Show a value the server just returned (from a write), without reading again. */
  set: (value: T) => void;
}

/**
 * `key` names what is read (null: nothing, for a hidden component); `read`
 * fetches it; `pollMs` picks the poll interval from the current value, or
 * null for none.
 */
export function useSharedQuery<T>(
  key: string | null,
  read: () => Promise<T>,
  pollMs: (value: T | null) => number | null,
): SharedQuery<T> {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (key === null) return () => {};
      const entry = entryFor<T>(key);
      const first = entry.listeners.size === 0;
      entry.listeners.add(listener);
      if (first || entry.snapshot === EMPTY) request(entry);
      return () => {
        entry.listeners.delete(listener);
        release(key, entry);
      };
    },
    [key],
  );
  // Reading must not create an entry: only a subscribed component keeps one alive.
  const getSnapshot = useCallback(() => ((key === null ? undefined : (entries.get(key) as Entry<T> | undefined))?.snapshot ?? (EMPTY as Snapshot<T>)), [key]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // The newest component's reader and interval win; they all read the same thing.
  useEffect(() => {
    if (key === null) return;
    const entry = entryFor<T>(key);
    entry.read = read;
    entry.pollMs = pollMs;
    schedulePoll(entry);
  }, [key, read, pollMs]);

  // Both act only on a live entry: an answer that arrives after every
  // component for this key unmounted must not bring back an orphan entry.
  const live = useCallback(() => {
    const entry = key === null ? undefined : (entries.get(key) as Entry<T> | undefined);
    return entry && entry.listeners.size > 0 ? entry : null;
  }, [key]);
  const refresh = useCallback(() => {
    const entry = live();
    if (entry) request(entry);
  }, [live]);
  const set = useCallback(
    (value: T) => {
      const entry = live();
      if (!entry) return;
      entry.version += 1;
      publish(entry, { value, error: null });
      schedulePoll(entry);
    },
    [live],
  );
  return { value: snapshot.value, error: snapshot.error, refresh, set };
}
