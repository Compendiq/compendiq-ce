import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { OnboardingStatePatch, SettingsResponse } from '@compendiq/contracts';
import { toast } from 'sonner';
import { useAuthStore } from '../../stores/auth-store';
import { reconcileGuide, useSettings } from './use-settings';
import type { GuideFocus } from './use-guide-replay';

/**
 * The Getting Started checklist's state (#1402, phase 2/3).
 *
 * There is deliberately **no `stores/onboarding-store.ts`**. Four of the five
 * milestones are already server state on `GET /settings`, and the TanStack
 * Query cache behind `useSettings()` is the store: a Zustand mirror of it
 * would need its own invalidation on every PAT save, space selection and
 * settings write that already invalidates `['settings']`, and would go stale
 * the first time one of those happened in another tab.
 *
 * Two of the five steps are **computed live** and are not persisted at all.
 * Phase 1 left `patConfigured` / `spacesSelected` out of `OnboardingStateSchema`
 * on purpose: a stored boolean drifts from the truth the moment a user
 * disconnects their PAT or clears their space selection, and `hasConfluencePat`
 * / `selectedSpaces` are on the same response already.
 *
 * **In standalone mode the list is three steps, not five (#1623).** With the
 * Confluence integration switched off there is no account to connect and no
 * spaces to choose, so those two rows are not rendered — and they are NOT
 * marked done either: a milestone that does not apply is not an achievement,
 * and checking it off would congratulate the user for work they never did.
 * The flag is read as `=== false`, never as a falsy test: a `GET /settings`
 * payload from before the column existed omits the key, and "unknown" is the
 * connected product rather than standalone.
 */

/** The three milestones that have no live signal and must be remembered. */
export type OnboardingFlag = 'firstAiQueryMade' | 'shortcutsModalViewed' | 'pageCreatedOrEdited';

/**
 * Every milestone the product HAS — the superset the checklist is drawn from,
 * not the list any one user sees, since standalone users get the last three.
 * It types `STEP_COPY`, which keeps the copy table exhaustive whatever a given
 * user's settings say.
 */
export const ONBOARDING_STEP_IDS = [
  'connect-confluence',
  'select-spaces',
  'ask-ai',
  'shortcuts',
  'create-page',
] as const;

export type OnboardingStepId = (typeof ONBOARDING_STEP_IDS)[number];

export interface OnboardingStep {
  id: OnboardingStepId;
  complete: boolean;
}

function stepsFor(settings?: SettingsResponse): OnboardingStep[] {
  const state = settings?.onboardingState;
  const steps: OnboardingStep[] = [];
  if (settings?.confluenceEnabled !== false) {
    steps.push(
      { id: 'connect-confluence', complete: settings?.hasConfluencePat === true },
      { id: 'select-spaces', complete: (settings?.selectedSpaces?.length ?? 0) > 0 },
    );
  }
  steps.push(
    { id: 'ask-ai', complete: state?.firstAiQueryMade === true },
    { id: 'shortcuts', complete: state?.shortcutsModalViewed === true },
    { id: 'create-page', complete: state?.pageCreatedOrEdited === true },
  );
  return steps;
}

type ReplayState = 'idle' | 'opening' | 'failed' | 'retrying' | 'ready';

export interface OnboardingActions {
  markComplete: (flag: OnboardingFlag) => void;
  dismiss: (options?: { onError?: () => void }) => void;
}

export interface GuideSession extends OnboardingActions {
  signal: AbortSignal;
  graduate: () => void;
  reopen: (intent?: GuideFocus) => void;
  releaseFocus: (intent: GuideFocus) => void;
  menuClosed: (intent: GuideFocus) => void;
  snapshot: () => { state: ReplayState; focus?: GuideFocus };
  subscribe: (listener: () => void) => () => void;
  revoke: () => void;
}

