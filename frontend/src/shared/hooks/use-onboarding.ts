import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { SettingsResponse } from '@compendiq/contracts';
import { toast } from 'sonner';
import { useAuthStore } from '../../stores/auth-store';
import { guideWriter, type GuideDisplay } from '../lib/guide-writer';
import { guideNonce, GuideSuperseded, type GuideSlot } from '../lib/guide-storage';
import { useSettings } from './use-settings';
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

const eligible = (settings: SettingsResponse) => stepsFor(settings).every(step => step.complete);

type ReplayState = 'idle' | 'opening' | 'failed' | 'retrying' | 'ready';

export interface OnboardingActions {
  markComplete: (flag: OnboardingFlag) => void;
  dismiss: (options?: { onError?: () => void }) => void;
}

export interface GuideSession extends OnboardingActions {
  readonly id: string;
  readonly display: GuideDisplay;
  evidence: (settings: SettingsResponse) => SettingsResponse | undefined;
  signal: AbortSignal;
  graduate: () => void;
  reopen: (intent?: GuideFocus) => void;
  prepareReopen: () => (intent?: GuideFocus) => void;
  releaseFocus: (intent: GuideFocus) => void;
  menuClosed: (intent: GuideFocus) => void;
  snapshot: () => { state: ReplayState; focus?: GuideFocus };
  subscribe: (listener: () => void) => () => void;
  revoke: () => void;
}

