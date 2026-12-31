/**
 * The Getting Started checklist (#1402, phase 2/3).
 *
 * Mounted the way `PagesPage` mounts it and mocked only at the network
 * boundary, so these describe what a user can observe.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SettingsResponse } from '@compendiq/contracts';
import { applyGuidePatch, guideUser, initialStamp, installGuideLocks, serveGuide } from '../../guide-test-utils';
import { OnboardingChecklistCard } from './OnboardingChecklistCard';
import { useKeyboardShortcutsStore } from '../../stores/keyboard-shortcuts-store';
import { useAuthStore } from '../../stores/auth-store';
import { useClearCacheOnLogout } from '../../shared/hooks/useClearCacheOnLogout';
import { useGuideSession, type GuideSession } from '../../shared/hooks/use-onboarding';
import { UserMenu } from '../../shared/components/layout/UserMenu';
import { KeyboardShortcutsModal } from '../../shared/components/layout/KeyboardShortcutsModal';
import { CONFLUENCE_SETTINGS_PATH, SPACES_SETTINGS_PATH } from '../../shared/lib/routes';

const apiFetchMock = vi.fn();
vi.mock('../../shared/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

function settingsFixture(
  overrides: Partial<SettingsResponse> = {},
  onboarding: Partial<SettingsResponse['onboardingState']> = {},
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

function renderCard(
  settings: SettingsResponse | undefined,
  onDismissed?: () => void,
  afterCard?: ReactNode,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  if (settings) queryClient.setQueryData(['settings'], settings);
  const result = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <OnboardingChecklistCard onDismissed={onDismissed} />
        {afterCard}
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...result, queryClient };
}

/**
 * A settings endpoint that behaves like phase 1's: `GET` answers the current
 * row and `PUT` merges `onboardingState` into it, top level by top-level key.
 *
 * The graduation tests below turn on what the invalidation REFETCH brings
 * back, so a mock that answered `{}` (or a frozen fixture) would be testing the
 * stub rather than the card.
 */
function serveSettings(initial: SettingsResponse) {
  let current = structuredClone(initial);
  apiFetchMock.mockImplementation((path: string, init?: { method?: string; body?: string }) => {
    if (path !== '/settings') return Promise.resolve({});
    if (init?.method === 'PUT') {
      return Promise.resolve(applyGuidePatch(current, init.body!));
    }
    return Promise.resolve(current);
  });
  /** Move the served row on, for a milestone that landed somewhere else. */
  return (next: SettingsResponse) => {
    current = structuredClone(next);
  };
}

function settingsPuts() {
  return apiFetchMock.mock.calls.filter(
    ([path, init]) =>
      path === '/settings' && (init as { method?: string } | undefined)?.method === 'PUT',
  );
}

beforeEach(() => {
  localStorage.clear();
  installGuideLocks();
  serveGuide(apiFetchMock);
  useAuthStore.getState().setAuth('test', { id: guideUser, username: 'reader', role: 'user' });
  apiFetchMock.mockReset();
  apiFetchMock.mockResolvedValue({});
  mockNavigate.mockReset();
  useKeyboardShortcutsStore.setState({ isOpen: false });
});

