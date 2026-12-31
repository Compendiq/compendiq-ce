import { z } from 'zod';
import {
  GuideReceiptSchema, GuideStampSchema, OnboardingStatePatchSchema,
  type GuidePatch, type GuideReceipt, type GuideRefusal, type GuideStamp, type OnboardingStatePatch,
} from '@compendiq/contracts';
import { query } from '../db/postgres.js';
import { SanitizedDatabaseError } from '../db/sanitized-database-error.js';
import { inTransaction } from './page-write-admission.js';

// Validate the sparse row, not the public projection: a missing dismissed
// and an explicit reopen look identical after applying read defaults.
const storedStamp = GuideStampSchema.extend({ recoveryId: z.string().optional() });
const storedGuide = OnboardingStatePatchSchema.extend({ guideStamp: storedStamp.optional() }).strip();
const initial: GuideStamp = { epoch: 0, order: 0, automatic: false };
type Delta = OnboardingStatePatch & { guideStamp?: z.infer<typeof storedStamp> };

// jsonb prints numeric in decimal, without exponents. Test for nonzero
// fractional digits in PostgreSQL, before pg's JSON.parse can round them away.
export const guideColumns = `onboarding_state,
  COALESCE(onboarding_state #>> '{guideStamp,epoch}' ~ '[.][0-9]*[1-9]', false)
  OR COALESCE(onboarding_state #>> '{guideStamp,order}' ~ '[.][0-9]*[1-9]', false) AS fractional_counter`;
type Row = { onboarding_state: unknown; fractional_counter: boolean };

function readGuide(userId: string, row: Row) {
  if (row.fractional_counter) return;
  const parsed = storedGuide.safeParse(row.onboarding_state);
  if (!parsed.success) return;
  const { guideStamp, dismissed, completedAt } = parsed.data;
  if (!guideStamp) return { stamp: initial, recoveryId: undefined, progress: parsed.data };
  if (dismissed === undefined || (guideStamp.automatic && (!dismissed || !completedAt))) return;
  const { recoveryId, ...stamp } = guideStamp;
  // A marker is valid exactly when it could prove this owner's replay.
  if (recoveryId !== undefined && !GuideReceiptSchema.safeParse({
    outcome: 'recovery_retry', attemptId: recoveryId, userId, dismissed, stamp,
  }).success) return;
  return { stamp, recoveryId, progress: parsed.data };
}

export function readGuideStamp(userId: string, row: Row): GuideStamp | undefined {
  return readGuide(userId, row)?.stamp;
}

export class GuideAccessDenied extends Error {}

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

function decide(userId: string, row: Row, patch: GuidePatch): Decision {
  const guide = readGuide(userId, row);
  if (!guide) throw new GuideRejected('guide_state_invalid');
  const { stamp, recoveryId, progress: raw } = guide;
  const current = { userId, dismissed: raw.dismissed === true, stamp };
  const { guideAction: action, dismissed, completedAt, ...flags } = patch;
  if (action?.kind === 'recover') {
    const { baseEpoch, attemptId } = action;
    if (baseEpoch > stamp.epoch) throw new GuideRejected('guide_future');
    if (baseEpoch < stamp.epoch) {
      const outcome = recoveryId === attemptId ? 'recovery_retry'
        : recoveryId && stamp.epoch - 1 === baseEpoch ? 'recovery_stale' : 'recovery_displaced';
      return { delta: {}, receipt: { ...current, outcome, attemptId } };
    }
    if (baseEpoch === Number.MAX_SAFE_INTEGER) throw new GuideRejected('guide_epoch_exhausted');
    const next = { epoch: baseEpoch + 1, order: 0, automatic: false };
    return {
      delta: { dismissed, guideStamp: { ...next, recoveryId: attemptId } },
      receipt: { userId, outcome: 'recovered', attemptId, dismissed: dismissed!, stamp: next },
    };
  }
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
    // Even an exact base can come from a reload after a reopen. Only the
    // absence of a saved choice lets completion hide the guide.
    const rank = action ? compare(action.base, stamp) : undefined;
    if (rank !== undefined && rank > 0) throw new GuideRejected('guide_future');
    const hide = first && raw.dismissed === undefined && (!action || rank === 0);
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
  const { rows } = await query<Row>(`SELECT ${guideColumns} FROM user_settings WHERE user_id = $1`, [userId]);
  decide(userId, rows[0] ?? { onboarding_state: {}, fractional_counter: false }, patch);
}

export async function saveGuide(userId: string, role: 'user' | 'admin', patch: GuidePatch,
  updates: string[], values: unknown[]) {
  try {
    return await inTransaction(async client => {
      const recovering = patch.guideAction?.kind === 'recover';
      if (recovering) {
        // Authentication can have served cached claims. Hold their live
        // authority through COMMIT, before taking the settings row lock.
        const owner = await client.query(
          'SELECT 1 FROM users WHERE id = $1 AND role = $2 AND deactivated_at IS NULL FOR SHARE', [userId, role],
        );
        if (owner.rowCount !== 1) throw new GuideAccessDenied();
      } else {
        await client.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
      }
      const locked = await client.query<Row & { original: string }>(
        `SELECT ${guideColumns}, onboarding_state::text AS original FROM user_settings WHERE user_id = $1 FOR UPDATE`,
        [userId],
      );
      if (locked.rowCount !== 1) {
        if (recovering) throw new GuideRejected('guide_state_invalid');
        throw new Error('Missing guide state');
      }
      const row = locked.rows[0]!;
      const { delta, receipt } = decide(userId, row, patch);
      let expected = `$${values.length + 1}::jsonb`;
      if (Object.keys(delta).length) {
        values.push(JSON.stringify(delta));
        updates.push(`onboarding_state = onboarding_state || $${values.length}::jsonb`);
        expected = `$${values.length + 1}::jsonb || $${values.length}::jsonb`;
      }
      if (!updates.length) return { changed: false, receipt };

      // Compare in PostgreSQL at full precision, including unknown siblings
      // and any changes a BEFORE trigger might have made to the stamp.
      values.push(row.original, userId);
      const saved = await client.query<{ matches: boolean }>(
        `UPDATE user_settings SET ${updates.join(', ')}, updated_at = NOW()
          WHERE user_id = $${values.length} RETURNING onboarding_state = (${expected}) AS matches`, values,
      );
      if (saved.rowCount !== 1 || !saved.rows[0]!.matches) {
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
