import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { applyGuidePatch, guideFixture, guideUser, installGuideLocks, serveGuide } from '../../guide-test-utils';
import { useAuthStore } from '../../stores/auth-store';
import { guideWriter } from './guide-writer';

const live = () => true;
const key = `compendiq-guide:u:${guideUser}`;
function login() {
  const client = new QueryClient();
  const controller = new AbortController();
  const { reserve, save } = guideWriter(client, { userId: guideUser }, controller.signal);
  const writer = { save: (dismissed: boolean) => save(dismissed, reserve(live)) };
  return { client, controller, writer };
}

beforeEach(() => {
  localStorage.clear();
  installGuideLocks();
  useAuthStore.getState().setAuth('first', { id: guideUser, username: 'reader', role: 'user' });
});
afterEach(() => {
  useAuthStore.getState().clearAuth();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ordered guide packets', () => {
  it.each(['missing', 'malformed', 'foreign'])('never sends or journals with a %s stamp', async kind => {
    const settings = guideFixture();
    if (kind === 'missing') delete settings.guideStamp;
    else settings.guideStamp!.userId = kind === 'malformed' ? 'not a UUID' : crypto.randomUUID();
    const transport = serveGuide(() => settings);
    await expect(login().writer.save(false)).rejects.toThrow();
    expect(transport.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET']);
    expect(localStorage.getItem(key)).toBeNull();
  });

  it.each(['201', '409 success', '200 stale', 'wrong attempt', 'wrong account', 'wrong bit', 'legacy'])('rejects %s without downgrading', async kind => {
    const settings = guideFixture();
    const { writer, client } = login();
    const transport = serveGuide((_, init) => {
      if (!init.body) return settings;
      const receipt = applyGuidePatch(settings, String(init.body));
      if (kind === 'legacy') return { message: 'Settings updated' };
      if (kind === 'wrong account') return { ...receipt, userId: crypto.randomUUID() };
      if (kind === 'wrong attempt') return { ...receipt, attemptId: `${guideUser}:0:0:${crypto.randomUUID()}` };
      if (kind === 'wrong bit') return { ...receipt, dismissed: true };
      if (kind === '200 stale') return { ...receipt, outcome: 'recovery_stale' };
      return Response.json(receipt, { status: kind === '201' ? 201 : 409 });
    });
    await expect(writer.save(false)).rejects.toThrow();
    expect(client.getQueryData(['settings'])).toBeUndefined();
    expect(transport.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT']);
  });

  it.each(['recovery_stale', 'recovery_displaced'])('replaces only a proven loss, at most once: %s', async outcome => {
    const settings = guideFixture();
    const packets: string[] = [];
    serveGuide((_, init) => {
      if (!init.body) return settings;
      packets.push(String(init.body));
      const receipt = applyGuidePatch(settings, String(init.body));
      return Response.json({ ...receipt, outcome }, { status: 409 });
    });
    await expect(login().writer.save(false)).rejects.toThrow();
    expect(packets.map(body => JSON.parse(body).onboardingState.guideAction.baseEpoch))
      .toEqual(outcome === 'recovery_stale' ? [0, 1] : [0]);
  });

  it('revokes older settings reads at refusal headers and requires a wholly new GET', async () => {
    const { client, writer } = login();
    const old = Promise.withResolvers<unknown>();
    const obsolete = client.fetchQuery({ queryKey: ['settings'], queryFn: () => old.promise }).catch(() => undefined);
    const parsing = Promise.withResolvers<void>();
    const body = Promise.withResolvers<unknown>();
    const refusal = Response.json({}, { status: 409 });
    vi.spyOn(refusal, 'json').mockImplementation(() => { parsing.resolve(); return body.promise; });
    const server = guideFixture();
    const transport = serveGuide((_, init) => init.body ? refusal : server);
    const first = writer.save(false);
    await parsing.promise;
    old.resolve(guideFixture(false));
    await obsolete;
    expect(client.getQueryData(['settings'])).toBeUndefined();
    body.resolve({ code: 'guide_account_mismatch' });
    await expect(first).rejects.toThrow();
    transport.mockResolvedValueOnce(Response.json({ ...server, guideStamp: undefined }));
    await expect(writer.save(false)).rejects.toThrow();
    expect(transport.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT', 'GET']);
  });

  it.each([401, 503])('allows only explicit same-login retry of the original bytes after %i', async status => {
    const server = guideFixture();
    const { writer } = login();
    const packets: string[] = [];
    serveGuide((_, init) => {
      if (!init.body) return server;
      packets.push(String(init.body));
      if (packets.length === 1) return Response.json({}, { status });
      return applyGuidePatch(server, String(init.body));
    });
    await expect(writer.save(false)).rejects.toThrow();
    expect(packets).toHaveLength(1);
    expect(useAuthStore.getState().accessToken).toBe('first');
    await writer.save(false);
    expect(packets).toEqual([packets[0], packets[0]]);
    expect(server.onboardingState.dismissed).toBe(false);
  });

  it.each(['reload', 'takeover', 'clear'])('does not inherit a stalled choice on %s or publish its late reply', async kind => {
    const server = guideFixture();
    const old = login();
    const entered = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    const packets: string[] = [];
    let locked = false;
    installGuideLocks(async (_, work) => {
      expect(locked).toBe(false);
      locked = true;
      try { return await work(); } finally { locked = false; }
    });
    serveGuide(async (_, init) => {
      if (!init.body) return server;
      expect(locked).toBe(true);
      const packet = String(init.body);
      expect(JSON.parse(localStorage.getItem(key)!).pending).toBe(packet);
      packets.push(packet);
      if (packets.length === 2) {
        const receipt = applyGuidePatch(structuredClone(server), packet);
        entered.resolve();
        await late.promise;
        return receipt;
      }
      return applyGuidePatch(server, packet);
    });
    await old.writer.save(false);
    const stalled = old.writer.save(true);
    await entered.promise;
    if (kind === 'reload') old.controller.abort();
    if (kind === 'clear') localStorage.removeItem(key);
    const next = login();
    expect(packets).toHaveLength(2);
    await next.writer.save(false);
    const latest = localStorage.getItem(key);
    late.resolve();
    await expect(stalled).rejects.toThrow();
    expect(localStorage.getItem(key)).toBe(latest);
    expect(next.client.getQueryData(['settings'])).toEqual(server);
    expect(packets.map(body => JSON.parse(body).onboardingState.guideAction)).toMatchObject([
      { kind: 'recover', baseEpoch: 0 }, { kind: 'choice', epoch: 1, order: 1 },
      kind === 'clear' ? { kind: 'recover', baseEpoch: 1 } : { kind: 'choice', epoch: 1, order: 2 },
    ]);
  });

  it('fails closed when the slot changes before admission or cannot be saved', async () => {
    const transport = serveGuide(() => guideFixture());
    installGuideLocks(async (_, work) => {
      localStorage.setItem(key, 'another producer');
      return work();
    });
    const { writer } = login();
    await expect(writer.save(false)).rejects.toThrow();
    installGuideLocks();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
    await expect(writer.save(false)).rejects.toThrow();
    expect(transport.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'GET']);
  });
});

it('invalidates at refusal even before the lock result reaches the caller', async () => {
  const { client, writer } = login();
  const stale = Promise.withResolvers<unknown>();
  const release = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const old = client.fetchQuery({
    queryKey: ['settings'],
    queryFn: ({ signal }) => {
      signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
      return stale.promise;
    },
  }).catch(() => undefined);
  installGuideLocks(async (_, work) => {
    const result = work();
    await release.promise;
    return result;
  });
  serveGuide((_, init) => init.body
    ? Response.json({ code: 'guide_future' }, { status: 409 })
    : guideFixture());
  const pending = writer.save(false);
  await cancelled.promise;
  stale.resolve(guideFixture(false));
  await old;
  expect(client.getQueryData(['settings'])).toBeUndefined();
  release.resolve();
  await expect(pending).rejects.toThrow();
});
