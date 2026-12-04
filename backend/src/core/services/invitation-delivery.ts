/**
 * Account invitation delivery with a bounded, awaited decision (#1737, ee#313).
 *
 * The single-user create route (`POST /api/admin/users`) and the Enterprise
 * bulk import both hand an invited user's generated password back to the
 * administrator exactly when delivery was not confirmed. This module owns the
 * decision for both: render the invitation, send it as a sensitive mail, and
 * wait for SMTP at most `INVITATION_SEND_TIMEOUT_MS`.
 *
 * The password appears only in the mail body. No log line here carries the
 * password, an error object or mail content: each failure is a fixed message
 * with the user's id.
 */

import { sendEmail } from './email-service.js';
import { accountInvitation } from './email-templates.js';
import { logger } from '../utils/logger.js';
import { vitestIntOr } from '../utils/safe-int.js';

/**
 * Upper bound on an awaited invitation send. nodemailer's own defaults (120 s
 * connect, 30 s greeting, 600 s socket) exceed what front proxies and load
 * balancers allow: they commonly time out at 30 s or less (30 s and 20 s
 * defaults exist), and a cut-off request leaves the user created with the
 * generated password lost. 15 s stays clearly below that and far above a
 * healthy SMTP exchange. Expiry means "delivery not confirmed": the caller
 * returns the password. It bounds the decision, not the send: a timed-out send
 * is not cancelled and may still be accepted later. Fixed in production;
 * Vitest may shorten it.
 */
export const INVITATION_SEND_TIMEOUT_MS = vitestIntOr('INVITATION_SEND_TIMEOUT_MS', 15_000);

/** Inviter shown in the mail when the caller has no acting administrator's name. */
const NEUTRAL_INVITER_LABEL = 'An administrator';

type SendOutcome = { kind: 'settled'; sent: boolean } | { kind: 'failed' } | { kind: 'timed_out' };

/**
 * True only when SMTP confirmed the send within the bound. Never rejects. No
 * password, error object or mail content in any log.
 *
 * A user without an email address resolves `false` without an attempt or a
 * log line. A rejection (template or sender) logs one fixed `warn`, also when
 * it arrives after the bound expired; the expiry itself logs another.
 */
export async function deliverAccountInvitation(opts: {
  user: { id: string; username: string; email: string | null; displayName: string | null };
  temporaryPassword: string;
  /** Absent → a fixed neutral label. */
  invitedByName?: string;
  /** Can only shorten `INVITATION_SEND_TIMEOUT_MS`. */
  timeoutMs?: number;
}): Promise<boolean> {
  const { user, temporaryPassword } = opts;
  const email = user.email;
  if (!email) return false;

  const bound = opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 0
    ? Math.min(opts.timeoutMs, INVITATION_SEND_TIMEOUT_MS)
    : INVITATION_SEND_TIMEOUT_MS;

  // Rendering, sending and awaiting are one decision: a throwing template or
  // sender becomes `failed`, handled here whether or not the bound expired.
  const attempt: Promise<SendOutcome> = (async () => {
    const frontendUrl = (process.env.FRONTEND_URL ?? '').split(',')[0]?.trim();
    const tpl = accountInvitation({
      recipientName: user.displayName ?? user.username,
      username: user.username,
      temporaryPassword,
      invitedByName: opts.invitedByName ?? NEUTRAL_INVITER_LABEL,
      loginUrl: frontendUrl ? `${frontendUrl}/login` : undefined,
    });
    return sendEmail(email, tpl.subject, tpl.html, { sensitive: true });
  })().then(
    (sent): SendOutcome => ({ kind: 'settled', sent: sent === true }),
    (): SendOutcome => {
      logger.warn({ userId: user.id }, 'invitation: invitation email failed');
      return { kind: 'failed' };
    },
  );

  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<SendOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timed_out' }), bound);
  });
  try {
    const outcome = await Promise.race([attempt, expiry]);
    if (outcome.kind === 'timed_out') {
      logger.warn({ userId: user.id }, 'invitation: invitation email not confirmed in time');
      return false;
    }
    return outcome.kind === 'settled' && outcome.sent;
  } finally {
    clearTimeout(timer);
  }
}