afterEach(() => {
  useAuthStore.getState().clearAuth();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('OnboardingChecklistCard — presence', () => {
  it('renders nothing while settings are still loading', () => {
    apiFetchMock.mockReturnValue(new Promise(() => {}));
    renderCard(undefined);
    expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument();
  });

  it('renders nothing at all — not even a collapsed sliver — once dismissed', () => {
    renderCard(settingsFixture({}, { dismissed: true }));
    expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument();
  });

  it('is a labelled section for a user with steps outstanding', () => {
    renderCard(settingsFixture());
    const card = screen.getByTestId('onboarding-checklist');
    expect(card.tagName).toBe('SECTION');
    expect(card).toHaveAccessibleName(/getting started/i);
  });
});

describe('OnboardingChecklistCard — steps', () => {
  it('renders the five milestones with their completion state', () => {
    renderCard(
      settingsFixture({ hasConfluencePat: true }, { shortcutsModalViewed: true }),
    );

    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    expect(screen.getByTestId('onboarding-step-connect-confluence')).toHaveAttribute(
      'data-complete',
      'true',
    );
    expect(screen.getByTestId('onboarding-step-shortcuts')).toHaveAttribute(
      'data-complete',
      'true',
    );
    expect(screen.getByTestId('onboarding-step-select-spaces')).toHaveAttribute(
      'data-complete',
      'false',
    );
    expect(screen.getByTestId('onboarding-step-ask-ai')).toHaveAttribute('data-complete', 'false');
    expect(screen.getByTestId('onboarding-step-create-page')).toHaveAttribute(
      'data-complete',
      'false',
    );
  });

  it('states progress in words, not colour alone', () => {
    renderCard(settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }));
    expect(screen.getByTestId('onboarding-progress')).toHaveTextContent('2 of 5 done');
  });

  /**
   * Standalone mode (#1623). The two Confluence rows are gone rather than
   * checked off: nothing on this card may send a user who switched the
   * integration off to connect an account or pick spaces, and a pre-ticked row
   * would credit them with work they never did.
   */
  it('renders three milestones, and no Confluence rows, when the integration is off', () => {
    renderCard(settingsFixture({ confluenceEnabled: false }));

    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.queryByTestId('onboarding-step-connect-confluence')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-select-spaces')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-cta-connect-confluence')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-cta-select-spaces')).not.toBeInTheDocument();
    expect(screen.getByTestId('onboarding-step-ask-ai')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-progress')).toHaveTextContent('0 of 3 done');
  });

  it('names the state of each step for a screen reader, not only with a glyph', () => {
    renderCard(settingsFixture({ hasConfluencePat: true }));
    expect(screen.getByTestId('onboarding-step-connect-confluence')).toHaveTextContent('Done');
  });

  it('offers a CTA only for the steps still outstanding', () => {
    renderCard(settingsFixture({ hasConfluencePat: true }));
    expect(screen.queryByTestId('onboarding-cta-connect-confluence')).not.toBeInTheDocument();
    expect(screen.getByTestId('onboarding-cta-select-spaces')).toBeInTheDocument();
  });

  // "Connect" and "New page" are meaningless to a reader browsing by control;
  // the row title is the missing half and DOM proximity does not supply it.
  it('describes each CTA with the milestone its row names', () => {
    renderCard(settingsFixture());
    expect(screen.getByTestId('onboarding-cta-connect-confluence')).toHaveAccessibleDescription(
      'Connect your Confluence account',
    );
    expect(screen.getByTestId('onboarding-cta-create-page')).toHaveAccessibleDescription(
      'Create or edit a page',
    );
    // …without borrowing it as the name (WCAG 2.5.3: the visible label is the
    // name, so "Connect" still matches a voice command).
    expect(screen.getByTestId('onboarding-cta-connect-confluence')).toHaveAccessibleName(
      'Connect',
    );
  });

  /**
   * The shortcuts CTA is the one that acts in place, and it completes its own
   * step: opening the modal marks `shortcutsModalViewed`. Removing the button
   * the user is still standing on strands their focus — the modal then has
   * nothing to restore to on close and it falls to `<body>`.
   */
  it('keeps a CTA the user just pressed, so its completion does not strand focus', async () => {
    const { queryClient } = renderCard(settingsFixture());
    const cta = screen.getByTestId('onboarding-cta-shortcuts');
    cta.focus();
    fireEvent.click(cta);

    act(() => {
      queryClient.setQueryData(
        ['settings'],
        settingsFixture({ hasConfluencePat: true }, { shortcutsModalViewed: true }),
      );
    });

    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-shortcuts')).toHaveAttribute(
        'data-complete',
        'true',
      ),
    );
    expect(screen.getByTestId('onboarding-cta-shortcuts')).toBe(document.activeElement);
    // A step that completed without the user pressing its CTA still loses it.
    expect(screen.queryByTestId('onboarding-cta-connect-confluence')).not.toBeInTheDocument();
  });
});

