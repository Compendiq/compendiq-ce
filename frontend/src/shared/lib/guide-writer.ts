import type { QueryClient } from '@tanstack/react-query';
import {
  GuideReceiptSchema, GuideRefusalSchema, OnboardingStatePatchSchema, SettingsResponseSchema,
  UpdateSettingsSchema, type GuidePatch, type GuideReceipt, type GuideStamp, type SettingsResponse,
} from '@compendiq/contracts';
import { guideNonce, guideSlot } from './guide-storage';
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
  replaced: boolean;
  verify: () => void;
  receipt?: GuideReceipt;
}

/** One writer per login. A new login may use an issued number as a floor,
 * never as permission to finish, resend or display the previous intent. */
export function guideWriter(client: QueryClient, userId: string, signal: AbortSignal) {
  let retry: Attempt | undefined;
  const cached = () => client.getQueryData<SettingsResponse>(settingsKey);
  const revokeReads = () => { void client.cancelQueries({ queryKey: settingsKey, exact: true }); };

  async function read(check: () => void, receipt?: GuideReceipt) {
    check();
    const response = await guideRequest(userId, signal);
    check();
    if (response.status !== 200) throw invalid();
    const settings = settingsSchema.parse(await json(response));
    check();
    const { guideStamp: stamp, onboardingState: state } = settings;
    if (stamp.userId !== userId || (stamp.automatic && !state.dismissed)) throw invalid();
    const old = cached();
    const previous = old?.onboardingState;
    if ((previous?.completedAt && previous.completedAt !== state.completedAt)
      || (previous?.firstAiQueryMade && !state.firstAiQueryMade)
      || (previous?.pageCreatedOrEdited && !state.pageCreatedOrEdited)
      || (previous?.shortcutsModalViewed && !state.shortcutsModalViewed)) throw invalid();
    if (old?.guideStamp?.userId === userId) {
      const delta = compare(stamp, old.guideStamp);
      if (delta < 0 || (!delta && previous?.dismissed !== state.dismissed)) throw invalid();
    }
    if (receipt && (compare(stamp, receipt.stamp) < 0 || state.dismissed !== receipt.dismissed
      || (receipt.outcome === 'completion' && !state.completedAt))) throw invalid();
    return settings;
  }

  function publish(settings: SettingsResponse, check: () => void) {
    check();
    revokeReads();
    check();
    client.setQueryData(settingsKey, settings);
    return settings;
  }

  async function save(dismissed: boolean, current: () => boolean, earned?: SettingsResponse) {
    const check = () => {
      signal.throwIfAborted();
      if (!current()) throw invalid();
    };
    check();
    const slot = guideSlot(userId, guideNonce(), check);
    const fresh = await read(slot.verify);
    slot.verify();
    const stamp = fresh.guideStamp;
    let attempt: Attempt;
    if (earned) {
      if (fresh.onboardingState.completedAt) return publish(fresh, slot.verify);
      const base = settingsSchema.parse(earned).guideStamp;
      if (base.userId !== userId || compare(stamp, base) < 0) throw invalid();
      attempt = {
        patch: { completedAt: new Date().toISOString(), dismissed: true,
          guideAction: { kind: 'completion', expectedUserId: userId,
            base: { epoch: base.epoch, order: base.order, automatic: base.automatic } } },
        replaced: false, verify: slot.verifyStorage,
      };
    } else if (retry && retry.patch.dismissed === dismissed) {
      // An ambiguous result is not a refusal. GET alone cannot prove that
      // our recovery won. Retry the identical bytes, never a renumbered PUT.
      const prior = retry;
      retry = undefined;
      prior.verify();
      if (prior.receipt) {
        if (compare(stamp, prior.receipt.stamp) < 0 || fresh.onboardingState.dismissed !== dismissed) throw invalid();
        return publish(fresh, slot.verify);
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
      attempt = { patch, replaced: false, verify: slot.verifyStorage };
    }

    for (;;) {
      const { patch } = attempt;
      const action = patch.guideAction;
      const body = JSON.stringify(UpdateSettingsSchema.parse({ onboardingState: patch }));
      const { response } = await slot.run(store => {
        const fence = action.kind === 'choice'
          ? { epoch: action.epoch, order: action.order, automatic: false } : slot.fence;
        store(fence, body);
        if (!earned) retry = attempt;
        slot.verify();
        // Web Locks can deliver their result after fetch has settled. Revoke
        // stale reads at refusal headers, not after lock delivery or decoding.
        const response = guideRequest(userId, signal, body).then(reply => {
          slot.verify();
          if (reply.status !== 200) revokeReads();
          return reply;
        });
        // Observe rejection immediately, including if admission itself fails
        // after entry. The queue still receives and handles the original error.
        void response.catch(() => {});
        return { response };
      });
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
        if (receipt.outcome === 'recovery_stale' && !attempt.replaced) {
          attempt = { patch: recover(userId, receipt.stamp.epoch, dismissed), replaced: true, verify: slot.verifyStorage };
          continue;
        }
        throw invalid();
      }
      await slot.run(store => store(action.kind === 'recover' ? receipt.stamp : slot.fence));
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
    if (!confirmed.onboardingState[flag]) throw invalid();
    publish(confirmed, check);
  }
  return { save, mark };
}
