/**
 * Bulk-user CSV import dialog (EE #116, hand-over ee#313).
 *
 * Step 1 — File picker. The file is read with `File.text()` and POSTed to
 * `/admin/users/bulk/preview`. The server (EE overlay) parses, validates and
 * detects collisions; nothing is written.
 *
 * Step 2 — Preview. Rows with their field errors and collisions, the apply
 * mode, and the invitation limit the server reports.
 *
 * Step 3 — Apply, once. The route is chosen from the file before dispatch:
 * any valid row that would be invited with a generated password goes to
 * `/admin/users/bulk/import/v2`, whose answer carries the passwords whose
 * invitation was not confirmed; any other file goes to the existing
 * `/admin/users/bulk/import`. Never a fallback from one to the other.
 *
 * Single dispatch (design ee#366 §5.2, review R4-01/R4-02). The apply POST
 * does not go through `fetchJson`/`apiFetch`, whose 401 handler would resend
 * it: an authenticated GET through the normal helper freshens the session
 * first, then the account and the operation are rechecked and the CSV is sent
 * exactly once with the bearer of that one snapshot. A dispatched POST is
 * never resent. The answer is one of three outcomes:
 *   - refused: a response recognised by its envelope as produced before any
 *     write; the preview stays and the admin may retry by hand;
 *   - acknowledged: a 200 that validates against the dispatched route's
 *     contract schema;
 *   - unknown: everything else; accounts may have been created.
 *
 * Secrets. File text, parsed rows and generated passwords live in this
 * component's state only (no `useMutation`, no query cache, no storage).
 * Every operation is fenced by an id allocated before its first await and
 * invalidated on close, Back, a new file and unmount; a stale result is
 * dropped, and so is one that arrives for a different signed-in account.
 *
 * The 404 on preview is the "overlay not deployed" signal and renders the
 * requires-Enterprise message; the modal is also feature-gated by
 * `useEnterprise().hasFeature('bulk_user_operations')`.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type RefObject,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { toast } from 'sonner';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Loader2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import {
  BulkUserImportApplyResponseSchema,
  BulkUserImportHandoverResponseSchema,
  BulkUserImportInvitationHandoverSchema,
  BulkUserImportPreviewResponseSchema,
  SettingsResponseSchema,
  type BulkUserImportHandoverResponse,
  type BulkUserImportPreviewResponse,
  type BulkUserImportTemporaryPassword,
} from '@compendiq/contracts';
import { fetchJson, FetchJsonError } from '../../shared/lib/fetch-json';
import { apiFetch } from '../../shared/lib/api';
import { withClientProtocol } from '../../shared/lib/client-protocol';
import { useAuthStore } from '../../stores/auth-store';
import { useEnterprise } from '../../shared/enterprise/use-enterprise';
import { cn } from '../../shared/lib/cn';
import { Button } from '../../shared/components/Button';

// ── Routes and refusal envelopes ──────────────────────────────────────────

const LEGACY_ROUTE = '/admin/users/bulk/import';
const HANDOVER_ROUTE = '/admin/users/bulk/import/v2';
type ApplyRoute = typeof LEGACY_ROUTE | typeof HANDOVER_ROUTE;

/**
 * The pre-write 400 refusals each apply route really produces, with the
 * fields its body carries (CE-01, EE-03). A known code on the other route, or
 * without exactly these fields, is not a refusal this route sends.
 */
type RefusalShape = 'detail' | 'detail+message';
const ROUTE_REFUSALS: Record<ApplyRoute, Record<string, RefusalShape>> = {
  [LEGACY_ROUTE]: {
    invalid_request: 'detail',
    invalid_csv: 'detail',
    too_many_rows: 'detail',
    client_reload_required: 'detail+message',
  },
  [HANDOVER_ROUTE]: {
    invalid_request: 'detail',
    invalid_csv: 'detail',
    too_many_rows: 'detail',
    too_many_invitations: 'detail+message',
  },
};

/**
 * The authenticated GET the session preflight sends, and the fields of its
 * answer that prove it came from that endpoint (a sign-in page, an empty 2xx
 * or other JSON does not carry them).
 */
const SESSION_PREFLIGHT_PATH = '/settings';
const SessionPreflightSchema = SettingsResponseSchema.pick({
  hasConfluencePat: true,
  selectedSpaces: true,
  confluenceEnabled: true,
});

/** Fastify's own route-not-found body: an older overlay without `/v2`. */
const HANDOVER_ROUTE_NOT_FOUND_MESSAGE = `Route POST:/api${HANDOVER_ROUTE} not found`;

/** Download name: neutral, never a username. */
const PASSWORDS_FILENAME = 'compendiq-bulk-import-passwords.csv';

/** Leading characters a spreadsheet may run as a formula (as the overlay's `escapeCsvCell`). */
const FORMULA_PREFIXES = ['=', '+', '-', '@', '\t', '\r', '\n'];

