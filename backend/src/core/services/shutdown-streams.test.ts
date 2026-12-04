import { describe, expect, it, vi } from 'vitest';
import { createShutdownStreamRegistry } from './shutdown-streams.js';

describe('shutdown stream registry (#2134)', () => {
  it('ends every registered stream exactly once, across repeated endAll calls', () => {
    const registry = createShutdownStreamRegistry();
    const a = vi.fn();
    const b = vi.fn();
    registry.register(a);
    registry.register(b);

    registry.endAll();
    registry.endAll();

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('keeps ending the others when one closer throws', () => {
    const registry = createShutdownStreamRegistry();
    const after = vi.fn();
    registry.register(() => { throw new Error('boom'); });
    registry.register(after);

    expect(() => registry.endAll()).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('runs a late registration synchronously and hands back a no-op unregister', () => {
    const registry = createShutdownStreamRegistry();
    registry.endAll();
    const late = vi.fn();

    const unregister = registry.register(late);

    // Already called when register returns, before the caller holds `unregister`.
    expect(late).toHaveBeenCalledTimes(1);
    expect(() => unregister()).not.toThrow();
    registry.endAll();
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('survives a throwing late closer without leaking the exception to the registrant', () => {
    const registry = createShutdownStreamRegistry();
    registry.endAll();
    expect(() => registry.register(() => { throw new Error('boom'); })).not.toThrow();
  });

  it('does not end an unregistered stream', () => {
    const registry = createShutdownStreamRegistry();
    const kept = vi.fn();
    const removed = vi.fn();
    registry.register(kept);
    registry.register(removed)();

    registry.endAll();

    expect(kept).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
  });

  it('lets a closer unregister itself and a sibling while endAll is walking', () => {
    const registry = createShutdownStreamRegistry();
    const sibling = vi.fn();
    let unregisterSibling: () => void = () => {};
    const first = vi.fn(() => unregisterSibling());
    const unregisterFirst = registry.register(() => { first(); unregisterFirst(); });
    unregisterSibling = registry.register(sibling);

    expect(() => registry.endAll()).not.toThrow();
    expect(first).toHaveBeenCalledTimes(1);
    // endAll snapshots first, so the sibling is still ended exactly once.
    expect(sibling).toHaveBeenCalledTimes(1);
  });

  it('keeps registries independent: closing one leaves another open', () => {
    const first = createShutdownStreamRegistry();
    const second = createShutdownStreamRegistry();
    const inFirst = vi.fn();
    const inSecond = vi.fn();
    first.register(inFirst);
    first.endAll();

    const unregister = second.register(inSecond);
    expect(inSecond).not.toHaveBeenCalled();
    second.endAll();
    expect(inSecond).toHaveBeenCalledTimes(1);
    unregister();
    expect(inFirst).toHaveBeenCalledTimes(1);
  });
});
