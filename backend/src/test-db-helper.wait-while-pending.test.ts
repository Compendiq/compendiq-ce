import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitWhilePending } from './test-db-helper.js';

/**
 * waitWhilePending() is how the #2056 fence tests wait for a server-side
 * condition while a reset runs. These cases pin its ordering with no
 * database: only setTimeout/clearTimeout are fake, and the operation and the
 * probes are promises the test settles itself.
 */
describe('waitWhilePending', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    vi.useRealTimers();
  });

  /** A probe per call, each settled by the test. */
  function probes() {
    const calls: Array<PromiseWithResolvers<boolean>> = [];
    const started = Promise.withResolvers<void>();
    return {
      calls,
      started: started.promise,
      condition: () => {
        const call = Promise.withResolvers<boolean>();
        calls.push(call);
        started.resolve();
        return call.promise;
      },
    };
  }

  /** Let every pending promise reaction and I/O callback run. */
  async function drain(): Promise<void> {
    for (let turn = 0; turn < 3; turn++) await new Promise((r) => setImmediate(r));
  }

  function track(wait: Promise<void>) {
    const state: { settled: boolean; error?: unknown } = { settled: false };
    void wait.then(() => { state.settled = true; }, (error: unknown) => { state.settled = true; state.error = error; });
    return state;
  }

  it.each([
    ['answers true', (p: PromiseWithResolvers<boolean>) => p.resolve(true)],
    ['rejects', (p: PromiseWithResolvers<boolean>) => p.reject(new Error('observer error'))],
  ])('fails with the operation\'s rejection when it ends while a probe is in flight, and the probe then %s', async (_label, answer) => {
    const operation = Promise.withResolvers<void>();
    const probe = probes();
    const state = track(waitWhilePending(operation.promise, 'the DB condition', probe.condition));
    await probe.started;

    operation.reject(new Error('original reset error'));
    await drain();
    // Already failed, before the in-flight probe answers.
    expect(state.settled).toBe(true);
    expect(state.error).toMatchObject({
      message: 'expected the DB condition, but the operation ended first (rejected)',
      cause: { message: 'original reset error' },
    });

    answer(probe.calls[0]!);
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    // The late answer changes nothing, starts no further probe and is never unhandled.
    expect(state.error).toMatchObject({ cause: { message: 'original reset error' } });
    expect(probe.calls).toHaveLength(1);
    expect(unhandled).toEqual([]);
  });

  it('reports an operation that returned normally before the condition held', async () => {
    const operation = Promise.withResolvers<string>();
    const probe = probes();
    const state = track(waitWhilePending(operation.promise, 'the DB condition', probe.condition));
    await probe.started;
    operation.resolve('done');
    await drain();
    expect(state.error).toMatchObject({
      message: 'expected the DB condition, but the operation ended first (returned normally)',
      cause: 'done',
    });
  });

  it('fails with the operation\'s outcome when it ends during the pause between probes, and probes no more', async () => {
    const operation = Promise.withResolvers<void>();
    const probe = probes();
    const state = track(waitWhilePending(operation.promise, 'the DB condition', probe.condition, { intervalMs: 25 }));
    await probe.started;
    probe.calls[0]!.resolve(false);
    await drain();
    expect(state.settled).toBe(false); // pausing before the next probe

    operation.reject(new Error('original reset error'));
    await drain();
    expect(state.error).toMatchObject({ cause: { message: 'original reset error' } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probe.calls).toHaveLength(1);
  });

  it('bounds the whole wait, including a probe that never answers', async () => {
    const operation = Promise.withResolvers<void>();
    const probe = probes();
    const state = track(waitWhilePending(operation.promise, 'the DB condition', probe.condition, { boundMs: 10_000 }));
    await probe.started;

    await vi.advanceTimersByTimeAsync(9_999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await drain();
    expect(state.error).toMatchObject({ message: 'expected the DB condition: not observed within 10000 ms' });
    expect(probe.calls).toHaveLength(1);
  });

  it('returns once the condition holds while the operation is still running, probing again after each pause', async () => {
    const operation = Promise.withResolvers<void>();
    const probe = probes();
    const state = track(waitWhilePending(operation.promise, 'the DB condition', probe.condition, { intervalMs: 25 }));
    await probe.started;
    probe.calls[0]!.resolve(false);
    await drain();
    expect(probe.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(25);
    await drain();
    expect(probe.calls).toHaveLength(2);
    probe.calls[1]!.resolve(true);
    await drain();
    expect(state).toEqual({ settled: true });
    operation.resolve(); // the operation is still the test's own to settle
  });

  it('fails with the probe\'s error when a probe rejects while the operation is still running', async () => {
    const operation = Promise.withResolvers<void>();
    const probe = probes();
    const state = track(waitWhilePending(operation.promise, 'the DB condition', probe.condition));
    await probe.started;
    probe.calls[0]!.reject(new Error('observer error'));
    await drain();
    expect(state.error).toMatchObject({ message: 'observer error' });
    operation.resolve();
  });

  it.each([
    ['rejected', () => Promise.reject(new Error('done')), 'rejected', { message: 'done' }],
    ['fulfilled', () => Promise.resolve('already finished'), 'returned normally', 'already finished'],
  ] as const)('starts no probe for an operation that had already %s when the wait began', async (_label, settle, how, cause) => {
    const operation = settle();
    const probe = probes();
    const state = track(waitWhilePending(operation, 'the DB condition', probe.condition));
    await drain();
    expect(state.error).toMatchObject({
      message: `expected the DB condition, but the operation ended first (${how})`,
      cause,
    });
    expect(probe.calls).toHaveLength(0);
  });

  it('starts no further probe when the operation settles in the hand-off after a pause', async () => {
    const operation = Promise.withResolvers<string>();
    const probe = probes();
    const state = track(waitWhilePending(operation.promise, 'the DB condition', probe.condition, { intervalMs: 25 }));
    await probe.started;
    probe.calls[0]!.resolve(false);
    await drain(); // now pausing: the helper's 25 ms timer is armed
    // Due at the same instant and armed after the pause timer, so it runs
    // right after it, inside the same synchronous tick: the pause has already
    // been won by 'next' when the operation settles, before the loop resumes.
    setTimeout(() => operation.resolve('complete'), 25);
    vi.advanceTimersByTime(25);
    await drain();
    expect(state.error).toMatchObject({
      message: 'expected the DB condition, but the operation ended first (returned normally)',
      cause: 'complete',
    });
    expect(probe.calls).toHaveLength(1);
  });

  // The deadline against the turn the wait takes before each probe. The turn
  // is a real setImmediate; the fake deadline is advanced synchronously right
  // after the call, so it fires before that turn ends.
  it('fails with the deadline and starts no probe when the deadline fires during the turn before a probe', async () => {
    const operation = Promise.withResolvers<void>();
    const probe = probes();
    const state = track(waitWhilePending(operation.promise, 'the DB condition', probe.condition, { boundMs: 10 }));
    vi.advanceTimersByTime(10);
    await drain();
    expect(state.error).toMatchObject({ message: 'expected the DB condition: not observed within 10 ms' });
    expect(probe.calls).toHaveLength(0);
    operation.resolve();
  });

  it('keeps the deadline when it fires first and the operation settles after it, in the same turn', async () => {
    const operation = Promise.withResolvers<string>();
    const probe = probes();
    const state = track(waitWhilePending(operation.promise, 'the DB condition', probe.condition, { boundMs: 10 }));
    // Due with the deadline and armed after it: runs right after it.
    setTimeout(() => operation.resolve('later'), 10);
    vi.advanceTimersByTime(10);
    await drain();
    expect(state.error).toMatchObject({ message: 'expected the DB condition: not observed within 10 ms' });
    expect(probe.calls).toHaveLength(0);
  });

  it('keeps the operation\'s outcome when it settles first and the deadline fires after it, in the same turn', async () => {
    const operation = Promise.withResolvers<string>();
    const probe = probes();
    const state = track(waitWhilePending(operation.promise, 'the DB condition', probe.condition, { boundMs: 10 }));
    operation.resolve('first');
    // Let its reaction run (microtasks only: the turn before the probe is
    // still pending), then fire the deadline.
    for (let tick = 0; tick < 3; tick++) await Promise.resolve();
    vi.advanceTimersByTime(10);
    await drain();
    expect(state.error).toMatchObject({
      message: 'expected the DB condition, but the operation ended first (returned normally)',
      cause: 'first',
    });
    expect(probe.calls).toHaveLength(0);
  });
});