describe('OnboardingChecklistCard — CTAs', () => {
  it('sends the Confluence step to the Confluence settings panel', () => {
    renderCard(settingsFixture());
    fireEvent.click(screen.getByTestId('onboarding-cta-connect-confluence'));
    expect(mockNavigate).toHaveBeenCalledWith(CONFLUENCE_SETTINGS_PATH);
  });

  it('sends the spaces step to the spaces panel', () => {
    renderCard(settingsFixture());
    fireEvent.click(screen.getByTestId('onboarding-cta-select-spaces'));
    expect(mockNavigate).toHaveBeenCalledWith(SPACES_SETTINGS_PATH);
  });

  // `/ai` rather than the dock: the dock is a tab on an open article, and the
  // checklist lives on the overview where no article is open.
  it('sends the AI step to the assistant route', () => {
    renderCard(settingsFixture());
    fireEvent.click(screen.getByTestId('onboarding-cta-ask-ai'));
    expect(mockNavigate).toHaveBeenCalledWith('/ai');
  });

  it('opens the shortcuts modal in place rather than navigating', () => {
    renderCard(settingsFixture());
    fireEvent.click(screen.getByTestId('onboarding-cta-shortcuts'));
    expect(useKeyboardShortcutsStore.getState().isOpen).toBe(true);
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('sends the page step to the new-page form', () => {
    renderCard(settingsFixture());
    fireEvent.click(screen.getByTestId('onboarding-cta-create-page'));
    expect(mockNavigate).toHaveBeenCalledWith('/pages/new');
  });
});

describe('settled guide display across credential publications', () => {
  it.each(['Connect', 'All done', 'reopened All done'])('preserves %s and the actual focused node only within the account', async kind => {
    const completed = kind !== 'Connect';
    const initial = settingsFixture({ confluenceEnabled: false }, {
      firstAiQueryMade: completed, pageCreatedOrEdited: completed, shortcutsModalViewed: completed,
    });
    const server = serveSettings(completed ? initial : settingsFixture());
    let session: GuideSession;
    function Guard() {
      useClearCacheOnLogout();
      session = useGuideSession()!;
      return null;
    }
    const { queryClient } = renderCard(initial, undefined, <Guard />);
    if (completed) {
      await waitFor(() => expect(queryClient.getQueryData<SettingsResponse>(['settings'])?.onboardingState.dismissed).toBe(true));
      expect(screen.getByTestId('onboarding-complete')).toBeVisible();
    }
    if (kind !== 'All done') {
      act(() => session.reopen());
      await waitFor(() => expect(session.snapshot().state).toBe('ready'));
    }
    const control = await screen.findByRole('button', { name: completed ? 'Dismiss guide' : 'Connect' });
    control.focus();
    const blur = vi.fn();
    control.addEventListener('blur', blur);
    const focus = vi.spyOn(control, 'focus');
    const calls = apiFetchMock.mock.calls.length;
    const user = useAuthStore.getState().user!;
    for (const token of ['renewed', 'renewed']) {
      const origin = session!;
      await act(async () => useAuthStore.getState().setAuth(token, user));
      expect(origin.signal.aborted).toBe(true);
      expect(session!.snapshot().state).toBe('idle');
      expect(control).toHaveFocus();
      expect(blur).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
      expect(screen.getByTestId('onboarding-progress')).toHaveTextContent(completed ? '3 of 3' : '0 of 5');
      if (completed) expect(screen.getByTestId('onboarding-complete')).toBeVisible();
      expect(apiFetchMock).toHaveBeenCalledTimes(calls);
    }
    const other = { ...user, id: '00000000-0000-4000-8000-000000000002' };
    server(settingsFixture({ confluenceEnabled: false, guideStamp: { ...initialStamp, userId: other.id } }));
    await act(async () => useAuthStore.getState().setAuth('other', other));
    await waitFor(() => expect(screen.getByTestId('onboarding-progress')).toHaveTextContent('0 of 3'));
    expect(screen.queryByTestId('onboarding-complete')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
    server(settingsFixture({ confluenceEnabled: false }));
    await act(async () => useAuthStore.getState().setAuth('return', user));
    expect(await screen.findByTestId('onboarding-progress')).toHaveTextContent('0 of 3');
    expect(screen.queryByTestId('onboarding-complete')).toBeNull();
  });
});

describe('OnboardingChecklistCard — dismissal', () => {
  it.each(['success', 'failure'])('drops an optimistic dismissal and ignores late %s on same-account replacement', async outcome => {
    function Guard() {
      useClearCacheOnLogout();
      return null;
    }
    const current = settingsFixture();
    const pending = Promise.withResolvers<void>();
    apiFetchMock.mockImplementation(async (_, init) => {
      if (!init.body) return current;
      await pending.promise;
      if (outcome === 'failure') throw new Error('late');
      return applyGuidePatch(structuredClone(current), init.body);
    });
    const { queryClient } = renderCard(current, undefined, <><Guard /><input aria-label="Search" /></>);
    const button = screen.getByTestId('onboarding-dismiss');
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(settingsPuts()).toHaveLength(1));
    expect(screen.queryByTestId('onboarding-checklist')).toBeNull();
    const search = screen.getByRole('textbox');
    search.focus();
    act(() => useAuthStore.getState().setAuth('test', useAuthStore.getState().user!));
    expect(screen.getByTestId('onboarding-dismiss')).toBeVisible();
    await act(async () => pending.resolve());
    expect(search).toHaveFocus();
    expect(queryClient.getQueryData(['settings'])).toBe(current);
    expect(apiFetchMock).toHaveBeenCalledTimes(2);
  });

  it('hides itself and persists the dismissal', async () => {
    serveSettings(settingsFixture());
    renderCard(settingsFixture());
    fireEvent.click(screen.getByTestId('onboarding-dismiss'));

    await waitFor(() =>
      expect(JSON.parse((settingsPuts()[0]![1] as { body: string }).body)).toEqual({
        onboardingState: { dismissed: true, guideAction: expect.objectContaining({ kind: 'recover' }) },
      }),
    );
  });

  it('names the control by its action', () => {
    renderCard(settingsFixture());
    expect(screen.getByTestId('onboarding-dismiss')).toHaveAccessibleName('Dismiss guide');
  });

  /**
   * The card removes itself while the user's focus is on its button, which
   * drops focus to `<body>` — the `RetrievalTab` Retry failure CLAUDE.md
   * records. The card cannot rehome focus itself (the target goes with it), so
   * it reports the removal and `PagesPage` moves focus to the Library heading.
   */
  it('reports the removal once the dismissal has actually taken the card away', async () => {
    serveSettings(settingsFixture());
    const onDismissed = vi.fn();
    renderCard(settingsFixture(), onDismissed);

    screen.getByTestId('onboarding-dismiss').focus();
    fireEvent.click(screen.getByTestId('onboarding-dismiss'));

    // The card goes on the press, so the report — and `PagesPage`'s focus
    // rehome behind it — happens while the removal is what moved the focus,
    // not a round-trip later.
    await waitFor(() =>
      expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument(),
    );
    expect(onDismissed).toHaveBeenCalledTimes(1);
  });

  /**
   * There is no pending state to render because there is no pending window:
   * the card leaves on the press. Waiting for the PUT and its refetch left the
   * button sitting there doing nothing, and each further press was another
   * write.
   */
  it('takes the card away on the press, and cannot be pressed twice', async () => {
    apiFetchMock.mockResolvedValueOnce(settingsFixture()).mockReturnValue(new Promise(() => {}));
    renderCard(settingsFixture());

    fireEvent.click(screen.getByTestId('onboarding-dismiss'));

    expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(settingsPuts()).toHaveLength(1);
  });

  /**
   * The optimistic hide is local, so it has to be released once the server
   * agrees — otherwise the User Menu's Reopen clears `dismissed` and the card
   * stays hidden anyway for the life of the mount.
   */
  it('comes back when the guide is reopened after a dismissal', async () => {
    serveSettings(settingsFixture());
    const { queryClient } = renderCard(settingsFixture());

    fireEvent.click(screen.getByTestId('onboarding-dismiss'));
    await waitFor(() =>
      expect(queryClient.getQueryData<SettingsResponse>(['settings'])?.onboardingState?.dismissed)
        .toBe(true),
    );
    expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument();

    // Reopening is a newer choice, not a stale read from before dismissal.
    act(() => {
      const saved = queryClient.getQueryData<SettingsResponse>(['settings'])!.guideStamp!;
      queryClient.setQueryData(['settings'], settingsFixture({ guideStamp: { ...saved, order: saved.order + 1 } }));
    });

    expect(await screen.findByTestId('onboarding-checklist')).toBeInTheDocument();
  });

  it('brings the card back when the dismissal fails — the guide is not silently lost', async () => {
    apiFetchMock.mockRejectedValue(new Error('Network down'));
    renderCard(settingsFixture());

    fireEvent.click(screen.getByTestId('onboarding-dismiss'));
    expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument();

    expect(await screen.findByTestId('onboarding-checklist')).toBeInTheDocument();
  });

  it('restores focus to Dismiss when a keyboard dismissal rolls back', async () => {
    let rejectDismissal: ((error: Error) => void) | undefined;
    apiFetchMock.mockImplementation((_path: string, init?: { method?: string }) => {
      if (init?.method === 'PUT') {
        return new Promise((_resolve, reject) => {
          rejectDismissal = reject;
        });
      }
      return Promise.resolve(settingsFixture());
    });
    const onDismissed = () => screen.getByTestId('dismissal-focus-target').focus();
    renderCard(
      settingsFixture(),
      onDismissed,
      <button type="button" data-testid="dismissal-focus-target">Library</button>,
    );

    const dismissButton = screen.getByTestId('onboarding-dismiss');
    dismissButton.focus();
    fireEvent.click(dismissButton);

    await waitFor(() =>
      expect(screen.getByTestId('dismissal-focus-target')).toHaveFocus(),
    );
    await waitFor(() => expect(rejectDismissal).toBeTypeOf('function'));
    await act(async () => rejectDismissal?.(new Error('Network down')));

    expect(await screen.findByTestId('onboarding-dismiss')).toHaveFocus();
  });

  it('does not steal focus back if the user moved on before a rollback', async () => {
    let rejectDismissal: ((error: Error) => void) | undefined;
    apiFetchMock.mockImplementation((_path: string, init?: { method?: string }) => {
      if (init?.method === 'PUT') {
        return new Promise((_resolve, reject) => {
          rejectDismissal = reject;
        });
      }
      return Promise.resolve(settingsFixture());
    });
    const onDismissed = () => screen.getByTestId('dismissal-focus-target').focus();
    renderCard(
      settingsFixture(),
      onDismissed,
      <>
        <button type="button" data-testid="dismissal-focus-target">Library</button>
        <button type="button" data-testid="new-focus-target">Search</button>
      </>,
    );

    const dismissButton = screen.getByTestId('onboarding-dismiss');
    dismissButton.focus();
    fireEvent.click(dismissButton);
    await waitFor(() =>
      expect(screen.getByTestId('dismissal-focus-target')).toHaveFocus(),
    );

    const newFocusTarget = screen.getByTestId('new-focus-target');
    newFocusTarget.focus();
    await waitFor(() => expect(rejectDismissal).toBeTypeOf('function'));
    await act(async () => rejectDismissal?.(new Error('Network down')));

    await screen.findByTestId('onboarding-checklist');
    expect(newFocusTarget).toHaveFocus();
  });
});

describe('OnboardingChecklistCard — graduation', () => {
  const allDone = settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
    firstAiQueryMade: true,
    shortcutsModalViewed: true,
    pageCreatedOrEdited: true,
  });

  /**
   * The congratulation is an addition, not a replacement. Discarding the list
   * on the graduating render also discarded any CTA the user had activated —
   * and `shortcuts` is the one step completable in place, so when it is the
   * fifth the modal it opened was left with nothing to restore focus to.
   */
  it('shows a completion state when the last step lands, above the checked list', async () => {
    const almost = settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
      firstAiQueryMade: true,
      shortcutsModalViewed: true,
    });
    const serve = serveSettings(almost);
    const { queryClient } = renderCard(almost);
    expect(screen.queryByTestId('onboarding-complete')).not.toBeInTheDocument();

    act(() => {
      serve(allDone);
      queryClient.setQueryData(['settings'], allDone);
    });

    await screen.findByTestId('onboarding-complete');
    expect(screen.getByTestId('onboarding-status')).toHaveAttribute('role', 'status');
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    // Nothing left to do, so nothing left to press.
    expect(screen.queryByTestId('onboarding-cta-create-page')).not.toBeInTheDocument();
  });

  /**
   * A live region announces a CHANGE to its content, so it has to be in the
   * accessibility tree before the content arrives. Mounted together with its
   * text it is announced inconsistently at best — and in the arrive-already-
   * complete flow below it would be present on the very first paint, which is
   * never announced.
   */
  it('keeps the live region mounted before there is anything to announce', () => {
    renderCard(settingsFixture());
    const region = screen.getByTestId('onboarding-status');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
  });

  /**
   * `shortcuts` is the only milestone completable without leaving `/`, so it is
   * the only one that can be the FIFTH step pressed from this card. Its CTA
   * must survive the render that graduates the user, or Radix restores focus on
   * dialog close to a detached node and it falls to `<body>`.
   */
  it('keeps an activated CTA through the graduation it triggered', async () => {
    const almost = settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
      firstAiQueryMade: true,
      pageCreatedOrEdited: true,
    });
    const serve = serveSettings(almost);
    const { queryClient } = renderCard(almost);

    const cta = screen.getByTestId('onboarding-cta-shortcuts');
    cta.focus();
    fireEvent.click(cta);
    expect(useKeyboardShortcutsStore.getState().isOpen).toBe(true);

    act(() => {
      serve(allDone);
      queryClient.setQueryData(['settings'], allDone);
    });

    await screen.findByTestId('onboarding-complete');
    expect(screen.getByTestId('onboarding-cta-shortcuts')).toBe(document.activeElement);
  });

  /**
   * Pressing Dismiss on the congratulation used to clear `celebrating` while
   * `dismissed` was still false a round-trip away, so the card fell back to the
   * fully-checked five-row list — the user closed a congratulation and got a
   * checklist.
   */
  it('goes away when the congratulation itself is dismissed', () => {
    apiFetchMock.mockReturnValue(new Promise(() => {}));
    renderCard(allDone);
    expect(screen.getByTestId('onboarding-complete')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('onboarding-dismiss'));

    expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument();
  });

  /**
   * The dominant flow: three of the five CTAs navigate away from `/`, so the
   * fifth milestone is normally recorded elsewhere and the overview is
   * re-entered already-complete. A transition-only latch never fires for that
   * user — the fully-checked list flashed and vanished a round-trip later, and
   * the line telling them where the guide went was never shown at all.
   */
  it('congratulates a user who arrives already complete but not yet graduated', async () => {
    serveSettings(allDone);
    renderCard(allDone);

    expect(screen.getByTestId('onboarding-complete')).toBeInTheDocument();

    // The graduation write lands and reports `dismissed: true`; the completion
    // state stays on screen rather than deleting itself under the reader.
    await waitFor(() => expect(settingsPuts()).toHaveLength(1));
    await waitFor(() =>
      expect(apiFetchMock.mock.calls.some(([p, i]) => p === '/settings' && !i?.method)).toBe(true),
    );
    expect(screen.getByTestId('onboarding-complete')).toBeInTheDocument();
  });

  /**
   * `shortcutsModalViewed` is the one milestone completable without leaving
   * `/` — pressing `?` while the card is mounted-but-hidden. The card must
   * stay gone: a guide the user closed does not come back as a congratulation.
   */
  it('stays gone for a dismissed user when the last step lands behind it', async () => {
    const dismissed = settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
      firstAiQueryMade: true,
      pageCreatedOrEdited: true,
      dismissed: true,
    });
    const update = serveSettings(dismissed);
    const { queryClient } = renderCard(dismissed);
    expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument();

    act(() => {
      const earned = {
        ...dismissed,
        onboardingState: { ...dismissed.onboardingState, shortcutsModalViewed: true },
      };
      update(earned);
      queryClient.setQueryData(['settings'], earned);
    });

    // Graduation is still recorded — it just does not resurface the card.
    await waitFor(() => expect(settingsPuts()).toHaveLength(1));
    expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-complete')).not.toBeInTheDocument();
  });

  /**
   * The `!graduated` half of the celebration gate, made falsifiable (#1402
   * phase 3). A finished guide reopened from the User Menu shows the checked
   * list, NOT a second congratulation — `completedAt` is already set, so this
   * user has been congratulated once and only once. Deleting `!graduated` from
   * the gate turns this red; before this case existed it turned nothing red,
   * because the only graduated fixture was also `dismissed: true` and so
   * asserted the whole card away rather than the congratulation.
   */
  it('shows the checked list without a second congratulation when a graduated user reopens the guide', () => {
    renderCard(
      settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
        firstAiQueryMade: true,
        shortcutsModalViewed: true,
        pageCreatedOrEdited: true,
        completedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    expect(screen.getByTestId('onboarding-checklist')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-complete')).not.toBeInTheDocument();
  });

  it('renders nothing at all for a graduated user who also dismissed it', () => {
    renderCard(
      settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
        firstAiQueryMade: true,
        shortcutsModalViewed: true,
        pageCreatedOrEdited: true,
        completedAt: '2026-01-01T00:00:00.000Z',
        dismissed: true,
      }),
    );
    expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-complete')).not.toBeInTheDocument();
  });

  it('lets the reopened, finished guide be closed again', async () => {
    serveSettings(settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
      firstAiQueryMade: true, shortcutsModalViewed: true, pageCreatedOrEdited: true, completedAt: '2026-01-01T00:00:00.000Z',
    }));
    renderCard(
      settingsFixture({ hasConfluencePat: true, selectedSpaces: ['ENG'] }, {
        firstAiQueryMade: true,
        shortcutsModalViewed: true,
        pageCreatedOrEdited: true,
        completedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    // Reopened from the User Menu: all five checked, nothing to do, and the
    // Dismiss control is the way back out.
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    fireEvent.click(screen.getByTestId('onboarding-dismiss'));
    await waitFor(() => expect(settingsPuts()).toHaveLength(1));
  });

  /**
   * A standalone user reaches the end of their own list (#1623). The
   * congratulation counts no further than `steps.length`, so the three stored
   * milestones finish the guide and the write that retires it still lands.
   */
  it('congratulates a standalone user once their three steps are done', async () => {
    const almostStandalone = settingsFixture({ confluenceEnabled: false }, {
      firstAiQueryMade: true,
      shortcutsModalViewed: true,
    });
    const doneStandalone = settingsFixture({ confluenceEnabled: false }, {
      firstAiQueryMade: true,
      shortcutsModalViewed: true,
      pageCreatedOrEdited: true,
    });
    const serve = serveSettings(almostStandalone);
    const { queryClient } = renderCard(almostStandalone);
    expect(screen.getByTestId('onboarding-progress')).toHaveTextContent('2 of 3 done');
    expect(screen.queryByTestId('onboarding-complete')).not.toBeInTheDocument();

    act(() => {
      serve(doneStandalone);
      queryClient.setQueryData(['settings'], doneStandalone);
    });

    await screen.findByTestId('onboarding-complete');
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    await waitFor(() => expect(settingsPuts()).toHaveLength(1));
  });
});

