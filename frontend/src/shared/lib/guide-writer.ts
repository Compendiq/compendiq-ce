import type { QueryClient } from '@tanstack/react-query';
import {
  GuideReceiptSchema, GuideRefusalSchema, OnboardingStatePatchSchema, SettingsResponseSchema,
  UpdateSettingsSchema, type GuidePatch, type GuideReceipt, type GuideStamp, type SettingsResponse,
} from '@compendiq/contracts';
import { guideNonce, guideSlot, GuideSuperseded, type GuideSlot } from './guide-storage';
import { guideRequest } from './guide-request';

const settingsSchema = SettingsResponseSchema.extend({
  confluenceEnabled: SettingsResponseSchema.shape.confluenceEnabled.default(true),
  onboardingState: OnboardingStatePatchSchema.required(),
  guideStamp: SettingsResponseSchema.shape.guideStamp.unwrap(),
});
const settingsKey = ['settings'];
const invalid = () => new Error('Could not confirm Getting Started');

function compare(a: GuideStamp, b: GuideStamp) {
  return a.epoch - b.epoch || a.order - b.order || Number(a.automatic) - Number(b.automatic);
}

/** A live Settings GET can finish after a newer guide confirmation. Preserve
 * its ordinary fields, but never roll back the same account's guide pair or
 * earned milestones. A missing stamp is not evidence for a future save. */
export function reconcileSettingsGuide(old: SettingsResponse | undefined, next: SettingsResponse) {
  if (!old?.guideStamp || next.guideStamp?.userId !== old.guideStamp.userId) return next;
  const previous = old.onboardingState;
  const state = next.onboardingState;
  const delta = compare(next.guideStamp, old.guideStamp);
  if (delta < 0 || (!delta && previous.dismissed !== state.dismissed)) {
    return { ...next, guideStamp: old.guideStamp, onboardingState: previous };
  }
  if (!lostProgress(previous, state)) return next;
  return { ...next, onboardingState: {
    ...state,
    completedAt: previous.completedAt ?? state.completedAt,
    firstAiQueryMade: previous.firstAiQueryMade || state.firstAiQueryMade,
    pageCreatedOrEdited: previous.pageCreatedOrEdited || state.pageCreatedOrEdited,
    shortcutsModalViewed: previous.shortcutsModalViewed || state.shortcutsModalViewed,
  } };
}

function lostProgress(previous: SettingsResponse['onboardingState'] | undefined, state: SettingsResponse['onboardingState']) {
  return (previous?.completedAt && previous.completedAt !== state.completedAt)
    || (previous?.firstAiQueryMade && !state.firstAiQueryMade)
    || (previous?.pageCreatedOrEdited && !state.pageCreatedOrEdited)
    || (previous?.shortcutsModalViewed && !state.shortcutsModalViewed);
}

function recover(expectedUserId: string, baseEpoch: number, dismissed: boolean) {
  if (baseEpoch === Number.MAX_SAFE_INTEGER) throw invalid();
  const attemptId = `${expectedUserId}:${baseEpoch}:${Number(dismissed)}:${guideNonce()}`;
  return { dismissed, guideAction: { kind: 'recover', expectedUserId, baseEpoch, attemptId } } as const;
}

type OrderedPatch = GuidePatch & { guideAction: NonNullable<GuidePatch['guideAction']> };

function receiptFor(status: number, raw: unknown, patch: OrderedPatch) {
  const action = patch.guideAction;
  const receipt = GuideReceiptSchema.parse(raw);
  const { outcome, userId, stamp, dismissed } = receipt;
  if (userId !== action.expectedUserId) throw invalid();
  switch (action.kind) {
    case 'recover':
      if (!('attemptId' in receipt) || receipt.attemptId !== action.attemptId) throw invalid();
      // The contract binds epoch, bit and nonce and checks the successor tuple.
      if (status === 409 && (outcome === 'recovery_stale' || outcome === 'recovery_displaced')) return receipt;
      if (status === 200 && (outcome === 'recovered' || outcome === 'recovery_retry')) return receipt;
      break;
    case 'choice': {
      const delta = compare(stamp, { epoch: action.epoch, order: action.order, automatic: false });
      if (status === 409 && ((outcome === 'superseded' && delta > 0)
        || (outcome === 'conflict' && !delta && dismissed !== patch.dismissed))) return receipt;
      if (status === 200 && (outcome === 'applied' || outcome === 'retry') && !delta && dismissed === patch.dismissed) return receipt;
      break;
    }
    case 'completion':
      if (status === 200 && outcome === 'completion' && compare(stamp, action.base) >= 0
        && (receipt.hide !== 'applied' || (!action.base.automatic && !compare(stamp, { ...action.base, automatic: true })))) return receipt;
  }
  throw invalid();
}

async function json(response: Response): Promise<unknown> {
  if (!response.headers.get('content-type')?.includes('application/json')) throw invalid();
  return response.json();
}

interface Attempt {
  patch: OrderedPatch;
  replaces?: string;
  verify: () => void;
  receipt?: GuideReceipt;
}

