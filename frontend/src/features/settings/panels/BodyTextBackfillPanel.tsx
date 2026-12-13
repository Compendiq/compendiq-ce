import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertTriangle,
  CheckCircle2,
  CircleDashed,
  Clock,
  Loader2,
  RefreshCw,
  RotateCw,
  XCircle,
} from 'lucide-react';
import {
  BODY_TEXT_BACKFILL_LIMITS,
  type BodyTextBackfillCondition,
  type BodyTextBackfillCounterName,
  type BodyTextBackfillFailedAttempt,
  type BodyTextBackfillPageOutcome,
  type BodyTextBackfillPagesResponse,
  type BodyTextBackfillReason,
  type BodyTextBackfillStatus,
  type BodyTextBackfillWitnessKind,
} from '@compendiq/contracts';
import { Skeleton } from '../../../shared/components/feedback/Skeleton';
import { neutralChipClass } from '../../../shared/components/badges/neutral-chip';
import { useNoticeRetry } from '../../../shared/hooks/use-notice-retry';
import {
  BODY_TEXT_BACKFILL_STATUS_KEY,
  fetchBodyTextBackfillPages,
  requestBodyTextBackfillPass,
  useBodyTextBackfillStatus,
  type BackfillPagesRequest,
  type BackfillPassAnswer,
} from './body-text-backfill-api';

/**
 * Settings → AI Models → Search text repair (#2115, #2116; design B §4.4).
 *
 * An administrator comes here rarely, after an upgrade or a search complaint,
 * and asks in order: is it finished or broken; which pages are still wrong;
 * what can I do about one of them.
 *
 * Three rules shape everything below:
 *
 *  - Only the stored state and lease describe the job. Lost contact and
 *    recorded failures are independent observations, never ordered against
 *    the state. Neither list is a complete history.
 *  - **One list response at a time.** The list section renders one response
 *    whole (coverage, rows, count, time). It is requested only by the reader's
 *    own action, never by a status poll, window focus or a reconnect, and no
 *    earlier response is ever brought back.
 *  - **No control is removed while it can hold focus.** Pending and blocked
 *    controls are `aria-disabled` with a refusing handler, never native
 *    `disabled`.
 */


/** A running pass whose last heartbeat is older than this (by the response's own clock) says so. */
const HEARTBEAT_NOTICE_MS = 3 * 60_000;

const BUTTON =
  'nm-button-ghost px-2.5 py-1 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-90 aria-disabled:hover:bg-transparent aria-disabled:active:bg-transparent';

/* ─── Copy ──────────────────────────────────────────────────────────────── */

const REASON_LABEL: Record<BodyTextBackfillReason, string> = {
  paired_exempt: 'Shares text with a kept copy',
  identity_conflict: 'Version slot occupied',
  unindexable: 'Too large to index',
  page_too_large: 'Over the repair limits',
};

const REASONS = Object.keys(REASON_LABEL) as BodyTextBackfillReason[];

const NEXT_PASS = 'The next pass checks this page again.';

/**
 * What changes a listed page, per reason and witness kind (design B §4.3.1).
 * No line says a pass repairs the page: each names what changes it and ends by
 * saying the next pass checks it again and decides on what it then finds.
 */
const PAIRED_EXEMPT_REMEDY: Record<BodyTextBackfillWitnessKind, string> = {
  baseline_snapshot: `A version linked to a baseline holds the same text and is permanently exempt from repair. Neither retention nor a new baseline removes the link. If you can edit the page, saving it can correct the published search text, not the linked version. The page stays listed while it shares that text. ${NEXT_PASS}`,
  text_only_snapshot: `A version without a baseline holds the same text, and the job never rewrites it. Nothing to do here: it ends if version retention removes that version. ${NEXT_PASS}`,
  frozen_page_text: `The job cannot change this text while the page is frozen. If a matching version is linked to a baseline, that version is permanently exempt from repair. Thawing does not remove a baseline link or guarantee repair. ${NEXT_PASS}`,
  other_copy: `Another copy of the page holds the same text. Save the page or the draft that holds that copy, or let version retention remove that version. ${NEXT_PASS}`,
};

const IDENTITY_REMEDY = `Correcting this page would move its current version onto a version slot that is already occupied. Open the page and save it; for a Confluence page it also ends when the next sync overwrites the page. ${NEXT_PASS}`;
const UNINDEXABLE_REMEDY = `The corrected published text is too long for the keyword index. Shorten the published text of the page. ${NEXT_PASS}`;

function formatBytes(bytes: number): string {
  // A one-byte excess must not look like an exact match for the limit.
  if (bytes > BODY_TEXT_BACKFILL_LIMITS.maxCorrectedMib * 1_048_576) return `${bytes.toLocaleString()} bytes`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MiB`;
  if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(1)} KiB`;
  return `${bytes} bytes`;
}