// One queue per login, not per mount. The callbacks close over this exact
// lifetime, including when a page mutation or AI stream outlives its caller.
function createSession(client: QueryClient): GuideSession {
  const controller = new AbortController();
  const { signal } = controller;
  const listeners = new Set<() => void>();
  let status: { state: ReplayState; focus?: GuideFocus } = { state: 'idle' };
  let replay: object | undefined;
  let tail = Promise.resolve();
  const written = new Set<OnboardingFlag>();
  let queuedMarks = 0;

  function publish(state: ReplayState, focus = status.focus) {
    status = { state, focus };
    for (const notify of listeners) notify();
  }

  function enqueue(work: () => Promise<void>, failed?: () => void) {
    if (signal.aborted) return;
    tail = tail.then(async () => {
      if (signal.aborted) return;
      try {
        await work();
      } catch {
        if (!signal.aborted) failed?.();
      }
    });
  }

  const cached = () => client.getQueryData<SettingsResponse>(['settings']);
  function markComplete(flag: OnboardingFlag) {
    if (signal.aborted || written.has(flag) || cached()?.onboardingState?.[flag]) return;
    written.add(flag);
    queuedMarks++;
    enqueue(async () => {
      queuedMarks--;
      if (!cached()?.onboardingState?.[flag]) await reconcileGuide(client, signal, { [flag]: true });
    }, () => written.delete(flag));
  }

  function dismiss(options?: { onError?: () => void }) {
    if (signal.aborted) return;
    status.focus?.cancel();
    replay = undefined;
    publish('idle');
    enqueue(async () => {
      await reconcileGuide(client, signal, { dismissed: true });
    }, () => {
      options?.onError?.();
      if (!replay) toast.error('Could not dismiss the guide. Try again.');
    });
  }

  function graduate() {
    enqueue(async () => {
      const settings = cached();
      if (replay || status.state === 'failed' || !settings || settings.onboardingState?.completedAt
        || !stepsFor(settings).every(step => step.complete)) return;
      await reconcileGuide(client, signal, { completedAt: new Date().toISOString(), dismissed: true });
    });
  }

  function reopen(intent?: GuideFocus) {
    if (signal.aborted) return;
    status.focus?.cancel();
    if (replay) {
      publish(status.state, intent);
      return;
    }
    const operation = {};
    replay = operation;
    publish(status.state === 'failed' ? 'retrying' : 'opening', intent);
    const owns = () => !signal.aborted && replay === operation;
    let reopened = false;
    const fail = () => {
      if (!owns()) return;
      replay = undefined;
      status.focus?.cancel();
      publish('failed');
    };

    async function reconcile() {
      if (!owns()) return;
      let settings = await reconcileGuide(client, signal);
      if (!owns()) return;
      const patch: OnboardingStatePatch = {};
      if (settings.onboardingState.dismissed) {
        if (reopened) return fail();
        patch.dismissed = false;
        reopened = true;
      }
      if (!settings.onboardingState.completedAt && stepsFor(settings).every(step => step.complete)) {
        patch.completedAt = new Date().toISOString();
      }
      if (patch.dismissed === false || patch.completedAt) {
        settings = await reconcileGuide(client, signal, patch);
        if (!owns()) return;
      }
      // A mark admitted during either read or the save runs next. Keep
      // retirement blocked until its own confirmation, then decide again.
      if (queuedMarks || (!settings.onboardingState.completedAt && stepsFor(settings).every(step => step.complete))) {
        enqueue(reconcile, fail);
        return;
      }
      if (settings.onboardingState.dismissed) return fail();
      replay = undefined;
      publish('ready');
    }
    enqueue(reconcile, fail);
  }

  return {
    signal, markComplete, dismiss, graduate, reopen,
    snapshot: () => status,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    releaseFocus(intent) {
      if (status.focus !== intent) return;
      status = { state: status.state };
      for (const notify of listeners) notify();
    },
    menuClosed(intent) {
      if (status.focus !== intent || signal.aborted) return;
      intent.closed = true;
      publish(status.state);
    },
    revoke() {
      controller.abort();
      status.focus?.cancel();
      publish('idle');
    },
  };
}

