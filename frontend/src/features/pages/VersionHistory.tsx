import { useState, useEffect, useMemo, type ReactNode } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, m } from 'framer-motion';
import { History, Eye, FileText, GitCompare, Sparkles, Loader2, X, RotateCcw, AlertTriangle, Info } from 'lucide-react';
import * as Dialog from '@radix-ui/react-dialog';
import { toast } from 'sonner';
import { diffWordsWithSpace, type Change } from 'diff';
import type {
  PageVersionsResponse,
  PageVersionDetail,
  PageVersionRef,
  PageVersionSource,
  PageSemanticDiffRequest,
  RestoreVersionResponse,
} from '@compendiq/contracts';
import { apiFetch, ApiError } from '../../shared/lib/api';
import { ArticleViewer } from '../../shared/components/article/ArticleViewer';
import { DiffView } from '../../shared/components/article/DiffView';
import { FeatureErrorBoundary } from '../../shared/components/feedback/FeatureErrorBoundary';
import { ConfirmDialog } from '../../shared/components/ConfirmDialog';
import { cn } from '../../shared/lib/cn';
import { useSettings } from '../../shared/hooks/use-settings';
import { SETTINGS_PANELS } from '../settings/settings-nav';
import { markFormattedVersionDiff, versionContentAsHtml } from './version-formatted-diff';
import { RESTORE_WARNING_INK_CLASS, restoreCarrierWarningText } from './restore-carrier-warning';

// Response/type shapes are the single source of truth in @compendiq/contracts
// (PageVersionsResponseSchema / PageVersionDetailSchema). Don't re-declare them.
type VersionsResponse = PageVersionsResponse;

interface SemanticDiffResponse {
  diff: string;
  v1: PageVersionRef;
  v2: PageVersionRef;
  pageId: string;
}

function useVersionHistory(pageId: string | undefined, enabled: boolean) {
  return useQuery<VersionsResponse>({
    queryKey: ['pages', pageId, 'versions'],
    queryFn: () => apiFetch(`/pages/${pageId}/versions`),
    enabled: !!pageId && enabled,
    staleTime: 5 * 60 * 1000,
  });
}

function sourceLabel(source: PageVersionSource): string {
  return source === 'confluence' ? 'Confluence' : 'Local';
}

function versionLabel(version: PageVersionRef): string {
  return `version ${version.versionNumber} (${sourceLabel(version.source)})`;
}

function versionRef({ source, versionNumber }: PageVersionRef): PageVersionRef {
  return { source, versionNumber };
}

function sameVersion(left: PageVersionRef | null | undefined, right: PageVersionRef): boolean {
  return left?.source === right.source && left.versionNumber === right.versionNumber;
}

function useVersionDetail(pageId: string | undefined, version: PageVersionRef | null) {
  return useQuery<PageVersionDetail>({
    queryKey: ['pages', pageId, 'versions', version?.source, version?.versionNumber],
    queryFn: () => apiFetch(`/pages/${pageId}/versions/${version!.versionNumber}?source=${version!.source}`),
    enabled: !!pageId && version !== null,
  });
}

interface VersionHistoryProps {
  pageId: string;
  currentBodyText?: string;
  model?: string;
  /**
   * Custom trigger renderer. Receives the dialog's `open` state so callers can
   * reflect it (e.g. active styling). When omitted, a default `nm-card` button
   * is rendered. Used by `ArticleRightPane` to style the trigger as a glass
   * action button matching the other right-pane actions.
   */
  renderTrigger?: (open: boolean) => ReactNode;
  /**
   * Whether Restore is offered. A frozen article refuses a version restore
   * (`423 page_is_frozen`), so it gets history, previews and diffs only.
   * Defaults to `true`: the server still decides every restore.
   */
  restoreAllowed?: boolean;
}

/**
 * Format the timestamp for a version row.
 *
 * - Real Confluence edit time: shown directly as locale string.
 * - Synced-only (no Confluence editedAt): prefixed with "Synced " so the user
 *   knows it's the local sync time, not the author's edit time (#724).
 * - Neither: nothing shown.
 */