function remedyFor(item: BodyTextBackfillPageOutcome): ReactNode {
  switch (item.reason) {
    case 'paired_exempt': {
      if (item.basis.kind !== 'witness') return PAIRED_EXEMPT_REMEDY.other_copy;
      const { witnessKind: kind, witness } = item.basis;
      if (kind === 'frozen_page_text') {
        const field = witness === 'draft' ? 'draft' : 'published page';
        return `The ${field} contained the same text when checked. ${PAIRED_EXEMPT_REMEDY[kind]}`;
      }
      return PAIRED_EXEMPT_REMEDY[kind];
    }
    case 'identity_conflict':
      return IDENTITY_REMEDY;
    case 'unindexable':
      return UNINDEXABLE_REMEDY;
    case 'page_too_large':
      return (
        <>
          <span data-testid="backfill-size-note">
            Checking stopped at {item.copies.toLocaleString()} affected {item.copies === 1 ? 'copy' : 'copies'}
            {item.correctedBytes === null ? '' : ` and ${formatBytes(item.correctedBytes)} of corrected text`}
            {' '}(limits: {BODY_TEXT_BACKFILL_LIMITS.maxAffectedCopies} copies, {BODY_TEXT_BACKFILL_LIMITS.maxCorrectedMib} MiB).
            {' '}Copies after that point were not checked.
          </span>{' '}
          There is no per-page override. The page can stay listed indefinitely without blocking completion.
          Retention may bring it within the limits by removing eligible versions.{' '}
          Version retention is not per page: it is set by{' '}
          <code className="font-mono">RETENTION_VERSIONS_MAX</code> and, on Community Edition, the age window{' '}
          <code className="font-mono">page_versions_retention_days</code>. These settings apply to the whole
          installation. Lowering either can permanently remove eligible versions on other pages. {NEXT_PASS}
        </>
      );
  }
}

/** The closed map of fixed failure codes (the job's `BodyTextBackfillError.code`), spelled for a human. */
const FAILURE_SENTENCE: Record<string, string> = {
  state_invalid: 'The stored job state is not valid.',
  parent_heap_limit: 'This backend had too little free memory to start a run.',
  parser_heap_limit: 'The text parser ran out of memory.',
  parser_protocol: 'The text parser answered in a way the job did not accept.',
  parser_unavailable: 'The text parser could not be started or stopped answering.',
  claim_failed: 'The database refused the job’s claim.',
  state_timeout: 'The database did not answer in time.',
  ownership_lost: 'Another backend took over the job while this run was working.',
  reconciliation_failed: 'The job could not confirm what the database stored.',
  internal: 'An unexpected error ended the run.',
};

function failureSentence(code: string): string {
  const known = FAILURE_SENTENCE[code];
  if (known) return known;
  if (/^sql_[0-9A-Z]{5}$/.test(code)) return 'A database statement failed.';
  return 'See the backend log.';
}

/** The pass request's refusals (design B §4.3.3): which are informational, which are errors. */
const NOT_STARTED_SENTENCE: Record<string, { info: boolean; text: string }> = {
  lease_held: {
    info: true,
    text: 'No new pass was started: the job was claimed by a run. Request again when the status shows it has finished.',
  },
  local_run_active: {
    info: true,
    text: 'No new pass was started: this backend is inside a run of the job. Request again when the status shows it has finished.',
  },
  state_invalid: { info: false, text: 'No new pass was started: the stored job state is not valid.' },
  parent_heap_limit: {
    info: false,
    text: 'No new pass was started: this backend has too little free memory for the job. Check the backend log.',
  },
  claim_failed: { info: false, text: 'No new pass was started: the database refused the attempt. See the backend log.' },
  stopped: { info: false, text: 'No new pass was started: this backend is shutting down.' },
};
const NOT_STARTED_INTERRUPTED =
  'No new pass was started: the attempt was interrupted before it was claimed. See the backend log.';

const PASS_UNKNOWN_TEXT =
  'The backend could not confirm whether a pass started. Do not request again while a pass is shown as running. Without another heartbeat, its lease ends within 15 minutes and the next hourly run can take over.';

const COUNTER_LABEL: Record<BodyTextBackfillCounterName, string> = {
  repaired: 'Repaired',
  current: 'Already correct',
  diverged: 'Different text, left alone',
  no_ampersand: 'No markup to check',
  no_text: 'No text stored',
  oversized: 'Above 32 MiB, never loaded',
  unevaluable: 'Could not be evaluated',
  frozen: 'Frozen page',
  baseline_referenced: 'Linked to a baseline',
  paired_exempt: 'Shares text with a kept copy',
  identity_conflict: 'Version slot occupied',
  unindexable: 'Too large to index',
  owners: 'Pages examined',
  gone: 'Page removed meanwhile',
  busy: 'Busy, tried again later',
  changed: 'Changed meanwhile',
  page_too_large: 'Over the repair limits',
};

const ALL_COUNTERS = Object.keys(COUNTER_LABEL) as BodyTextBackfillCounterName[];

const HEADLINE_COUNTERS: Array<{ label: string; names: BodyTextBackfillCounterName[] }> = [
  { label: 'Repaired', names: ['repaired'] },
  { label: 'Left as is', names: ['paired_exempt', 'identity_conflict', 'unindexable'] },
  { label: 'Over the repair limits', names: ['page_too_large'] },
  { label: 'Single copies skipped', names: ['oversized', 'unevaluable'] },
];

/* ─── Times and numbers ─────────────────────────────────────────────────── */

const TIME_FIELDS = { hour: '2-digit', minute: '2-digit', second: '2-digit' } as const;

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, TIME_FIELDS);
}