const sessions = new WeakMap<QueryClient, GuideSession>();

function sessionFor(client: QueryClient) {
  let session = sessions.get(client);
  if (!session) {
    session = createSession(client);
    sessions.set(client, session);
  }
  return session;
}

export function resetGuideSession(client: QueryClient) {
  const session = sessions.get(client);
  sessions.delete(client);
  session?.revoke();
}

// Observe the epoch itself as well as authentication: a batched logout and
// login can finish with exactly the same user id and the same QueryClient.
export function useGuideSession() {
  const client = useQueryClient();
  const signedIn = useAuthStore(s => s.isAuthenticated && !!s.user?.id);
  const session = sessionFor(client);
  const current = useSyncExternalStore(session.subscribe, () => sessionFor(client));
  return signedIn ? current : undefined;
}

export function useOnboardingActions(): OnboardingActions {
  const session = useGuideSession();
  return useMemo(() => ({
    markComplete: (flag: OnboardingFlag) => session?.markComplete(flag),
    dismiss: (options?: { onError?: () => void }) => session?.dismiss(options),
  }), [session]);
}

export interface UseOnboardingOptions {
  /**
   * Record `completedAt` when the checklist first reaches all-complete.
   *
   * Opt-in because the effect must run in exactly ONE place — the checklist
   * card, which `PagesPage` always mounts — or every hook instance on screen
   * races to write the same timestamp.
   */
  trackCompletion?: boolean;
}

export interface UseOnboarding extends OnboardingActions {
  replaying: boolean;
  replayed: boolean;
  /** False until `GET /settings` has answered. Nothing renders before then. */
  ready: boolean;
  steps: OnboardingStep[];
  completedCount: number;
  allComplete: boolean;
  /**
   * Has the graduation write already landed for this user (`completedAt` set)?
   *
   * The card needs the *server's* answer to "has anyone congratulated this
   * user yet", not an in-mount transition: three of the five CTAs navigate
   * away from `/`, so the last milestone usually lands on another route and
   * the overview is re-entered already-complete.
   */
  graduated: boolean;
  dismissed: boolean;
  /** Whether the checklist card should be on screen at all. */
  visible: boolean;
}

const emptySubscription = () => () => {};
const initialStatus = { state: 'idle' as const, focus: undefined };
const idle = () => initialStatus;

export function useGuideStatus(session: GuideSession | undefined) {
  return useSyncExternalStore(session?.subscribe ?? emptySubscription, session?.snapshot ?? idle);
}

export function useOnboarding({ trackCompletion = false }: UseOnboardingOptions = {}): UseOnboarding {
  const { data: settings } = useSettings();
  const actions = useOnboardingActions();
  const state = settings?.onboardingState;

  const session = useGuideSession();
  const { state: replayState } = useGuideStatus(session);
  const client = useQueryClient();
  const replayed = replayState === 'ready' && settings === client.getQueryData(['settings']);
  const replaying = replayState !== 'idle' && !replayed;
  const steps = useMemo(() => stepsFor(settings), [settings]);

  const ready = settings !== undefined;
  const completedCount = steps.filter((s) => s.complete).length;
  const allComplete = ready && completedCount === steps.length;
  const graduated = state?.completedAt != null;
  const dismissed = state?.dismissed === true;

  // Ordinary graduation retires the card. A replay owns the timestamp
  // instead, and must never retire the guide the user just asked for.
  const graduationWritten = useRef<typeof session>(undefined);
  useEffect(() => {
    if (!trackCompletion || !allComplete || graduated || replaying || !session) return;
    if (graduationWritten.current === session) return;
    graduationWritten.current = session;
    session.graduate();
  }, [trackCompletion, allComplete, graduated, replaying, session]);

  return {
    replayed,
    replaying,
    ready,
    steps,
    completedCount,
    allComplete,
    graduated,
    dismissed,
    visible: ready && !dismissed,
    ...actions,
  };
}
