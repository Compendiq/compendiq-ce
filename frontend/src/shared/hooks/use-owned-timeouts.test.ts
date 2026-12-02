import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useOwnedTimeouts } from './use-owned-timeouts';

describe('useOwnedTimeouts', () => {
  afterEach(() => {
    // test-setup.ts skips its macrotask flush while fake timers are active.
    vi.useRealTimers();
  });

  it('fires a callback once at its delay', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useOwnedTimeouts());
    const cb = vi.fn();
    result.current(cb, 100);

    vi.advanceTimersByTime(99);
    expect(cb).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(cb).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('returns a scheduler with a stable identity', () => {
    const { result, rerender } = renderHook(() => useOwnedTimeouts());
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });

  it('cancels pending timers on unmount by default', () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useOwnedTimeouts());
    const cb = vi.fn();
    const explicit = vi.fn();
    result.current(cb, 100);
    result.current(explicit, 100, 'cancel');
    expect(vi.getTimerCount()).toBe(2);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(cb).not.toHaveBeenCalled();
    expect(explicit).not.toHaveBeenCalled();
  });

  it('runs "run" callbacks exactly once at unmount and leaves no timer', () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useOwnedTimeouts());
    const cb = vi.fn();
    result.current(cb, 1500, 'run');

    unmount();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('does not re-run a timer that already fired when unmounting', () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useOwnedTimeouts());
    const fired = vi.fn();
    const pending = vi.fn();
    result.current(fired, 100, 'run');
    result.current(pending, 1500, 'run');

    vi.advanceTimersByTime(100);
    expect(fired).toHaveBeenCalledTimes(1);

    unmount();
    expect(fired).toHaveBeenCalledTimes(1);
    expect(pending).toHaveBeenCalledTimes(1);
  });
});
