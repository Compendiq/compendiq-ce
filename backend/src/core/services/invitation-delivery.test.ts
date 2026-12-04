/**
 * `deliverAccountInvitation` (#1737, ee#313): one bounded, non-rejecting
 * delivery decision, and no password in any serialized log record.
 *
 * The real `email-service` and `email-templates` run; only `nodemailer` (the
 * SMTP boundary) is mocked. The logger is a real pino instance with pino's
 * default serializers (as in production) writing JSON lines to memory, so the
 * assertions read what would actually be emitted, nested error fields included.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Read when invitation-delivery loads (vitestIntOr), so set it before the import.
vi.hoisted(() => {
  process.env.INVITATION_SEND_TIMEOUT_MS = '150';
});

const { sendMail, records, failures } = vi.hoisted(() => ({
  sendMail: vi.fn(),
  records: [] as string[],
  failures: { template: false, sendEmail: null as null | Promise<never> },
}));

vi.mock('nodemailer', () => ({
  default: { createTransport: vi.fn(() => ({ sendMail, close: vi.fn() })) },
}));

vi.mock('../utils/logger.js', async () => {
  const { default: pino } = await import('pino');
  const logger = pino({ level: 'trace' }, { write: (line: string) => { records.push(line); } });
  return { logger, PINO_REDACT_PATHS: [] };
});

// Passthrough to the real template, except for the case that makes it throw.
vi.mock('./email-templates.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./email-templates.js')>();
  return {
    ...actual,
    accountInvitation: (...args: Parameters<typeof actual.accountInvitation>) => {
      if (failures.template) throw new Error(`template exploded for ${args[0].temporaryPassword}`);
      return actual.accountInvitation(...args);
    },
  };
});

// Passthrough to the real sender, except for the case where the sender itself
// rejects (it never does in production).
vi.mock('./email-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./email-service.js')>();
  return {
    ...actual,
    sendEmail: (...args: Parameters<typeof actual.sendEmail>) => failures.sendEmail ?? actual.sendEmail(...args),
  };
});

import { sendEmail, updateSmtpConfig } from './email-service.js';
import { deliverAccountInvitation, INVITATION_SEND_TIMEOUT_MS } from './invitation-delivery.js';

const PASSWORD = 'Hostile-Temp-Pw-7f3e9c2a';
const USER = { id: '6a1f8d1e-0c1b-4c2e-9d5f-2b7a4e8c9d10', username: 'invitee', email: 'invitee@example.test', displayName: 'In Vitee' };

interface LogRecord { level: number; msg: string; userId?: string; transportCode?: string; smtpStatus?: number; [k: string]: unknown }

const parsed = (): LogRecord[] => records.map((line) => JSON.parse(line) as LogRecord);
const serialized = (): string => records.join('');
const deliver = (extra: Partial<Parameters<typeof deliverAccountInvitation>[0]> = {}) =>
  deliverAccountInvitation({ user: USER, temporaryPassword: PASSWORD, invitedByName: 'Admin Alice', ...extra });
// Real, short delays: the cases pin how the helper's real `setTimeout` bound
// interleaves with a transport that settles later on the same event loop
// (no unhandled rejection, which log lines appear and in which order).
const later = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** A transport error whose given property carries the password. */
function hostileError(property: string): Error {
  const err = new Error('SMTP transport failed') as Error & Record<string, unknown>;
  switch (property) {
    case 'message': err.message = `550 rejected: ${PASSWORD}`; break;
    case 'response': err.response = `554 5.7.1 content rejected: ${PASSWORD}`; break;
    case 'code': err.code = PASSWORD; break;
    case 'responseCode': err.responseCode = PASSWORD; break;
    case 'command': err.command = `DATA ${PASSWORD}`; break;
    case 'cause': err.cause = new Error(`inner: ${PASSWORD}`); break;
    case 'nested': err.details = { envelope: { body: { html: `<p>${PASSWORD}</p>` } } }; break;
    default: throw new Error(`unknown property ${property}`);
  }
  return err;
}