/** "5 Dec 14:02:10"; the year only when it differs from the reference time's. */
function dateTimeLabel(iso: string, referenceIso: string): string {
  const date = new Date(iso);
  const year = date.getFullYear() !== new Date(referenceIso).getFullYear();
  const day = date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) });
  return `${day} ${date.toLocaleTimeString(undefined, TIME_FIELDS)}`;
}


function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/* ─── The state line ────────────────────────────────────────────────────── */

type Tone = 'ink' | 'muted' | 'warning' | 'success' | 'destructive';

interface StateLine {
  /** Changes when the line says something new, not on every poll. */
  key: string;
  word: string;
  sentence: string;
  tone: Tone;
  Icon: typeof Clock;
  spin?: boolean;
}

const TONE_CLASS: Record<Tone, string> = {
  ink: 'text-foreground',
  muted: 'text-muted-foreground',
  warning: 'text-warning',
  success: 'text-success',
  destructive: 'text-destructive',
};

function describeState(status: BodyTextBackfillStatus): StateLine {
  const { condition, state, serverTime, schedule } = status;
  const pass = state?.pass ?? 0;
  const key = `${condition}:${pass}`;
  const passLabel = pass > 0 ? `pass ${pass}` : 'a pass';
  const unresolved = state?.unresolved.count ?? 0;
  switch (condition as BodyTextBackfillCondition) {
    case 'invalid':
      return {
        key, word: 'Not valid', tone: 'destructive', Icon: XCircle,
        sentence: 'The stored job state is not valid. The job will not run until it is repaired (see “Search text repair” in the Admin Guide).',
      };
    case 'running': {
      const where = state && state.progress.highWater > 0
        ? `, up to page ${state.progress.cursor.toLocaleString()} of ${state.progress.highWater.toLocaleString()}`
        : '';
      const silent = state?.heartbeatAt
        ? Date.parse(serverTime) - Date.parse(state.heartbeatAt)
        : 0;
      const heartbeat = silent > HEARTBEAT_NOTICE_MS ? ` — no heartbeat for ${Math.floor(silent / 60_000)} min` : '';
      const lease = state?.leaseExpiresAt
        ? `. Without another heartbeat, the lease expires ${dateTimeLabel(state.leaseExpiresAt, serverTime)}.`
        : '';
      return { key, word: 'Running', tone: 'ink', Icon: Loader2, spin: true, sentence: `${passLabel}${where}${heartbeat}${lease}` };
    }
    case 'stalled':
      return {
        key, word: 'No progress', tone: 'warning', Icon: AlertTriangle,
        sentence: `${passLabel} is claimed, and no backend has reported progress for ${schedule.leaseMinutes} minutes. The next hourly run takes it over.`,
      };
    case 'paused':
      return {
        key, word: 'Paused', tone: 'muted', Icon: Clock,
        sentence: `${passLabel} is unfinished${state && state.progress.cursor > 0 ? ` at page ${state.progress.cursor.toLocaleString()}` : ''}; the next hourly run continues it.`,
      };
    case 'retrying':
      return {
        key, word: 'Retrying', tone: 'muted', Icon: Clock,
        sentence: `${passLabel} has ${unresolved.toLocaleString()}${state?.unresolved.overflow ? ' or more' : ''} ${plural(unresolved, 'page', 'pages')} left to decide (busy or changed while it ran); the next hourly run checks ${plural(unresolved, 'it', 'them')} again.`,
      };
    case 'waiting': {
      const tooLarge = state?.tooLarge ?? 0;
      const why = state?.unresolved.overflow || !tooLarge
        ? 'too many pages were busy or changed to retry one by one'
        : `${tooLarge.toLocaleString()} ${plural(tooLarge, 'page is', 'pages are')} over the repair limits`;
      const next = state?.nextFullPassAfter ? `; the next full pass is due ${dateTimeLabel(state.nextFullPassAfter, serverTime)}` : '';
      return { key, word: 'Waiting', tone: 'muted', Icon: Clock, sentence: `${passLabel} is finished, but ${why}${next}.` };
    }
    case 'done': {
      const over = state?.passTotals.page_too_large ?? 0;
      const limits = over > 0
        ? `${over.toLocaleString()} ${plural(over, 'page exceeded', 'pages exceeded')} the repair limits and ${plural(over, 'was', 'were')} left unrepaired.`
        : 'Some pages may still need repair.';
      return {
        key, word: 'Complete', tone: 'success', Icon: CheckCircle2,
        sentence: `Every page was examined. ${limits}`,
      };
    }
    case 'not_started':
      return { key, word: 'Not started', tone: 'muted', Icon: CircleDashed, sentence: 'no pass has been stored yet.' };
  }
}

/* ─── Shared bits ───────────────────────────────────────────────────────── */

/**
 * The amber/destructive "could not be read" strip and its Retry.
 *
 * It is a component of its own so that it can see its own unmounting: when a
 * background poll clears the strip while its Retry holds focus, the hook's
 * focus rehoming (which only follows a retry the hook started) does not run,
 * and focus would fall to `<body>`. `onUnmountFocused` lets the parent send it
 * to a surviving heading instead.
 */