function formatVersionTime(editedAt: string | null, syncedAt: string | null): string {
  if (editedAt) return new Date(editedAt).toLocaleString();
  if (syncedAt) return `Synced ${new Date(syncedAt).toLocaleString()}`;
  return '';
}

export function VersionHistory({
  pageId,
  currentBodyText: _currentBodyText,
  model,
  renderTrigger,
  restoreAllowed = true,
}: VersionHistoryProps) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selectedVersion, setSelectedVersion] = useState<PageVersionRef | null>(null);
  const [previewMode, setPreviewMode] = useState<'formatted' | 'text'>('formatted');
  const [compareVersions, setCompareVersions] = useState<[PageVersionRef, PageVersionRef] | null>(null);
  const [showSemanticDiff, setShowSemanticDiff] = useState(false);
  // Version awaiting restore confirmation (ConfirmDialog replaces native confirm()).
  const [pendingRestore, setPendingRestore] = useState<PageVersionRef | null>(null);

  const { data: settings } = useSettings();
  const { data: versionsData, isLoading, isError, error, refetch } = useVersionHistory(pageId, open);
  const { data: selectedVersionData, isLoading: isVersionDetailLoading } = useVersionDetail(
    pageId,
    selectedVersion,
  );

  const semanticDiffMutation = useMutation({
    mutationFn: ({ v1, v2 }: Pick<PageSemanticDiffRequest, 'v1' | 'v2'>) =>
      apiFetch<SemanticDiffResponse>(`/pages/${pageId}/versions/semantic-diff`, {
        method: 'POST',
        body: JSON.stringify({ v1, v2, model }),
      }),
  });

  const versions = versionsData?.versions ?? [];
  const currentVersionNumber = versions.find((v) => v.isCurrent)?.versionNumber;
  const selectedVersionIndex = selectedVersion === null
    ? -1
    : versions.findIndex((version) => sameVersion(selectedVersion, version));
  const previousVersion = selectedVersionIndex >= 0 && selectedVersionIndex < versions.length - 1
    ? versions[selectedVersionIndex + 1]!
    : null;
  const {
    data: previousVersionData,
    isLoading: isPreviousVersionLoading,
  } = useVersionDetail(pageId, previousVersion);
  const formattedDiffHtml = useMemo(() => {
    if (!selectedVersionData) return null;
    const currentHtml = versionContentAsHtml(
      selectedVersionData.bodyHtml,
      selectedVersionData.bodyText,
    );
    if (!previousVersionData) return currentHtml;
    return markFormattedVersionDiff(
      versionContentAsHtml(previousVersionData.bodyHtml, previousVersionData.bodyText),
      currentHtml,
    );
  }, [previousVersionData, selectedVersionData]);
  const rawVersionDiff = useMemo(
    () => previousVersionData
      ? diffWordsWithSpace(
        previousVersionData.bodyText ?? '',
        selectedVersionData?.bodyText ?? '',
      ) as Change[]
      : null,
    [previousVersionData, selectedVersionData?.bodyText],
  );
  // #763: non-ok backfill means the historical Confluence import never ran or
  // failed — the list still renders, but with a hint that it may be incomplete.
  const backfillStatus = versionsData?.backfillStatus;
  const importWarned = backfillStatus === 'skipped_no_credentials' || backfillStatus === 'failed';
  // #1623: an integration-off user has not misconfigured anything, so this
  // surface must never ask them for a URL or a PAT. Two reasons the settings
  // flag is consulted and not just the status:
  //   - the copy for `skipped_confluence_off` is LOCAL rather than the
  //     server's `backfillDetail`, so no credential prompt can reach this
  //     dialog from the wire at all;
  //   - a `['pages', id, 'versions']` response cached before the user turned
  //     the integration off (staleTime is 5 minutes) still carries the old
  //     `skipped_no_credentials` / `failed` status, and that hint would ask a
  //     standalone-mode user for a PAT they deliberately stopped using.
  const confluenceOff =
    backfillStatus === 'skipped_confluence_off' || settings?.confluenceEnabled === false;
  const backfillNotice =
    backfillStatus === 'skipped_confluence_off' || (confluenceOff && importWarned)
      ? 'The Confluence integration is off, so historical versions were not imported — the list below is this page’s local history.'
      : importWarned
        ? versionsData?.backfillDetail ??
          (backfillStatus === 'skipped_no_credentials'
            ? `Historical versions could not be imported: no Confluence credentials are configured for your account. Add your PAT in Settings → ${SETTINGS_PANELS.confluence.label}.`
            : 'Importing historical versions from Confluence failed — the list below may be incomplete.')
        : null;

  const restoreMutation = useMutation({
    mutationFn: ({ version, expected }: { version: PageVersionRef; expected?: number }) =>
      apiFetch<RestoreVersionResponse>(`/pages/${pageId}/versions/${version.versionNumber}/restore?source=${version.source}`, {
        method: 'POST',
        body: JSON.stringify(expected !== undefined ? { version: expected } : {}),
      }),
    onSuccess: async (result) => {
      // Refresh the article content and its version timeline so the restored
      // content (a new version) shows immediately.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['pages', pageId] }),
        queryClient.invalidateQueries({ queryKey: ['pages', pageId, 'versions'] }),
      ]);
      const restored = result.pushedToConfluence
        ? `Restored v${result.restoredFrom} as v${result.version} (pushed to Confluence).`
        : `Restored v${result.restoredFrom} as new version v${result.version}.`;
      if (result.carrierWarning) {
        // #2146: one toast. The restore did succeed, so its result stays the headline; the
        // warning is the line under it. It is long enough to need time and a way to dismiss it.
        toast.warning(restored, {
          description: restoreCarrierWarningText(result.carrierWarning),
          duration: 20_000,
          closeButton: true,
          // Headline and sentences in body ink: the toast's own warning hue measures 3.1:1 in
          // Paper, which the icon can carry and text of this size cannot.
          classNames: { title: RESTORE_WARNING_INK_CLASS, description: RESTORE_WARNING_INK_CLASS },
        });
      } else {
        toast.success(restored);
      }
      setSelectedVersion(null);
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : 'Failed to restore version.');
    },
  });

  const handleRestore = (version: PageVersionRef) => {
    if (restoreMutation.isPending) return;
    setPendingRestore(versionRef(version));
  };

  const handleConfirmRestore = () => {
    if (pendingRestore !== null) {
      restoreMutation.mutate({ version: pendingRestore, expected: currentVersionNumber });
    }
    setPendingRestore(null);
  };

  // Reset state when dialog closes
  useEffect(() => {
    if (!open) {
      setSelectedVersion(null);
      setPreviewMode('formatted');
      setCompareVersions(null);
      setShowSemanticDiff(false);
      setPendingRestore(null);
    }
  }, [open]);

  const handleCompare = (v1: PageVersionRef, v2: PageVersionRef) => {
    setCompareVersions([versionRef(v1), versionRef(v2)]);
    setShowSemanticDiff(false);
  };

  const handleSemanticDiff = (v1: PageVersionRef, v2: PageVersionRef) => {
    setShowSemanticDiff(true);
    semanticDiffMutation.mutate({ v1: versionRef(v1), v2: versionRef(v2) });
  };

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        {renderTrigger ? (
          renderTrigger(open)
        ) : (
          <button
            className="nm-card nm-card-hover flex items-center gap-1.5 px-3 py-1.5 text-sm"
            title="Version history"
          >
            <History size={14} />
            History
          </button>
        )}
      </Dialog.Trigger>

      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <Dialog.Content
          className="fixed left-1/2 top-1/2 z-50 w-[96vw] sm:w-[92vw] max-w-5xl -translate-x-1/2 -translate-y-1/2 nm-card-elevated overflow-hidden max-h-[90vh] flex flex-col"
          aria-describedby={undefined}
        >
          {/* Header */}
          <div className="flex items-center justify-between border-b border-border px-5 py-4">
            <div className="flex items-center gap-2">
              <History size={16} className="text-action" />
              <Dialog.Title className="font-semibold">Version History</Dialog.Title>
              {versions.length > 0 && (
                <span className="rounded bg-foreground/5 px-1.5 py-0.5 text-xs text-muted-foreground">
                  {versions.length}
                </span>
              )}
            </div>
            <Dialog.Close asChild>
              <button
                className="nm-icon-button"
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </Dialog.Close>
          </div>

          {/* Body (scrollable) */}
          <div className="flex-1 overflow-y-auto">
            {isLoading ? (
              <div className="flex items-center justify-center gap-2 py-6 text-muted-foreground">
                <Loader2 size={14} className="animate-spin" />
                <span className="text-sm">Loading versions...</span>
              </div>
            ) : isError && !versionsData ? (
              /* #763: a failed request is NOT an empty history — surface the
                 backend reason (401/403/500) instead of the empty state. Only
                 when nothing is loaded yet: TanStack Query retains the previous
                 data on a failed refetch, so transient background failures
                 (e.g. the invalidation after a restore) fall through to the
                 inline notice below instead of replacing the rendered list. */
              <div className="flex flex-col items-center gap-2 px-5 py-6 text-center">
                <div className="flex items-center gap-2 text-destructive">
                  <AlertTriangle size={14} />
                  <span className="text-sm font-medium">Failed to load version history.</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {error instanceof ApiError
                    ? `${error.message} (HTTP ${error.statusCode})`
                    : error instanceof Error
                      ? error.message
                      : 'Unknown error'}
                </p>
                <button
                  onClick={() => void refetch()}
                  className="nm-card nm-card-hover mt-1 px-3 py-1.5 text-xs"
                >
                  Retry
                </button>
              </div>
            ) : (
              <>
              {isError && (
                /* Background refetch failed but data is loaded — keep the list. */
                <div className="flex items-center gap-2 border-b border-border bg-destructive/10 px-5 py-2.5 text-xs text-muted-foreground">
                  <AlertTriangle size={12} className="shrink-0 text-destructive" />
                  <span>Could not refresh version history &mdash; showing the last loaded versions.</span>
                  <button
                    onClick={() => void refetch()}
                    className="ml-auto shrink-0 rounded px-2 py-0.5 font-medium text-foreground hover:bg-foreground/5"
                  >
                    Retry
                  </button>
                </div>
              )}
              {versions.length === 0 ? (
              <div className="px-5 py-6 text-center text-sm text-muted-foreground">
                {confluenceOff ? (
                  /* #1623: standalone mode. Nothing was supposed to be imported,
                     so nothing is missing — pointing this user at a PAT would
                     describe a gap that does not exist. */
                  <>
                    No version history available yet. A new version is recorded here
                    each time this page is edited.
                  </>
                ) : (
                  <>
                    No version history available yet. Historical versions are imported
                    from Confluence when this dialog opens — importing them requires a
                    Confluence PAT ({`Settings → ${SETTINGS_PANELS.confluence.label}`}).
                  </>
                )}
              </div>
              ) : (
              <>
              {backfillNotice && (
                <div className="flex items-start gap-2 border-b border-border bg-warning/10 px-5 py-2.5 text-xs text-muted-foreground">
                  <Info size={12} className="mt-0.5 shrink-0 text-warning" />
                  <span>{backfillNotice}</span>
                </div>
              )}
              <div className={cn('overflow-y-auto', (selectedVersion !== null || compareVersions !== null || showSemanticDiff) ? 'max-h-48' : 'max-h-72')}>
                {versions.map((version, i) => (
                  <div
                    key={`${version.source}-${version.versionNumber}`}
                    className={cn(
                      'flex items-center gap-3 px-5 py-2.5',
                      i !== versions.length - 1 && 'border-b border-border',
                      sameVersion(selectedVersion, version) && 'bg-action/5',
                    )}
                  >
                    {/* Timeline dot */}
                    <div className="flex flex-col items-center">
                      <div
                        className={cn(
                          'h-2.5 w-2.5 rounded-full',
                          version.isCurrent ? 'bg-success' : 'bg-foreground/20',
                        )}
                      />
                      {i < versions.length - 1 && (
                        <div className="mt-1 h-4 w-px bg-foreground/10" />
                      )}
                    </div>

                    {/* Version info */}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium">v{version.versionNumber}</span>
                        <span className="text-[11px] text-muted-foreground">{sourceLabel(version.source)}</span>
                        {version.isCurrent && (
                          <span className="rounded bg-success/10 px-1.5 py-0.5 text-[11px] font-medium text-success">
                            Current
                          </span>
                        )}
                        {version.author && (
                          <span className="text-[11px] text-muted-foreground">{version.author}</span>
                        )}
                      </div>
                      <p className="truncate text-xs text-muted-foreground">
                        {version.title}
                        {version.message && (
                          <span className="ml-1 italic">&mdash; {version.message}</span>
                        )}
                        {(() => {
                          const ts = formatVersionTime(version.editedAt, version.syncedAt);
                          return ts ? ` - ${ts}` : null;
                        })()}
                      </p>
                    </div>

                    {/* Actions */}
                    <div className="flex shrink-0 gap-1">
                      <button
                        onClick={() => setSelectedVersion(
                          sameVersion(selectedVersion, version) ? null : versionRef(version),
                        )}
                        className="rounded p-1 text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        title="Preview version"
                        aria-label={`Preview version ${version.versionNumber} (${sourceLabel(version.source)})`}
                      >
                        <Eye size={12} />
                      </button>
                      {i < versions.length - 1 && (
                        <>
                          <button
                            onClick={() => handleCompare(versions[i + 1]!, version)}
                            className="rounded p-1 text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            title={`Compare with ${versionLabel(versions[i + 1]!)}`}
                            aria-label={`Compare ${versionLabel(version)} with ${versionLabel(versions[i + 1]!)}`}
                          >
                            <GitCompare size={12} />
                          </button>
                          <button
                            onClick={() => handleSemanticDiff(versions[i + 1]!, version)}
                            className="rounded p-1 text-muted-foreground hover:bg-foreground/5 hover:text-action focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            title={`AI semantic diff with ${versionLabel(versions[i + 1]!)}`}
                            aria-label={`AI semantic diff for ${versionLabel(version)} and ${versionLabel(versions[i + 1]!)}`}
                          >
                            <Sparkles size={12} />
                          </button>
                        </>
                      )}
                      {!version.isCurrent && restoreAllowed && (
                        <button
                          onClick={() => handleRestore(version)}
                          disabled={restoreMutation.isPending}
                          className="rounded p-1 text-muted-foreground hover:bg-foreground/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                          title="Restore this version"
                          aria-label={`Restore version ${version.versionNumber} (${sourceLabel(version.source)})`}
                        >
                          {restoreMutation.isPending && sameVersion(restoreMutation.variables?.version, version) ? (
                            <Loader2 size={12} className="animate-spin" />
                          ) : (
                            <RotateCcw size={12} />
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              </>
              )}
              </>
            )}

            {/* Version preview */}
            <AnimatePresence>
              {selectedVersion !== null && (
                <m.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  className="overflow-hidden border-t border-border"
                >
                  {isVersionDetailLoading
                    || (previousVersion !== null && isPreviousVersionLoading)
                    || !selectedVersionData ? (
                    <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
                      <Loader2 size={14} className="animate-spin" />
                      <span className="text-sm">Loading version preview...</span>
                    </div>
                  ) : (
                    <div className="p-4">
                      <div className="flex items-center justify-between mb-2">
                        <h4 className="text-xs font-medium text-muted-foreground">
                          Version {selectedVersionData.versionNumber} Preview · {sourceLabel(selectedVersionData.source)}
                          {selectedVersionData.author && (
                            <span className="ml-1 font-normal">by {selectedVersionData.author}</span>
                          )}
                        </h4>
                        <div className="flex items-center gap-2">
                          {/* View mode toggle */}
                          <div className="flex rounded-md border border-border">
                            <button
                              type="button"
                              onClick={() => setPreviewMode('formatted')}
                              className={cn(
                                'flex items-center gap-1 px-2 py-1 text-xs transition-colors',
                                previewMode === 'formatted'
                                  ? 'bg-action/15 text-action font-medium'
                                  : 'text-muted-foreground hover:bg-foreground/5',
                              )}
                              title="Formatted view"
                              aria-pressed={previewMode === 'formatted'}
                            >
                              <Eye size={12} /> Formatted
                            </button>
                            <button
                              type="button"
                              onClick={() => setPreviewMode('text')}
                              className={cn(
                                'flex items-center gap-1 px-2 py-1 text-xs transition-colors',
                                previewMode === 'text'
                                  ? 'bg-action/15 text-action font-medium'
                                  : 'text-muted-foreground hover:bg-foreground/5',
                              )}
                              title="Raw text view"
                              aria-pressed={previewMode === 'text'}
                            >
                              <FileText size={12} /> Raw Text
                            </button>
                          </div>

                          {!selectedVersionData.isCurrent && restoreAllowed && (
                            <button
                              onClick={() => handleRestore(selectedVersionData)}
                              disabled={restoreMutation.isPending}
                              className="flex items-center gap-1 rounded px-2 py-1 text-xs text-primary hover:bg-primary/10 disabled:opacity-40"
                              title="Restore this version"
                            >
                              {restoreMutation.isPending ? (
                                <Loader2 size={12} className="animate-spin" />
                              ) : (
                                <RotateCcw size={12} />
                              )}
                              Restore this version
                            </button>
                          )}
                          <button
                            onClick={() => setSelectedVersion(null)}
                            className="rounded p-1 text-muted-foreground hover:bg-foreground/5"
                            title="Close preview"
                            aria-label="Close preview"
                          >
                            <X size={12} />
                          </button>
                        </div>
                      </div>
                      {selectedVersionData.message && (
                        <p className="mb-2 text-xs italic text-muted-foreground">
                          &ldquo;{selectedVersionData.message}&rdquo;
                        </p>
                      )}
                      {previousVersion === null && (
                        <p className="mb-2 text-xs text-muted-foreground" role="status">
                          No previous version to compare.
                        </p>
                      )}
                      {previewMode === 'formatted' ? (
                        <FeatureErrorBoundary
                          featureName="Version Preview"
                          fallback={
                            <div className="prose max-h-[50vh] overflow-y-auto p-4 text-xs">
                              <pre className="whitespace-pre-wrap text-muted-foreground">
                                {selectedVersionData.bodyText ?? 'No content available'}
                              </pre>
                            </div>
                          }
                        >
                          <div
                            className={cn(
                              'version-inline-diff max-h-[55vh] overflow-y-auto px-5 py-4',
                              '[&_ins]:rounded-sm [&_ins]:bg-success/15 [&_ins]:text-success [&_ins]:no-underline',
                              '[&_del]:rounded-sm [&_del]:bg-destructive/15 [&_del]:text-destructive [&_del]:line-through',
                            )}
                            data-testid={previousVersionData ? 'version-formatted-diff' : undefined}
                          >
                            {formattedDiffHtml ? (
                              <ArticleViewer
                                content={formattedDiffHtml}
                                confluenceUrl={settings?.confluenceUrl}
                                confluencePageId={selectedVersionData.confluenceId}
                                pageId={pageId}
                              />
                            ) : rawVersionDiff ? (
                              <InlineVersionDiff
                                changes={rawVersionDiff}
                                content={selectedVersionData.bodyText ?? ''}
                              />
                            ) : (
                              <pre className="whitespace-pre-wrap text-xs text-muted-foreground">
                                {selectedVersionData.bodyText ?? 'No content available'}
                              </pre>
                            )}
                          </div>
                        </FeatureErrorBoundary>
                      ) : (
                        <div className="prose max-h-[55vh] overflow-y-auto px-5 py-4 text-xs">
                          <InlineVersionDiff
                            changes={rawVersionDiff}
                            content={selectedVersionData.bodyText ?? 'No content available'}
                            testId="version-raw-diff"
                          />
                        </div>
                      )}
                    </div>
                  )}
                </m.div>
              )}
            </AnimatePresence>

            {/* Text diff comparison */}
            {compareVersions && !showSemanticDiff && (
              <CompareView
                pageId={pageId}
                v1={compareVersions[0]}
                v2={compareVersions[1]}
                onClose={() => setCompareVersions(null)}
              />
            )}

            {/* Semantic diff */}
            {showSemanticDiff && (
              <div className="border-t border-border p-4">
                <div className="flex items-center justify-between mb-2">
                  <h4 className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                    <Sparkles size={12} className="text-primary" />
                    AI Semantic Diff
                  </h4>
                  <button
                    onClick={() => { setShowSemanticDiff(false); setCompareVersions(null); }}
                    className="rounded p-1 text-muted-foreground hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    title="Close semantic diff"
                    aria-label="Close semantic diff"
                  >
                    <X size={12} />
                  </button>
                </div>
                {semanticDiffMutation.isPending ? (
                  <div className="flex items-center justify-center gap-2 py-4 text-muted-foreground">
                    <Loader2 size={14} className="animate-spin" />
                    <span className="text-sm">Analyzing changes with AI...</span>
                  </div>
                ) : semanticDiffMutation.isError ? (
                  <p className="text-sm text-destructive">
                    Failed to generate semantic diff.
                  </p>
                ) : semanticDiffMutation.data ? (
                  <div className="prose max-h-[50vh] overflow-y-auto text-sm">
                    <pre className="whitespace-pre-wrap text-xs">{semanticDiffMutation.data.diff}</pre>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>

      {/* Restore confirmation — nested Radix dialog (renders via its own
          portal above the history dialog). Copy mirrors the backend reality
          (POST /pages/:id/versions/:version/restore): Confluence-style
          non-destructive restore — the target snapshot is applied as a NEW
          live version and the replaced content stays in version history.
          Destructive styling because the visible page content is replaced. */}
      <ConfirmDialog
        open={pendingRestore !== null}
        title={pendingRestore ? `Restore v${pendingRestore.versionNumber} (${sourceLabel(pendingRestore.source)})?` : 'Restore version?'}
        description={`The current page content will be replaced with the content of v${pendingRestore?.versionNumber ?? ''}, saved as a new version. The replaced content stays in version history; Confluence-synced pages are updated in Confluence as well.`}
        confirmLabel="Restore version"
        destructive
        onConfirm={handleConfirmRestore}
        onCancel={() => setPendingRestore(null)}
      />
    </Dialog.Root>
  );
}

function InlineVersionDiff({
  changes,
  content,
  testId,
}: {
  changes: Change[] | null;
  content: string;
  testId?: string;
}) {
  return (
    <pre
      className={cn(
        'whitespace-pre-wrap text-xs text-muted-foreground',
        '[&_ins]:rounded-sm [&_ins]:bg-success/15 [&_ins]:text-success [&_ins]:no-underline',
        '[&_del]:rounded-sm [&_del]:bg-destructive/15 [&_del]:text-destructive [&_del]:line-through',
      )}
      data-testid={testId}
    >
      {changes
        ? changes.map((change, index) => {
          if (change.added) return <ins key={index}>{change.value}</ins>;
          if (change.removed) return <del key={index}>{change.value}</del>;
          return change.value;
        })
        : content}
    </pre>
  );
}

/**
 * Side-by-side text comparison of two versions.
 */
function CompareView({
  pageId,
  v1,
  v2,
  onClose,
}: {
  pageId: string;
  v1: PageVersionRef;
  v2: PageVersionRef;
  onClose: () => void;
}) {
  const { data: version1 } = useVersionDetail(pageId, v1);
  const { data: version2 } = useVersionDetail(pageId, v2);

  if (!version1 || !version2) {
    return (
      <div className="border-t border-border p-4">
        <div className="flex items-center justify-center gap-2 py-4 text-muted-foreground">
          <Loader2 size={14} className="animate-spin" />
          <span className="text-sm">Loading versions for comparison...</span>
        </div>
      </div>
    );
  }

  return (
    <div className="border-t border-border">
      <div className="flex items-center justify-between px-4 py-2">
        <h4 className="text-xs font-medium text-muted-foreground">
          Comparing v{v1.versionNumber} ({sourceLabel(v1.source)}) vs v{v2.versionNumber} ({sourceLabel(v2.source)})
        </h4>
        <button
          onClick={onClose}
          aria-label="Close comparison"
          className="rounded p-1 text-muted-foreground hover:bg-foreground/5"
        >
          <X size={12} />
        </button>
      </div>
      <DiffView
        original={version1.bodyText ?? ''}
        improved={version2.bodyText ?? ''}
      />
    </div>
  );
}