// One queue per login, not per mount. The callbacks close over this exact
// lifetime, including when a page mutation or AI stream outlives its caller.
function createSession(client: QueryClient, display: GuideDisplay): GuideSession {
  const controller = new AbortController();
  const { signal } = controller;
  const writer = guideWriter(client, display, signal, () => publish(status.state));
  let graduating = false;
  let choice: object | undefined;
  const listeners = new Set<() => void>();
  let status: { state: ReplayState; focus?: GuideFocus } = { state: 'idle' };
  let replay: GuideSlot | undefined;
  let tail = Promise.resolve();
  const written = new Set<OnboardingFlag>();
  let queuedMarks = 0;

  function publish(state: ReplayState, focus = status.focus) {
    status = { state, focus };
    for (const notify of listeners) notify();
  }

  function enqueue(work: () => Promise<void>, failed?: (error: unknown) => void) {
    if (signal.aborted) return;
    tail = tail.then(async () => {
      if (signal.aborted) return;
      try {
        await work();
      } catch (error) {
        if (!signal.aborted) failed?.(error);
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
      if (!cached()?.onboardingState?.[flag]) await writer.mark(flag);
    }, () => written.delete(flag));
  }

  function dismiss(options?: { onError?: () => void }) {
    if (signal.aborted) return;
    status.focus?.cancel();
    replay = undefined;
    const operation = {};
    choice = operation;
    const slot = writer.reserve(() => choice === operation);
    publish('idle');
    enqueue(async () => {
      await writer.save(true, slot);
    }, error => {
      if (choice !== operation) return;
      options?.onError?.();
      if (!replay && !(error instanceof GuideSuperseded)) toast.error('Could not dismiss the guide. Try again.');
    });
  }

  function graduate() {
    const earned = writer.evidence();
    if (graduating || !earned || earned.onboardingState?.completedAt || !eligible(earned)) return;
    graduating = true;
    const origin = choice;
    const slot = writer.reserve(() => choice === origin);
    enqueue(async () => {
      try {
        if (replay || status.state === 'failed' || choice !== origin) return;
        await writer.save(true, slot, { settings: earned, eligible });
      } finally {
        graduating = false;
      }
    });
  }

  function prepareReopen() {
    const slot: GuideSlot = writer.reserve(() => replay === slot);
    return (intent?: GuideFocus) => reopen(slot, intent);
  }

  function reopen(operation: GuideSlot, intent?: GuideFocus) {
    if (signal.aborted) return;
    status.focus?.cancel();
    if (replay) {
      try {
        replay.verify();
        publish(status.state, intent);
        return;
      } catch {
        // This explicit selection can start fresh after another tab took over.
        replay = undefined;
      }
    }
    replay = operation;
    choice = operation;
    publish(status.state === 'failed' ? 'retrying' : 'opening', intent);
    const owns = () => !signal.aborted && replay === operation;
    let opened = false;
    const fail = (error?: unknown) => {
      if (!owns()) return;
      replay = undefined;
      if (error instanceof GuideSuperseded) {
        status.focus?.cancel();
        publish('idle');
        return;
      }
      // A fast refusal can arrive before Radix restores the trigger. Keep
      // only that return trip alive; a failed save never focuses the guide.
      if (status.focus?.closed) status.focus.cancel();
      publish('failed');
    };

    async function reconcile() {
      if (!owns()) return;
      if (!opened) {
        await writer.save(false, operation);
        if (!owns()) return;
        opened = true;
      }
      operation.verify();
      // Let marks admitted during the save finish before deciding whether
      // to record completion. Never repeat the explicit choice.
      if (queuedMarks) {
        enqueue(reconcile, fail);
        return;
      }
      const settings = writer.evidence();
      if (!settings || settings.onboardingState.dismissed) return fail();
      if (!settings.onboardingState.completedAt && eligible(settings)) {
        const completed = await writer.save(true, operation, { settings, eligible });
        if (!owns()) return;
        if (completed.onboardingState.dismissed) return fail();
      }
      replay = undefined;
      publish('ready');
    }
    enqueue(reconcile, fail);
  }

  return {
    id: guideNonce(),
    display,
    evidence: writer.evidence,
    signal, markComplete, dismiss, graduate, prepareReopen, reopen: intent => prepareReopen()(intent),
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
      if (status.state === 'failed') return intent.cancel();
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
const displays = new WeakMap<QueryClient, GuideDisplay>();
// An auth publication can retire guide work without invalidating Settings.
// That cached observation is still useful for display, but cannot re-earn
// a cancelled completion or announce it again in the successor session.
const retiredObservations = new WeakSet<SettingsResponse>();

function sessionFor(client: QueryClient, userId: string) {
  let session = sessions.get(client);
  if (!session) {
    let display = displays.get(client);
    if (display?.userId !== userId) {
      display = { userId };
      displays.set(client, display);
    }
    session = createSession(client, display);
    sessions.set(client, session);
  }
  return session;
}

export function resetGuideSession(client: QueryClient, sameAccount: boolean) {
  if (!sameAccount) displays.delete(client);
  const session = sessions.get(client);
  const settings = client.getQueryData<SettingsResponse>(['settings']);
  if (session && settings) retiredObservations.add(settings);
  sessions.delete(client);
  session?.revoke();
}

// Observe the epoch itself as well as authentication: a batched logout and
// login can finish with exactly the same user id and the same QueryClient.
export function useGuideSession() {
  const client = useQueryClient();
  const userId = useAuthStore(s => s.isAuthenticated ? s.user?.id : undefined);
  const session = userId ? sessionFor(client, userId) : undefined;
  return useSyncExternalStore(session?.subscribe ?? emptySubscription, () => sessions.get(client));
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
  canGraduate: boolean;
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
  const { data: settings, isFetching } = useSettings();
  const actions = useOnboardingActions();
  const state = settings?.onboardingState;

  const session = useGuideSession();
  const { state: replayState } = useGuideStatus(session);
  const client = useQueryClient();
  const replayed = replayState === 'ready' && settings === client.getQueryData(['settings']);
  const replaying = replayState !== 'idle' && !replayed;
  const evidence = settings && session ? session.evidence(settings) : settings;
  const steps = useMemo(() => stepsFor(evidence), [evidence]);

  const ready = settings !== undefined;
  const completedCount = steps.filter((s) => s.complete).length;
  const allComplete = ready && completedCount === steps.length;
  const graduated = state?.completedAt != null;
  const canGraduate = allComplete && !isFetching && !graduated && !replaying && !retiredObservations.has(settings);
  const dismissed = state?.dismissed === true;

  // Ordinary graduation retires the card. A replay owns the timestamp
  // instead, and must never retire the guide the user just asked for.
  useEffect(() => {
    if (!trackCompletion || !canGraduate || !session) return;
    session.graduate();
  }, [trackCompletion, canGraduate, session]);

  return {
    replayed,
    replaying,
    ready,
    steps,
    completedCount,
    allComplete,
    graduated,
    canGraduate,
    dismissed,
    visible: ready && !dismissed,
    ...actions,
  };
}
