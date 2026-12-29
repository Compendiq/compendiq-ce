import { isDeepStrictEqual } from 'node:util';
import {
  GuideStampSchema, OnboardingStatePatchSchema,
  type GuidePatch, type GuideReceipt, type GuideRefusal, type GuideStamp, type OnboardingStatePatch,
} from '@compendiq/contracts';
import { query } from '../db/postgres.js';
import { SanitizedDatabaseError } from '../db/sanitized-database-error.js';
import { inTransaction } from './page-write-admission.js';

// Validate the sparse row, not the public projection: a missing dismissed
// and an explicit reopen look identical after applying read defaults.
const storedGuide = OnboardingStatePatchSchema.extend({ guideStamp: GuideStampSchema.optional() }).strip();
const initial: GuideStamp = { epoch: 0, order: 0, automatic: false };
type Delta = OnboardingStatePatch & { guideStamp?: GuideStamp };
type Row = { onboarding_state: Record<string, unknown> };

export function readGuideStamp(raw: unknown): GuideStamp | undefined {
  const parsed = storedGuide.safeParse(raw);
  if (!parsed.success) return;
  const { guideStamp, dismissed, completedAt } = parsed.data;
  if (!guideStamp) return initial;
  if (dismissed === undefined || (guideStamp.automatic && (!dismissed || !completedAt))) return;
  return guideStamp;
}

export class GuideRejected extends Error {
  constructor(readonly code: GuideRefusal['code']) {
    super(code);
  }
}

function compare(a: GuideStamp, b: GuideStamp): number {
  return a.epoch - b.epoch || a.order - b.order || Number(a.automatic) - Number(b.automatic);
}

interface Decision {
  delta: Delta;
  receipt?: GuideReceipt;
}

function decide(userId: string, raw: Row['onboarding_state'], patch: GuidePatch): Decision {
  const stamp = readGuideStamp(raw);
  if (!stamp) throw new GuideRejected('guide_state_invalid');
  const current = { userId, dismissed: raw.dismissed === true, stamp };
  const { guideAction: action, dismissed, completedAt, ...flags } = patch;
  if (action?.kind === 'choice') {
    const next = { epoch: action.epoch, order: action.order, automatic: false };
    if (next.epoch > stamp.epoch) throw new GuideRejected('guide_future');
    const rank = compare(next, stamp);
    if (rank <= 0) {
      const outcome = rank < 0 ? 'superseded' : dismissed === current.dismissed ? 'retry' : 'conflict';
      return { delta: {}, receipt: { ...current, outcome } };
    }
    if (next.order - stamp.order > 1_000_000) throw new GuideRejected('guide_order_gap');
    return {
      delta: { dismissed, guideStamp: next },
      receipt: { userId, dismissed: dismissed!, stamp: next, outcome: 'applied' },
    };
  }

  const delta: Delta = {};
  for (const key of Object.keys(flags) as (keyof typeof flags)[]) {
    if (flags[key] !== raw[key]) delta[key] = flags[key];
  }
  const first = completedAt != null && raw.completedAt == null;
  if (first) delta.completedAt = completedAt;
  if (completedAt != null && dismissed === true) {
    // The untagged pair could have been earned before the reopen. Only an
    // exact tagged observation can distinguish a genuinely later graduation.
    const rank = action ? compare(action.base, stamp) : undefined;
    if (rank !== undefined && rank > 0) throw new GuideRejected('guide_future');
    const hide = first && !current.dismissed && (action ? rank === 0 : raw.dismissed === undefined);
    if (hide) {
      delta.dismissed = true;
      delta.guideStamp = { ...stamp, automatic: true };
    }
    if (action) {
      return { delta, receipt: {
        userId, outcome: 'completion', dismissed: hide || current.dismissed, stamp: delta.guideStamp ?? stamp,
        completion: first ? 'recorded' : 'already_present', hide: hide ? 'applied' : 'skipped',
      } };
    }
  } else if (dismissed !== undefined) {
    if (stamp.epoch === Number.MAX_SAFE_INTEGER) throw new GuideRejected('guide_epoch_exhausted');
    delta.dismissed = dismissed;
    delta.guideStamp = { epoch: stamp.epoch + 1, order: 0, automatic: false };
  }
  return { delta };
}

// Before legacy sibling effects only. No lock or decision survives this read.
export async function preflightGuide(userId: string, patch: GuidePatch): Promise<void> {
  const { rows } = await query<Row>('SELECT onboarding_state FROM user_settings WHERE user_id = $1', [userId]);
  decide(userId, rows.length ? rows[0]!.onboarding_state : {}, patch);
}

export async function saveGuide(userId: string, patch: GuidePatch, updates: string[], values: unknown[]) {
  try {
    return await inTransaction(async client => {
      await client.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
      const locked = await client.query<Row>(
        'SELECT onboarding_state FROM user_settings WHERE user_id = $1 FOR UPDATE', [userId],
      );
      if (locked.rowCount !== 1) throw new Error('Missing guide state');
      const raw = locked.rows[0]!.onboarding_state;
      const { delta, receipt } = decide(userId, raw, patch);
      if (Object.keys(delta).length) {
        values.push(JSON.stringify(delta));
        updates.push(`onboarding_state = onboarding_state || $${values.length}::jsonb`);
      }
      if (!updates.length) return { changed: false, receipt };

      values.push(userId);
      const saved = await client.query<Row>(
        `UPDATE user_settings SET ${updates.join(', ')}, updated_at = NOW()
          WHERE user_id = $${values.length} RETURNING onboarding_state`, values,
      );
      if (saved.rowCount !== 1 || !isDeepStrictEqual(saved.rows[0]!.onboarding_state, { ...raw, ...delta })) {
        throw new Error('Guide state not saved');
      }
      return { changed: true, receipt };
    });
  } catch (err) {
    // Only the legacy cached-deletion race is a no-op, and only after rollback.
    if (!patch.guideAction && err instanceof SanitizedDatabaseError && err.code === '23503'
      && err.constraint === 'user_settings_user_id_fkey') return { changed: false, receipt: undefined };
    throw err;
  }
}
