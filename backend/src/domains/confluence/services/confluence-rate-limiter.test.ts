import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  acquireToken,
  setRateLimit,
  getRateLimit,
  resetRateLimiter,
  tryAcquireToken,
} from './confluence-rate-limiter.js';

// Mock postgres to avoid DB calls
vi.mock('../../../core/db/postgres.js', () => ({
  query: vi.fn().mockResolvedValue({ rows: [] }),
}));

vi.mock('../../../core/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('confluence-rate-limiter', () => {
  beforeEach(() => {
    resetRateLimiter();
    setRateLimit(60); // Default: 60 RPM
  });

  it('acquires tokens immediately when available', async () => {
    const start = Date.now();
    await acquireToken();
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(50);
  });

  it('getRateLimit returns current configuration', () => {
    const info = getRateLimit();
    expect(info.rpm).toBe(60);
    expect(info.availableTokens).toBeGreaterThan(0);
    expect(info.queueDepth).toBe(0);
  });

  it('setRateLimit clamps to valid range', () => {
    setRateLimit(0);
    expect(getRateLimit().rpm).toBe(1);

    setRateLimit(1000);
    expect(getRateLimit().rpm).toBe(600);

    setRateLimit(120);
    expect(getRateLimit().rpm).toBe(120);
  });

  it('exhausts tokens and queues requests', async () => {
    setRateLimit(5); // 5 RPM = very low
    resetRateLimiter();

    // Drain all 5 tokens quickly
    for (let i = 0; i < 5; i++) {
      await acquireToken();
    }

    const info = getRateLimit();
    expect(info.availableTokens).toBeLessThanOrEqual(1);
  });

  it('handles rapid sequential acquisitions', async () => {
    setRateLimit(60);
    resetRateLimiter();

    // 10 rapid acquisitions should succeed immediately
    const promises = Array.from({ length: 10 }, () => acquireToken());
    await Promise.all(promises);
    // All resolved without error
  });

  it('resetRateLimiter restores tokens', async () => {
    // Drain some tokens
    await acquireToken();
    await acquireToken();
    await acquireToken();

    resetRateLimiter();
    const info = getRateLimit();
    expect(info.availableTokens).toBeGreaterThanOrEqual(59);
  });

  // #2146: a caller with its own deadline takes a token only if one is free now.
  describe('tryAcquireToken', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
      setRateLimit(5);
      resetRateLimiter();
    });
    afterEach(() => {
      resetRateLimiter();
      vi.useRealTimers();
    });

    it('takes exactly one token when one is free', () => {
      expect(getRateLimit().availableTokens).toBe(5);
      expect(tryAcquireToken()).toBe(true);
      expect(getRateLimit()).toMatchObject({ availableTokens: 4, queueDepth: 0 });
    });

    it('answers false without waiting or queueing when no token is left', () => {
      for (let taken = 0; taken < 5; taken += 1) expect(tryAcquireToken()).toBe(true);
      expect(tryAcquireToken()).toBe(false);
      expect(getRateLimit()).toMatchObject({ availableTokens: 0, queueDepth: 0 });
      // Nothing was scheduled on its behalf.
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not take a refilled token ahead of a request that is already waiting', async () => {
      for (let taken = 0; taken < 5; taken += 1) expect(tryAcquireToken()).toBe(true);
      let admitted = false;
      const waiter = acquireToken().then(() => { admitted = true; });
      expect(getRateLimit().queueDepth).toBe(1);

      // The clock moves far enough to refill tokens, but the queue has not drained yet.
      vi.setSystemTime(Date.now() + 36_000);
      expect(tryAcquireToken()).toBe(false);
      expect(getRateLimit()).toMatchObject({ availableTokens: 3, queueDepth: 1 });
      expect(admitted).toBe(false);

      await vi.advanceTimersByTimeAsync(12_000);
      await waiter;
      expect(admitted).toBe(true);
      // The waiter took its token; the queue is empty, so a free token can be taken again.
      expect(getRateLimit().queueDepth).toBe(0);
      expect(tryAcquireToken()).toBe(true);
    });
  });
});
