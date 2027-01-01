import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import type { SettingsResponse } from '@compendiq/contracts';
import { useOnboarding, useOnboardingActions, useGuideSession, ONBOARDING_STEP_IDS } from './use-onboarding';
import { useClearCacheOnLogout } from './useClearCacheOnLogout';
import { useSettings, useUpdateSettings } from './use-settings';
import { useAuthStore } from '../../stores/auth-store';
import { applyGuidePatch, guideUser, initialStamp, installGuideLocks, serveGuide } from '../../guide-test-utils';

// Network boundary only.
const apiFetchMock = vi.fn();
vi.mock('../lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

const toastSuccess = vi.fn();
const toastError = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}));

type OnboardingFixture = Partial<SettingsResponse['onboardingState']>;

function settingsFixture(
  overrides: Partial<SettingsResponse> = {},
  onboarding: OnboardingFixture = {},
): SettingsResponse {
  return {
    confluenceUrl: null,
    hasConfluencePat: false,
    selectedSpaces: [],
    theme: 'graphite',
    syncIntervalMin: 15,
    confluenceConnected: false,
    confluenceEnabled: true,
    showSpaceHomeContent: true,
    customPrompts: {},
    inlineCompletionEnabled: false,
    inlineCompletionDelay: 'balanced',
    inlineCompletionMode: 'word',
    inlineCompletionCodeOnly: false,
    confluencePatPromptDismissed: false,
    clientInferenceEnabled: false,
    clientInferenceWithoutServer: false,
    clientInferenceAdminEnabled: false,
    clientSpellcheckEnabled: false,
    clientSpellcheckLanguages: [],
    guideStamp: initialStamp,
    ...overrides,
    onboardingState: {
      firstAiQueryMade: false,
      shortcutsModalViewed: false,
      pageCreatedOrEdited: false,
      dismissed: false,
      completedAt: null,
      ...onboarding,
    },
  } as SettingsResponse;
}

/**
 * `useSettings` is a real `useQuery` here; only `apiFetch` is stubbed. Seeding
 * the cache instead of resolving a promise keeps the hook's first render
 * already-loaded, which is what every derivation assertion below is about.
 */
function harness(settings: SettingsResponse | undefined) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  if (settings) queryClient.setQueryData(['settings'], settings);
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  return { queryClient, wrapper };
}

/** Every `PUT /settings` body this test file's mutations produced. */
function putBodies(): unknown[] {
  return apiFetchMock.mock.calls
    .filter(([path, init]) => path === '/settings' && (init as { method?: string })?.method === 'PUT')
    .map(([, init]) => JSON.parse((init as { body: string }).body));
}

const reader = { id: guideUser, username: 'reader', role: 'user' } as const;
beforeEach(() => {
  localStorage.clear();
  installGuideLocks();
  serveGuide(apiFetchMock);
  useAuthStore.getState().setAuth('token', reader);
});

function serve(settings: SettingsResponse) {
  const current = structuredClone(settings);
  apiFetchMock.mockImplementation((_path, init) =>
    init?.body ? applyGuidePatch(current, init.body) : structuredClone(current));
  return current;
}

afterEach(() => {
  useAuthStore.getState().clearAuth();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  apiFetchMock.mockReset();
  toastSuccess.mockReset();
  toastError.mockReset();
});

describe('useOnboarding — step derivation', () => {
  it('exposes the five milestones in a stable order', () => {
    const { wrapper } = harness(settingsFixture());
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    expect(result.current.steps.map((s) => s.id)).toEqual([
      'connect-confluence',
      'select-spaces',
      'ask-ai',
      'shortcuts',
      'create-page',
    ]);
    expect(ONBOARDING_STEP_IDS).toEqual(result.current.steps.map((s) => s.id));
  });

  /**
   * Standalone mode (#1623): there is no account to connect and no spaces to
   * choose, so those rows are not part of this user's checklist at all. The
   * ids stay in `ONBOARDING_STEP_IDS` — it types the copy table — so the
   * assertion here is the rendered subset, not the constant.
   */
  it('drops the two Confluence milestones when the integration is off', () => {
    const { wrapper } = harness(settingsFixture({ confluenceEnabled: false }));
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    expect(result.current.steps.map((s) => s.id)).toEqual(['ask-ai', 'shortcuts', 'create-page']);
  });

  /**
   * A dropped step is not a done step. Marking them complete would count work
   * the user never did towards a congratulation, and — before graduation
   * derived from `steps.length` — would have graduated a brand-new standalone
   * user on their first render.
   */
  it('does not pre-complete the dropped steps for a standalone user', () => {
    const { wrapper } = harness(
      settingsFixture({ confluenceEnabled: false, hasConfluencePat: true, selectedSpaces: ['ENG'] }),
    );
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    expect(result.current.completedCount).toBe(0);
    expect(result.current.allComplete).toBe(false);
  });

  /**
   * The flag is read as `=== false`. A settings payload written before the
   * column existed omits the key, and treating that absence as "off" would
   * hide the Confluence steps from every connected user mid-deploy.
   */
  it('keeps all five steps when the payload predates the flag', () => {
    const legacy = settingsFixture();
    delete (legacy as Partial<SettingsResponse>).confluenceEnabled;
    const { wrapper } = harness(legacy);
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    expect(result.current.steps).toHaveLength(5);
    expect(result.current.steps[0]?.id).toBe('connect-confluence');
  });

  it('reports nothing complete for a brand-new user', () => {
    const { wrapper } = harness(settingsFixture());
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    expect(result.current.steps.every((s) => !s.complete)).toBe(true);
    expect(result.current.completedCount).toBe(0);
    expect(result.current.allComplete).toBe(false);
  });

  it('computes the PAT step from hasConfluencePat, not from a stored flag', () => {
    const { wrapper } = harness(settingsFixture({ hasConfluencePat: true }));
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    const step = result.current.steps.find((s) => s.id === 'connect-confluence');
    expect(step?.complete).toBe(true);
    expect(result.current.completedCount).toBe(1);
  });

  it('computes the spaces step from the saved selection', () => {
    const { wrapper } = harness(settingsFixture({ selectedSpaces: ['ENG'] }));
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    expect(result.current.steps.find((s) => s.id === 'select-spaces')?.complete).toBe(true);
  });

  it('reads the three persisted milestones off onboardingState', () => {
    const { wrapper } = harness(
      settingsFixture({}, {
        firstAiQueryMade: true,
        shortcutsModalViewed: true,
        pageCreatedOrEdited: true,
      }),
    );
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    expect(result.current.steps.find((s) => s.id === 'ask-ai')?.complete).toBe(true);
    expect(result.current.steps.find((s) => s.id === 'shortcuts')?.complete).toBe(true);
    expect(result.current.steps.find((s) => s.id === 'create-page')?.complete).toBe(true);
    expect(result.current.completedCount).toBe(3);
    // Two computed steps are still open, so the checklist is not done.
    expect(result.current.allComplete).toBe(false);
  });

  it('is allComplete only when all five — two computed and three stored — are true', () => {
    const { wrapper } = harness(
      settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
        firstAiQueryMade: true,
        shortcutsModalViewed: true,
        pageCreatedOrEdited: true,
      }),
    );
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    expect(result.current.completedCount).toBe(5);
    expect(result.current.allComplete).toBe(true);
  });

  it('is not ready — and shows nothing — while settings are still loading', () => {
    apiFetchMock.mockReturnValue(new Promise(() => {}));
    const { wrapper } = harness(undefined);
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    expect(result.current.ready).toBe(false);
    expect(result.current.visible).toBe(false);
  });
});