describe('OnboardingChecklistCard — ADR-010 compliance', () => {
  it('is a flat hairline pane, never an elevated overlay', () => {
    renderCard(settingsFixture());
    const card = screen.getByTestId('onboarding-checklist');
    expect(card.className).toContain('nm-card');
    expect(card.className).not.toContain('nm-card-elevated');
  });

  // The Confluence PAT banner's lesson (CLAUDE.md): an onboarding prompt that
  // wears the one filled accent on screen outranks the page's own primary
  // action. Every control here is quiet.
  it('claims no filled accent', () => {
    renderCard(settingsFixture());
    const card = screen.getByTestId('onboarding-checklist');
    expect(card.innerHTML).not.toContain('nm-button-primary');
    expect(card.innerHTML).not.toMatch(/\bbg-(primary|action)\b/);
  });

  it('borrows no pipeline status hue for an achievement', () => {
    renderCard(settingsFixture({ hasConfluencePat: true }));
    const card = screen.getByTestId('onboarding-checklist');
    expect(card.innerHTML).not.toMatch(/status-(connected|syncing|disconnected|embedding)/);
    expect(card.innerHTML).not.toMatch(/\b(text|bg|border)-(success|warning|destructive)\b/);
  });

  it('keeps its controls at the 32px density floor', () => {
    renderCard(settingsFixture());
    for (const button of screen.getAllByRole('button')) {
      expect(button.className).toMatch(/\bh-8\b/);
    }
  });
});