const UNKNOWN_OUTCOME_TEXT =
  'The server did not confirm how the import ended, so accounts may have been created. '
  + 'Check the user list before you import this file again. Nothing is retried automatically. '
  + 'If an invited user does not receive the invitation email, delete that user and create them again.';

type ApplyOutcome =
  | { kind: 'refused'; message: string }
  | { kind: 'acknowledged'; result: BulkUserImportHandoverResponse | null }
  | { kind: 'unknown' };

/** The fields an error response may carry; each is checked before use. */
interface ErrorEnvelope {
  error?: unknown;
  message?: unknown;
  detail?: unknown;
  statusCode?: unknown;
}

function errorEnvelope(body: unknown): ErrorEnvelope | null {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? body as ErrorEnvelope : null;
}

/**
 * The app's auth error envelope (`{ error, message, statusCode }`), with the
 * exact `error` name the backend writes.
 */
function isAuthEnvelope(envelope: ErrorEnvelope | null, error: string, status: number): boolean {
  return envelope !== null
    && envelope.error === error
    && envelope.statusCode === status
    && typeof envelope.message === 'string';
}

/**
 * Classify a dispatched apply response (R4-02): refusals only by their
 * actual envelope, acknowledgments only by the dispatched route's schema.
 * Messages are fixed or come from a recognised refusal; never from an
 * unknown body or a parse error.
 */
function classifyApplyResponse(status: number, body: unknown, route: ApplyRoute): ApplyOutcome {
  if (status === 200) {
    if (route === HANDOVER_ROUTE) {
      const parsed = BulkUserImportHandoverResponseSchema.safeParse(body);
      return parsed.success ? { kind: 'acknowledged', result: parsed.data } : { kind: 'unknown' };
    }
    return BulkUserImportApplyResponseSchema.safeParse(body).success
      ? { kind: 'acknowledged', result: null }
      : { kind: 'unknown' };
  }
  const envelope = errorEnvelope(body);
  if (status === 401 && isAuthEnvelope(envelope, 'UnauthorizedError', 401)) {
    return {
      kind: 'refused',
      message: 'Your session ended before the import was processed. Nothing was imported. Sign in again, then import the file again.',
    };
  }
  if (status === 403 && isAuthEnvelope(envelope, 'ForbiddenError', 403)) {
    return { kind: 'refused', message: 'Administrator access is required. Nothing was imported.' };
  }
  if (status === 403 && isAuthEnvelope(envelope, 'EnterpriseRequired', 403)) {
    return {
      kind: 'refused',
      message: 'Bulk user operations require an Enterprise licence with this feature enabled. Nothing was imported.',
    };
  }
  if (status === 400 && envelope !== null && typeof envelope.error === 'string') {
    const shape = Object.hasOwn(ROUTE_REFUSALS[route], envelope.error)
      ? ROUTE_REFUSALS[route][envelope.error]
      : undefined;
    const keys = Object.keys(envelope).sort().join(',');
    const matches = (shape === 'detail' && keys === 'detail,error' && typeof envelope.detail === 'string')
      || (shape === 'detail+message' && keys === 'detail,error,message'
        && typeof envelope.detail === 'string' && typeof envelope.message === 'string');
    if (matches) {
      if (envelope.error === 'client_reload_required') {
        return { kind: 'refused', message: 'This page is out of date. Reload the page, then import the file again. Nothing was imported.' };
      }
      const reason = (shape === 'detail+message' ? envelope.message : envelope.detail) as string;
      return {
        kind: 'refused',
        message: reason ? `Nothing was imported: ${reason}` : 'The server refused the file. Nothing was imported.',
      };
    }
  }
  if (
    status === 404
    && route === HANDOVER_ROUTE
    && envelope !== null
    && Object.keys(envelope).length === 3
    && envelope.error === 'Not Found'
    && envelope.statusCode === 404
    && envelope.message === HANDOVER_ROUTE_NOT_FOUND_MESSAGE
  ) {
    return {
      kind: 'refused',
      message: 'This server cannot hand over invitation passwords yet, so nothing was imported. '
        + 'Update the Enterprise backend, or set initialPassword for the rows without one.',
    };
  }
  return { kind: 'unknown' };
}

function csvCell(raw: string): string {
  const escaped = raw.length > 0 && FORMULA_PREFIXES.includes(raw[0]!) ? `'${raw}` : raw;
  // `\x22` is `"`: a quote character inside a regex literal desyncs the
  // quote-aware scanner of flat-components.test.ts for the rest of the file.
  return /[\x22,\n\r]/.test(escaped) ? '"' + escaped.replace(/\x22/g, '""') + '"' : escaped;
}

function passwordsCsv(entries: BulkUserImportTemporaryPassword[]): string {
  const lines = [
    'csvRow,username,temporaryPassword',
    ...entries.map((e) => [String(e.row), csvCell(e.username), csvCell(e.temporaryPassword)].join(',')),
  ];
  return `${lines.join('\r\n')}\r\n`;
}