describe('deliverAccountInvitation', () => {
  beforeEach(() => {
    sendMail.mockReset();
    sendMail.mockResolvedValue({ messageId: 'm-1' });
    failures.template = false;
    failures.sendEmail = null;
    updateSmtpConfig({ enabled: true, host: 'smtp.invite.test', port: 587 });
    // Only what the case itself logs.
    records.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    updateSmtpConfig({ enabled: false, host: '' });
  });

  /** Starts a delivery and reports whether it has settled, on the controlled clock. */
  function track(promise: Promise<boolean>) {
    const state: { settled: boolean; value?: boolean } = { settled: false };
    void promise.then((value) => { state.settled = true; state.value = value; });
    return state;
  }

  it('confirmed: true, one mail to the address carrying the password and the inviter', async () => {
    await expect(deliver()).resolves.toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0]![0] as { to: string; html: string };
    expect(mail.to).toBe(USER.email);
    expect(mail.html).toContain(PASSWORD);
    expect(mail.html).toContain('Admin Alice');
    expect(serialized()).not.toContain(PASSWORD);
  });

  it('absent inviter name: the mail names a fixed neutral label', async () => {
    await expect(deliverAccountInvitation({ user: USER, temporaryPassword: PASSWORD })).resolves.toBe(true);
    const mail = sendMail.mock.calls[0]![0] as { html: string };
    expect(mail.html).toContain('An administrator');
  });

  it('no email address: false without an attempt or a log line', async () => {
    await expect(deliver({ user: { ...USER, email: null } })).resolves.toBe(false);
    expect(sendMail).not.toHaveBeenCalled();
    expect(records).toEqual([]);
  });

  it('SMTP not configured: false', async () => {
    updateSmtpConfig({ enabled: false, host: '' });
    await expect(deliver()).resolves.toBe(false);
    expect(sendMail).not.toHaveBeenCalled();
    expect(serialized()).not.toContain(PASSWORD);
  });

  it('transport rejects: false, the fixed error diagnostic only', async () => {
    sendMail.mockRejectedValue(hostileError('message'));
    await expect(deliver()).resolves.toBe(false);
    const errors = parsed().filter((r) => r.level === 50);
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toHaveProperty('err');
    expect(serialized()).not.toContain(PASSWORD);
  });

  it('transport throws synchronously: false, no password logged', async () => {
    sendMail.mockImplementation(() => { throw hostileError('message'); });
    await expect(deliver()).resolves.toBe(false);
    expect(serialized()).not.toContain(PASSWORD);
  });

  it('template throws: false, one fixed warn with userId, no attempt', async () => {
    failures.template = true;
    await expect(deliver()).resolves.toBe(false);
    expect(sendMail).not.toHaveBeenCalled();
    expect(parsed().filter((r) => r.level === 40)).toEqual([
      expect.objectContaining({ userId: USER.id, msg: 'invitation: invitation email failed' }),
    ]);
    expect(parsed()[0]).not.toHaveProperty('err');
    expect(serialized()).not.toContain(PASSWORD);
  });

  it('never settles: false exactly when the (shortened) bound expires, one fixed warn', async () => {
    vi.useFakeTimers();
    sendMail.mockReturnValue(new Promise(() => {}));
    const outcome = track(deliver({ timeoutMs: 20 }));
    await vi.advanceTimersByTimeAsync(19);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual({ settled: true, value: false });
    expect(parsed()).toEqual([
      expect.objectContaining({ level: 40, userId: USER.id, msg: 'invitation: invitation email not confirmed in time' }),
    ]);
  });

  it('timeoutMs above the bound is capped at INVITATION_SEND_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    sendMail.mockReturnValue(new Promise(() => {}));
    const outcome = track(deliver({ timeoutMs: INVITATION_SEND_TIMEOUT_MS + 60_000 }));
    await vi.advanceTimersByTimeAsync(INVITATION_SEND_TIMEOUT_MS - 1);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual({ settled: true, value: false });
  });

  it('a confirmation after the bound is still not confirmed', async () => {
    sendMail.mockImplementation(() => later(60).then(() => ({ messageId: 'late' })));
    await expect(deliver({ timeoutMs: 10 })).resolves.toBe(false);
    await later(100);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('transport rejection after the bound: handled, fixed diagnostics only', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      sendMail.mockImplementation(() => later(60).then(() => { throw hostileError('response'); }));
      await expect(deliver({ timeoutMs: 10 })).resolves.toBe(false);
      await later(120);
      const levels = parsed().map((r) => [r.level, r.msg]);
      expect(levels).toEqual([
        [40, 'invitation: invitation email not confirmed in time'],
        [50, 'Failed to send email (error details withheld)'],
      ]);
      expect(serialized()).not.toContain(PASSWORD);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('sender rejection after the bound: handled, one more fixed warn', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      failures.sendEmail = later(60).then(() => { throw hostileError('message'); });
      await expect(deliver({ timeoutMs: 10 })).resolves.toBe(false);
      await later(120);
      expect(parsed().map((r) => [r.level, r.msg, r.userId])).toEqual([
        [40, 'invitation: invitation email not confirmed in time', USER.id],
        [40, 'invitation: invitation email failed', USER.id],
      ]);
      expect(serialized()).not.toContain(PASSWORD);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  describe('hostile transport diagnostics, through the Nodemailer boundary', () => {
    it.each(['message', 'response', 'code', 'responseCode', 'command', 'cause', 'nested'])(
      'password in err.%s never reaches a serialized log record',
      async (property) => {
        sendMail.mockRejectedValue(hostileError(property));
        await expect(deliver()).resolves.toBe(false);
        expect(parsed().some((r) => r.msg === 'Failed to send email (error details withheld)')).toBe(true);
        expect(serialized()).not.toContain(PASSWORD);
      },
    );

    it('the capture would show it: an ordinary send logs the same error in full', async () => {
      // Control for the cases above: the non-sensitive path serializes the
      // error object, nested properties included.
      for (const property of ['message', 'response', 'cause', 'nested']) {
        records.length = 0;
        sendMail.mockRejectedValue(hostileError(property));
        await sendEmail(USER.email, 'Subject', '<p>body</p>');
        expect(serialized(), property).toContain(PASSWORD);
      }
    });

    it('names only a known transport code and an in-range SMTP status', async () => {
      const known = Object.assign(new Error(`535 auth failed ${PASSWORD}`), { code: 'EAUTH', responseCode: 535 });
      sendMail.mockRejectedValue(known);
      await deliver();
      expect(parsed().find((r) => r.level === 50)).toMatchObject({ transportCode: 'EAUTH', smtpStatus: 535 });

      for (const [code, responseCode] of [['EWHATEVER', 999], ['EAUTH', 535.5], [42, '535']] as const) {
        records.length = 0;
        sendMail.mockRejectedValue(Object.assign(new Error('x'), { code, responseCode }));
        await deliver();
        const record = parsed().find((r) => r.level === 50)!;
        if (code === 'EAUTH') expect(record.transportCode).toBe('EAUTH');
        else expect(record).not.toHaveProperty('transportCode');
        expect(record).not.toHaveProperty('smtpStatus');
      }
    });
  });
});