function RetryStrip({
  testId, tone, text, inFlight, onRetry, label, onUnmountFocused,
}: {
  testId: string;
  tone: 'amber' | 'destructive';
  text: string;
  inFlight: boolean;
  onRetry: () => void;
  label: string;
  onUnmountFocused: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const lost = useRef(onUnmountFocused);
  lost.current = onUnmountFocused;
  useLayoutEffect(() => {
    const button = buttonRef;
    return () => {
      if (button.current && document.activeElement === button.current) lost.current();
    };
  }, []);
  return (
    <div role="status" className="space-y-1.5 text-xs" data-testid={testId}>
      <p className={`inline-flex items-start gap-1.5 ${tone === 'amber' ? 'text-warning' : 'text-destructive'}`}>
        <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0">{text}</span>
      </p>
      <p>
        <button
          ref={buttonRef}
          type="button"
          className={BUTTON}
          aria-disabled={inFlight || undefined}
          onClick={() => {
            if (inFlight) return;
            onRetry();
          }}
        >
          <RefreshCw size={12} aria-hidden="true" />
          {inFlight ? 'Retrying…' : label}
        </button>
      </p>
    </div>
  );
}

/** Focus the target when `flag.current` was raised and focus has fallen to `<body>`. */
function useRehomeFocus(target: RefObject<HTMLElement | null>) {
  const flag = useRef(false);
  useEffect(() => {
    if (!flag.current) return;
    flag.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) target.current?.focus();
  });
  return useCallback(() => {
    flag.current = true;
  }, []);
}

function FailedAttemptText({ record, serverTime }: { record: BodyTextBackfillFailedAttempt; serverTime: string }) {
  const recorded = new Date(record.failedAt).toDateString() === new Date(record.recordedAt).toDateString()
    ? timeLabel(record.recordedAt)
    : dateTimeLabel(record.recordedAt, serverTime);
  return (
    <>
      <time dateTime={record.failedAt}>{dateTimeLabel(record.failedAt, serverTime)}</time>
      {' — '}
      {failureSentence(record.code)}{' '}
      <code className="font-mono text-xs">{record.code}</code>{' '}
      <span className="text-muted-foreground">
        recorded <time dateTime={record.recordedAt}>{recorded}</time>
      </span>
    </>
  );
}

/* ─── Status card ───────────────────────────────────────────────────────── */