describe('useOnboarding — dismiss and reopen', () => {
  it('is visible for an undismissed user and hidden once dismissed', () => {
    const open = harness(settingsFixture());
    const { result: openResult } = renderHook(() => useOnboarding(), { wrapper: open.wrapper });
    expect(openResult.current.visible).toBe(true);

    const hidden = harness(settingsFixture({}, { dismissed: true }));
    const { result: hiddenResult } = renderHook(() => useOnboarding(), { wrapper: hidden.wrapper });
    expect(hiddenResult.current.visible).toBe(false);
    expect(hiddenResult.current.dismissed).toBe(true);
  });

  it('dismiss() persists dismissed:true without a "Settings saved" toast', async () => {
    serve(settingsFixture());
    const { wrapper } = harness(settingsFixture());
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    act(() => result.current.dismiss());

    await waitFor(() => expect(putBodies()).toEqual([{ onboardingState: {
      dismissed: true, guideAction: expect.objectContaining({ kind: 'recover', expectedUserId: guideUser }),
    } }]));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it.each([true, false].flatMap(dismissed => [true, false].map(complete => ({ dismissed, complete }))))(
    'uses persisted dismissal=$dismissed and completion=$complete independently', async ({ dismissed, complete }) => {
    const current = settingsFixture({ confluenceEnabled: false }, {
      firstAiQueryMade: true, pageCreatedOrEdited: true, shortcutsModalViewed: complete, dismissed,
    });
    const { wrapper, queryClient } = harness(undefined);
    queryClient.setQueryData(['settings', 'other'], 123);
    const server = serve(current);
    const { result } = renderHook(useGuideSession, { wrapper });
    act(() => {
      result.current!.reopen();
      result.current!.reopen();
    });
    await waitFor(() => expect(result.current!.snapshot().state).toBe('ready'));
    expect(putBodies()).toEqual([
      { onboardingState: { dismissed: false, guideAction: expect.objectContaining({ kind: 'recover' }) } },
      ...(complete ? [{ onboardingState: { dismissed: true, completedAt: expect.any(String),
        guideAction: expect.objectContaining({ kind: 'completion' }) } }] : []),
    ]);
    expect(queryClient.getQueryState(['settings', 'other'])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryData(['settings'])).toEqual(server);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('surfaces a failed dismiss — the user pressed a button and it did not stick', async () => {
    apiFetchMock.mockRejectedValue(new Error('Network down'));
    const { wrapper } = harness(settingsFixture());
    const { result } = renderHook(() => useOnboarding(), { wrapper });

    act(() => result.current.dismiss());

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Could not dismiss the guide. Try again.'));
  });
});

describe('useOnboardingActions — silent auto-marks', () => {
  it('PATCHes the single flag it was given, silently', async () => {
    apiFetchMock.mockResolvedValue({});
    const { wrapper } = harness(settingsFixture());
    const { result } = renderHook(() => useOnboardingActions(), { wrapper });

    act(() => result.current.markComplete('firstAiQueryMade'));

    await waitFor(() =>
      expect(putBodies()).toEqual([{ onboardingState: { firstAiQueryMade: true } }]),
    );
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('says nothing when a background auto-mark fails', async () => {
    apiFetchMock.mockRejectedValue(new Error('Network down'));
    const { wrapper } = harness(settingsFixture());
    const { result } = renderHook(() => useOnboardingActions(), { wrapper });

    act(() => result.current.markComplete('pageCreatedOrEdited'));

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled());
    expect(toastError).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('does not re-PATCH a flag the cached settings already report as true', async () => {
    apiFetchMock.mockResolvedValue({});
    const { wrapper } = harness(settingsFixture({}, { shortcutsModalViewed: true }));
    const { result } = renderHook(() => useOnboardingActions(), { wrapper });

    act(() => result.current.markComplete('shortcutsModalViewed'));

    await Promise.resolve();
    expect(putBodies()).toEqual([]);
  });

  /**
   * `/ai` mounts nothing that calls `useSettings()`, so the `['settings']`
   * entry is genuinely absent there: `invalidateQueries` never creates one and
   * an inactive entry is marked stale rather than refetched. The cache read
   * alone therefore deduped nothing on the busiest auto-mark surface in the
   * app, and every answered question fired another silent `PUT /settings`.
   */
  it('writes a flag once per session even with no settings observer to cache it', async () => {
    apiFetchMock.mockResolvedValueOnce({}).mockResolvedValue(settingsFixture({}, { firstAiQueryMade: true }));
    const { queryClient, wrapper } = harness(undefined);
    const { result } = renderHook(() => useOnboardingActions(), { wrapper });

    act(() => result.current.markComplete('firstAiQueryMade'));
    await waitFor(() => expect(putBodies()).toHaveLength(1));
    act(() => result.current.markComplete('firstAiQueryMade'));
    act(() => result.current.markComplete('firstAiQueryMade'));

    await Promise.resolve();
    expect(putBodies()).toEqual([{ onboardingState: { firstAiQueryMade: true } }]);
    expect(queryClient.getQueryData<SettingsResponse>(['settings'])?.onboardingState.firstAiQueryMade).toBe(true);
  });

  it('retries on the next occurrence when the write failed — the flag is not lost', async () => {
    apiFetchMock.mockRejectedValueOnce(new Error('Network down')).mockResolvedValue({});
    const { wrapper } = harness(undefined);
    const { result } = renderHook(() => useOnboardingActions(), { wrapper });

    act(() => result.current.markComplete('pageCreatedOrEdited'));
    // Let the rejection settle, so the session record is released before the
    // next occurrence rather than in the middle of it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(putBodies()).toHaveLength(1);

    act(() => result.current.markComplete('pageCreatedOrEdited'));
    await waitFor(() => expect(putBodies()).toHaveLength(2));
    expect(toastError).not.toHaveBeenCalled();
  });

  /**
   * The same retry, with the caller GONE before the write settles — which is
   * the ordinary case, not a corner: `useCreatePage().onSuccess` marks the
   * milestone and `NewPagePage` navigates to the created page in the same
   * breath. `mutate`'s own `onError` is delivered through the MutationObserver
   * that `useMutation` detaches on unmount, so the release has to come from the
   * mutation's hook-level options or the flag stays suppressed for the rest of
   * the page load.
   */
  it('releases a failed flag even when the caller unmounted before the write settled', async () => {
    apiFetchMock.mockRejectedValueOnce(new Error('Network down')).mockResolvedValue({});
    const { wrapper } = harness(undefined);
    const first = renderHook(() => useOnboardingActions(), { wrapper });

    act(() => first.result.current.markComplete('pageCreatedOrEdited'));
    first.unmount();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(putBodies()).toHaveLength(1);

    const second = renderHook(() => useOnboardingActions(), { wrapper });
    act(() => second.result.current.markComplete('pageCreatedOrEdited'));
    await waitFor(() => expect(putBodies()).toHaveLength(2));
  });

  /**
   * The record is keyed by the QueryClient, and `main.tsx` builds exactly one
   * at module scope: login is a pure SPA transition with no reload, so it
   * outlives a sign-out the way the query cache does (#885). Without the reset
   * beside that cache wipe, the second user in a tab has their milestones
   * silently skipped while their own server flags are still false.
   */
  it('forgets the previous user record when the session ends in the same tab', async () => {
    apiFetchMock.mockResolvedValue({});
    const { queryClient, wrapper } = harness(settingsFixture());
    act(() => {
      useAuthStore.getState().setAuth('tok', { id: '1', username: 'a', role: 'admin' });
    });
    const logoutProbe = renderHook(() => useClearCacheOnLogout(), { wrapper });
    const userA = renderHook(() => useOnboardingActions(), { wrapper });

    act(() => userA.result.current.markComplete('firstAiQueryMade'));
    await waitFor(() => expect(putBodies()).toHaveLength(1));
    userA.unmount();

    act(() => {
      useAuthStore.getState().clearAuth();
    });
    // The premise: the cache really is gone, so only the session record could
    // still be suppressing the next user's write.
    expect(queryClient.getQueryData(['settings'])).toBeUndefined();

    act(() => useAuthStore.getState().setAuth('next', { ...reader, id: '2' }));
    const userB = renderHook(() => useOnboardingActions(), { wrapper });
    act(() => userB.result.current.markComplete('firstAiQueryMade'));

    await waitFor(() => expect(putBodies()).toHaveLength(2));
    logoutProbe.unmount();
  });
});

describe('useOnboarding — completion', () => {
  it.each(['mark', 'reopen'].flatMap(path => [
    { path, mode: 'missing both', confluenceEnabled: true, hasConfluencePat: false, selectedSpaces: [], done: 3 },
    { path, mode: 'missing PAT', confluenceEnabled: true, hasConfluencePat: false, selectedSpaces: ['DEV'], done: 4 },
    { path, mode: 'missing spaces', confluenceEnabled: true, hasConfluencePat: true, selectedSpaces: [], done: 4 },
    { path, mode: 'connected', confluenceEnabled: true, hasConfluencePat: true, selectedSpaces: ['DEV'], done: 5 },
    { path, mode: 'standalone', confluenceEnabled: false, hasConfluencePat: false, selectedSpaces: [], done: 3 },
    { path, mode: 'unfinished standalone', confluenceEnabled: false, hasConfluencePat: false, selectedSpaces: [], done: 2 },
  ]))('uses the live checklist on $path after a mode change: $mode', async ({
    path, confluenceEnabled, hasConfluencePat, selectedSpaces, done,
  }) => {
    const replay = path === 'reopen';
    const marks = { dismissed: replay, shortcutsModalViewed: replay, firstAiQueryMade: true, pageCreatedOrEdited: done !== 2 };
    const initial = settingsFixture({ confluenceEnabled: !confluenceEnabled });
    if (!replay) Object.assign(initial.onboardingState, marks);
    else initial.onboardingState.dismissed = true;
    const server = serve(settingsFixture({ confluenceEnabled, hasConfluencePat, selectedSpaces }, marks));
    const { wrapper, queryClient } = harness(initial);
    const { result } = renderHook(() => ({
      session: useGuideSession()!, guide: useOnboarding({ trackCompletion: true }),
    }), { wrapper });
    await act(async () => {
      if (replay) result.current.session.reopen();
      else result.current.session.markComplete('shortcutsModalViewed');
    });
    const total = confluenceEnabled ? 5 : 3;
    const complete = done === total;
    await waitFor(() => {
      expect(result.current.guide.steps).toHaveLength(total);
      expect(result.current.guide.completedCount).toBe(done);
      expect(result.current.guide.graduated).toBe(complete);
      expect(result.current.guide.replayed).toBe(replay);
    });
    expect(result.current.guide.visible).toBe(replay || !complete);
    expect(server.onboardingState.completedAt != null).toBe(complete);
    expect(server.onboardingState.dismissed).toBe(complete && !replay);
    expect(putBodies()).toMatchObject([
      { onboardingState: replay ? { dismissed: false } : { shortcutsModalViewed: true } },
      ...(complete ? [{ onboardingState: { guideAction: { kind: 'completion' } } }] : []),
    ]);
    expect(queryClient.getQueryData(['settings'])).toMatchObject({ confluenceEnabled: !confluenceEnabled });
  });

  it.each(['ordinary', 'replay'])('rechecks live eligibility at the %s completion preflight', async path => {
    const marks = { firstAiQueryMade: true, shortcutsModalViewed: true, pageCreatedOrEdited: true };
    const server = settingsFixture({ confluenceEnabled: false }, { ...marks, dismissed: path === 'replay' });
    const { wrapper, queryClient } = harness(path === 'ordinary' ? structuredClone(server) : settingsFixture({}, { dismissed: true }));
    let reads = 0;
    apiFetchMock.mockImplementation((_path, init) => {
      if (init.body) return applyGuidePatch(server, init.body);
      if (++reads === (path === 'ordinary' ? 1 : 3)) server.confluenceEnabled = true;
      return structuredClone(server);
    });
    const { result } = renderHook(() => ({
      session: useGuideSession()!, guide: useOnboarding({ trackCompletion: true }),
    }), { wrapper });
    if (path === 'replay') act(() => result.current.session.reopen());
    await waitFor(() => {
      expect(result.current.guide.steps).toHaveLength(5);
      expect(result.current.guide.completedCount).toBe(3);
      expect(result.current.guide.visible).toBe(true);
      expect(result.current.guide.replayed).toBe(path === 'replay');
    });
    expect(server.onboardingState.completedAt).toBeNull();
    expect(putBodies()).toHaveLength(path === 'ordinary' ? 0 : 1);
    server.selectedSpaces = ['OPS'];
    server.hasConfluencePat = true;
    act(() => queryClient.setQueryData(['settings'], structuredClone(server)));
    await waitFor(() => expect(result.current.guide.graduated).toBe(true));
    expect(server.onboardingState.dismissed).toBe(path === 'ordinary');
  });

  it.each(['read', 'admission'].flatMap(at =>
    ['unchanged', 'mode', 'twice', 'lost', 'revoked', 'superseded'].map(change => ({ at, change })),
  ))('re-evaluates $change settings during completion $at without repeating a PUT', async ({ at, change }) => {
    const initial = settingsFixture({
      confluenceEnabled: change !== 'mode', hasConfluencePat: true, selectedSpaces: ['DEV'],
    }, { firstAiQueryMade: true, pageCreatedOrEdited: true, shortcutsModalViewed: true });
    const { wrapper } = harness(initial);
    const server = structuredClone(initial);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let reads = 0;
    let admissions = 0;
    async function pause(turn: number) {
      if (turn === 1) {
        entered.resolve();
        await release.promise;
      } else if (turn === 2 && change === 'twice') {
        second.resolve();
        await finish.promise;
      }
    }
    installGuideLocks(async (_, work) => {
      if (at === 'admission') await pause(++admissions);
      return work();
    });
    apiFetchMock.mockImplementation(async (_, init) => {
      if (init.body) {
        const patch = JSON.parse(init.body);
        if (patch.onboardingState) return applyGuidePatch(server, init.body);
        Object.assign(server, patch);
        return {};
      }
      const snapshot = structuredClone(server);
      if (init.headers && at === 'read') await pause(++reads);
      return snapshot;
    });
    const { result } = renderHook(() => {
      useClearCacheOnLogout();
      return { settings: useSettings(), update: useUpdateSettings(), guide: useOnboarding({ trackCompletion: true }) };
    }, { wrapper });
    await entered.promise;
    await act(async () => {
      if (change === 'mode') await result.current.update.mutateAsync({ confluenceEnabled: true });
      if (change === 'lost') server.selectedSpaces = [];
      await result.current.settings.refetch({ cancelRefetch: false, throwOnError: true });
      if (change === 'revoked') useAuthStore.getState().setAuth('renewed', reader);
      if (change === 'superseded') result.current.guide.dismiss();
      release.resolve();
    });
    if (change === 'twice') {
      await second.promise;
      await act(async () => {
        await result.current.settings.refetch({ throwOnError: true });
        finish.resolve();
      });
    }
    const expected = ['unchanged', 'mode', 'twice'].includes(change);
    if (expected) {
      await waitFor(() => expect(result.current.guide.graduated).toBe(true));
      expect(result.current.guide.completedCount).toBe(5);
      expect(server.onboardingState.dismissed).toBe(true);
    } else {
      if (change === 'superseded') await waitFor(() => expect(result.current.guide.dismissed).toBe(true));
      expect(server.onboardingState.completedAt).toBeNull();
    }
    const patches = putBodies() as Array<{ onboardingState?: { completedAt?: string } }>;
    expect(patches.filter(p => p.onboardingState?.completedAt)).toHaveLength(Number(expected));
    // Two preflights at most, then one confirmation; never re-admit a sent completion.
    if (at === 'read') expect(reads).toBeLessThanOrEqual(3);
    else expect(admissions).toBeLessThanOrEqual(3);
  });

  it('does not send a queued completion after Settings confirms more required steps', async () => {
    const marks = { firstAiQueryMade: true, shortcutsModalViewed: true, pageCreatedOrEdited: true };
    const initial = settingsFixture({ confluenceEnabled: false }, marks);
    const { wrapper, queryClient } = harness(initial);
    serve(initial);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    installGuideLocks(async (_, work) => {
      entered.resolve();
      await release.promise;
      return work();
    });
    const { result } = renderHook(() => useOnboarding({ trackCompletion: true }), { wrapper });
    await entered.promise;
    await act(async () => {
      queryClient.setQueryData(['settings'], settingsFixture({ confluenceEnabled: true }, marks));
      release.resolve();
    });
    await waitFor(() => expect(result.current.steps).toHaveLength(5));
    expect(result.current.visible).toBe(true);
    expect(result.current.graduated).toBe(false);
    expect(putBodies()).toEqual([]);
  });

  it.each(['ordinary', 'replay'].flatMap(path =>
    ['mode', 'unrelated', 'another'].map(save => ({ path, save })),
  ))('revalidates a completion overtaken by an unconfirmed save: $path, $save', async ({ path, save }) => {
    const replay = path === 'replay';
    const initial = settingsFixture({ confluenceEnabled: false }, {
      firstAiQueryMade: true, shortcutsModalViewed: true, pageCreatedOrEdited: true, dismissed: replay,
    });
    const server = structuredClone(initial);
    const { wrapper } = harness(initial);
    // A replay is admitted twice for its own choice before it completes.
    const turn = replay ? 3 : 1;
    const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    // The PUT is issued synchronously inside admission, so leaving it is
    // the exact moment at which a completion was either sent or withheld.
    const left = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let admissions = 0;
    installGuideLocks(async (_, work) => {
      const held = ++admissions - turn;
      if (held === 0 || (held === 1 && save === 'another')) {
        entered[held]!.resolve();
        await release[held]!.promise;
      }
      const result = await work();
      left[held]?.resolve();
      return result;
    });
    const confirm = Promise.withResolvers<void>();
    let confirming = 0;
    apiFetchMock.mockImplementation(async (_, init) => {
      if (init.body) {
        const patch = JSON.parse(init.body);
        if (patch.onboardingState) return applyGuidePatch(server, init.body);
        Object.assign(server, patch);
        return {};
      }
      if (!init.headers) {
        confirming++;
        await confirm.promise;
      }
      return structuredClone(server);
    });
    const { result } = renderHook(() => ({
      session: useGuideSession()!, update: useUpdateSettings(), guide: useOnboarding({ trackCompletion: true }),
    }), { wrapper });
    if (replay) act(() => result.current.session.reopen());
    await entered[0]!.promise;
    await act(async () => {
      await result.current.update.mutateAsync(save === 'mode' ? { confluenceEnabled: true } : { theme: 'paper' });
      release[0]!.resolve();
    });
    if (save === 'another') {
      await entered[1]!.promise;
      await act(async () => {
        await result.current.update.mutateAsync({ confluenceEnabled: true });
        release[1]!.resolve();
      });
    }
    const completions = () => (putBodies() as Array<{ onboardingState?: { completedAt?: string } }>)
      .filter(body => body.onboardingState?.completedAt);
    // The ordinary confirmation is still held: a completion that is still
    // earned must not wait for it, and one that is not must not be sent.
    await act(async () => left[save === 'mode' ? 0 : 1]!.promise);
    const settled = save === 'another' && replay ? 'failed' : replay ? 'ready' : 'idle';
    await waitFor(() => {
      expect(result.current.session.snapshot().state).toBe(settled);
      expect(result.current.guide.graduated).toBe(save === 'unrelated');
      // The repeated guide read already shows the steps the save added.
      if (save === 'mode') expect(result.current.guide.steps).toHaveLength(5);
    });
    expect(confirming).toBe(save === 'another' ? 2 : 1);
    expect(completions()).toHaveLength(Number(save === 'unrelated'));
    await act(async () => confirm.resolve());
    await waitFor(() => expect(result.current.guide.steps).toHaveLength(save === 'unrelated' ? 3 : 5));
    expect(result.current.guide.completedCount).toBe(3);
    expect(completions()).toHaveLength(Number(save === 'unrelated'));
    expect(server.onboardingState.completedAt != null).toBe(save === 'unrelated');
    expect(server.onboardingState.dismissed).toBe(save === 'unrelated' && !replay);
    expect(result.current.guide.visible).toBe(save !== 'unrelated' || replay);
  });

  it('records completedAt exactly once on the transition to all-complete, and retires the card', async () => {
    const marks = { firstAiQueryMade: true, shortcutsModalViewed: true, pageCreatedOrEdited: true };
    serve(settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, marks));
    const complete = settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
      firstAiQueryMade: true,
      shortcutsModalViewed: true,
      pageCreatedOrEdited: true,
    });
    const { queryClient, wrapper } = harness(
      settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
        firstAiQueryMade: true,
        shortcutsModalViewed: true,
      }),
    );
    const { result, rerender } = renderHook(() => useOnboarding({ trackCompletion: true }), {
      wrapper,
    });
    expect(result.current.allComplete).toBe(false);
    expect(putBodies()).toEqual([]);

    act(() => {
      queryClient.setQueryData(['settings'], complete);
    });

    await waitFor(() => expect(putBodies()).toHaveLength(1));
    const [body] = putBodies() as [{ onboardingState: { completedAt: string; dismissed: boolean } }];
    expect(typeof body.onboardingState.completedAt).toBe('string');
    // Graduation retires the card in the same write; the User Menu can bring
    // it back, and `completedAt` is then never rewritten.
    expect(body.onboardingState.dismissed).toBe(true);
    expect(toastSuccess).not.toHaveBeenCalled();

    rerender();
    await Promise.resolve();
    expect(putBodies()).toHaveLength(1);
  });

  /**
   * The ref half of the graduation guard, on its own.
   *
   * A bare `rerender()` cannot reach it — every dependency is unchanged, so
   * the effect never re-runs and the assertion passes with the ref deleted.
   * This drives a real second invocation: `allComplete` genuinely leaves and
   * re-enters while the write is still out and `completedAt` is therefore
   * still null on the server, which is the window (React StrictMode's dev
   * double-invoke is the other) the ref exists for.
   */
  it('records completedAt once even when all-complete is re-entered before the write lands', async () => {
    // The PUT never settles, so nothing can invalidate the guard for us.
    const pending = Promise.withResolvers<void>();
    const base = { hasConfluencePat: true, selectedSpaces: ['ENG'] };
    const marks = {
      firstAiQueryMade: true,
      shortcutsModalViewed: true,
      pageCreatedOrEdited: true,
    };
    apiFetchMock.mockResolvedValueOnce(settingsFixture(base, marks)).mockReturnValue(pending.promise);
    const { queryClient, wrapper } = harness(settingsFixture(base, marks));
    const { result } = renderHook(() => useOnboarding({ trackCompletion: true }), { wrapper });

    await waitFor(() => expect(putBodies()).toHaveLength(1));

    act(() => {
      queryClient.setQueryData(
        ['settings'],
        // Earned flags cannot regress, but the user can deselect spaces.
        settingsFixture({ ...base, selectedSpaces: [] }, marks),
      );
    });
    // The observer notification is batched, so the effect has genuinely re-run
    // on a false `allComplete` before the second write goes back to true.
    await waitFor(() => expect(result.current.allComplete).toBe(false));
    act(() => {
      queryClient.setQueryData(['settings'], settingsFixture(base, marks));
    });
    await waitFor(() => expect(result.current.allComplete).toBe(true));

    expect(putBodies()).toHaveLength(1);
  });

  it('never overwrites a completedAt that is already set', async () => {
    apiFetchMock.mockResolvedValue({});
    const { wrapper } = harness(
      settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
        firstAiQueryMade: true,
        shortcutsModalViewed: true,
        pageCreatedOrEdited: true,
        completedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    const { result } = renderHook(() => useOnboarding({ trackCompletion: true }), { wrapper });

    expect(result.current.allComplete).toBe(true);
    await Promise.resolve();
    expect(putBodies()).toEqual([]);
  });

  it('does not record completedAt from a hook instance that is not tracking it', async () => {
    apiFetchMock.mockResolvedValue({});
    const { wrapper } = harness(
      settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
        firstAiQueryMade: true,
        shortcutsModalViewed: true,
        pageCreatedOrEdited: true,
      }),
    );
    renderHook(() => useOnboarding(), { wrapper });

    await Promise.resolve();
    expect(putBodies()).toEqual([]);
  });

  /**
   * A standalone user can finish (#1623). Graduation counts against
   * `steps.length`, so the three stored milestones are the whole list — a
   * check against a hardcoded five would strand these users one step short of
   * a congratulation they can never reach, forever.
   */
  it('graduates a standalone user on the three steps their list has, exactly once', async () => {
    const standalone = { confluenceEnabled: false };
    const marks = {
      firstAiQueryMade: true,
      shortcutsModalViewed: true,
      pageCreatedOrEdited: true,
    };
    serve(settingsFixture(standalone, marks));
    const { queryClient, wrapper } = harness(
      settingsFixture({ confluenceEnabled: false }, { ...marks, pageCreatedOrEdited: false }),
    );
    const { result, rerender } = renderHook(() => useOnboarding({ trackCompletion: true }), {
      wrapper,
    });
    expect(result.current.steps).toHaveLength(3);
    expect(result.current.allComplete).toBe(false);

    act(() => {
      queryClient.setQueryData(['settings'], settingsFixture({ confluenceEnabled: false }, marks));
    });

    await waitFor(() => expect(putBodies()).toHaveLength(1));
    const [body] = putBodies() as [{ onboardingState: { completedAt: string } }];
    expect(typeof body.onboardingState.completedAt).toBe('string');

    rerender();
    await Promise.resolve();
    expect(putBodies()).toHaveLength(1);
  });
});

describe('ordered guide reconciliation', () => {
  it.each(['current', 'moved', 'stale read'])('distinguishes a dismissal acknowledgement from takeover: %s', async scenario => {
    const server = settingsFixture();
    const a = harness(structuredClone(server));
    const b = harness(structuredClone(server));
    const first = renderHook(useGuideSession, { wrapper: a.wrapper });
    const second = renderHook(useGuideSession, { wrapper: b.wrapper });
    const sent = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const before = structuredClone(server);
    let reads = 0;
    apiFetchMock.mockImplementation(async (_, init) => {
      if (init.body) {
        const receipt = applyGuidePatch(server, init.body);
        if ('dismissed' in receipt && receipt.dismissed) {
          sent.resolve();
          await acknowledge.promise;
        }
        return receipt;
      }
      if (++reads === 2) {
        reading.resolve();
        await finish.promise;
        if (scenario === 'stale read') return before;
      }
      return structuredClone(server);
    });
    act(() => first.result.current!.dismiss());
    await sent.promise;
    const session = second.result.current!;
    const focus = { cancelled: false, closed: true, visit: vi.fn(), cancel: vi.fn(() => session.releaseFocus(focus)) };
    act(() => session.reopen(focus));
    await reading.promise;
    if (scenario === 'moved') act(() => focus.cancel());
    await act(async () => acknowledge.resolve());
    await waitFor(() => expect(a.queryClient.getQueryData<SettingsResponse>(['settings'])?.onboardingState.dismissed).toBe(true));
    await act(async () => finish.resolve());
    if (scenario === 'stale read') {
      expect(session.snapshot().state).toBe('failed');
      expect(session.snapshot().focus).toBeUndefined();
      expect(putBodies()).toHaveLength(1);
      act(() => session.reopen());
    }
    await waitFor(() => expect(session.snapshot().state).toBe('ready'));
    expect(session.snapshot().focus).toBe(scenario === 'current' ? focus : undefined);
    expect(putBodies()).toMatchObject([
      { onboardingState: { dismissed: true, guideAction: { kind: 'recover' } } },
      { onboardingState: { dismissed: false, guideAction: { kind: 'choice', epoch: 1, order: 1 } } },
    ]);
    expect(server.onboardingState.dismissed).toBe(false);
  });

  it.each(['recovery', 'completion'].flatMap(kind =>
    ['before', 'during', 'after'].map(order => ({ kind, order })),
  ))('keeps a later open when its GET returns $order the earlier $kind continuation', async ({ kind, order }) => {
    const complete = kind === 'completion';
    const server = settingsFixture({ confluenceEnabled: false }, {
      firstAiQueryMade: complete, shortcutsModalViewed: complete, pageCreatedOrEdited: complete,
    });
    const a = harness(structuredClone(server));
    const b = harness(structuredClone(server));
    const first = renderHook(useGuideSession, { wrapper: a.wrapper }).result.current!;
    const second = renderHook(useGuideSession, { wrapper: b.wrapper }).result.current!;
    const pending = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const continuing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let reads = 0;
    let writes = 0;
    apiFetchMock.mockImplementation(async (_, init) => {
      if (!init.body) {
        if (++reads === 2) {
          reading.resolve();
          await resume.promise;
        }
        return structuredClone(server);
      }
      const receipt = applyGuidePatch(server, init.body);
      if (++writes === 1) {
        pending.resolve();
        await acknowledge.promise;
        return complete ? receipt : Response.json({ ...receipt, outcome: 'recovery_stale' }, { status: 409 });
      }
      if (writes === 2 && order !== 'before') {
        continuing.resolve();
        await finish.promise;
      }
      return receipt;
    });
    act(() => complete ? first.reopen() : first.dismiss());
    await pending.promise;
    const focus = { cancelled: false, closed: true, cancel: vi.fn(), visit: vi.fn() };
    act(() => second.reopen(focus));
    await reading.promise;
    if (order !== 'before') {
      await act(async () => acknowledge.resolve());
      await continuing.promise;
      expect(putBodies()[1]).toMatchObject({ onboardingState: { guideAction: { kind: complete ? 'completion' : 'recover' } } });
      if (order === 'after') await act(async () => finish.resolve());
    }
    await act(async () => resume.resolve());
    await waitFor(() => expect(second.snapshot().state).toBe('ready'));
    const winner = localStorage.getItem(`compendiq-guide:u:${guideUser}`);
    await act(async () => {
      acknowledge.resolve();
      finish.resolve();
    });
    expect(second.snapshot().focus).toBe(focus);
    expect(focus.cancel).not.toHaveBeenCalled();
    expect(localStorage.getItem(`compendiq-guide:u:${guideUser}`)).toBe(winner);
    expect(server.onboardingState.dismissed).toBe(false);
    expect(server.onboardingState.completedAt != null).toBe(complete);
    expect(putBodies()).toHaveLength(order === 'before' && !complete ? 2 : 3);
    expect(putBodies()[order === 'before' ? 1 : 2]).toMatchObject({ onboardingState: { dismissed: false } });
  });

  it.each(['pending', 'confirmed'])('does not mistake a different %s choice under a reused producer for a continuation', async kind => {
    const initial = settingsFixture();
    const { wrapper } = harness(initial);
    const session = renderHook(useGuideSession, { wrapper }).result.current!;
    const key = `compendiq-guide:u:${guideUser}`;
    const pending = (epoch: number) => JSON.stringify({ onboardingState: {
      dismissed: true, guideAction: { kind: 'recover', expectedUserId: guideUser,
        baseEpoch: epoch, attemptId: `${guideUser}:${epoch}:1:${crypto.randomUUID()}` },
    } });
    localStorage.setItem(key, JSON.stringify({ userId: guideUser, producer: 'same', pending: pending(0) }));
    const held = Promise.withResolvers<SettingsResponse>();
    apiFetchMock.mockReturnValueOnce(held.promise);
    act(() => session.reopen());
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce());
    const later = JSON.stringify({ userId: guideUser, producer: 'same', ...(kind === 'pending'
      ? { pending: pending(1) } : { fence: { epoch: 1, order: 1, automatic: false } }) });
    localStorage.setItem(key, later);
    await act(async () => held.resolve(initial));
    expect(session.snapshot().state).toBe('idle');
    expect(localStorage.getItem(key)).toBe(later);
    expect(putBodies()).toEqual([]);
  });

  it.each(['queue', 'admission', 'navigation'])('retires an older choice on producer takeover during %s', async stage => {
    const initial = settingsFixture();
    const server = structuredClone(initial);
    const a = harness(structuredClone(initial));
    const b = harness(structuredClone(initial));
    const first = renderHook(useGuideSession, { wrapper: a.wrapper });
    const second = renderHook(useGuideSession, { wrapper: b.wrapper });
    const held = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    let defer = true;
    installGuideLocks(async (_, work) => {
      if (stage === 'admission' && defer) {
        defer = false;
        arrived.resolve();
        await held.promise;
      }
      return work();
    });
    apiFetchMock.mockImplementation(async (_, init) => {
      if (!init.body) return structuredClone(server);
      if (JSON.parse(init.body).onboardingState.shortcutsModalViewed) {
        arrived.resolve();
        await held.promise;
      }
      return applyGuidePatch(server, init.body);
    });
    const deferred = first.result.current!.prepareReopen();
    if (stage !== 'navigation') {
      act(() => {
        if (stage === 'queue') first.result.current!.markComplete('shortcutsModalViewed');
        first.result.current!.reopen();
      });
      await arrived.promise;
    }
    act(() => second.result.current!.dismiss());
    await waitFor(() => expect(b.queryClient.getQueryData<SettingsResponse>(['settings'])?.onboardingState.dismissed).toBe(true));
    const winner = localStorage.getItem(`compendiq-guide:u:${guideUser}`);
    await act(async () => {
      if (stage === 'navigation') deferred();
      held.resolve();
    });
    await waitFor(() => expect(first.result.current!.snapshot().state).toBe('idle'));
    expect(localStorage.getItem(`compendiq-guide:u:${guideUser}`)).toBe(winner);
    expect(server.onboardingState.dismissed).toBe(true);
    expect(putBodies()).toHaveLength(stage === 'queue' ? 2 : 1);
    act(() => first.result.current!.reopen());
    await waitFor(() => expect(first.result.current!.snapshot().state).toBe('ready'));
    expect(server.onboardingState.dismissed).toBe(false);
    expect(server.onboardingState.shortcutsModalViewed).toBe(stage === 'queue');
    expect(server.guideStamp).toMatchObject({ epoch: 1, order: 1 });
  });

  it('accepts a fresh choice after an uncertain save followed by another producer’s dismissal', async () => {
    const initial = settingsFixture({}, { dismissed: true });
    const server = serve(initial);
    const first = renderHook(useGuideSession, { wrapper: harness(structuredClone(initial)).wrapper });
    const b = harness(structuredClone(initial));
    const second = renderHook(useGuideSession, { wrapper: b.wrapper });
    apiFetchMock.mockResolvedValueOnce(initial).mockRejectedValueOnce(new Error('offline'));
    act(() => first.result.current!.reopen());
    await waitFor(() => expect(first.result.current!.snapshot().state).toBe('failed'));
    act(() => second.result.current!.dismiss());
    await waitFor(() => expect(b.queryClient.getQueryData<SettingsResponse>(['settings'])?.guideStamp?.epoch).toBe(1));
    act(() => first.result.current!.reopen());
    await waitFor(() => expect(first.result.current!.snapshot().state).toBe('ready'));
    expect(server.onboardingState.dismissed).toBe(false);
    expect(putBodies()).toMatchObject([
      { onboardingState: { guideAction: { kind: 'recover' } } },
      { onboardingState: { guideAction: { kind: 'recover' } } },
      { onboardingState: { guideAction: { kind: 'choice', epoch: 1, order: 1 } } },
    ]);
  });

  it.each(['before', 'after'])('preserves the mode confirmation when a delayed guide GET finishes %s it', async order => {
    const standalone = settingsFixture({ confluenceEnabled: false });
    const { wrapper, queryClient } = harness(standalone);
    const view = renderHook(() => ({
      settings: useSettings(), update: useUpdateSettings(), session: useGuideSession()!,
    }), { wrapper });
    const mark = Promise.withResolvers<SettingsResponse>();
    const mode = Promise.withResolvers<SettingsResponse>();
    const marked = settingsFixture({ confluenceEnabled: false }, { shortcutsModalViewed: true });
    const enabled = settingsFixture({ confluenceEnabled: true }, { shortcutsModalViewed: true });
    apiFetchMock.mockResolvedValueOnce({}).mockReturnValueOnce(mark.promise)
      .mockResolvedValueOnce({}).mockReturnValueOnce(mode.promise);
    act(() => view.result.current.session.markComplete('shortcutsModalViewed'));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2));
    await act(async () => { await view.result.current.update.mutateAsync({ confluenceEnabled: true }); });
    const confirm = view.result.current.settings.refetch({ cancelRefetch: false, throwOnError: true });
    if (order === 'before') await act(async () => mark.resolve(marked));
    await act(async () => {
      mode.resolve(enabled);
      expect((await confirm).data?.confluenceEnabled).toBe(true);
    });
    if (order === 'after') await act(async () => mark.resolve(marked));
    expect(queryClient.getQueryData(['settings'])).toEqual(enabled);
    expect(apiFetchMock).toHaveBeenCalledTimes(4);
  });

  it.each(['refused', 'accepted'])('keeps the initial settings load live when a guide choice is %s', async outcome => {
    const { wrapper, queryClient } = harness(undefined);
    const initial = Promise.withResolvers<SettingsResponse>();
    const old = settingsFixture({}, { dismissed: true });
    const server = serve(old);
    apiFetchMock.mockReturnValueOnce(initial.promise);
    if (outcome === 'refused') apiFetchMock.mockResolvedValueOnce(old)
      .mockResolvedValueOnce(Response.json({ code: 'guide_future' }, { status: 409 }));
    const view = renderHook(() => ({ settings: useSettings(), session: useGuideSession()! }), { wrapper });
    act(() => view.result.current.session.reopen());
    await waitFor(() => expect(view.result.current.session.snapshot().state).toBe(outcome === 'refused' ? 'failed' : 'ready'));
    expect(queryClient.getQueryState(['settings'])?.fetchStatus).toBe('fetching');
    await act(async () => initial.resolve(old));
    await waitFor(() => expect(view.result.current.settings.isSuccess).toBe(true));
    expect(queryClient.getQueryData(['settings'])).toEqual(server);
    expect(queryClient.getQueryState(['settings'])?.fetchStatus).toBe('idle');
  });

  it('keeps a confirmation alive across route unmount but not across account reset', async () => {
    const { wrapper, queryClient } = harness(settingsFixture({}, { dismissed: true }));
    const { result } = renderHook(() => {
      useClearCacheOnLogout();
      return useGuideSession()!;
    }, { wrapper });
    const card = renderHook(() => useOnboarding(), { wrapper });
    const read = Promise.withResolvers<SettingsResponse>();
    const opened = settingsFixture({}, { firstAiQueryMade: true, dismissed: true });
    const server = serve(opened);
    const successor = settingsFixture({}, { dismissed: true });
    apiFetchMock.mockReturnValueOnce(read.promise);
    act(() => result.current.reopen());
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1));
    card.unmount();
    await act(async () => read.resolve(opened));
    await waitFor(() => expect(result.current.snapshot().state).toBe('ready'));
    expect(queryClient.getQueryData(['settings'])).toEqual(server);
    const other = renderHook(() => useOnboarding(), { wrapper });
    const confirming = Promise.withResolvers<SettingsResponse>();
    apiFetchMock.mockReset().mockReturnValueOnce(confirming.promise).mockResolvedValueOnce(successor);
    act(() => result.current.reopen());
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1));
    act(() => useAuthStore.getState().setAuth('other', { ...reader, id: '2' }));
    await act(async () => confirming.resolve(opened));
    await waitFor(() => expect(other.result.current.dismissed).toBe(true));
    expect(queryClient.getQueryData(['settings'])).toEqual(successor);
  });

  it('keeps late progress ahead of retirement, without a second reopen', async () => {
    const server = settingsFixture({ confluenceEnabled: false }, {
      dismissed: true, pageCreatedOrEdited: true, firstAiQueryMade: true,
    });
    const saved = Promise.withResolvers<void>();
    apiFetchMock.mockImplementation(async (_path, init) => {
      if (init.method !== 'PUT') return structuredClone(server);
      const patch = JSON.parse(init.body).onboardingState;
      if (patch.dismissed === false) await saved.promise;
      return applyGuidePatch(server, init.body);
    });
    const { wrapper } = harness(structuredClone(server));
    const { result } = renderHook(() => {
      useOnboarding({ trackCompletion: true });
      return useGuideSession()!;
    }, { wrapper });
    act(() => result.current.reopen());
    await waitFor(() => expect(putBodies()).toHaveLength(1));
    await act(async () => {
      result.current.markComplete('shortcutsModalViewed');
      result.current.reopen();
      saved.resolve();
    });
    await waitFor(() => expect(result.current.snapshot().state).toBe('ready'));
    expect(putBodies()).toEqual([
      { onboardingState: { dismissed: false, guideAction: expect.objectContaining({ kind: 'recover' }) } },
      { onboardingState: { shortcutsModalViewed: true } },
      { onboardingState: { completedAt: expect.any(String), dismissed: true,
        guideAction: expect.objectContaining({ kind: 'completion' }) } },
    ]);
  });

  it.each(['wrong dismissal', 'missing dismissal', 'missing mark', 'read error'])(
    'requires a real confirmation (%s), then reads first on retry', async failure => {
      const original = settingsFixture({}, { dismissed: true, pageCreatedOrEdited: true });
      const saved = settingsFixture({ guideStamp: { ...initialStamp, epoch: 1 } }, { pageCreatedOrEdited: true });
      const wrong = structuredClone(saved);
      if (failure === 'wrong dismissal') wrong.onboardingState.dismissed = true;
      if (failure === 'missing dismissal') Reflect.deleteProperty(wrong.onboardingState, 'dismissed');
      if (failure === 'missing mark') wrong.onboardingState.pageCreatedOrEdited = false;
      const { wrapper } = harness(original);
      apiFetchMock.mockResolvedValueOnce(original).mockImplementationOnce((_path, init) =>
        applyGuidePatch(structuredClone(original), init.body));
      if (failure === 'read error') apiFetchMock.mockRejectedValueOnce(new Error('unavailable'));
      else apiFetchMock.mockResolvedValueOnce(wrong);
      apiFetchMock.mockResolvedValue(saved);
      const { result } = renderHook(useGuideSession, { wrapper });
      act(() => result.current!.reopen());
      await waitFor(() => expect(result.current!.snapshot().state).toBe('failed'));
      expect(toastError).not.toHaveBeenCalled();
      act(() => result.current!.reopen());
      await waitFor(() => expect(result.current!.snapshot().state).toBe('ready'));
      expect(apiFetchMock.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual(['GET', 'PUT', 'GET', 'GET']);
    },
  );

  it('does not graduate a legacy five-step response on the three stored flags alone', async () => {
    const legacy = settingsFixture({}, { pageCreatedOrEdited: true, firstAiQueryMade: true, shortcutsModalViewed: true });
    Reflect.deleteProperty(legacy, 'confluenceEnabled');
    serve(legacy);
    const { wrapper } = harness(undefined);
    const { result } = renderHook(useGuideSession, { wrapper });
    act(() => result.current!.reopen());
    await waitFor(() => expect(result.current!.snapshot().state).toBe('ready'));
    expect(putBodies()).toEqual([{ onboardingState: { dismissed: false, guideAction: expect.any(Object) } }]);
  });

  it.each(['read', 'write'])('lets later dismissal win during the replay %s', async stage => {
    const server = settingsFixture({}, { dismissed: true });
    const gate = Promise.withResolvers<void>();
    apiFetchMock.mockImplementation(async (_path, init) => {
      if (init.method === 'PUT') {
        const patch = JSON.parse(init.body).onboardingState;
        if (stage === 'write' && !patch.dismissed) await gate.promise;
        return applyGuidePatch(server, init.body);
      }
      if (stage === 'read') await gate.promise;
      return structuredClone(server);
    });
    const { wrapper, queryClient } = harness(undefined);
    const { result } = renderHook(useGuideSession, { wrapper });
    act(() => result.current!.reopen());
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(stage === 'read' ? 1 : 2));
    await act(async () => {
      result.current!.dismiss();
      gate.resolve();
    });
    await waitFor(() => expect(queryClient.getQueryData<SettingsResponse>(['settings'])?.onboardingState.dismissed).toBe(true));
    expect(putBodies()).toEqual([
      ...(stage === 'write' ? [{ onboardingState: { dismissed: false, guideAction: expect.any(Object) } }] : []),
      { onboardingState: { dismissed: true, guideAction: expect.any(Object) } },
    ]);
    expect(result.current!.snapshot().state).toBe('idle');
  });

  it('waits for earlier dismissal and fences a pre-save GET', async () => {
    const earlier = Promise.withResolvers<void>();
    const stale = Promise.withResolvers<SettingsResponse>();
    const { wrapper, queryClient } = harness(settingsFixture());
    const { result } = renderHook(useGuideSession, { wrapper });
    const server = serve(settingsFixture());
    apiFetchMock.mockImplementationOnce(async () => {
      await earlier.promise;
      return structuredClone(server);
    });
    act(() => {
      result.current!.dismiss();
    });
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1));
    act(() => result.current!.reopen());
    const old = queryClient.fetchQuery({ queryKey: ['settings'], queryFn: () => stale.promise }).catch(() => undefined);
    await act(async () => earlier.resolve());
    await waitFor(() => expect(result.current!.snapshot().state).toBe('ready'));
    stale.resolve(settingsFixture({}, { dismissed: true }));
    await old;
    expect(putBodies()).toEqual([{ onboardingState: { dismissed: false, guideAction: expect.any(Object) } }]);
    expect(queryClient.getQueryData<SettingsResponse>(['settings'])?.onboardingState.dismissed).toBe(false);
  });

  it.each(['read', 'mark', 'write', 'confirmation'].flatMap(stage =>
    ['switch', 'relogin'].flatMap(transition => [true, false].map(reject => ({ stage, transition, reject }))),
  ))('isolates stale $stage after $transition (rejected: $reject)', async ({ stage, transition, reject }) => {
    const { wrapper, queryClient } = harness(undefined);
    const { result } = renderHook(() => {
      useClearCacheOnLogout();
      return useGuideSession()!;
    }, { wrapper });
    const pending = Promise.withResolvers<unknown>();
    const next = Promise.withResolvers<unknown>();
    if (stage === 'write' || stage === 'confirmation') apiFetchMock.mockResolvedValueOnce(settingsFixture({}, { dismissed: true }));
    if (stage === 'confirmation') apiFetchMock.mockImplementationOnce((_path, init) =>
      applyGuidePatch(settingsFixture({}, { dismissed: true }), init.body));
    apiFetchMock.mockReturnValueOnce(pending.promise).mockReturnValueOnce(next.promise);
    const old = result.current;
    act(() => {
      if (stage === 'mark') old.markComplete('pageCreatedOrEdited');
      else old.reopen();
    });
    await waitFor(() => expect(apiFetchMock.mock.results.at(-1)?.value).toBe(pending.promise));
    const count = apiFetchMock.mock.calls.length;
    const signal = apiFetchMock.mock.calls.at(-1)![1].signal;
    act(() => {
      if (transition === 'relogin') useAuthStore.getState().clearAuth();
      useAuthStore.getState().setAuth('next', transition === 'switch' ? { ...reader, id: '2' } : reader);
    });
    if (stage === 'read' || stage === 'confirmation') expect(signal.aborted).toBe(true);
    else expect(signal).toBeUndefined();
    await act(async () => {
      result.current.markComplete('pageCreatedOrEdited');
      old.markComplete('firstAiQueryMade');
      old.reopen();
      if (reject) pending.reject(new Error('obsolete'));
      else pending.resolve(settingsFixture({}, { dismissed: true }));
    });
    await act(async () => result.current.markComplete('pageCreatedOrEdited'));
    expect(apiFetchMock).toHaveBeenCalledTimes(count + 1);
    expect(queryClient.getQueryData(['settings'])).toBeUndefined();
    expect(result.current.snapshot().state).toBe('idle');
    expect(toastError).not.toHaveBeenCalled();
    next.resolve({});
  });
});
