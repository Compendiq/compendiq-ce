import { useCallback, useEffect, useRef } from 'react';

/** What happens to a still-pending timer when the owning component unmounts. */
export type OnUnmount = 'cancel' | 'run';

type ScheduleTimeout = (callback: () => void, delayMs: number, onUnmount?: OnUnmount) => void;

interface PendingTimeout {
  callback: () => void;
  onUnmount: OnUnmount;
}

/**
 * Returns a stable `setTimeout` scheduler whose pending timers cannot outlive
 * the component. On unmount every pending timer is cleared; those scheduled
 * with `'run'` have their callback invoked synchronously, once, during that
 * cleanup (for work that must not be left undone, e.g. removing a class from
 * an element that outlives the component). `'cancel'` (default) drops them.
 *
 * The scheduler has no post-unmount guard: callers are expected to schedule
 * only from event listeners / child callbacks of the same component.
 */
export function useOwnedTimeouts(): ScheduleTimeout {
  const pendingRef = useRef(new Map<ReturnType<typeof setTimeout>, PendingTimeout>());

  useEffect(() => {
    const pending = pendingRef.current;
    return () => {
      const entries = [...pending];
      pending.clear();
      for (const [id] of entries) clearTimeout(id);
      for (const [, entry] of entries) {
        if (entry.onUnmount === 'run') entry.callback();
      }
    };
  }, []);

  return useCallback<ScheduleTimeout>((callback, delayMs, onUnmount = 'cancel') => {
    const pending = pendingRef.current;
    const id = setTimeout(() => {
      pending.delete(id);
      callback();
    }, delayMs);
    pending.set(id, { callback, onUnmount });
  }, []);
}