function CounterTable({ rows, passTotals, totals, caption, testId }: {
  rows: Array<{ label: string; names: BodyTextBackfillCounterName[] }>;
  passTotals: Partial<Record<BodyTextBackfillCounterName, number>>;
  totals: Partial<Record<BodyTextBackfillCounterName, number>>;
  caption: string;
  testId: string;
}) {
  const sum = (source: Partial<Record<BodyTextBackfillCounterName, number>>, names: BodyTextBackfillCounterName[]) =>
    names.reduce((acc, name) => acc + (source[name] ?? 0), 0);
  return (
    <table className="w-full max-w-md text-xs" data-testid={testId}>
      <caption className="sr-only">{caption}</caption>
      <thead>
        <tr className="text-muted-foreground text-left">
          <th scope="col" className="py-1 pr-3 font-normal">Counter</th>
          <th scope="col" className="py-1 pr-3 text-right font-normal">This pass</th>
          <th scope="col" className="py-1 text-right font-normal">All passes</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.label}>
            <th scope="row" className="py-0.5 pr-3 text-left font-normal text-muted-foreground">{row.label}</th>
            <td className="py-0.5 pr-3 text-right font-mono">{sum(passTotals, row.names).toLocaleString()}</td>
            <td className="py-0.5 text-right font-mono">{sum(totals, row.names).toLocaleString()}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

type AbnormalAttempt = NonNullable<BodyTextBackfillStatus['abnormalAttempts']>[number];

function attemptKey(attempt: AbnormalAttempt) {
  return `${attempt.pass}:${attempt.startedAt}`;
}

const CONTACT_WARNING = 'Lost contact during search text repair';
const CONTACT_GUIDANCE = 'Check the backend logs. Lost contact does not confirm a crash or change the job’s lease.';

function StatusCard({ announce }: { announce: (text: string) => void }) {
  const qc = useQueryClient();
  const { data, isPending, isError, refetch } = useBodyTextBackfillStatus();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const statusRetry = useNoticeRetry(
    async () => ({ isError: (await refetch()).isError }),
    isError,
    headingRef,
  );
  const rehomeToHeading = useRehomeFocus(headingRef);
  // Polling can age the focused failure disclosure out of the response.
  const trackSummary = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    return () => {
      if (document.activeElement === node) rehomeToHeading();
    };
  }, [rehomeToHeading]);

  /** The newest status read succeeded: only then is "running" a claim the panel may act on. */
  const fresh = !isError && data !== undefined;
  const line = data ? describeState(data) : null;

  // The pass request: one POST per press, never repeated, whatever the answer.
  const [unknownAt, setUnknownAt] = useState<string | null>(null);
  const request = useMutation({
    mutationFn: requestBodyTextBackfillPass,
    retry: false,
    onSuccess: (answer: BackfillPassAnswer) => {
      switch (answer.kind) {
        case 'started':
          toast.success(`Pass ${answer.pass} started`);
          break;
        case 'not_started': {
          const known = NOT_STARTED_SENTENCE[answer.reason];
          if (known?.info) toast.message(known.text);
          else toast.error(known?.text ?? NOT_STARTED_INTERRUPTED);
          break;
        }
        case 'unknown':
          // Kept in the card until the status line next changes; neither success nor refusal.
          setUnknownAt(line?.key ?? 'none');
          announce('The backend could not confirm whether a pass started.');
          break;
        case 'error':
          toast.error(answer.message);
          break;
      }
      void qc.invalidateQueries({ queryKey: BODY_TEXT_BACKFILL_STATUS_KEY });
    },
  });

  // The notice for an unconfirmed claim ends when the status line says something new.
  useEffect(() => {
    if (unknownAt !== null && line && line.key !== unknownAt) setUnknownAt(null);
  }, [unknownAt, line]);

  // The first response is already in the document. Announce only new evidence
  // on later reads, even if an observation disappears and then returns.
  const announced = useRef<{ lineKey: string; attemptIds: Set<string>; lost: Set<string> } | null>(null);
  useEffect(() => {
    if (!data || !line) return;
    const seen = announced.current;
    if (!seen) {
      announced.current = {
        lineKey: line.key,
        attemptIds: new Set(data.failedAttempts.map((a) => a.attemptId)),
        lost: new Set(data.abnormalAttempts?.map(attemptKey)),
      };
      return;
    }
    const parts: string[] = [];
    if (seen.lineKey !== line.key) {
      seen.lineKey = line.key;
      parts.push(`${line.word} — ${line.sentence}`);
    }
    const newlyLost = data.abnormalAttempts?.filter((attempt) => !seen.lost.has(attemptKey(attempt)));
    if (newlyLost?.length) {
      parts.push(`${CONTACT_WARNING}.`);
      for (const attempt of newlyLost) {
        seen.lost.add(attemptKey(attempt));
        parts.push(`Pass ${attempt.pass}, attempt started ${dateTimeLabel(attempt.startedAt, data.serverTime)}.`);
      }
      parts.push(CONTACT_GUIDANCE);
    }
    const newRecords = data.failedAttempts.filter((a) => !seen.attemptIds.has(a.attemptId));
    for (const a of data.failedAttempts) seen.attemptIds.add(a.attemptId);
    if (newRecords.length > 0) {
      const latestNew = newRecords[0]!;
      parts.push(
        newRecords.length === 1
          ? `An attempt failed at ${timeLabel(latestNew.failedAt)}: ${failureSentence(latestNew.code)}`
          : `${newRecords.length} attempts failed; the latest at ${timeLabel(latestNew.failedAt)}: ${failureSentence(latestNew.code)}`,
      );
    }
    if (parts.length > 0) announce(parts.join(' '));
  }, [data, line, announce]);

  const stripVisible = isError || statusRetry.retryInFlight;
  const requestBlocked = fresh && data.condition === 'running';
  const latest = data?.failedAttempts[0];
  const earlier = data?.failedAttempts.slice(1) ?? [];
  const state = data?.state ?? null;

  return (
    // Not `aria-busy`: a pass can run for hours while the card stays complete and operable; the state line says it is running.
    <section
      className="nm-card space-y-3 p-3 text-sm"
      aria-labelledby="backfill-status-heading"
      data-testid="backfill-status-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4
          id="backfill-status-heading"
          ref={headingRef}
          tabIndex={-1}
          className="nm-focus-ring rounded font-medium"
        >
          Job status
        </h4>
        <button
          type="button"
          data-testid="backfill-request-pass"
          className={`${BUTTON} max-sm:w-full`}
          aria-disabled={requestBlocked || request.isPending || undefined}
          aria-describedby={requestBlocked ? 'backfill-request-note' : undefined}
          onClick={() => {
            // The refusal `aria-disabled` cannot perform.
            if (requestBlocked || request.isPending) return;
            request.mutate();
          }}
        >
          <RotateCw size={12} aria-hidden="true" />
          {request.isPending ? 'Requesting…' : 'Request a new pass'}
        </button>
      </div>
      {requestBlocked && (
        <p id="backfill-request-note" className="text-muted-foreground text-xs" data-testid="backfill-request-note">
          A pass holds the lease. Wait for it to finish or for the lease to expire before requesting another pass.
        </p>
      )}

      {stripVisible && (
        <RetryStrip
          testId="backfill-status-retry"
          tone={data ? 'amber' : 'destructive'}
          text={
            data
              ? 'The job status could not be refreshed. The values below are from the last successful read.'
              : 'The job status could not be read. The job itself is unaffected — retry, or check the backend log.'
          }
          inFlight={statusRetry.retryInFlight}
          onRetry={statusRetry.onRetry}
          label="Retry status read"
          onUnmountFocused={rehomeToHeading}
        />
      )}

      {isPending && !stripVisible && (
        <div aria-hidden="true" data-testid="backfill-status-skeleton">
          <Skeleton variant="text" count={3} className="w-full" />
        </div>
      )}

      {data?.abnormalAttempts && (
        <div
          className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 p-2 text-xs text-foreground"
          data-testid="backfill-abnormal-attempts"
        >
          <AlertTriangle size={16} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
          <div className="min-w-0 space-y-1">
            <h5 className="font-medium">{CONTACT_WARNING}</h5>
            <ul>
              {data.abnormalAttempts.map((attempt, index) => (
                <li key={`${attemptKey(attempt)}:${index}`}>
                  Pass {attempt.pass}, attempt started{' '}
                  <time dateTime={attempt.startedAt}>{dateTimeLabel(attempt.startedAt, data.serverTime)}</time>
                </li>
              ))}
            </ul>
            <p>{CONTACT_GUIDANCE}</p>
            <p>Notices normally expire seven days from the attempt’s start. The current claim can stay visible longer.</p>
          </div>
        </div>
      )}

      {data && latest && (
        <div
          className="space-y-1.5 text-xs [overflow-wrap:anywhere]"
          data-testid="backfill-failed-attempt"
        >
          <p className="text-warning inline-flex items-start gap-1.5">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0">
              <span className="font-medium">An attempt failed at </span>
              <FailedAttemptText record={latest} serverTime={data.serverTime} />
            </span>
          </p>
          <p className="text-muted-foreground">
            Up to ten failures are shown for seven days from recording, ordered by the times the backends reported.
          </p>
          {earlier.length > 0 && (
            <details data-testid="backfill-earlier-failed-attempts">
              <summary ref={trackSummary} className="nm-focus-ring cursor-pointer rounded text-muted-foreground">
                Earlier failed attempts ({earlier.length})
              </summary>
              <ul className="mt-1 space-y-1">
                {earlier.map((record) => (
                  <li key={record.attemptId}>
                    <FailedAttemptText record={record} serverTime={data.serverTime} />
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {data && line && (
        <p
          className="inline-flex items-start gap-2"
          data-testid="backfill-state-line"
          data-condition={data.condition}
        >
          <line.Icon size={16} className={`mt-0.5 shrink-0 ${TONE_CLASS[line.tone]}${line.spin ? ' animate-spin' : ''}`} aria-hidden="true" />
          <span className="min-w-0">
            <span className={`font-medium ${TONE_CLASS[line.tone]}`}>{line.word}</span>
            {' — '}
            {line.sentence}
          </span>
        </p>
      )}

      {unknownAt !== null && (
        <p
          role="status"
          className="text-warning inline-flex items-start gap-1.5 text-xs"
          data-testid="backfill-pass-unknown"
        >
          <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0">{PASS_UNKNOWN_TEXT}</span>
        </p>
      )}

      {data && state && data.condition !== 'invalid' && (
        <>
          <dl className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs" data-testid="backfill-facts">
            {state.pass > 0 && (
              <div className="flex min-w-0 gap-1.5">
                <dt>Pass</dt>
                <dd className="text-foreground font-mono">{state.pass}</dd>
              </div>
            )}
            {state.passStartedAt && (
              <div className="flex min-w-0 gap-1.5">
                <dt>Started</dt>
                <dd className="text-foreground"><time dateTime={state.passStartedAt}>{dateTimeLabel(state.passStartedAt, data.serverTime)}</time></dd>
              </div>
            )}
            {state.completedAt && (
              <div className="flex min-w-0 gap-1.5">
                <dt>Last completed</dt>
                <dd className="text-foreground"><time dateTime={state.completedAt}>{dateTimeLabel(state.completedAt, data.serverTime)}</time></dd>
              </div>
            )}
            {state.nextFullPassAfter && (
              <div className="flex min-w-0 gap-1.5">
                <dt>Next full pass due</dt>
                <dd className="text-foreground"><time dateTime={state.nextFullPassAfter}>{dateTimeLabel(state.nextFullPassAfter, data.serverTime)}</time></dd>
              </div>
            )}
            <div className="flex min-w-0 gap-1.5">
              <dt>Left to decide</dt>
              <dd className="text-foreground font-mono">
                {state.unresolved.count.toLocaleString()}{state.unresolved.overflow ? '+' : ''}
              </dd>
            </div>
          </dl>
          <CounterTable
            rows={HEADLINE_COUNTERS}
            passTotals={state.passTotals}
            totals={state.totals}
            caption="Counters of the repair job"
            testId="backfill-counters"
          />
          <details data-testid="backfill-all-counters" className="text-xs">
            <summary className="nm-focus-ring cursor-pointer rounded text-muted-foreground">All counters</summary>
            <div className="mt-1">
              <CounterTable
                rows={ALL_COUNTERS.map((name) => ({ label: COUNTER_LABEL[name], names: [name] }))}
                passTotals={state.passTotals}
                totals={state.totals}
                caption="Every counter of the repair job"
                testId="backfill-counters-all"
              />
            </div>
          </details>
        </>
      )}
    </section>
  );
}

/* ─── Page list ─────────────────────────────────────────────────────────── */

interface ShownList {
  response: BodyTextBackfillPagesResponse;
  /** The filter this response answered. */
  reason: BodyTextBackfillReason | null;
  /** The cursor it was asked with: Refresh asks again with it. */
  asked: number | null;
}

function emptySentence(coverage: BodyTextBackfillPagesResponse['coverage']['status'], filtered: boolean): string {
  if (filtered) {
    if (coverage === 'complete') return 'No pages with this reason.';
    if (coverage === 'partial') return 'No pages with this reason so far; a pass is still rebuilding the list.';
    return 'Not known for this reason: the list may not match the pages.';
  }
  if (coverage === 'complete') return 'No page is listed.';
  if (coverage === 'partial') return 'No page is listed so far.';
  return 'Not known yet: a list appears after the next pass of this version.';
}

/** What one response says: rows, nothing listed, or nothing after the cursor. */
function describeList(shown: ShownList): { sentence: string; rows: boolean } {
  const { response, reason } = shown;
  const asOf = timeLabel(response.serverTime);
  if (response.total === 0) {
    return { rows: false, sentence: `${emptySentence(response.coverage.status, reason !== null)} As of ${asOf}.` };
  }
  if (response.items.length === 0) {
    const n = response.total;
    return {
      rows: false,
      sentence: `No listed page comes after this point any more. ${n.toLocaleString()} ${plural(n, 'page is', 'pages are')} listed${reason ? ' with this reason' : ''}. As of ${asOf}.`,
    };
  }
  return {
    rows: true,
    sentence: `Showing ${response.items.length.toLocaleString()} of ${response.total.toLocaleString()} listed pages${reason ? ` (${REASON_LABEL[reason]})` : ''} · as of ${asOf}`,
  };
}

function CoverageLine({ coverage }: { coverage: BodyTextBackfillPagesResponse['coverage'] }) {
  if (coverage.status === 'complete') return null;
  if (coverage.status === 'partial') {
    return (
      <p className="text-muted-foreground text-xs" data-testid="backfill-coverage">
        A pass is rebuilding this list. Rows from earlier passes are marked.
      </p>
    );
  }
  return (
    <p
      role="status"
      className="text-warning inline-flex items-start gap-1.5 text-xs"
      data-testid="backfill-coverage"
    >
      <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0">
        This list may not match the pages: a backend of an older version has run the job since it was written, or no
        pass has run on this version. Request a new pass; when it has finished, refresh this list.
      </span>
    </p>
  );
}

function PageRow({ item, serverTime }: { item: BodyTextBackfillPageOutcome; serverTime: string }) {
  const linkClass = 'nm-focus-ring rounded font-medium text-foreground underline underline-offset-2 hover:text-action';
  return (
    <li className="space-y-1 px-3 py-2" data-testid="backfill-row">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 max-sm:flex-wrap">
        {item.trashed ? (
          <>
            <span className="font-medium">Page #{item.pageId} — in the trash</span>
            <Link to="/trash" className={linkClass}>Open Trash</Link>
          </>
        ) : (
          <>
            <Link to={`/pages/${item.pageId}`} className={`${linkClass} min-w-0 break-words`}>
              {item.title && item.title.trim() !== '' ? item.title : `Page #${item.pageId}`}
            </Link>
            {item.spaceKey && <span className={neutralChipClass}>{item.spaceKey}</span>}
          </>
        )}
        {!item.current && (
          <span className={neutralChipClass} data-testid="backfill-stale-chip">
            pass {item.pass} — may be out of date
          </span>
        )}
      </div>
      {item.trashed && (
        <p className="text-muted-foreground text-xs">
          It is listed there only if you created it; restoring it makes it an ordinary page, a purge removes it from
          this list.
        </p>
      )}
      <p className="text-xs">
        <span className="font-medium">{REASON_LABEL[item.reason]}.</span>{' '}
        <span className="text-muted-foreground [overflow-wrap:anywhere]" data-testid="backfill-remedy">{remedyFor(item)}</span>
      </p>
      <p className="text-muted-foreground text-xs">
        Decided by pass {item.pass} · <time dateTime={item.decidedAt}>{dateTimeLabel(item.decidedAt, serverTime)}</time>
      </p>
    </li>
  );
}

function PagesSection({ announce }: { announce: (text: string) => void }) {
  const [shown, setShown] = useState<ShownList | null>(null);
  /**
   * The reason of a filter change whose request is out. The select shows it
   * only that long; otherwise it names the reason of the response on screen,
   * so the control never describes a list that is not shown.
   */
  const [choosing, setChoosing] = useState<BodyTextBackfillReason | '' | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<BackfillPagesRequest | null>(null);

  const sequence = useRef(0);
  const mounted = useRef(true);
  const started = useRef(false);
  const failedRef = useRef<BackfillPagesRequest | null>(null);
  failedRef.current = failed;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const countLineRef = useRef<HTMLParagraphElement | null>(null);
  const focusWasInBody = useRef(false);
  const announceRef = useRef(announce);
  announceRef.current = announce;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /**
   * One list request. Only the newest request may change the section; an older
   * response arriving later is dropped, so no earlier response is ever put back.
   * `choice` is set when the request is the reader's change of the filter.
   */
  const load = useCallback(async (
    request: BackfillPagesRequest, choice: BodyTextBackfillReason | '' | null = null,
  ): Promise<{ isError: boolean }> => {
    const mine = ++sequence.current;
    setPending(true);
    setChoosing(choice);
    try {
      const response = await fetchBodyTextBackfillPages(request);
      if (!mounted.current || mine !== sequence.current) return { isError: false };
      focusWasInBody.current = !!bodyRef.current?.contains(document.activeElement);
      const next: ShownList = { response, reason: request.reason, asked: request.cursor };
      setShown(next);
      setFailed(null);
      setPending(false);
      setChoosing(null);
      announceRef.current(describeList(next).sentence.replace(' · as of ', ', as of '));
      return { isError: false };
    } catch {
      if (!mounted.current || mine !== sequence.current) return { isError: false };
      // The choice was not applied: the select goes back to the response on screen; Retry asks for it again.
      setFailed(request);
      setPending(false);
      setChoosing(null);
      return { isError: true };
    }
  }, []);

  // Sent once, when the section is first displayed with nothing to show.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void load({ reason: null, cursor: null });
  }, [load]);

  // A response that removed the focused row link (or the empty-state button) sends focus to the count line.
  useLayoutEffect(() => {
    if (!focusWasInBody.current) return;
    focusWasInBody.current = false;
    const active = document.activeElement;
    if (!active || active === document.body || !document.contains(active)) countLineRef.current?.focus();
  }, [shown]);

  const retry = useNoticeRetry(
    () => (failedRef.current ? load(failedRef.current) : Promise.resolve({ isError: false })),
    failed !== null,
    countLineRef,
  );
  const rehomeToCount = useRehomeFocus(countLineRef);

  const changeFilter = (value: BodyTextBackfillReason | '') => {
    void load({ reason: value === '' ? null : value, cursor: null }, value);
  };

  const stripVisible = failed !== null || retry.retryInFlight;
  const description = shown ? describeList(shown) : null;
  const nextCursor = shown?.response.nextCursor ?? null;
  const firstBlocked = pending || shown === null || shown.asked === null;
  const nextBlocked = pending || nextCursor === null;
  const refreshBlocked = pending || shown === null;

  return (
    <section className="space-y-3" aria-labelledby="backfill-list-heading" data-testid="backfill-list-section">
      <h4 id="backfill-list-heading" className="font-medium">Pages left unrepaired</h4>

      {stripVisible && (
        <RetryStrip
          testId="backfill-list-retry"
          tone={shown ? 'amber' : 'destructive'}
          text={
            shown
              ? 'The list could not be read. The page shown is unchanged and its time is the time it was read.'
              : 'The list of unrepaired pages could not be read.'
          }
          inFlight={retry.retryInFlight}
          onRetry={retry.onRetry}
          label="Retry list read"
          onUnmountFocused={rehomeToCount}
        />
      )}

      {shown === null && !stripVisible && (
        <div aria-hidden="true" data-testid="backfill-list-skeleton">
          <Skeleton variant="text" count={3} className="w-full" />
        </div>
      )}

      {shown && description && (
        <div className="space-y-3" aria-busy={pending} data-testid="backfill-list">
          <CoverageLine coverage={shown.response.coverage} />

          <label className="flex flex-wrap items-center gap-2 text-xs max-sm:flex-col max-sm:items-stretch">
            <span className="text-muted-foreground">Reason</span>
            <select
              className="nm-select h-8 text-xs sm:w-64"
              value={choosing ?? shown.reason ?? ''}
              onChange={(event) => changeFilter(event.target.value as BodyTextBackfillReason | '')}
              data-testid="backfill-filter"
            >
              <option value="">All reasons</option>
              {REASONS.map((reason) => (
                <option key={reason} value={reason}>{REASON_LABEL[reason]}</option>
              ))}
            </select>
          </label>

          <div ref={bodyRef}>
            {description.rows ? (
              <ul aria-label="Pages left unrepaired" className="divide-y divide-border rounded-md border border-border">
                {shown.response.items.map((item) => (
                  <PageRow key={item.pageId} item={item} serverTime={shown.response.serverTime} />
                ))}
              </ul>
            ) : (
              shown.reason !== null && shown.response.total === 0 && (
                <button
                  type="button"
                  className={BUTTON}
                  aria-disabled={pending || undefined}
                  onClick={() => {
                    if (pending) return;
                    changeFilter('');
                  }}
                >
                  Show all reasons
                </button>
              )
            )}
          </div>

          <p
            ref={countLineRef}
            tabIndex={-1}
            className="nm-focus-ring rounded text-muted-foreground text-xs"
            data-testid="backfill-list-count"
          >
            {description.sentence}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={BUTTON}
              data-testid="backfill-first-page"
              aria-disabled={firstBlocked || undefined}
              onClick={() => {
                if (firstBlocked) return;
                void load({ reason: shown.reason, cursor: null });
              }}
            >
              First page
            </button>
            <button
              type="button"
              className={BUTTON}
              data-testid="backfill-next-page"
              aria-disabled={nextBlocked || undefined}
              onClick={() => {
                if (nextBlocked) return;
                void load({ reason: shown.reason, cursor: nextCursor });
              }}
            >
              Next
            </button>
            <button
              type="button"
              className={BUTTON}
              data-testid="backfill-refresh"
              aria-disabled={refreshBlocked || undefined}
              onClick={() => {
                if (refreshBlocked) return;
                void load({ reason: shown.reason, cursor: shown.asked });
              }}
            >
              <RefreshCw size={12} aria-hidden="true" />
              Refresh
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/* ─── Panel ─────────────────────────────────────────────────────────────── */

export function BodyTextBackfillPanel() {
  const [message, setMessage] = useState('');
  const announce = useCallback((text: string) => setMessage(text), []);

  return (
    <div className="space-y-4" data-testid="body-text-backfill-panel">
      <div className="space-y-1">
        <h3 className="font-medium">Search text repair</h3>
        <p className="text-muted-foreground text-xs">
          Corrects search text stored by versions before 0.10.0. It runs by itself.
        </p>
      </div>

      {/* One polite live region, mounted from the first paint and empty until something changes. */}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="backfill-live-region">
        {message}
      </div>

      <StatusCard announce={announce} />
      <PagesSection announce={announce} />
    </div>
  );
}