/** A valid row the server would invite with a generated password (on the contract-parsed preview). */
function needsHandover(preview: BulkUserImportPreviewResponse): boolean {
  return preview.rows.some((r) => (
    r.row !== null
    && r.errors.length === 0
    && r.row.sendInvitation === true
    && !r.row.initialPassword
  ));
}

// ── Public component ──────────────────────────────────────────────────────

interface BulkUserImportModalProps {
  open: boolean;
  onClose: () => void;
  /** Receives focus when the dialog closes (the Users page's Import button). */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * Outer gate. Renders nothing in CE-only mode so the modal never shows
 * even if a parent forgets to gate the trigger button.
 */
export function BulkUserImportModal({
  open,
  onClose,
  returnFocusRef,
}: BulkUserImportModalProps) {
  const { hasFeature } = useEnterprise();
  if (!hasFeature('bulk_user_operations')) {
    return null;
  }
  return <BulkUserImportModalInner open={open} onClose={onClose} returnFocusRef={returnFocusRef} />;
}

// ── Inner stateful body ───────────────────────────────────────────────────

type Step =
  | { kind: 'pick' }
  | { kind: 'previewing'; filename: string }
  | {
      kind: 'preview-loaded';
      csv: string;
      filename: string;
      preview: BulkUserImportPreviewResponse;
      /**
       * `preflight`: the session check runs and nothing has been sent; the
       * operator may still cancel. `dispatched`: the one apply POST is out and
       * the dialog may not be dismissed until it settles.
       */
      applying: ApplyPhase;
      /** A pre-write refusal or a failed session check: nothing was sent or nothing was written. */
      notice: string | null;
    }
  | {
      kind: 'preview-failed';
      message: string;
      // 404 means the EE overlay isn't deployed yet — render the
      // "requires Enterprise" message instead of the generic error.
      isMissingOverlay: boolean;
    }
  | { kind: 'result'; result: BulkUserImportHandoverResponse }
  | { kind: 'unknown' };

type ApplyPhase = false | 'preflight' | 'dispatched';

/**
 * What a user dismissal may do. `free`: Back/Close/Escape act at once (nothing
 * sent). `cancellable`: the session check runs; dismissing cancels it and
 * nothing is sent. `inert`: the apply POST is out, or its outcome has not been
 * committed yet; dismissal does nothing. `confirm`: the committed password
 * step; Close, Escape and Done open the discard confirmation.
 */
type DismissalRule = 'free' | 'cancellable' | 'inert' | 'confirm';

/** The rule the committed step owns. */
function dismissalRuleFor(step: Step): DismissalRule {
  if (step.kind === 'result') return 'confirm';
  if (step.kind === 'preview-loaded' && step.applying === 'dispatched') return 'inert';
  if (step.kind === 'preview-loaded' && step.applying === 'preflight') return 'cancellable';
  return 'free';
}

type Mode = 'create-only' | 'upsert';

interface Operation {
  id: number;
  signal: AbortSignal;
}

function BulkUserImportModalInner({
  open,
  onClose,
  returnFocusRef,
}: BulkUserImportModalProps) {
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>({ kind: 'pick' });
  const [mode, setMode] = useState<Mode>('create-only');
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);

  const operationId = useRef(0);
  const operationAbort = useRef<AbortController | null>(null);
  const applyActive = useRef(false);
  /**
   * The ONE source of truth for what a user dismissal (Back, Close, Escape,
   * outside click, Done) may do, read synchronously by every such path and
   * never derived from rendered state (EE-06, CE-09). It is TIGHTENED
   * synchronously at each transition (`cancellable` when Import starts,
   * `inert` right before the POST) and RELAXED only by the layout effect
   * below, once React has committed the step that owns the next rule: a
   * received outcome stays `inert` until its own screen is on display.
   */
  const dismissal = useRef<DismissalRule>('free');
  const downloadUrl = useRef<string | null>(null);

  const revokeDownload = useCallback(() => {
    if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
    downloadUrl.current = null;
  }, []);

  /** Ends the current operation: aborts its requests and drops its results. */
  const endOperation = useCallback(() => {
    operationAbort.current?.abort();
    operationAbort.current = null;
    operationId.current += 1;
    applyActive.current = false;
    dismissal.current = 'free';
  }, []);

  const beginOperation = useCallback((): Operation => {
    endOperation();
    const controller = new AbortController();
    operationAbort.current = controller;
    return { id: operationId.current, signal: controller.signal };
  }, [endOperation]);

  const reset = useCallback(() => {
    endOperation();
    revokeDownload();
    setStep({ kind: 'pick' });
    setMode('create-only');
    setConfirmingDiscard(false);
  }, [endOperation, revokeDownload]);

  useEffect(() => () => {
    operationAbort.current?.abort();
    operationId.current += 1;
    if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
  }, []);

  // A parent that closes the dialog itself still ends the operation.
  useEffect(() => {
    if (!open) reset();
  }, [open, reset]);

  const handleClose = useCallback(() => {
    reset();
    onClose();
  }, [onClose, reset]);

  const applying = step.kind === 'preview-loaded' && step.applying === 'dispatched';