it('does not reclaim focus after the user moves on during the Shortcuts close', async () => {
  const settings = settingsFixture();
  serveSettings(settings);
  renderCard(settings, undefined, <><KeyboardShortcutsModal /><input aria-label="Library search" /></>);
  const shortcuts = screen.getByRole('button', { name: 'Show shortcuts' });
  const search = screen.getByRole('textbox', { name: 'Library search' });
  shortcuts.focus();
  fireEvent.click(shortcuts);
  expect(await screen.findByRole('textbox', { name: 'Search shortcuts' })).toHaveFocus();
  vi.useFakeTimers({ toFake: ['setTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  try {
    fireEvent.keyDown(document, { key: 'Escape' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(document.body).toHaveFocus();
    search.focus();
    search.blur();
    act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
    });
    expect(document.body).toHaveFocus();
  } finally {
    vi.useRealTimers();
  }
});

it('reopens a still visible celebration using the persisted dismissal and returns from Shortcuts', async () => {
  const almost = settingsFixture({ confluenceEnabled: false }, {
    firstAiQueryMade: true, pageCreatedOrEdited: true,
  });
  serveSettings(almost);
  const { queryClient } = renderCard(almost, undefined, <><UserMenu /><KeyboardShortcutsModal /></>);
  const shortcuts = screen.getByRole('button', { name: 'Show shortcuts' });
  shortcuts.focus();
  fireEvent.click(shortcuts);
  expect(await screen.findByRole('textbox', { name: 'Search shortcuts' })).toHaveFocus();
  await waitFor(() => expect(queryClient.getQueryData<SettingsResponse>(['settings'])?.onboardingState.dismissed).toBe(true));
  expect(screen.getByTestId('onboarding-complete')).toBeInTheDocument();
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(shortcuts).toHaveFocus());
  const guide = screen.getByRole('region', { name: 'Getting started' });
  guide.scrollIntoView = vi.fn();
  fireEvent.pointerDown(screen.getByRole('button', { name: 'reader menu' }), { button: 0, pointerType: 'mouse' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Getting Started Guide' }));
  await waitFor(() => expect(guide).toHaveFocus());
  expect(guide.scrollIntoView).toHaveBeenCalledTimes(1);
  expect(settingsPuts().map(([, init]) => JSON.parse(init.body).onboardingState)).toEqual([
    { shortcutsModalViewed: true },
    { completedAt: expect.any(String), dismissed: true, guideAction: expect.objectContaining({ kind: 'completion' }) },
    { dismissed: false, guideAction: expect.objectContaining({ kind: 'recover' }) },
  ]);
});