// Confirmed facts only. This can survive a same-account credential refresh;
// the writer, its queue, retry packet and focus intent never do.
export interface GuideDisplay {
  readonly userId: string;
  observation?: { revision: number; settings: SettingsResponse };
}

interface Completion {
  settings: SettingsResponse;
  eligible: (current: SettingsResponse) => boolean;
}

/** One writer per login. A new login may use an issued number as a floor,
 * never as permission to finish, resend or display the previous intent. */
export function guideWriter(client: QueryClient, display: GuideDisplay, signal: AbortSignal, changed?: () => void) {
  const { userId } = display;
  let retry: Attempt | undefined;
  const cached = () => client.getQueryData<SettingsResponse>(settingsKey);
  const revision = () => client.getQueryState(settingsKey)?.dataUpdateCount;
  // An ordinary save outdates Settings before its refetch commits, so the
  // revision alone misses it. A later save starts another refetch, which
  // tells it apart from an invalidation a guide GET already read past.
  const outdated = (): unknown => {
    const query = client.getQueryCache().find({ queryKey: settingsKey, exact: true });
    return query?.state.isInvalidated ? query.promise ?? true : undefined;
  };
  // A guide confirmation has its own coherent view of the live steps. It
  // neither changes ordinary Settings nor outlives the next Settings commit.
  function evidence(settings = cached()) {
    const { observation } = display;
    return observation && observation.revision === revision() && settings === cached()
      ? observation.settings : settings;
  }
  // Mounted Settings observers own their initial load and mode confirmation.
  // No ordinary read supplies authorization for a guide save.
  const revokeReads = () => {
    void client.cancelQueries({ queryKey: settingsKey, exact: true, type: 'inactive' });
  };

  async function read(check: () => void, receipt?: GuideReceipt) {
    check();
    const before = revision();
    const known = outdated();
    const response = await guideRequest(userId, signal);
    check();
    if (response.status !== 200) throw invalid();
    const settings = settingsSchema.parse(await json(response));
    check();
    const { guideStamp: stamp, onboardingState: state } = settings;
    if (stamp.userId !== userId || (stamp.automatic && !state.dismissed)) throw invalid();
    const old = cached();
    const previous = old?.onboardingState;
    if (lostProgress(previous, state)) throw invalid();
    if (old?.guideStamp?.userId === userId) {
      const delta = compare(stamp, old.guideStamp);
      if (delta < 0 || (!delta && previous?.dismissed !== state.dismissed)) throw invalid();
    }
    if (receipt && (compare(stamp, receipt.stamp) < 0 || state.dismissed !== receipt.dismissed
      || (receipt.outcome === 'completion' && !state.completedAt))) throw invalid();
    return { settings, before, known };
  }

  function publish({ settings, before }: { settings: SettingsResponse; before?: number }, check: () => void) {
    check();
    revokeReads();
    check();
    const old = cached();
    // This GET confirms only guide progress. A newer ordinary settings
    // confirmation may have already landed or still be in flight.
    const next = old ? {
      ...old, guideStamp: settings.guideStamp, onboardingState: settings.onboardingState,
    } : settings;
    const state = client.getQueryState(settingsKey);
    const current = before === state?.dataUpdateCount;
    client.setQueryData(settingsKey, next, { updatedAt: state?.isInvalidated ? 0 : state?.dataUpdatedAt });
    display.observation = current ? { revision: revision()!, settings } : undefined;
    changed?.();
    return current ? settings : next;
  }

  function reserve(current: () => boolean) {
    const check = () => {
      signal.throwIfAborted();
      if (!current()) throw invalid();
    };
    return guideSlot(userId, guideNonce(), check);
  }

  async function save(dismissed: boolean, slot: GuideSlot, earned?: Completion) {
    const result = await send(dismissed, slot, earned);
    if (result) return result;

    // A Settings save or commit overtook a completion before dispatch. There has
    // been no PUT. Revalidate once, outside the lock, under the original
    // choice and session. A refetch must never become a retry loop.
    slot.verify();
    const current = evidence();
    if (!earned || !current) throw invalid();
    if (current.onboardingState.completedAt || !earned.eligible(current)) return current;
    const confirmed = await send(dismissed, slot, earned, true);
    if (!confirmed) throw invalid();
    return confirmed;
  }

  async function send(dismissed: boolean, slot: GuideSlot, earned?: Completion, rechecked = false) {
    const preflight = await read(slot.verify);
    const fresh = preflight.settings;
    slot.verify();
    const stamp = fresh.guideStamp;
    // An unchanged refetch can race even the second read. Only proceed
    // when both observations still independently qualify at the same stamp,
    // and never past a save this preflight has not seen.
    function stillCurrent() {
      if (!earned) return true;
      const pending = outdated();
      if (pending && pending !== preflight.known) return false;
      if (preflight.before === revision()) return true;
      const latest = evidence();
      return rechecked && latest?.guideStamp?.userId === userId &&
        !compare(latest.guideStamp, stamp) && !latest.onboardingState.completedAt && earned.eligible(latest);
    }
    // A selection made *after* takeover is a fresh choice, not permission
    // to replay the old producer's ambiguous packet. This slot itself has
    // already proved that ownership has not changed since selection.
    if (retry && !earned) {
      try { retry.verify(); } catch (error) {
        if (!(error instanceof GuideSuperseded)) throw error;
        retry = undefined;
      }
    }
    let attempt: Attempt;
    if (earned) {
      // Mode, PAT and selected spaces can change independently of the stamp.
      // Never retire from an earlier observation of those live steps.
      if (!stillCurrent()) return;
      if (fresh.onboardingState.completedAt || !earned.eligible(fresh)) {
        return publish(preflight, slot.verify);
      }
      const base = settingsSchema.parse(earned.settings).guideStamp;
      if (base.userId !== userId || compare(stamp, base) < 0) throw invalid();
      attempt = {
        patch: { completedAt: new Date().toISOString(), dismissed: true,
          guideAction: { kind: 'completion', expectedUserId: userId,
            base: { epoch: base.epoch, order: base.order, automatic: base.automatic } } },
        verify: slot.verifyStorage,
      };
    } else if (retry && retry.patch.dismissed === dismissed) {
      // An ambiguous result is not a refusal. GET alone cannot prove that
      // our recovery won. Retry the identical bytes, never a renumbered PUT.
      const prior = retry;
      retry = undefined;
      if (prior.receipt) {
        if (compare(stamp, prior.receipt.stamp) < 0 || fresh.onboardingState.dismissed !== dismissed) throw invalid();
        return publish(preflight, slot.verify);
      }
      attempt = { ...prior, verify: slot.verifyStorage };
    } else {
      retry = undefined;
      const fence = slot.fence;
      if (fence && fence.epoch > stamp.epoch) throw invalid();
      const order = Math.max(fence?.order ?? 0, stamp.order) + 1;
      if (fence?.epoch === stamp.epoch && order - stamp.order > 1_000_000) throw invalid();
      const patch: OrderedPatch = fence?.epoch === stamp.epoch
        ? { dismissed, guideAction: { kind: 'choice', expectedUserId: userId, epoch: stamp.epoch, order } }
        : recover(userId, stamp.epoch, dismissed);
      attempt = { patch, verify: slot.verifyStorage };
    }

    for (;;) {
      const { patch } = attempt;
      const action = patch.guideAction;
      const body = JSON.stringify(UpdateSettingsSchema.parse({ onboardingState: patch }));
      const { response } = await slot.run(store => {
        if (!stillCurrent()) return { response: undefined };
        if (action.kind === 'recover' && slot.fence && slot.fence.epoch > action.baseEpoch) throw invalid();
        const fence = action.kind === 'choice'
          ? { epoch: action.epoch, order: action.order, automatic: false } : slot.fence;
        // Completion is conditional on a base and never orders visibility.
        // Verify ownership at entry, but do not claim the explicit-choice slot.
        if (action.kind !== 'completion') {
          store(fence, body, attempt.replaces);
          retry = attempt;
        }
        // Web Locks can deliver their result after fetch has settled. Revoke
        // stale reads at refusal headers, not after lock delivery or decoding.
        const response = guideRequest(userId, signal, body, slot.verify).then(reply => {
          slot.verify();
          if (reply.status !== 200) revokeReads();
          return reply;
        });
        // Observe rejection immediately, including if admission itself fails
        // after entry. The queue still receives and handles the original error.
        void response.catch(() => {});
        return { response };
      });
      if (!response) return;
      const reply = await response;
      slot.verify();
      if (reply.status !== 200 && reply.status !== 409) throw invalid();
      const raw = await json(reply);
      slot.verify();
      if (reply.status === 409 && GuideRefusalSchema.safeParse(raw).success) {
        retry = undefined;
        throw invalid();
      }
      const receipt = receiptFor(reply.status, raw, patch);
      if (reply.status === 409) {
        retry = undefined;
        if (receipt.outcome === 'recovery_stale' && !attempt.replaces) {
          attempt = { patch: recover(userId, receipt.stamp.epoch, dismissed),
            replaces: receipt.attemptId, verify: slot.verifyStorage };
          continue;
        }
        throw invalid();
      }
      if (action.kind !== 'completion') {
        await slot.run(store => store(action.kind === 'recover' ? receipt.stamp : slot.fence, undefined, attempt.replaces));
      }
      slot.verify();
      attempt.receipt = receipt;
      const confirmed = await read(slot.verify, receipt);
      if (retry === attempt) retry = undefined;
      return publish(confirmed, slot.verify);
    }
  }

  async function mark(flag: 'firstAiQueryMade' | 'shortcutsModalViewed' | 'pageCreatedOrEdited') {
    // Sparse milestone-only patches have no visibility/order semantics.
    const check = () => signal.throwIfAborted();
    const reply = await guideRequest(userId, signal, JSON.stringify({ onboardingState: { [flag]: true } }));
    check();
    if (reply.status !== 200) throw invalid();
    const confirmed = await read(check);
    if (!confirmed.settings.onboardingState[flag]) throw invalid();
    publish(confirmed, check);
  }
  return { reserve, save, mark, evidence };
}