  // Relax (or confirm) the dismissal rule only for the step React has
  // committed. Rendered state mirrors the rule for display, never decides it.
  useLayoutEffect(() => {
    dismissal.current = dismissalRuleFor(step);
  }, [step]);

  /** Back: cancels anything not yet sent; inert once the apply POST is out. */
  const goBack = useCallback(() => {
    if (dismissal.current === 'free' || dismissal.current === 'cancellable') reset();
  }, [reset]);

  /** The close button, Escape, outside clicks, Done and the unknown-outcome Close. */
  const requestClose = useCallback(() => {
    const rule = dismissal.current;
    if (rule === 'confirm') setConfirmingDiscard(true);
    else if (rule === 'free' || rule === 'cancellable') handleClose();
  }, [handleClose]);

  /** Discard and close: only from the committed password step. */
  const confirmDiscard = useCallback(() => {
    if (dismissal.current === 'confirm') handleClose();
  }, [handleClose]);

  // ── File → preview ──────────────────────────────────────────────────────
  const onFileChosen = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      // Allow choosing the same file again after Back.
      e.target.value = '';
      if (!file) return;
      const op = beginOperation();
      setStep({ kind: 'previewing', filename: file.name });
      let csv: string;
      try {
        csv = await file.text();
      } catch {
        if (op.id !== operationId.current) return;
        setStep({ kind: 'preview-failed', message: 'The file could not be read.', isMissingOverlay: false });
        return;
      }
      if (op.id !== operationId.current) return;
      let body: unknown;
      try {
        body = await fetchJson<unknown>('/admin/users/bulk/preview', {
          method: 'POST',
          body: JSON.stringify({ csv }),
          signal: op.signal,
        });
      } catch (err) {
        if (op.id !== operationId.current) return;
        const isMissingOverlay = err instanceof FetchJsonError && err.status === 404;
        setStep({
          kind: 'preview-failed',
          message: isMissingOverlay
            ? 'Bulk user operations require Enterprise. Install the Enterprise overlay or contact your administrator.'
            : (err instanceof FetchJsonError && err.message) || 'Preview failed',
          isMissingOverlay,
        });
        return;
      }
      if (op.id !== operationId.current) return;
      // The contract decides the write route (CE-02): an unparsed body would
      // read an omitted `sendInvitation` default as "not invited".
      const parsed = BulkUserImportPreviewResponseSchema.safeParse(body);
      if (!parsed.success || parsed.data.rows.length === 0) {
        setStep({
          kind: 'preview-failed',
          message: parsed.success
            ? 'The preview contains no rows, so there is nothing to import.'
            : 'The server answered the preview in a form this page cannot read, so nothing can be imported from it.',
          isMissingOverlay: false,
        });
        return;
      }
      setStep({ kind: 'preview-loaded', csv, filename: file.name, preview: parsed.data, applying: false, notice: null });
    },
    [beginOperation],
  );

  // ── Apply (single dispatch) ─────────────────────────────────────────────
  const onApply = useCallback(async () => {
    if (step.kind !== 'preview-loaded' || applyActive.current) return;
    const op = operationId.current;
    const signal = operationAbort.current?.signal;
    const accountId = useAuthStore.getState().user?.id;
    if (!signal || !accountId) return;
    applyActive.current = true;
    dismissal.current = 'cancellable';
    const { csv, preview } = step;
    const route: ApplyRoute = needsHandover(preview) ? HANDOVER_ROUTE : LEGACY_ROUTE;
    const current = () => op === operationId.current;
    const sameAccount = () => useAuthStore.getState().user?.id === accountId;
    const setLoaded = (patch: { applying: ApplyPhase; notice: string | null }) =>
      setStep((s) => (s.kind === 'preview-loaded' ? { ...s, ...patch } : s));
    setLoaded({ applying: 'preflight', notice: null });

    // 1. Freshen the session with a real, uncached, authenticated GET
    //    through the normal helper (it may refresh the token). A redirect is
    //    an error, and only the endpoint's own JSON proves the session.
    let preflight: unknown;
    try {
      preflight = await apiFetch(SESSION_PREFLIGHT_PATH, { cache: 'no-store', signal, redirect: 'error' });
    } catch {
      preflight = undefined;
    }
    if (!current()) return;
    if (!SessionPreflightSchema.safeParse(preflight).success) {
      applyActive.current = false;
      if (!sameAccount()) { reset(); return; }
      setLoaded({ applying: false, notice: 'Your session could not be confirmed, so nothing was sent. Try again.' });
      return;
    }

    // 2. Same account and operation, read from one live snapshot.
    const live = useAuthStore.getState();
    if (live.user?.id !== accountId || !live.accessToken) {
      reset();
      return;
    }
    const headers = withClientProtocol({ 'Content-Type': 'application/json' });
    headers.set('Authorization', `Bearer ${live.accessToken}`);

    // 3. Exactly one POST. Nothing below resends it. From here the dialog
    //    may not be dismissed until the answer is handled; the ref takes
    //    effect at once, the rendered phase on the next commit.
    dismissal.current = 'inert';
    setLoaded({ applying: 'dispatched', notice: null });
    let outcome: ApplyOutcome;
    try {
      const res = await fetch(`/api${route}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ csv, mode }),
        credentials: 'include',
        signal,
        redirect: 'error',
      });
      const text = await res.text();
      let body: unknown = null;
      try { body = JSON.parse(text); } catch { body = null; }
      outcome = classifyApplyResponse(res.status, body, route);
    } catch {
      outcome = { kind: 'unknown' };
    }
    // An abort is not a rollback, so the users list is refreshed for the
    // same account whatever happened to this dialog in between.
    if (outcome.kind !== 'refused' && sameAccount()) {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    }
    if (!current()) return;
    // Another account is signed in now: nothing of this import is shown to it.
    if (!sameAccount()) {
      reset();
      return;
    }
    applyActive.current = false;
    // The rule stays `inert` here: the outcome is only scheduled, and the
    // layout effect relaxes it once the outcome's own screen has committed.

    if (outcome.kind === 'refused') {
      setLoaded({ applying: false, notice: outcome.message });
    } else if (outcome.kind === 'unknown') {
      setStep({ kind: 'unknown' });
    } else if (outcome.result && outcome.result.temporaryPasswords.length > 0) {
      setStep({ kind: 'result', result: outcome.result });
    } else {
      toast.success('Bulk import complete');
      handleClose();
    }
  }, [step, mode, queryClient, reset, handleClose]);

  const onDownload = useCallback(() => {
    if (step.kind !== 'result') return;
    revokeDownload();
    const url = URL.createObjectURL(
      new Blob([passwordsCsv(step.result.temporaryPasswords)], { type: 'text/csv;charset=utf-8' }),
    );
    downloadUrl.current = url;
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = PASSWORDS_FILENAME;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }, [step, revokeDownload]);

  // ── Render ──────────────────────────────────────────────────────────────
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(o) => {
        if (!o) requestClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"
          data-testid="bulk-import-overlay"
        />
        <Dialog.Content
          className={cn(
            'fixed left-1/2 top-1/2 z-50 w-[calc(100vw-1.5rem)] max-w-3xl -translate-x-1/2 -translate-y-1/2 nm-card-elevated outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 max-h-[85vh] overflow-y-auto',
          )}
          aria-describedby={undefined}
          data-testid="bulk-import-modal"
          onEscapeKeyDown={(e) => {
            // Escape peels one layer: the discard confirmation first.
            if (confirmingDiscard) {
              e.preventDefault();
              setConfirmingDiscard(false);
              return;
            }
            const rule = dismissal.current;
            if (rule === 'inert' || rule === 'confirm') {
              e.preventDefault();
              if (rule === 'confirm') setConfirmingDiscard(true);
            }
          }}
          onInteractOutside={(e) => {
            const rule = dismissal.current;
            if (rule === 'inert' || rule === 'confirm') e.preventDefault();
          }}
          onCloseAutoFocus={(e) => {
            const target = returnFocusRef?.current;
            if (target) {
              e.preventDefault();
              target.focus();
            }
          }}
        >
          <div className="flex items-center justify-between border-b border-border px-5 py-4">
            <Dialog.Title className="flex items-center gap-2 text-base font-semibold">
              <Users size={16} className="text-action" />
              Bulk import users
            </Dialog.Title>
            <button
              type="button"
              className="nm-icon-button"
              aria-label="Close"
              data-testid="bulk-import-close"
              disabled={applying}
              title={applying ? 'The import is running; the dialog stays open until the server answers.' : undefined}
              onClick={requestClose}
            >
              <X size={16} />
            </button>
          </div>

          <div className="p-5">
            {step.kind === 'pick' && <PickStep onFileChosen={onFileChosen} />}

            {step.kind === 'previewing' && (
              <div
                className="flex items-center gap-3 rounded-lg border border-border bg-foreground/5 p-4 text-sm"
                data-testid="bulk-import-previewing"
              >
                <Loader2 size={16} className="animate-spin" />
                <span>
                  Parsing <strong>{step.filename}</strong>…
                </span>
              </div>
            )}

            {step.kind === 'preview-loaded' && (
              <PreviewStep
                preview={step.preview}
                filename={step.filename}
                mode={mode}
                onModeChange={setMode}
                onBack={goBack}
                onSubmit={() => void onApply()}
                applying={step.applying}
                notice={step.notice}
              />
            )}

            {step.kind === 'preview-failed' && (
              <PreviewFailedStep
                message={step.message}
                isMissingOverlay={step.isMissingOverlay}
                onBack={goBack}
              />
            )}

            {step.kind === 'result' && (
              <ResultStep
                result={step.result}
                confirmingDiscard={confirmingDiscard}
                onDownload={onDownload}
                onRequestDone={requestClose}
                onCancelDiscard={() => setConfirmingDiscard(false)}
                onConfirmDiscard={confirmDiscard}
              />
            )}

            {step.kind === 'unknown' && <UnknownStep onClose={requestClose} />}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// ── Step 1: file picker ───────────────────────────────────────────────────

interface PickStepProps {
  onFileChosen: (e: ChangeEvent<HTMLInputElement>) => void;
}

function PickStep({ onFileChosen }: PickStepProps) {
  return (
    <div className="space-y-4" data-testid="bulk-import-pick">
      <p className="text-sm text-muted-foreground">
        Pick a CSV file with the columns{' '}
        <code className="rounded bg-foreground/10 px-1 text-xs">
          username,email,displayName,role,initialPassword,sendInvitation
        </code>
        . The server will parse and validate every row, then show a
        preview before any change is written. See ADMIN-GUIDE → Bulk
        user operations for the exact format and a downloadable
        template.
      </p>

      <label
        htmlFor="bulk-import-file"
        className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-border bg-foreground/[0.02] p-8 text-sm transition-colors hover:border-primary/60 hover:bg-foreground/5"
        data-testid="bulk-import-dropzone"
      >
        <Upload size={20} className="text-muted-foreground" />
        <span className="font-medium">Click to choose a .csv file</span>
        <span className="text-xs text-muted-foreground">
          The file is parsed server-side; nothing is written until you
          confirm.
        </span>
      </label>

      <input
        type="file"
        id="bulk-import-file"
        data-testid="bulk-import-file-input"
        accept=".csv,text/csv"
        className="sr-only"
        onChange={onFileChosen}
      />
    </div>
  );
}

// ── Step 2: preview table ─────────────────────────────────────────────────

interface PreviewStepProps {
  preview: BulkUserImportPreviewResponse;
  filename: string;
  mode: Mode;
  onModeChange: (m: Mode) => void;
  onBack: () => void;
  onSubmit: () => void;
  applying: ApplyPhase;
  notice: string | null;
}

function PreviewStep({
  preview,
  filename,
  mode,
  onModeChange,
  onBack,
  onSubmit,
  applying,
  notice,
}: PreviewStepProps) {
  const { rows, summary } = preview;
  const handover = BulkUserImportInvitationHandoverSchema.safeParse(preview.invitationHandover);
  const overLimit = handover.success
    && handover.data.wouldInvite > handover.data.maxInvitationsPerImport;
  const invites = needsHandover(preview);
  const busy = applying !== false;
  const upsert = mode === 'upsert';
  return (
    <div className="space-y-4" data-testid="bulk-import-preview">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="text-xs text-muted-foreground">
          Preview of <strong>{filename}</strong>
        </p>
        <div
          className="flex flex-wrap gap-2 text-xs"
          data-testid="bulk-import-summary"
        >
          <span className="rounded-full bg-success/15 px-2 py-0.5 font-medium text-success">
            {summary.valid} valid
          </span>
          {summary.invalid > 0 && (
            <span className="rounded-full bg-destructive/15 px-2 py-0.5 font-medium text-destructive">
              {summary.invalid} invalid
            </span>
          )}
          {summary.wouldUpdate > 0 && (upsert ? (
            <span className="rounded-full bg-warning/15 px-2 py-0.5 font-medium text-warning">
              {summary.wouldUpdate} will update
            </span>
          ) : (
            // Create only: a matching row is skipped and reported, not updated.
            <span className="rounded-full bg-foreground/10 px-2 py-0.5 font-medium text-muted-foreground">
              {summary.wouldUpdate} will be skipped
            </span>
          ))}
          {summary.wouldCreate > 0 && (
            // Neutral: "new" is the expected outcome of an import, not a
            // notice — the coloured chips are the ones that need attention.
            <span className="rounded-full bg-foreground/10 px-2 py-0.5 font-medium text-muted-foreground">
              {summary.wouldCreate} new
            </span>
          )}
          {summary.wouldSkip > 0 && (
            <span className="rounded-full bg-foreground/10 px-2 py-0.5 font-medium text-muted-foreground">
              {summary.wouldSkip} skipped
            </span>
          )}
        </div>
      </div>

      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-xs">
          <thead className="bg-foreground/5 text-left uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="p-2 whitespace-nowrap" title="CSV row number; the header is row 1">CSV row</th>
              <th className="p-2">Username</th>
              <th className="p-2">Email</th>
              <th className="p-2">Role</th>
              <th className="p-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, idx) => {
              const invalid = r.row === null || r.errors.length > 0;
              const dup = r.existing !== 'none';
              return (
                <tr
                  key={idx}
                  className={cn(
                    'border-t border-border',
                    invalid && 'bg-destructive/5',
                    !invalid && dup && 'bg-warning/5',
                  )}
                  data-testid={`bulk-import-row-${idx}`}
                >
                  {/* The overlay numbers rows as in the file: header row 1, first record row 2. */}
                  <td className="p-2 text-muted-foreground tabular-nums">{idx + 2}</td>
                  <td className="p-2 font-medium">{r.row?.username ?? '—'}</td>
                  <td className="p-2 text-muted-foreground">
                    {r.row?.email ?? '—'}
                  </td>
                  <td className="p-2">{r.row?.role ?? '—'}</td>
                  <td className="p-2">
                    {invalid ? (
                      <span
                        className="flex items-center gap-1 text-destructive"
                        data-testid={`bulk-import-row-${idx}-invalid`}
                      >
                        <AlertTriangle size={12} />
                        {r.errors.length > 0 ? r.errors.join(', ') : 'Invalid row'}
                      </span>
                    ) : dup ? (
                      <span
                        className="text-warning"
                        data-testid={`bulk-import-row-${idx}-dup`}
                      >
                        existing {r.existing} · {upsert ? 'will update' : 'skipped'}
                      </span>
                    ) : (
                      <span className="flex items-center gap-1 text-success">
                        <CheckCircle2 size={12} />
                        ready
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <fieldset
        className="space-y-2 rounded-lg border border-border p-3"
        data-testid="bulk-import-mode"
        disabled={busy}
      >
        <legend className="px-1 text-xs font-medium text-muted-foreground">
          Apply mode
        </legend>
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <input
            type="radio"
            name="bulk-import-mode"
            checked={mode === 'create-only'}
            onChange={() => onModeChange('create-only')}
            data-testid="bulk-import-mode-create-only"
            className="mt-1"
          />
          <div>
            <div className="font-medium">Create only</div>
            <div className="text-xs text-muted-foreground">
              A row whose username or email already exists is skipped and
              reported; the other rows are still created. Safest for
              first-time onboarding batches.
            </div>
          </div>
        </label>
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <input
            type="radio"
            name="bulk-import-mode"
            checked={mode === 'upsert'}
            onChange={() => onModeChange('upsert')}
            data-testid="bulk-import-mode-upsert"
            className="mt-1"
          />
          <div>
            <div className="font-medium">Upsert</div>
            <div className="text-xs text-muted-foreground">
              Existing users matched by username or email are updated in
              place; the other rows are created. Useful for periodic
              full-roster syncs.
            </div>
          </div>
        </label>
      </fieldset>

      {invites && !overLimit && (
        <p className="text-xs text-muted-foreground" data-testid="bulk-import-handover-note">
          Rows without an initial password get a generated password by email.
          If an email is not confirmed as sent, that password is shown to you
          after the import so you can hand it over.
        </p>
      )}

      {overLimit && handover.success && (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-warning"
          data-testid="bulk-import-over-limit"
        >
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          <p>
            This file would invite {handover.data.wouldInvite} users with a
            generated password; one import can invite at most{' '}
            {handover.data.maxInvitationsPerImport}. Split the file, or set
            initialPassword for some of these rows.
          </p>
        </div>
      )}

      {notice && (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
          data-testid="bulk-import-refused"
        >
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          <p>{notice}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
        {applying === 'preflight' && (
          <p className="mr-auto text-xs text-muted-foreground" data-testid="bulk-import-applying-note">
            Checking your session. Nothing has been sent yet; Back or Close cancels.
          </p>
        )}
        {applying === 'dispatched' && (
          <p className="mr-auto text-xs text-muted-foreground" data-testid="bulk-import-applying-note">
            Importing. The dialog stays open until the server answers.
          </p>
        )}
        <Button
          onClick={onBack}
          variant="secondary"
          data-testid="bulk-import-back"
          disabled={applying === 'dispatched'}
        >
          Back
        </Button>
        <Button
          onClick={onSubmit}
          disabled={busy || summary.valid === 0 || overLimit}
          isLoading={busy}
          variant="primary"
          data-testid="bulk-import-submit"
        >
          Import {summary.valid} user{summary.valid === 1 ? '' : 's'}
        </Button>
      </div>
    </div>
  );
}

// ── Step 2/error: preview failed ──────────────────────────────────────────

interface PreviewFailedStepProps {
  message: string;
  isMissingOverlay: boolean;
  onBack: () => void;
}

function PreviewFailedStep({
  message,
  isMissingOverlay,
  onBack,
}: PreviewFailedStepProps) {
  return (
    <div
      className="space-y-4"
      data-testid={
        isMissingOverlay
          ? 'bulk-import-requires-enterprise'
          : 'bulk-import-error'
      }
    >
      <div
        role="alert"
        className={cn(
          'flex items-start gap-3 rounded-lg border p-4 text-sm',
          isMissingOverlay
            ? 'border-warning/40 bg-warning/10 text-warning'
            : 'border-destructive/40 bg-destructive/10 text-destructive',
        )}
      >
        <AlertTriangle size={16} className="mt-0.5 shrink-0" />
        <div>{message}</div>
      </div>
      <div className="flex justify-end">
        <Button
          onClick={onBack}
          variant="secondary"
          data-testid="bulk-import-error-back"
        >
          Back
        </Button>
      </div>
    </div>
  );
}

// ── Step 3: passwords to hand over ────────────────────────────────────────

interface ResultStepProps {
  result: BulkUserImportHandoverResponse;
  confirmingDiscard: boolean;
  onDownload: () => void;
  onRequestDone: () => void;
  onCancelDiscard: () => void;
  onConfirmDiscard: () => void;
}

function ResultStep({
  result,
  confirmingDiscard,
  onDownload,
  onRequestDone,
  onCancelDiscard,
  onConfirmDiscard,
}: ResultStepProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const keepOpenRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const wasConfirming = useRef(false);
  const count = result.temporaryPasswords.length;

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    if (confirmingDiscard) {
      // Focus alone can leave the row partly below the dialog's scroll
      // viewport at narrow widths (O1): bring the whole confirmation in.
      keepOpenRef.current?.focus();
      confirmRef.current?.scrollIntoView({ block: 'nearest' });
    } else if (wasConfirming.current) {
      doneRef.current?.focus();
    }
    wasConfirming.current = confirmingDiscard;
  }, [confirmingDiscard]);

  return (
    <div className="space-y-4" data-testid="bulk-import-result">
      <div role="status" className="space-y-3">
        <h3
          ref={headingRef}
          tabIndex={-1}
          className="text-sm font-semibold outline-none"
        >
          {count === 1
            ? 'Hand over 1 temporary password'
            : `Hand over ${count} temporary passwords`}
        </h3>
        <p className="text-xs text-muted-foreground" data-testid="bulk-import-result-counts">
          {result.created} created · {result.updated} updated · {result.skipped} skipped
          {result.errors.length > 0 ? ` · ${result.errors.length} with errors` : ''}
        </p>
        <div
          className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning"
          data-testid="bulk-import-result-warning"
        >
          <p className="font-semibold">
            The invitation email for {count === 1 ? 'this user' : 'these users'} was not confirmed as sent.
          </p>
          <p className="mt-1 text-xs">
            Give each user their temporary password over a secure channel. The
            passwords are shown only here and cannot be shown again after you
            close this dialog. An email that was not confirmed may still arrive
            later. Ask each user to change the password after the first sign-in.
          </p>
        </div>
      </div>

      <div
        className="max-h-72 overflow-auto rounded-lg border border-border"
        tabIndex={0}
        role="region"
        aria-label="Temporary passwords"
        data-testid="bulk-import-result-table"
      >
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-[var(--color-card-elevated)] text-left uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="p-2">CSV row</th>
              <th className="p-2">Username</th>
              <th className="p-2">Temporary password</th>
            </tr>
          </thead>
          <tbody>
            {result.temporaryPasswords.map((entry) => (
              <tr key={`${entry.row}:${entry.username}`} className="border-t border-border">
                <td className="p-2 text-muted-foreground tabular-nums">{entry.row}</td>
                <td className="p-2 font-medium [overflow-wrap:anywhere]">{entry.username}</td>
                <td className="p-2 font-mono text-[13px] [overflow-wrap:anywhere] select-all">{entry.temporaryPassword}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="text-xs text-muted-foreground">
        The table shows the exact values. In the downloaded file, a username
        that starts with =, +, - or @ gets a leading &apos; so spreadsheets do
        not treat it as a formula; import both columns as text. The file is
        plaintext: delete it once the passwords are handed over.
      </p>

      {confirmingDiscard ? (
        <div
          ref={confirmRef}
          className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4"
          data-testid="bulk-import-discard-confirm"
        >
          <p className="mr-auto text-sm font-medium" id="bulk-import-discard-text">
            Close and discard these passwords? They cannot be shown again.
          </p>
          <Button
            ref={keepOpenRef}
            onClick={onCancelDiscard}
            variant="secondary"
            aria-describedby="bulk-import-discard-text"
            data-testid="bulk-import-discard-cancel"
          >
            Keep open
          </Button>
          <Button
            onClick={onConfirmDiscard}
            variant="destructive"
            aria-describedby="bulk-import-discard-text"
            data-testid="bulk-import-discard-confirm-btn"
          >
            Discard and close
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
          <Button
            onClick={onDownload}
            variant="secondary"
            leftIcon={<Download size={14} />}
            data-testid="bulk-import-download"
          >
            Download CSV
          </Button>
          <Button
            ref={doneRef}
            onClick={onRequestDone}
            variant="primary"
            data-testid="bulk-import-done"
          >
            Done
          </Button>
        </div>
      )}
    </div>
  );
}

// ── Unknown outcome ───────────────────────────────────────────────────────

function UnknownStep({ onClose }: { onClose: () => void }) {
  return (
    <div className="space-y-4" data-testid="bulk-import-unknown">
      <div
        role="alert"
        className="flex items-start gap-3 rounded-lg border border-warning/40 bg-warning/10 p-4 text-sm text-warning"
      >
        <AlertTriangle size={16} className="mt-0.5 shrink-0" />
        <div>
          <p className="font-semibold">The import result is unknown</p>
          <p className="mt-1">{UNKNOWN_OUTCOME_TEXT}</p>
        </div>
      </div>
      <div className="flex justify-end">
        <Button onClick={onClose} variant="primary" data-testid="bulk-import-unknown-close">
          Close
        </Button>
      </div>
    </div>
  );
}
