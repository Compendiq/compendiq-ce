import { loadDrawioSource } from '../../shared/lib/drawio-source';
import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { UNSAFE_NavigationContext, useNavigate, useParams } from 'react-router-dom';
import { deferGuidePush, type GuideDecision } from '../../shared/hooks/use-guide-replay';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, m } from 'framer-motion';
import * as Y from 'yjs';
import { toBase64 } from 'lib0/buffer';
import { FileText, X, Save, ThumbsUp, ThumbsDown, AlertTriangle, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import {
  usePage,
  useUpdatePage,
  useUpdatePageLabels,
  parseCommittedLabels,
  usePageFilterOptions,
  usePinnedPages,
  usePinPage,
  useUnpinPage,
  useDeletePage,
  useUpdatePageIcon,
  useUploadPageIcon,
  describeAiPolicyRefusal,
  editBaseAfterSave,
  pageEditBaseState,
  PageSaveUnconfirmedError,
  UNCONFIRMED_EDIT_BASE,
  type AiPolicyRefusal,
  type PageEditBaseState,
  type SavedPage,
} from '../../shared/hooks/use-pages';

/**
 * #283 — the visible reason a label write was refused for article-AI-policy
 * reasons. Says what the server decided; never that a policy changed.
 */
function labelRefusalMessage(refusal: AiPolicyRefusal): string {
  switch (refusal.kind) {
    case 'label_conflict':
      return `The labels name more than one AI policy (${refusal.policies.map((p) => AI_POLICY_CHIP_LABEL[p]).join(' and ')}). Keep one reserved policy label, or change the policy explicitly in Details → AI policy. Your other tag edits are kept.`;
    case 'denied':
      return 'You are not authorized to change this article\u2019s AI policy through its labels. The reserved label was not applied; your other tag edits are kept.';
    case 'conflict':
      return 'The article\u2019s AI policy changed since this page was read. Refresh and review before applying reserved labels again; your tag edits are kept.';
    case 'enforcement_unavailable':
      return 'AI-policy labels cannot be applied until policy enforcement is activated on this deployment. Your other tag edits are kept.';
    case 'unavailable':
      return 'The article\u2019s AI policy could not be read, so the reserved label was not applied. Try again; your tag edits are kept.';
  }
}
import { PageTitleIcon } from '../../shared/components/page-icon/PageTitleIcon';
import { ArticleReadToolbar } from '../../shared/components/article/ArticleReadToolbar';
import { AiPolicyChip } from '../../shared/components/badges/AiPolicyChips';
import { downscaleImage, ImageDecodeError } from '../../shared/lib/downscale-image';
import {
  CollabCommitConflictSchema,
  CollabCommitResponseSchema,
  type CollabConfig,
  type SettablePageIcon,
} from '@compendiq/contracts';
import { useSubmitFeedback } from '../../shared/hooks/use-standalone';
import { useSettings } from '../../shared/hooks/use-settings';
import { useInlineCompletionAvailability } from '../../shared/hooks/use-inline-completion-availability';
import { useKeyboardShortcuts, type ShortcutDefinition } from '../../shared/hooks/use-keyboard-shortcuts';
import { useArticleViewStore } from '../../stores/article-view-store';
import { useAiDockStore } from '../../stores/ai-dock-store';
import { useAuthStore } from '../../stores/auth-store';
import { cn } from '../../shared/lib/cn';
import { inlineArticlePolicy, AI_POLICY_CHIP_LABEL } from '../../shared/lib/article-ai-policy';
import { FeatureErrorBoundary } from '../../shared/components/feedback/FeatureErrorBoundary';
import { Editor, EditorToolbar, EditorContextToolbars } from '../../shared/components/article/Editor';
import { clearDraft, pageDraftKey, readDraft } from '../../shared/lib/editor-drafts';
import type { Editor as EditorType } from '@tiptap/core';
import { drainPendingDrawioDiagrams } from '../../shared/components/article/drawio-save-drain';
import { ArticleViewer } from '../../shared/components/article/ArticleViewer';
import { ArticleConnections } from '../../shared/components/article/ArticleConnections';
import { DrawioEditor } from '../../shared/components/diagrams/DrawioEditor';
import { apiFetch, ApiError } from '../../shared/lib/api';
import { triggerDownload } from '../../shared/lib/export-helpers';
import { ArticleSummary } from '../../shared/components/article/ArticleSummary';
import { hasSubstantialLede } from '../../shared/lib/article-lede';
import type { TocHeading } from '../../shared/components/article/TableOfContents';
import { PageViewSkeleton } from '../../shared/components/feedback/Skeleton';
import { TagPopover } from '../../shared/components/TagPopover';
import { AutoGrowTextarea } from '../../shared/components/AutoGrowTextarea';
import { ConfirmDialog } from '../../shared/components/ConfirmDialog';
import { Button, IconButton } from '../../shared/components/Button';
import { confluenceDeleteConfirmCopy, trashConfirmCopy } from '../../shared/lib/trash-copy';
import { usePresence } from './use-presence';
import { PresenceAvatarStack } from './PresenceAvatarStack';
import { ConfluenceModifiedAlert } from './ConfluenceModifiedAlert';
import {
  useCollabProvider,
  type CollabReadOnlyReason,
  type CollabRejoinAttempt,
  type UseCollabProviderResult,
} from './use-collab-provider';
import { mergePresence } from './merge-presence';
import { caretColorForUserId } from '../../shared/lib/collab-colors';
import { ImageLightbox } from '../../shared/components/article/ImageLightbox';

/** Tag sets compare as sets: order and duplicates carry no meaning. */
function sameLabelSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((l) => b.includes(l));
}

function scrollArticleToTop() {
  const container = (
    document.querySelector('[data-testid="article-scroll"]')
    ?? document.querySelector('[data-scroll-container]')
  ) as HTMLElement | null;
  if (!container) return;
  container.scrollTop = 0;
  container.scrollTo?.({ top: 0, left: 0, behavior: 'auto' });
  requestAnimationFrame(() => {
    container.scrollTop = 0;
    container.scrollTo?.({ top: 0, left: 0, behavior: 'auto' });
    // Double-rAF ensures we run after AnimatePresence exit animation completes
    requestAnimationFrame(() => {
      container.scrollTop = 0;
    });
  });
}

type GuardableNavigator = {
  push: (...args: unknown[]) => void;
  replace: (...args: unknown[]) => void;
  go: (delta: number) => void;
};

function stateHistoryIndex(value: unknown): number | null {
  if (!value || typeof value !== 'object' || !('idx' in value)) return null;
  return typeof value.idx === 'number' ? value.idx : null;
}

function historyIndex(): number | null {
  return stateHistoryIndex(window.history.state);
}

/**
 * The one sentence the editor slot shows until the collaborative document
 * first syncs (#1895). A refusal wins over a read-only reason, which wins over
 * a transient reconnect. No draft exists yet, so nothing mentions one.
 */
function collabPreSyncMessage(
  collab: Pick<UseCollabProviderResult, 'error' | 'readOnlyReason' | 'reconnecting' | 'canRetry'>,
): string {
  switch (collab.error) {
    case 'unauthorized':
      return 'Your session expired. Sign in again to keep editing together.';
    case 'forbidden':
      return 'You cannot join this collaborative session.';
    case 'not_found':
      return 'This page is no longer available for collaborative editing.';
    case 'rate_limited':
      return collab.canRetry
        ? 'Too many connection attempts. You can retry now.'
        : 'Too many connection attempts. Retry becomes available after a minute.';
    case 'flag_off':
      return 'Collaborative editing has been turned off. Close the editor and open it again to edit this page.';
    case 'join_interrupted':
      return 'The collaborative session closed before it finished loading.';
    case null:
      break;
  }
  switch (collab.readOnlyReason) {
    case 'frozen':
      return 'This page is frozen, so it cannot be edited.';
    case 'lifecycle_changed':
      return 'This page changed while the editor was opening. Close the editor and open it again to edit the current version.';
    case 'document_changed':
      return 'This page was replaced while the editor was opening. Close the editor and open it again to edit the current version.';
    case 'permission_loss':
      return 'You can view this page but cannot edit it.';
    case 'not_found':
      return 'This page is no longer available for collaborative editing.';
    case 'unauthorized':
      return 'Your session expired. Sign in again to keep editing together.';
    // The join was gated before any document arrived (#2035): no draft to mention.
    case 'commit_unknown':
      return 'A collaborative save of this page did not finish, and its result is unknown. Editing is paused until that save is resolved.';
    // Set only after the first sync, where the banner owns the copy (#1927).
    case 'flag_off':
    case 'rate_limited':
    case 'readonly':
    case null:
      break;
  }
  return collab.reconnecting
    ? 'Could not connect to the collaborative session. Retrying…'
    : 'Connecting to the collaborative session…';
}

/**
 * Body of the read-only draft banner (#1927). After the first sync a 4403 names
 * its reason, and an unknown collaborative save names itself (#2035); every
 * other cause, and any reason not listed, keeps the original sentence (fail
 * closed).
 */
function readOnlyDraftMessage(reason: CollabReadOnlyReason | null): string {
  switch (reason) {
    case 'flag_off':
      return 'Collaborative editing was turned off. Your open draft remains below and is not reapplied automatically.';
    case 'rate_limited':
      return 'Too many connection attempts from your account. Your open draft remains below and is not reapplied automatically.';
    case 'readonly':
      return 'The server stopped accepting changes from this tab. Your open draft remains below and is not reapplied automatically.';
    case 'commit_unknown':
      return 'A collaborative save of this page did not finish, and its result is unknown. Editing is paused until that save is resolved. Your open draft remains below and is not reapplied automatically.';
    default:
      return 'The page or your access changed. Your open draft remains below and is not reapplied automatically.';
  }
}

/**
 * Status line of the Rejoin offered after a post-sync `rate_limited` (#2036,
 * A4). It claims only what the client knows: the server is never said to hold
 * the draft until the attempt proved it.
 */
function rejoinStatusMessage(attempt: CollabRejoinAttempt, available: boolean): string {
  if (attempt === 'attempting') {
    return 'Rejoining. Editing resumes once the server is confirmed to hold your draft.';
  }
  if (attempt === 'unconfirmed') {
    return 'We could not confirm that the server has your draft, so editing stays paused. You can press Rejoin again.';
  }
  return available ? 'You can rejoin now.' : 'Rejoin becomes available after a minute.';
}

// Read once per opening, not from a live query: changing an active iframe's
// src would discard the user's edits. A later opening gets the latest setting.
async function loadDrawioUrl(signal: AbortSignal) {
  const settings = await apiFetch<{ drawioEmbedUrl: string }>('/settings/drawio-url', {
    signal, cache: 'no-store',
  });
  return settings.drawioEmbedUrl;
}

export function PageViewPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const navigationContext = useContext(UNSAFE_NavigationContext);
  const queryClient = useQueryClient();

  const { data: page, isLoading, isError, error: pageError, refetch: refetchPage, isFetching: isRefetchingPage } = usePage(id);
  const { data: settings } = useSettings();
  const { data: inlineCompletionAvailable = false } = useInlineCompletionAvailability();
  const updateMutation = useUpdatePage();
  const labelsMutation = useUpdatePageLabels();
  const iconMutation = useUpdatePageIcon();
  const uploadIconMutation = useUploadPageIcon();
  const [iconUploadError, setIconUploadError] = useState<string | null>(null);
  const { data: filterOptions } = usePageFilterOptions();
  const { data: pinnedData } = usePinnedPages();
  const pinMutation = usePinPage();
  const unpinMutation = useUnpinPage();
  const deleteMutation_page = useDeletePage();

  const isPinned = pinnedData?.items.some((item) => item.id === id) ?? false;

  // Hide the helpfulness widget on standalone pages the current user authored
  // — rating your own page is noise. Confluence-synced pages (createdByUserId
  // is null) and other users' pages keep the widget.
  const currentUserId = useAuthStore((s) => s.user?.id);
  const isOwnStandalonePage =
    page?.source === 'standalone' &&
    page.createdByUserId != null &&
    currentUserId != null &&
    String(page.createdByUserId) === String(currentUserId);

  const contentRef = useRef<HTMLDivElement>(null);
  const draftKey = id ? pageDraftKey(id) : undefined;

  const setStoreHeadings = useArticleViewStore((s) => s.setHeadings);
  const setStoreEditing = useArticleViewStore((s) => s.setEditing);
  const openDock = useAiDockStore((s) => s.openDock);

  const [editing, setEditing] = useState(false);
  const [editorInstance, setEditorInstance] = useState<EditorType | null>(null);

  // `editHtml` seeds the editor's initial content when entering edit mode
  // (published body or a restored draft). It is NOT updated per keystroke —
  // the live HTML is read from `editorInstance.getHTML()` on save (#954).
  const [editHtml, setEditHtml] = useState('');
  const [editTitle, setEditTitle] = useState('');
  // The draft tags the editor shows and sends. Mirrored in a ref so Save and
  // the tag handlers read the latest set across awaits (#1931).
  const [draftLabels, setDraftLabels] = useState<string[]>([]);
  const draftLabelsRef = useRef<string[]>([]);
  // #1931: the tag set this editing session started from (or last rebased
  // onto). Save sends only the session's own delta against it; the dirty
  // checks compare against it, never the live cache, which a peer, admin
  // rename or sync can move mid-session. State for render-time dirty checks,
  // ref for the Save closure.
  const [labelBaseline, setLabelBaselineState] = useState<string[]>([]);
  const labelBaselineRef = useRef<string[]>([]);
  const seedLabelSession = useCallback((labels: readonly string[]) => {
    const baseline = [...labels];
    labelBaselineRef.current = baseline;
    setLabelBaselineState(baseline);
    draftLabelsRef.current = [...labels];
    setDraftLabels([...labels]);
  }, []);
  const updateDraftLabels = useCallback((next: string[]) => {
    draftLabelsRef.current = next;
    setDraftLabels(next);
  }, []);
  // #283: the server's reserved-label verdict on the last refused label
  // write, shown inside the tag control; null once a write commits.
  const [labelPolicyNotice, setLabelPolicyNotice] = useState<string | null>(null);
  const metadataRevisionRef = useRef(0);
  const editSessionRef = useRef(0);
  // #1746: the page version this editing session's content is based on, sent
  // as the ordinary PUT's `version`. Set where a session seeds the editor
  // (Edit, Restore draft, Edit published version) and replaced only by this
  // session's own successful PUT. Never send the live `page.version`: focus,
  // remount and invalidation refetches move it mid-edit and would rebase a
  // stale draft onto someone else's version. 0 = no session; no page has
  // version 0 and UpdatePageSchema refuses it, so an unset base fails closed.
  const editBaseVersionRef = useRef(0);
  // #2175: the content base of the same session, sent beside the version so
  // an inbound write that kept `version` is refused too. Seeded at the same
  // three sites from the detail that seeds the editor, and replaced only by
  // this session's own successful PUT, whose reply names the successor. An
  // `unconfirmed` base sends no content PUT at all: the base before the
  // session's own write must never be reused, and a missing successor is not
  // an old server. Only a new session (Reload, then one of the seed sites)
  // ends it. No session = unconfirmed, so an unset base fails closed.
  const editBaseRef = useRef<PageEditBaseState>(UNCONFIRMED_EDIT_BASE);
  // State-backed pending flags update on the next render, which leaves a
  // same-tick Ctrl/Cmd+S window. Claim the ref synchronously so every entry
  // path shares one flight, including draw.io draining and collab commit; keep
  // state alongside it so session transitions remain visibly unavailable.
  const saveInFlightRef = useRef(false);
  const [saveInFlight, setSaveInFlight] = useState(false);
  // Dirty flag flipped by the editor's onChange (#954). A cheap boolean avoids
  // storing/serializing the whole document on every keystroke: after the first
  // change setIsDirty(true) is a no-op re-render, so typing no longer re-renders
  // this page.
  const [isDirty, setIsDirty] = useState(false);
  const [editingBlocked, setEditingBlocked] = useState(false);
  const [sessionLifecycleRevision, setSessionLifecycleRevision] = useState<string>();
  const [confirmReloadOpen, setConfirmReloadOpen] = useState(false);
  const recoveryFocusIntentRef = useRef<{ source: Element | null; shouldFocus: boolean } | null>(null);
  const [openingCurrent, setOpeningCurrent] = useState(false);
  const openingCurrentRequestRef = useRef(0);
  const [headings, setHeadings] = useState<TocHeading[]>([]);
  const currentArticleHeadingRef = useRef<HTMLHeadingElement>(null);
  const recoveryNavigationGuardRef = useRef(false);
  const pendingNavigationRef = useRef<(() => void) | null>(null);
  const pendingGuideRef = useRef<GuideDecision | undefined>(undefined);
  const guideAccepted = useRef(false);
  const [confirmNavigationOpen, setConfirmNavigationOpen] = useState(false);
  const previousPageIdRef = useRef(id);
  const [lightboxSrc, setLightboxSrc] = useState<{ alt: string; src: string } | null>(null);
  const diagramRequestRef = useRef(0);
  const [drawioEditingDiagram, setDrawioEditingDiagram] = useState<string | null>(null);
  const [drawioXml, setDrawioXml] = useState<string>('');
  const [confirmTrashOpen, setConfirmTrashOpen] = useState(false);
  // Discard-changes guard (#944): while true, the Cancel flow shows a
  // confirmation instead of dropping the in-progress edit.
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  // Draft awaiting a restore decision (ConfirmDialog replaces native confirm()).
  // While non-null, edit mode is deferred until the user picks a side.
  const [pendingDraft, setPendingDraft] = useState<string | null>(null);

  const [headerNumbering, setHeaderNumbering] = useState(() =>
    localStorage.getItem('editor-header-numbering') === 'true',
  );

  const toggleHeaderNumbering = useCallback(() => {
    setHeaderNumbering((prev) => {
      localStorage.setItem('editor-header-numbering', String(!prev));
      return !prev;
    });
  }, []);

  // Sync editing state to the shared store (consumed by ArticleRightPane)
  useEffect(() => {
    setStoreEditing(editing);
  }, [editing, setStoreEditing]);

  // Real-time co-presence (#301). Propagates our editing flag to other viewers
  // via a 10s heartbeat so the pencil badge toggles for them within one tick.
  // When collab is live, awareness owns the pencil — stop sending SSE isEditing.
  const { viewers: presenceViewers, setEditing: setPresenceEditing, lifecycle } = usePresence(id);
  const { data: collabConfig } = useQuery<CollabConfig>({
    queryKey: ['collab-config'],
    queryFn: async () => {
      const raw = await apiFetch<Partial<CollabConfig>>('/collab/config');
      return { enabled: raw?.enabled === true };
    },
    staleTime: 30_000,
  });
  const [collabSession, setCollabSession] = useState(false);
  const [collabHasSynced, setCollabHasSynced] = useState(false);
  // The join Retry stays mounted as "Retrying…" until its attempt settles.
  const [joinRetryInFlight, setJoinRetryInFlight] = useState(false);
  const joinRetryButtonRef = useRef<HTMLButtonElement>(null);
  const joinRetryHadFocusRef = useRef(false);
  const editorColumnRef = useRef<HTMLDivElement>(null);
  const collab = useCollabProvider({
    pageId: id,
    enabled: collabSession,
    expectedLifecycleRevision: page?.lifecycleRevision,
  });
  const collabLive = collabSession;
  useLayoutEffect(() => {
    const doc = collab.ydoc;
    if (!collabLive || !collabHasSynced || !doc) return;
    const fragment = doc.getXmlFragment('default');
    const markLocalChange = (_events: unknown[], transaction: Y.Transaction) => {
      if (transaction.local) setIsDirty(true);
    };
    fragment.observeDeep(markLocalChange);
    return () => fragment.unobserveDeep(markLocalChange);
  }, [collab.ydoc, collabHasSynced, collabLive]);
  useEffect(() => {
    if (!collabSession) {
      setCollabHasSynced(false);
      return;
    }
    if (collab.synced) setCollabHasSynced(true);
  }, [collabSession, collab.synced]);
  useEffect(() => {
    if (!editing) return;
    const observed = lifecycle && (page?.lifecycleRevision === undefined ||
      BigInt(lifecycle.lifecycleRevision) > BigInt(page.lifecycleRevision)) ? lifecycle : page;
    const observedRevision = observed?.lifecycleRevision;
    if (observed?.isFrozen === true || page?.canMutateContent === false ||
        (sessionLifecycleRevision !== undefined && observedRevision !== undefined &&
          observedRevision !== sessionLifecycleRevision)) {
      setEditingBlocked(true);
    }
  }, [editing, lifecycle, page, sessionLifecycleRevision]);
  const writeLocked = page?.isFrozen === true ||
    (editing && (editingBlocked || collab.readOnlyReason != null));
  // Until the first sync there is no collaborative draft: the editor slot owns
  // the screen, nothing is editable and Save stays blocked (#1895).
  const collabPreSync = collabLive && !collabHasSynced;
  const editorWritable = !writeLocked && (!collabLive ||
    (collabHasSynced && (collab.writable || !collab.connected)));
  const saveBlocked = writeLocked ||
    (collabLive && (!collabHasSynced || !collab.writable || !collab.connected));
  // The refusal copy says to close and reopen the editor; make that reopen use
  // the current config and page instead of the cached ones.
  useEffect(() => {
    // Post-sync `flag_off` (#1927): the server just said the feature is off, so
    // record that at once; a pending or failed refresh must not leave the refused
    // `enabled: true` able to start a new join. The refetch re-enables on fresh evidence.
    if (collab.readOnlyReason === 'flag_off') {
      queryClient.setQueryData<CollabConfig>(['collab-config'], { enabled: false });
      void queryClient.invalidateQueries({ queryKey: ['collab-config'] });
    }
    if (!collabPreSync) return;
    if (collab.error === 'flag_off') void queryClient.invalidateQueries({ queryKey: ['collab-config'] });
    if (collab.readOnlyReason === 'lifecycle_changed' || collab.readOnlyReason === 'document_changed' ||
        collab.readOnlyReason === 'frozen') {
      void queryClient.invalidateQueries({ queryKey: ['pages', id] });
    }
  }, [collabPreSync, collab.error, collab.readOnlyReason, id, queryClient]);
  const { canRetry: collabCanRetry, retry: retryCollabJoin } = collab;
  const handleJoinRetry = useCallback(() => {
    // `aria-disabled`, never `disabled`: the control keeps focus, so refuse here.
    if (joinRetryInFlight || !collabCanRetry) return;
    joinRetryHadFocusRef.current = document.activeElement === joinRetryButtonRef.current;
    setJoinRetryInFlight(true);
    retryCollabJoin();
  }, [collabCanRetry, joinRetryInFlight, retryCollabJoin]);
  // The attempt settles on the first sync, any new refusal (a close reason in
  // `error` or a lifecycle/permission/reset refusal in `readOnlyReason`) or the
  // end of the session. A Retry that vanished with focus on it hands focus to
  // the named editor column instead of dropping it to <body>.
  useEffect(() => {
    if (!joinRetryInFlight ||
        (collabPreSync && collab.error === null && collab.readOnlyReason === null)) return;
    setJoinRetryInFlight(false);
    if (!joinRetryHadFocusRef.current) return;
    joinRetryHadFocusRef.current = false;
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) editorColumnRef.current?.focus();
    });
  }, [joinRetryInFlight, collabPreSync, collab.error, collab.readOnlyReason]);
  // Rejoin of the read-only draft (#2036) follows the join Retry pattern: the
  // control stays mounted and focusable as `aria-disabled` while the attempt
  // runs. Download draft exports what the editor shows, in every state.
  const { rejoinOffered, rejoinAttempt } = collab;
  const rejoinInFlight = rejoinAttempt === 'attempting';
  const rejoinButtonRef = useRef<HTMLButtonElement | null>(null);
  const rejoinHadFocusRef = useRef(false);
  // Focus is read when the control leaves the document (React detaches the ref
  // before removing the node), not when it was pressed: the user may only reach
  // it by keyboard after the attempt started.
  const setRejoinButton = useCallback((node: HTMLButtonElement | null) => {
    if (node === null) {
      rejoinHadFocusRef.current = rejoinButtonRef.current !== null &&
        document.activeElement === rejoinButtonRef.current;
    }
    rejoinButtonRef.current = node;
  }, []);
  const handleRejoin = useCallback(() => {
    if (rejoinInFlight || !collabCanRetry) return;
    retryCollabJoin();
  }, [collabCanRetry, rejoinInFlight, retryCollabJoin]);
  // A Rejoin that vanished with focus on it hands focus to the named editor
  // column, unless something else took it (a surviving control keeps it) or the
  // page changed first.
  useEffect(() => {
    if (rejoinOffered || !rejoinHadFocusRef.current) return;
    rejoinHadFocusRef.current = false;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) editorColumnRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [id, rejoinOffered]);
  const mergedViewers = useMemo(
    () => (collabLive
      ? mergePresence(presenceViewers, collab.awarenessUsers)
      : presenceViewers),
    [presenceViewers, collabLive, collab.awarenessUsers],
  );
  const caretUser = useMemo(() => {
    if (!currentUserId) return undefined;
    const user = useAuthStore.getState().user;
    if (!user) return undefined;
    return { name: user.username, color: caretColorForUserId(user.id) };
  }, [currentUserId]);
  const [confluenceModified, setConfluenceModified] = useState<{
    remoteVersion?: number;
    localVersion?: number;
  } | null>(null);
  // The Confluence-modified notice says the session is still open. Once the
  // save's result is unknown that is no longer true, whichever of the HTTP
  // error and the `commit_unknown` control arrived first (#2035).
  const commitUnknown = collab.readOnlyReason === 'commit_unknown';
  const declareCommitUnknown = collab.declareCommitUnknown;
  const readOnlyReasonOf = collab.readOnlyReasonOf;
  useEffect(() => {
    if (commitUnknown && confluenceModified) setConfluenceModified(null);
  }, [commitUnknown, confluenceModified]);
  useEffect(() => {
    setPresenceEditing(collabLive ? false : editing);
  }, [editing, collabLive, setPresenceEditing]);

  // Sync headings to the shared store (consumed by ArticleRightPane)
  useEffect(() => {
    setStoreHeadings(headings);
  }, [headings, setStoreHeadings]);

  // Clean up store when unmounting
  useEffect(() => {
    return () => {
      useArticleViewStore.getState().setHeadings([]);
      useArticleViewStore.getState().setEditing(false);
    };
  }, []);

  // Reset page-local state whenever the :id route param changes (#872). The
  // /pages/:id route is not keyed, so React Router keeps this single
  // PageViewPage instance mounted across id changes — only useParams().id
  // and the react-query page object update. Without this reset, navigating
  // to page B mid-edit leaves page A's editing/editTitle/editHtml loaded,
  // so a subsequent Save (or Ctrl+S) would overwrite page B with page A's
  // title + body. Any open confirmation dialog is dismissed too: the
  // Discard/Trash dialogs live outside the `editing` branch, and a dialog
  // left open across navigation (e.g. Cancel then browser-Back) would run
  // its confirm action against page B's draftKey/id — clearing page B's
  // draft or trashing page B. Draft state is intentionally NOT cleared
  // here: the per-page localStorage draft is keyed by account and id and its
  // restore-on-edit feature must survive navigation.
  useEffect(() => {
    if (previousPageIdRef.current !== id) {
      previousPageIdRef.current = id;
      editSessionRef.current += 1;
      diagramRequestRef.current += 1;
      setDrawioEditingDiagram(null);
      // ArticleViewer publishes the destination headings asynchronously.
      // Clear page A's structure immediately so the app-level inspector cannot
      // expose a stale Outline while page B is loading or has no headings.
      setHeadings([]);
      setStoreHeadings([]);
      setEditing(false);
      setEditingBlocked(false);
      setSessionLifecycleRevision(undefined);
      setConfirmReloadOpen(false);
      openingCurrentRequestRef.current += 1;
      recoveryFocusIntentRef.current = null;
      setOpeningCurrent(false);
      setEditHtml('');
      setEditTitle('');
      seedLabelSession([]);
      setIsDirty(false);
      setPendingDraft(null);
      setEditorInstance(null);
      setConfirmDiscardOpen(false);
      setConfirmNavigationOpen(false);
      pendingNavigationRef.current = null;
      pendingGuideRef.current?.keep();
      pendingGuideRef.current = undefined;
      setConfirmTrashOpen(false);
      setConfluenceModified(null);
      setCollabSession(false);
      setCollabHasSynced(false);
    }
  }, [id, seedLabelSession, setStoreHeadings]);
  const editingScrollOffsetRef = useRef<number>(0);

  const captureScrollOffset = useCallback(() => {
    const container = (
      document.querySelector('[data-testid="article-scroll"]')
      ?? document.querySelector('[data-scroll-container]')
    ) as HTMLElement | null;
    if (container) {
      editingScrollOffsetRef.current = container.scrollTop;
    }
  }, []);

  useLayoutEffect(() => {
    const offset = editingScrollOffsetRef.current;
    if (offset > 0) {
      const container = (
        document.querySelector('[data-testid="article-scroll"]')
        ?? document.querySelector('[data-scroll-container]')
      ) as HTMLElement | null;
      if (container) {
        container.scrollTop = offset;
        requestAnimationFrame(() => {
          if (container) container.scrollTop = offset;
        });
      }
    }
  }, [editing]);

  useLayoutEffect(() => {
    scrollArticleToTop();
  }, [id]);

  // Reset scroll to the top only on navigation-like transitions: a new page
  // id, or a genuine new revision (version bump). Keying off `page` object
  // identity — as this once did — reran on every in-place refetch (label
  // add/remove, resync, requality, drawio save all invalidate ['pages', id]
  // and hand React a fresh object with the same version), yanking the reader
  // back to the top mid-article (#943). The `if (!page) return` guard covers
  // the initial loading render.
  useEffect(() => {
    if (!page) return;
    scrollArticleToTop();
    // `page` is referenced only by the null guard; depending on its object
    // identity is exactly the bug (#943). Navigation is captured by id +
    // page?.version, so those are the only deps we want.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, page?.version]);

  const handleImageClick = useCallback((src: string, alt: string) => {
    setLightboxSrc({ alt, src });
  }, []);

  const handleCloseLightbox = useCallback(() => {
    setLightboxSrc(null);
  }, []);

  const handleSelectIcon = useCallback(
    (icon: SettablePageIcon) => {
      if (!id) return;
      setIconUploadError(null);
      iconMutation.mutate({ id, icon });
    },
    [id, iconMutation],
  );

  const handleRemoveIcon = useCallback(() => {
    if (!id) return;
    setIconUploadError(null);
    iconMutation.mutate({ id, icon: null });
  }, [id, iconMutation]);

  const handleUploadIcon = useCallback(
    async (file: File) => {
      if (!id) return;
      setIconUploadError(null);
      try {
        const { blob } = await downscaleImage(file);
        const dataUri = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error("Couldn't read that image."));
          reader.readAsDataURL(blob);
        });
        await uploadIconMutation.mutateAsync({ id, dataUri });
      } catch (err) {
        setIconUploadError(
          err instanceof ImageDecodeError || err instanceof Error
            ? err.message
            : "Couldn't upload that image.",
        );
      }
    },
    [id, uploadIconMutation],
  );

  /**
   * One sentence for every protected-write entry point on this route (#277).
   *
   * Frozen and merely-unwritable are different facts and the person in front
   * of the article has a different next step for each: a frozen article has a
   * baseline in Details and a thaw is how editing resumes, while a page the
   * caller may not change is a permission. Returning `null` means the write
   * may proceed; a string is the refusal, and it is spoken (a toast) rather
   * than hidden in the `title` of a control the user cannot focus.
   */
  const contentWriteRefusal = useCallback((): string | null => {
    if (page?.isFrozen === true) {
      return 'This article is frozen. Its content cannot change until it is thawed — open Details for the baseline.';
    }
    if (page?.canMutateContent === false) {
      return 'This page is read-only. Its content cannot be changed with your current access.';
    }
    return null;
  }, [page?.isFrozen, page?.canMutateContent]);

  const rejectStartEditingDuringSave = useCallback(() => {
    if (!saveInFlightRef.current) return false;
    toast.info('A save is still in progress. Wait for it to finish before starting another editing session.');
    return true;
  }, []);

  const handleStartEditing = useCallback(() => {
    if (!page || !id || rejectStartEditingDuringSave()) return;
    const refusal = contentWriteRefusal();
    if (refusal) {
      toast.info(refusal);
      return;
    }
    editSessionRef.current += 1;
    editBaseVersionRef.current = page.version;
    editBaseRef.current = pageEditBaseState(page);
    setEditingBlocked(false);
    setSessionLifecycleRevision(page.lifecycleRevision);
    captureScrollOffset();
    setEditTitle(page.title);
    seedLabelSession(page.labels ?? []);
    const startCollab = collabConfig?.enabled === true;
    setCollabSession(startCollab);
    if (startCollab) {
      // Collab has no private localStorage draft to restore.
      setEditHtml(page.bodyHtml);
      setIsDirty(false);
      setEditing(true);
      return;
    }
    const draft = draftKey ? readDraft(draftKey) : null;
    if (draft && draft !== page.bodyHtml) {
      // Defer edit mode until the user decides in the ConfirmDialog below:
      // confirm restores the draft, the labeled cancel action edits the
      // published copy, and Escape/overlay dismissal stays in view mode.
      setPendingDraft(draft);
      return;
    }
    setEditHtml(page.bodyHtml);
    setIsDirty(false);
    setEditing(true);
  }, [id, page, collabConfig?.enabled, draftKey, captureScrollOffset, contentWriteRefusal, rejectStartEditingDuringSave, seedLabelSession]);

  const handleRestoreDraft = useCallback(() => {
    if (pendingDraft === null) return;
    captureScrollOffset();
    // A localStorage draft records no base version and no title: the page on
    // screen when the user chooses to restore it is the best available base,
    // and the title must describe that same version (#1746).
    if (page) {
      editBaseVersionRef.current = page.version;
      editBaseRef.current = pageEditBaseState(page);
      setEditTitle(page.title);
    }
    setEditHtml(pendingDraft);
    if (page) seedLabelSession(page.labels ?? []);
    // A restored draft diverges from the published page, so the editor is
    // dirty from the outset — Cancel must guard it and Save must persist it.
    setIsDirty(true);
    setPendingDraft(null);
    setEditing(true);
  }, [pendingDraft, page, captureScrollOffset, seedLabelSession]);

  const handleDeclineDraft = useCallback(() => {
    setPendingDraft(null);
    captureScrollOffset();
    if (!page) return;
    editBaseVersionRef.current = page.version;
    editBaseRef.current = pageEditBaseState(page);
    setEditTitle(page.title);
    setEditHtml(page.bodyHtml);
    seedLabelSession(page.labels ?? []);
    setIsDirty(false);
    setEditing(true);
  }, [page, captureScrollOffset, seedLabelSession]);

  // The editor is dirty when the title diverges from the persisted page, the
  // body was touched, or draft tag changes exist.
  const isEditorDirty = useCallback(() => {
    if (!page) return false;
    return editTitle !== page.title || isDirty || !sameLabelSet(draftLabels, labelBaseline);
  }, [page, editTitle, isDirty, draftLabels, labelBaseline]);

  const discardAndExit = useCallback(() => {
    editSessionRef.current += 1;
    if (draftKey) clearDraft(draftKey);
    captureScrollOffset();
    setCollabSession(false);
    setCollabHasSynced(false);
    setIsDirty(false);
    seedLabelSession([]);
    setEditing(false);
  }, [captureScrollOffset, draftKey, seedLabelSession]);

  const titleOrLabelsDiverged = useCallback(() => {
    if (!page) return false;
    return editTitle !== page.title || !sameLabelSet(draftLabels, labelBaseline);
  }, [page, editTitle, draftLabels, labelBaseline]);

  // Cancel guards against silently throwing away unsaved work: when dirty it
  // opens the discard confirmation, otherwise it exits immediately. Backs the
  // Cancel button plus the Ctrl+E / Escape shortcuts (#944).
  const handleCancelEditing = useCallback(() => {
    // Connection and room admission do not acknowledge each local update.
    const dirty = collabSession ? titleOrLabelsDiverged() || isDirty : isEditorDirty();
    if (dirty) {
      setConfirmDiscardOpen(true);
      return;
    }
    const source = document.activeElement;
    discardAndExit();
    requestAnimationFrame(() => {
      // Hand off only the focus lost with this editor, never a surviving
      // control or a different article reached before the next paint.
      if (previousPageIdRef.current === id && source && !source.isConnected &&
          document.activeElement === document.body) {
        currentArticleHeadingRef.current?.focus();
      }
    });
  }, [collabSession, titleOrLabelsDiverged, isDirty, isEditorDirty, discardAndExit, id]);

  const handleConfirmDiscard = useCallback(() => {
    setConfirmDiscardOpen(false);
    discardAndExit();
  }, [discardAndExit]);

  const downloadOpenDraft = useCallback(() => {
    const bodyHtml = editorInstance && !editorInstance.isDestroyed ? editorInstance.getHTML() : editHtml;
    triggerDownload(new Blob([JSON.stringify({
      pageId: id,
      title: editTitle,
      bodyHtml,
      labels: draftLabels,
      lifecycleRevision: sessionLifecycleRevision ?? null,
    }, null, 2)], { type: 'application/json' }), `page-${id}-draft.json`);
  }, [draftLabels, editHtml, editTitle, editorInstance, id, sessionLifecycleRevision]);

  const openCurrentVersion = useCallback(async () => {
    if (openingCurrent) return;
    const requestId = openingCurrentRequestRef.current + 1;
    openingCurrentRequestRef.current = requestId;
    const source = document.activeElement;
    setOpeningCurrent(true);
    try {
      const current = await refetchPage();
      if (openingCurrentRequestRef.current !== requestId) return;
      if (!current.isSuccess || !current.data) {
        toast.error('The current page could not be opened. Your draft is still here.');
        return;
      }
      recoveryFocusIntentRef.current = {
        source,
        shouldFocus: document.activeElement === source,
      };
      setConfirmReloadOpen(false);
      discardAndExit();
    } catch {
      if (openingCurrentRequestRef.current === requestId) {
        toast.error('The current page could not be opened. Your draft is still here.');
      }
    } finally {
      if (openingCurrentRequestRef.current === requestId) setOpeningCurrent(false);
    }
  }, [discardAndExit, openingCurrent, refetchPage]);

  // A connected socket is not durable acknowledgment. Preserve every changed
  // local draft until a successful commit covers its captured Yjs state.
  const recoveryDraftNeedsGuard = editing && collabLive && (titleOrLabelsDiverged() || isDirty);
  recoveryNavigationGuardRef.current = recoveryDraftNeedsGuard;

  useEffect(() => {
    if (!recoveryDraftNeedsGuard) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [recoveryDraftNeedsGuard]);

  const requestGuardedNavigation = useCallback((proceed: () => void) => {
    if (!recoveryNavigationGuardRef.current) {
      proceed();
      return;
    }
    // Keep the first destination. A second click while the confirmation owns
    // focus must not silently replace the action the user is deciding about.
    if (pendingNavigationRef.current) return;
    pendingNavigationRef.current = proceed;
    setConfirmNavigationOpen(true);
  }, []);

  const cancelGuardedNavigation = useCallback(() => {
    pendingNavigationRef.current = null;
    pendingGuideRef.current?.keep();
    pendingGuideRef.current = undefined;
    setConfirmNavigationOpen(false);
  }, []);

  const confirmGuardedNavigation = useCallback(() => {
    const proceed = pendingNavigationRef.current;
    pendingNavigationRef.current = null;
    setConfirmNavigationOpen(false);
    discardAndExit();
    guideAccepted.current = !!pendingGuideRef.current;
    pendingGuideRef.current?.discard();
    pendingGuideRef.current = undefined;
    proceed?.();
  }, [discardAndExit]);

  // BrowserRouter is the app's incumbent router and does not support
  // react-router's data-router-only useBlocker. Guard its navigator methods,
  // plus native Back/Forward POPs, so links, imperative navigation and browser
  // history all share the same explicit discard decision.
  useEffect(() => {
    const navigator = navigationContext.navigator as unknown as GuardableNavigator;
    const originalPush = navigator.push;
    const originalReplace = navigator.replace;
    const originalGo = navigator.go;
    let currentIndex = historyIndex();
    let restoringBlockedPop = false;
    let allowNextPop = false;

    const guardedPush: GuardableNavigator['push'] = (...args) => {
      if (recoveryNavigationGuardRef.current) {
        const guide = deferGuidePush(args[1]);
        if (pendingNavigationRef.current) guide?.keep();
        else pendingGuideRef.current = guide;
      }
      requestGuardedNavigation(() => {
        Reflect.apply(originalPush, navigator, args);
        currentIndex = historyIndex();
      });
    };
    const guardedReplace: GuardableNavigator['replace'] = (...args) => {
      requestGuardedNavigation(() => {
        Reflect.apply(originalReplace, navigator, args);
        currentIndex = historyIndex();
      });
    };
    const guardedGo: GuardableNavigator['go'] = (delta) => {
      if (!recoveryNavigationGuardRef.current) {
        Reflect.apply(originalGo, navigator, [delta]);
        return;
      }
      requestGuardedNavigation(() => {
        allowNextPop = true;
        Reflect.apply(originalGo, navigator, [delta]);
      });
    };

    navigator.push = guardedPush;
    navigator.replace = guardedReplace;
    navigator.go = guardedGo;

    const handlePopState = (event: PopStateEvent) => {
      const nextIndex = stateHistoryIndex(event.state);
      if (allowNextPop) {
        allowNextPop = false;
        currentIndex = nextIndex;
        return;
      }
      if (restoringBlockedPop) {
        restoringBlockedPop = false;
        currentIndex = nextIndex;
        event.stopImmediatePropagation();
        return;
      }
      if (!recoveryNavigationGuardRef.current) {
        currentIndex = nextIndex;
        return;
      }
      if (currentIndex === null || nextIndex === null || nextIndex === currentIndex) return;

      const delta = nextIndex - currentIndex;
      event.stopImmediatePropagation();
      restoringBlockedPop = true;
      window.history.go(-delta);
      requestGuardedNavigation(() => {
        allowNextPop = true;
        window.history.go(delta);
      });
    };

    window.addEventListener('popstate', handlePopState, true);
    return () => {
      window.removeEventListener('popstate', handlePopState, true);
      if (navigator.push === guardedPush) navigator.push = originalPush;
      if (navigator.replace === guardedReplace) navigator.replace = originalReplace;
      if (navigator.go === guardedGo) navigator.go = originalGo;
    };
  }, [navigationContext.navigator, requestGuardedNavigation]);

  const handleRecoveryCloseAutoFocus = useCallback((event: Event) => {
    const intent = recoveryFocusIntentRef.current;
    recoveryFocusIntentRef.current = null;
    if (!intent?.shouldFocus) return;
    const active = document.activeElement;
    if (active !== document.body && active !== intent.source) return;
    const heading = currentArticleHeadingRef.current;
    if (!heading) return;
    event.preventDefault();
    heading.focus();
  }, []);

  // The one notice for a save whose base is stale or cannot be confirmed:
  // Reload leaves edit mode with the local draft kept, and the next session
  // (Restore draft or Edit published version) starts from a fresh detail.
  const showVersionConflictNotice = useCallback(() => {
    toast.error('Version conflict detected.', {
      action: {
        label: 'Reload',
        onClick: () => {
          queryClient.invalidateQueries({ queryKey: ['pages', id] });
          setEditing(false);
        },
      },
      duration: 10_000,
    });
  }, [id, queryClient]);

  const handleSave = useCallback(async () => {
    if (!id || !page || saveInFlightRef.current) return;
    if (saveBlocked) {
      toast.info('This draft cannot be saved into the current session. Download it before opening the current version.');
      return;
    }
    saveInFlightRef.current = true;
    setSaveInFlight(true);
    const session = editSessionRef.current;
    const metadataRevision = metadataRevisionRef.current;
    // #1931: the draft tags at submit and the baseline they are measured
    // against. Edits typed while the Save is in flight are not part of it.
    const submittedLabels = [...draftLabelsRef.current];
    const baselineLabels = labelBaselineRef.current;
    const document = collab.ydoc;
    let submittedState: Y.Snapshot | undefined;
    let pushedToConfluence = false;
    try {
      if (collabLive) {
        if (!document) throw new Error('The collaborative document is not ready. Keep this draft open.');
        const drain = await drainPendingDrawioDiagrams(editorInstance, {
          attachmentPageId: page.confluenceId ?? id,
          pageSource: page.confluenceId ? 'confluence' : 'standalone',
        });
        for (const msg of drain.errors) toast.warning(msg);
        if (editSessionRef.current !== session) return;
        submittedState = Y.snapshot(document);
        const result = CollabCommitResponseSchema.parse(
          await apiFetch(`/pages/${id}/collab/commit`, {
            method: 'POST',
            body: JSON.stringify({
              title: editTitle,
              expectedLifecycleRevision: sessionLifecycleRevision,
              expectedDocumentState: toBase64(Y.encodeSnapshot(submittedState)),
            }),
          }),
        );
        void queryClient.invalidateQueries({ queryKey: ['pages', id] });
        if (editSessionRef.current !== session) return;
        pushedToConfluence = result.pushedToConfluence === true;
        setConfluenceModified(null);
      } else {
        const base = editBaseRef.current;
        if (base.status === 'unconfirmed') {
          // #2175: nothing describes the content this session is based on, so
          // no PUT is sent, before any diagram is uploaded either.
          showVersionConflictNotice();
          return;
        }
        const drain = await drainPendingDrawioDiagrams(editorInstance, {
          attachmentPageId: page.confluenceId ?? id,
          pageSource: page.confluenceId ? 'confluence' : 'standalone',
        });
        for (const msg of drain.errors) toast.warning(msg);
        if (editSessionRef.current !== session) return;
        if (!editorInstance) {
          toast.error('Editor instance is not ready. Please try again.');
          return;
        }
        const bodyToSave = editorInstance.getHTML();
        let saved: SavedPage;
        try {
          saved = await updateMutation.mutateAsync({
            id,
            title: editTitle,
            bodyHtml: bodyToSave,
            version: editBaseVersionRef.current,
            ...(base.status === 'protected' ? { editBase: base.base } : {}),
          });
        } catch (saveError) {
          // A 2xx with an unreadable reply or no usable version may have
          // written: a protected session has no confirmed next base (#2175).
          if (saveError instanceof PageSaveUnconfirmedError && base.status === 'protected'
              && editSessionRef.current === session) {
            editBaseRef.current = UNCONFIRMED_EDIT_BASE;
          }
          throw saveError;
        }
        // This session's own write is its new base: a Save that stays open
        // (a refused label write below) must not 409 against it (#1746), and
        // never reuses the base from before that write (#2175).
        if (editSessionRef.current === session) {
          editBaseVersionRef.current = saved.version;
          editBaseRef.current = editBaseAfterSave(base, saved.editBase);
        }
      }
      if (editSessionRef.current !== session) return;
      let committedLabels: string[] | null = null;
      if (editing) {
        // The session's own delta: the draft at submit against the baseline
        // the session started from, applied by the server to whatever it
        // holds now (#1931).
        const baseline = baselineLabels;
        const addLabels = submittedLabels.filter((l) => !baseline.includes(l));
        const removeLabels = baseline.filter((l) => !submittedLabels.includes(l));
        if (addLabels.length > 0 || removeLabels.length > 0) {
          try {
            const written = await labelsMutation.mutateAsync({ id, addLabels, removeLabels });
            // Only the labels the server committed (it normalizes, and peers
            // may have changed tags) can become the baseline: never derive
            // them locally. A success without a valid label set leaves the
            // session open with baseline and draft untouched.
            const confirmedLabels = parseCommittedLabels(written);
            if (!confirmedLabels) {
              if (editSessionRef.current !== session) return;
              toast.warning('Content saved, but the tag change could not be confirmed. The editor stays open; check the tags and save again.');
              return;
            }
            committedLabels = confirmedLabels;
            setLabelPolicyNotice(null);
          } catch (labelError) {
            // #283: a reserved-label verdict from the server (contradictory
            // policy labels, a relaxation without policy authority,
            // enforcement not activated) is not a save failure — the content
            // save above already committed. Keep the edit session, the
            // baseline and the draft labels so the user can resolve the
            // conflict, and say exactly what the server refused and why,
            // inside the tag control. Anything else is an ordinary
            // label-write error.
            const refusal = describeAiPolicyRefusal(labelError);
            if (!refusal || editSessionRef.current !== session) throw labelError;
            setLabelPolicyNotice(labelRefusalMessage(refusal));
            toast.warning('Content saved; the label change was not applied. See the tag control for the reason.');
            return;
          }
        }
      }
      if (editSessionRef.current !== session) return;
      const changedSinceSubmit = collabLive && (
        metadataRevisionRef.current !== metadataRevision ||
        !document || document.isDestroyed || !submittedState ||
        !Y.equalSnapshots(submittedState, Y.snapshot(document))
      );
      // A document demoted to a read-only draft while this Save was in flight
      // keeps that draft when its own answer arrives (the owner's Save is
      // never stopped): leaving it is the user's action. Read at answer time.
      const demotedToDraft = collabLive && !!document && readOnlyReasonOf(document) !== null;
      const isConfluence = collabLive
        ? pushedToConfluence
        : page.source === 'confluence' || Boolean(page.confluenceId);
      if (changedSinceSubmit || demotedToDraft) {
        if (committedLabels) {
          // The session stays open: rebase onto what the server committed
          // (it normalizes, and peers may have changed tags), keeping only
          // the edits made since the submitted snapshot. Advancing the
          // baseline alone would undo a peer's change on the next Save.
          const current = draftLabelsRef.current;
          const addedSince = current.filter((l) => !submittedLabels.includes(l));
          const removedSince = submittedLabels.filter((l) => !current.includes(l));
          const rebased = committedLabels.filter((l) => !removedSince.includes(l));
          for (const l of addedSince) if (!rebased.includes(l)) rebased.push(l);
          labelBaselineRef.current = [...committedLabels];
          setLabelBaselineState([...committedLabels]);
          updateDraftLabels(rebased);
        }
        if (changedSinceSubmit) {
          toast.info('Saved the captured version. The document changed while saving; it remains open.');
        } else {
          toast.success(isConfluence ? 'Page saved & synced to Confluence DC.' : 'Page saved.');
        }
        return;
      }
      if (draftKey) clearDraft(draftKey);
      setCollabSession(false);
      setCollabHasSynced(false);
      setIsDirty(false);
      seedLabelSession([]);
      setEditing(false);
      toast.success(isConfluence ? 'Page saved & synced to Confluence DC.' : 'Page saved.');
    } catch (error) {
      if (editSessionRef.current !== session) return;
      if (error instanceof ApiError && (
        error.statusCode === 423 || error.reason === 'stale_lifecycle' ||
        error.reason === 'admission_token_mismatch' || error.reason === 'page_is_frozen'
      )) {
        setEditingBlocked(true);
        void queryClient.invalidateQueries({ queryKey: ['pages', id] });
        return;
      }
      if (error instanceof ApiError && error.code === 'confluence_modified') {
        // The typed body tells a Save that was never sent from one whose
        // result is unknown. Only the first leaves the session open. The
        // second ends it here, on the route's own answer: the room's
        // `commit_unknown` control may be late or lost, and until it arrives
        // the editor would keep taking edits and another Save (#2035).
        const conflict = CollabCommitConflictSchema.safeParse(error.body);
        if (document && conflict.success && conflict.data.saveOutcome === 'unknown') {
          declareCommitUnknown(document);
          return;
        }
        setConfluenceModified({
          remoteVersion: error.remoteVersion,
          localVersion: error.localVersion,
        });
        return;
      }
      const message = error instanceof Error ? error.message : 'Failed to save page.';
      if (message.includes('modified since you loaded')) {
        showVersionConflictNotice();
      } else {
        toast.error(message);
      }
    } finally {
      saveInFlightRef.current = false;
      setSaveInFlight(false);
    }
  }, [collab.ydoc, collabLive, declareCommitUnknown, draftKey, editTitle, editing, editorInstance, id, labelsMutation, page, queryClient, readOnlyReasonOf, saveBlocked, seedLabelSession, sessionLifecycleRevision, showVersionConflictNotice, updateDraftLabels, updateMutation]);

  // Draw.io inline editing handlers
  const handleEditDiagram = useCallback(async (diagramName: string) => {
    // A diagram is reachable from READ mode, so the frozen gate has to be
    // here too and not only on Edit (#277). `DrawioEditor` has no read-only
    // mode and must never be instantiated as a faux viewer: its iframe is a
    // live editor with a Save. The rendered diagram in the article is the
    // frozen view.
    const refusal = contentWriteRefusal();
    if (refusal) {
      toast.info(`${refusal} The diagram is shown as it was frozen.`);
      return;
    }
    // Prefer the editable XML sibling; older diagrams may only have a
    // PNG with embedded XML. Never substitute an empty diagram on failure.
    const attachmentPageId = page?.confluenceId ?? id;
    if (!attachmentPageId) return;
    const request = ++diagramRequestRef.current;
    const basePath = page?.confluenceId ? '/api/attachments' : '/api/local-attachments';
    let xml: string;
    try {
      // Shared with the TipTap node view: import parsed diagram XML, not an
      // arbitrary successful response or an unvalidated image data URI.
      const baseUrl = `${basePath}/${encodeURIComponent(attachmentPageId)}/${encodeURIComponent(diagramName)}`;
      xml = await loadDrawioSource({ sourceUrl: `${baseUrl}.drawio`, previewUrl: `${baseUrl}.png` });
    } catch (error) {
      if (request !== diagramRequestRef.current) return;
      toast.error(`Failed to open draw.io editor: ${error instanceof Error ? error.message : 'Unknown error'}`, { duration: 8000 });
      return;
    }
    if (request !== diagramRequestRef.current) return;
    setDrawioXml(xml);
    setDrawioEditingDiagram(diagramName);
  }, [id, page?.confluenceId, contentWriteRefusal]);

  const handleDrawioClose = useCallback(() => {
    diagramRequestRef.current += 1;
    setDrawioEditingDiagram(null);
  }, []);

  const handleDrawioSave = useCallback(async (dataUri: string, xml: string) => {
    // A freeze that lands while this iframe is open does NOT unmount it: the
    // unsaved diagram is the user's work and closing the overlay would be the
    // one irreversible thing here. The saving action is what stops, and the
    // refusal names the way out — draw.io's own export — before Close.
    const refusal = contentWriteRefusal();
    if (refusal) {
      toast.warning(
        `${refusal} This diagram was not saved — export it from the draw.io editor before closing.`,
        { duration: 12_000 },
      );
      return;
    }
    const attachmentPageId = page?.confluenceId ?? id;
    if (!attachmentPageId || !drawioEditingDiagram) return;
    const filename = `${drawioEditingDiagram}.png`;
    // Mirror the routing used by handleEditDiagram + drawio-save-drain so
    // standalone pages hit /api/local-attachments instead of 404-ing against
    // the Confluence route (#302 Gap 4).
    const basePath = page?.confluenceId ? '/attachments' : '/local-attachments';
    try {
      // Push BOTH the PNG and the .drawio XML (#302 Gap 2). Without the
      // XML, Confluence's native draw.io viewer has no way to re-open
      // the diagram for editing — it sees only the rendered image.
      // Routing branches on page.confluenceId so standalone pages hit
      // /api/local-attachments instead of 404-ing against the Confluence
      // route (#302 Gap 4).
      await apiFetch(`${basePath}/${encodeURIComponent(attachmentPageId)}/${encodeURIComponent(filename)}`, {
        method: 'PUT',
        body: JSON.stringify({ dataUri, xml }),
      });
      toast.success('Diagram saved.');
      // Refresh the page data so the updated diagram image is shown
      queryClient.invalidateQueries({ queryKey: ['pages', id] });
    } catch (error) {
      // The server is the authority on the freeze: this tab can be a lifecycle
      // event behind, so a 423 here is answered with the same sentence and the
      // page is re-read rather than reported as a generic save failure.
      if (error instanceof ApiError
        && (error.statusCode === 423 || error.reason === 'page_is_frozen')) {
        toast.warning(
          'This article was frozen. The diagram was not saved — export it from the draw.io editor before closing.',
          { duration: 12_000 },
        );
        void queryClient.invalidateQueries({ queryKey: ['pages', id] });
        return;
      }
      const message = error instanceof Error ? error.message : 'Failed to save diagram.';
      toast.error(message);
    }
  }, [id, page?.confluenceId, drawioEditingDiagram, queryClient, contentWriteRefusal]);

  const handleAddTag = useCallback((tag: string) => {
    if (!id) return;
    if (editing) {
      if (!draftLabelsRef.current.includes(tag)) {
        metadataRevisionRef.current += 1;
        updateDraftLabels([...draftLabelsRef.current, tag]);
        setIsDirty(true);
      }
      return;
    }
    labelsMutation.mutate(
      { id, addLabels: [tag] },
      {
        onSuccess: () => setLabelPolicyNotice(null),
        // #283: a policy verdict is named in the tag control, not toasted away.
        onError: (error) => {
          const refusal = describeAiPolicyRefusal(error);
          if (refusal) setLabelPolicyNotice(labelRefusalMessage(refusal));
          else toast.error('Failed to add tag.');
        },
      },
    );
  }, [editing, id, labelsMutation, updateDraftLabels]);

  const handleRemoveTag = useCallback((tag: string) => {
    if (!id) return;
    if (editing) {
      metadataRevisionRef.current += 1;
      updateDraftLabels(draftLabelsRef.current.filter((t) => t !== tag));
      setIsDirty(true);
      return;
    }
    labelsMutation.mutate(
      { id, removeLabels: [tag] },
      {
        onSuccess: () => setLabelPolicyNotice(null),
        onError: (error) => {
          const refusal = describeAiPolicyRefusal(error);
          if (refusal) setLabelPolicyNotice(labelRefusalMessage(refusal));
          else toast.error('Failed to remove tag.');
        },
      },
    );
  }, [editing, id, labelsMutation, updateDraftLabels]);

  const handlePinToggle = useCallback(() => {
    if (!id || !page) return;
    const mutation = isPinned ? unpinMutation : pinMutation;
    mutation.mutate(id, {
      onSuccess: () => toast.success(isPinned ? 'Unpinned.' : 'Pinned.'),
      onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Pin update failed.'),
    });
  }, [id, isPinned, page, pinMutation, unpinMutation]);

  // Deleting a STANDALONE page soft-deletes into the 30-day trash, so the
  // confirm copy must not claim the action "cannot be undone". ConfirmDialog
  // replaces the native confirm() to match the neumorphic design system.
  //
  // #1636: that trash also cascades to the page's sub-articles, and the dialog
  // says how many — from the server's own `descendantCount` (the count comes
  // from the same walk the delete uses), never from the client tree, which is
  // filtered and may be mid-load.
  //
  // A Confluence-sourced page takes the other branch of `DELETE /pages/:id`
  // entirely: the delete propagates UP to Confluence, and the row never enters
  // Trash (`GET /pages/trash` filters `source = 'standalone'`, and restore
  // refuses anything else). Promising it a 30-day restore was the one thing
  // this dialog could say that no later action can make true.
  //
  // While `page` is undefined — detail in flight, or its fetch failed — the
  // source is unknown too, so the no-promise fallback stands.
  const trashCopy = page
    ? (page.source === 'standalone' ? trashConfirmCopy(page.descendantCount) : confluenceDeleteConfirmCopy())
    : trashConfirmCopy(undefined);

  const handleDeletePage = useCallback(() => {
    if (!id) return;
    // The inspector offers no trash row on a frozen article; the shortcut
    // must not reach the confirm the server would refuse (`page_is_frozen`).
    if (page?.isFrozen === true) {
      toast.info('This article is frozen. It cannot be moved to trash until it is thawed.');
      return;
    }
    setConfirmTrashOpen(true);
  }, [id, page?.isFrozen]);

  const handleConfirmMoveToTrash = useCallback(async () => {
    if (!id) return;
    setConfirmTrashOpen(false);
    try {
      await deleteMutation_page.mutateAsync(id);
      navigate('/');
      toast.success('Page moved to trash.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to move page to trash.');
    }
  }, [deleteMutation_page, id, navigate]);

  // Page-specific keyboard shortcuts (Ctrl+S, Ctrl+E, Escape, Alt+P, Alt+Shift+D, Alt+I)
  const pageShortcuts = useMemo<ShortcutDefinition[]>(() => [
    {
      key: 'Ctrl+S',
      keys: ['s'],
      mod: true,
      description: 'Save current page',
      category: 'editor',
      action: () => {
        if (!editing) return;
        if (collabPreSync) {
          toast.info('There is nothing to save yet: the collaborative session has not loaded.');
          return;
        }
        handleSave();
      },
    },
    {
      key: 'Ctrl+E',
      keys: ['e'],
      mod: true,
      description: 'Toggle edit / view mode',
      category: 'editor',
      action: () => {
        if (editing) {
          handleCancelEditing();
        } else {
          handleStartEditing();
        }
      },
    },
    {
      key: 'Escape',
      keys: ['Escape'],
      description: 'Exit edit mode',
      category: 'editor',
      action: () => {
        // Kept as defence in depth now that the hook bails on
        // `defaultPrevented`: the two catch different things. The flag catches
        // any layer that dismisses on ESC (every Radix one does); this probe
        // catches the hand-rolled overlays that never call preventDefault —
        // AiDockSheet, ProviderEditModal, the mobile sidebar. On its own it is
        // unreliable, because a layer unmounted during the capture phase is
        // already gone from the DOM by the time this runs.
        if (document.querySelector('[role="dialog"]')) return;
        if (editing) handleCancelEditing();
      },
    },
    {
      key: 'Alt+P',
      keys: ['p'],
      alt: true,
      description: 'Pin/Unpin page',
      category: 'actions',
      action: handlePinToggle,
    },
    {
      key: 'Alt+Shift+D',
      keys: ['D', 'd'],
      alt: true,
      shift: true,
      description: 'Delete page',
      category: 'actions',
      action: handleDeletePage,
    },
    {
      key: 'Alt+I',
      keys: ['i'],
      alt: true,
      description: 'AI Assistant',
      category: 'actions',
      // #1126: opens the assistant beside the document instead of navigating to
      // /ai and leaving it. One of three call sites that used the same URL — the
      // other two are in ArticleRightPane's rail and expanded pane.
      // #1176: and opening is all it does — it no longer starts an improvement
      // the user did not ask for, which is why it is no longer called Improve.
      action: openDock,
    },
  ], [editing, collabPreSync, handleSave, handleCancelEditing, handleStartEditing, handlePinToggle, handleDeletePage, openDock]);

  useKeyboardShortcuts(pageShortcuts);

  if (isLoading) {
    return (
      <m.div initial={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.16 }}>
        <PageViewSkeleton />
      </m.div>
    );
  }

  // GET /pages/:id deliberately returns a real 404 for BOTH "no such page" and
  // "you can't access this page's space" (pages-crud.ts) — collapsing them on
  // purpose so a permission check can't be used to probe which pages exist.
  // So "Page not found" is only the honest copy for an actual 404; a 500, a
  // dropped network, or any other failure is a different situation and used
  // to be misreported as this same screen with no retry (CLAUDE.md already
  // forbids exactly this pattern for usePageTree — this route never got the
  // fix). Only a confirmed non-404 failure gets the distinct "couldn't load"
  // treatment below; a 404, or any other case where the query settled with
  // no page, keeps the existing not-found copy.
  const loadFailed = isError && !(pageError instanceof ApiError && pageError.statusCode === 404);

  if (loadFailed && !editing) {
    return (
      <div className="nm-card flex min-h-[18rem] flex-col items-center justify-center gap-3 py-16 text-center" role="alert" data-testid="page-load-error">
        <div className="rounded-full bg-muted p-2.5">
          <AlertTriangle size={20} className="text-destructive" aria-hidden="true" />
        </div>
        <h1 className="text-lg font-semibold text-foreground">Couldn&rsquo;t load this page</h1>
        <p className="max-w-md text-sm text-muted-foreground">
          {pageError instanceof ApiError
            ? pageError.message
            : 'The request did not complete. This page is still there — try again.'}
        </p>
        <Button
          onClick={() => refetchPage()}
          disabled={isRefetchingPage}
          isLoading={isRefetchingPage}
          variant="secondary"
          leftIcon={!isRefetchingPage ? <RefreshCw size={14} aria-hidden="true" /> : undefined}
        >
          {isRefetchingPage ? 'Retrying' : 'Try again'}
        </Button>
      </div>
    );
  }

  if (!page) {
    return (
      <div className="nm-card flex min-h-[18rem] flex-col items-center justify-center gap-3 py-16 text-center">
        <FileText size={42} className="text-muted-foreground" />
        <h1 className="text-lg font-semibold text-foreground">Page not found</h1>
        <p className="max-w-md text-sm text-muted-foreground">
          The selected page is unavailable or no longer accessible in the synced space tree.
        </p>
        <Button
          onClick={() => navigate('/')}
          variant="secondary"
        >
          Return to pages
        </Button>
      </div>
    );
  }

  const tagChip = writeLocked || collabPreSync ? (
    <span className="text-xs text-muted-foreground">{draftLabels.length ? draftLabels.join(', ') : 'Tags are read-only'}</span>
  ) : (
    <TagPopover
      tags={editing ? draftLabels : (page.labels ?? [])}
      onAddTag={handleAddTag}
      onRemoveTag={handleRemoveTag}
      suggestions={filterOptions?.labels}
      isLoading={labelsMutation.isPending}
      iconOnly={editing}
      policyNotice={labelPolicyNotice}
    />
  );
  const saving = saveInFlight || updateMutation.isPending;
  const sessionActions = (
    <>
      <PresenceAvatarStack viewers={mergedViewers} />
      {collabSession ? (
        <Button
          onClick={handleCancelEditing}
          title="Done editing (Esc)"
          variant="ghost"
          size="sm"
          className="h-8 shrink-0 px-2.5 text-xs"
          data-testid="cancel-edit-btn"
        >
          Done
        </Button>
      ) : (
        <IconButton
          onClick={handleCancelEditing}
          title="Cancel editing (Esc)"
          label="Cancel"
          variant="destructive-ghost"
          size="icon-sm"
          className="nm-icon-button nm-action-destructive shrink-0"
          testid="cancel-edit-btn"
          icon={<X size={15} aria-hidden="true" />}
        />
      )}
      <Button
        onClick={handleSave}
        disabled={saving || saveBlocked}
        isLoading={saving}
        title="Save changes (Ctrl+S)"
        variant="primary"
        size="sm"
        leftIcon={!saving ? <Save size={15} aria-hidden="true" /> : undefined}
        className="nm-button-primary shrink-0"
        data-testid="save-page-btn"
      >
        {saving ? 'Saving…' : 'Save'}
      </Button>
    </>
  );

  return (
    <m.div
      // Enter at opacity:1 for the same reason as PageTransition: an interrupted
      // opacity tween could leave the article invisible ("black page"). Slide-up
      // alone carries the arrival feel.
      initial={{ opacity: 1, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18 }}
      data-testid="article-page"
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* Pinned article chassis — same 48px bar in both modes, OUTSIDE the
          article scroller so the strip meets the pane's right edge. Write
          fills it with format tools + the tag chip + Cancel/Save. Read
          keeps the bar: labels as pills on the left, Edit on the right.
          Operate verbs stay in the inspector.

          Carries a thin hairline (border-b border-border) below the edit bar
          and toolbar, separating the 48px pinned strip from the article content
          below it. Because the parent draws the 1px border-b, the inner bar
          uses `calc(3rem-1px)` (47px + 1px = 48px) so its hairline lands on
          the exact same y as the left sidebar's and right inspector's `h-12
          border-b` bands. */}
      <div className="relative z-30 shrink-0">
        {!isError && (inlineArticlePolicy(page).articlePolicy === 'none' || inlineArticlePolicy(page).articlePolicy === 'local_only') && (
          <div className="px-3 py-1"><AiPolicyChip compact policy={inlineArticlePolicy(page).articlePolicy!} /></div>
        )}
        {confluenceModified && !commitUnknown && (
          <ConfluenceModifiedAlert
            remoteVersion={confluenceModified.remoteVersion}
            localVersion={confluenceModified.localVersion}
            onDismiss={() => setConfluenceModified(null)}
          />
        )}
        <div className="relative w-full border-b border-border bg-card">
          {editing && editorInstance && editorWritable ? (
            <div className="px-2">
              <EditorToolbar
                editor={editorInstance}
                headerNumbering={headerNumbering}
                onToggleHeaderNumbering={toggleHeaderNumbering}
                pageProperty={tagChip}
                actions={sessionActions}
                pageId={id}
              />
            </div>
          ) : (
            <div
              className={cn(
                'flex min-h-[calc(3rem-1px)] w-full items-center gap-1.5 px-2',
                editing && 'justify-end',
              )}
              {...(!editing
                ? {
                    'data-testid': 'article-read-toolbar',
                    role: 'toolbar',
                    'aria-label': 'Article actions',
                  }
                : {})}
            >
              {editing ? (
                <>
                  {tagChip}
                  {sessionActions}
                </>
              ) : (
                <ArticleReadToolbar
                  page={page}
                  confluenceUrl={settings?.confluenceUrl}
                  mergedViewers={mergedViewers}
                  saveInFlight={saveInFlight}
                  onStartEditing={handleStartEditing}
                  isPinned={isPinned}
                  onPinToggle={handlePinToggle}
                  onDelete={handleDeletePage}
                />
              )}
            </div>
          )}
          {editing && editorInstance && editorWritable && (
            <EditorContextToolbars
              editor={editorInstance}
              innerClassName="px-2"
            />
          )}
        </div>
      </div>
      <div
        data-testid="article-scroll"
        className="min-h-0 flex-1 overflow-y-auto pb-5 [scrollbar-gutter:stable]"
      >
        {editing ? (
          <Fragment key="article-edit">
            <div role="status" aria-live="polite" className="mx-auto w-full max-w-[1200px] px-5 sm:px-10">
              {!collabPreSync && (writeLocked || (collabLive && collabHasSynced && !collab.connected)) && (
                <div className="my-3 rounded-md border border-warning/30 bg-warning/10 p-3 text-sm">
                  <p className="font-medium text-foreground">
                    {writeLocked ? 'This editing session is now read-only' : 'Working offline'}
                  </p>
                  <p className="mt-1 leading-6 text-muted-foreground">
                    {writeLocked
                      ? readOnlyDraftMessage(collab.readOnlyReason)
                      : 'Changes stay in this tab while the connection is unavailable. Reconnect before saving.'}
                  </p>
                  {writeLocked && rejoinOffered && (
                    <p className="mt-1 leading-6 text-muted-foreground" data-testid="collab-rejoin-status">
                      {rejoinStatusMessage(rejoinAttempt, collab.canRetry)}
                    </p>
                  )}
                  <div className="mt-2 flex flex-wrap gap-2">
                    {writeLocked && rejoinOffered && (
                      <button
                        ref={setRejoinButton}
                        type="button"
                        className="nm-button-ghost h-8 aria-disabled:cursor-default aria-disabled:opacity-70"
                        aria-disabled={rejoinInFlight || !collab.canRetry || undefined}
                        onClick={handleRejoin}
                        data-testid="collab-rejoin"
                      >
                        {rejoinInFlight ? 'Rejoining…' : 'Rejoin'}
                      </button>
                    )}
                    <button type="button" className="nm-button-ghost h-8" onClick={downloadOpenDraft}>Download draft</button>
                    <button type="button" className="nm-button-ghost h-8" onClick={() => setConfirmReloadOpen(true)}>Open current version</button>
                  </div>
                </div>
              )}
            </div>
            <div className="group mx-auto flex max-w-[1200px] items-start gap-3 px-5 pt-4 sm:px-10">
                <PageTitleIcon
                  icon={page.icon}
                  pageId={page.id}
                  editable={editorWritable}
                  onSelect={handleSelectIcon}
                  onUpload={handleUploadIcon}
                  onRemove={handleRemoveIcon}
                  uploading={uploadIconMutation.isPending}
                  uploadError={iconUploadError}
                />
                {/* Same column and top inset as the read-mode <h1>. Type ramp
                    is copied verbatim so the title does not resize or re-wrap
                    when you toggle Edit. `p-0` kills the UA textarea padding
                    so the first line sits on the same baseline as the h1. */}
                <AutoGrowTextarea
                  value={editTitle}
                  onValueChange={(value) => {
                    metadataRevisionRef.current += 1;
                    setEditTitle(value);
                  }}
                  readOnly={!editorWritable}
                  className="mb-4 min-w-0 flex-1 p-0 text-3xl font-bold leading-[1.2] tracking-[-0.02em] text-foreground placeholder:text-muted-foreground/40 sm:text-4xl"
                  placeholder="Page title…"
                  aria-label="Page title"
                  data-testid="edit-title-input"
                />
            </div>

            {/* Editor body — same 1200px reading column so the editing
                experience matches the reader's line length exactly. */}
            <div
              ref={editorColumnRef}
              tabIndex={-1}
              role="region"
              aria-label="Page body"
              data-testid="article-editor-column"
              className={cn('nm-focus-ring mx-auto max-w-[1200px] px-5 sm:px-10', headerNumbering && 'header-numbering')}
            >
              <FeatureErrorBoundary featureName="Editor">
                {collabPreSync ? (
                  <div role="status" className="py-8 text-sm leading-6 text-muted-foreground">
                    <p data-testid={collab.error || collab.readOnlyReason ? 'collab-join-error' : 'collab-connecting'}>
                      {collabPreSyncMessage(collab)}
                    </p>
                    {(joinRetryInFlight || collab.error === 'rate_limited' || collab.error === 'join_interrupted') && (
                      <button
                        ref={joinRetryButtonRef}
                        type="button"
                        className="nm-button-ghost mt-3 h-8 aria-disabled:cursor-default aria-disabled:opacity-70"
                        aria-disabled={joinRetryInFlight || !collab.canRetry || undefined}
                        onClick={handleJoinRetry}
                        data-testid="collab-join-retry"
                      >
                        {joinRetryInFlight ? 'Retrying…' : 'Retry'}
                      </button>
                    )}
                  </div>
                ) : (
                  <Editor
                    content={collabLive ? undefined : editHtml}
                    editable={editorWritable}
                    onChange={() => { if (!collabLive) setIsDirty(true); }}
                    draftKey={collabLive ? undefined : draftKey}
                    naked
                    onEditorReady={setEditorInstance}
                    hideToolbar
                    pageId={id}
                    onSave={handleSave}
                    ydoc={collabLive ? collab.ydoc ?? undefined : undefined}
                    collabProvider={collabLive ? collab.provider : undefined}
                    caretUser={collabLive ? caretUser : undefined}
                    inlineCompletion={{
                      ...inlineArticlePolicy(isError ? undefined : page),
                      articlePermission: !isError && page.canMutateContent === true && editorWritable,
                      available: inlineCompletionAvailable,
                      enabled: settings?.inlineCompletionEnabled ?? true,
                      delay: settings?.inlineCompletionDelay ?? 'balanced',
                      mode: settings?.inlineCompletionMode ?? 'full',
                      codeOnly: settings?.inlineCompletionCodeOnly ?? false,
                      clientInferenceEnabled: settings?.clientInferenceEnabled ?? false,
                      clientInferenceWithoutServer: settings?.clientInferenceWithoutServer ?? true,
                      clientInferenceAdminEnabled: settings?.clientInferenceAdminEnabled ?? false,
                      title: editTitle,
                      spaceKey: page.spaceKey ?? undefined,
                    }}
                    spellcheck={{
                      enabled: settings?.clientSpellcheckEnabled ?? false,
                      languages: settings?.clientSpellcheckLanguages ?? ['en_US', 'de_DE'],
                    }}
                  />
                )}
              </FeatureErrorBoundary>
            </div>
          </Fragment>
        ) : !page.bodyHtml?.trim() || page.bodyHtml.trim() === '<p></p>' ? (
          /* Empty page — no content yet */
          <div
            key="article-empty"
            ref={contentRef}
            className="group mx-auto max-w-[1200px] px-5 pb-16 pt-4 sm:px-10"
            data-testid="article-content-shell"
          >
            <div className="mb-6 flex items-start gap-3">
              <PageTitleIcon
                icon={page.icon}
                pageId={page.id}
                editable={page.isFrozen !== true}
                onSelect={handleSelectIcon}
                onUpload={handleUploadIcon}
                onRemove={handleRemoveIcon}
                uploading={uploadIconMutation.isPending}
                uploadError={iconUploadError}
              />
              <h1
                ref={currentArticleHeadingRef}
                tabIndex={-1}
                className="nm-focus-ring min-w-0 flex-1 text-3xl font-bold leading-[1.2] tracking-[-0.02em] text-foreground sm:text-4xl"
              >
                {page.title}
              </h1>
            </div>
            <div className="flex flex-col items-center gap-4 py-12 text-center">
              <FileText size={48} className="text-muted-foreground/30" />
              <p className="text-muted-foreground">This page has no content yet.</p>
              {page.isFrozen !== true && (
                <Button
                  onClick={handleStartEditing}
                  variant="primary"
                  data-testid="add-content-btn"
                >
                  Add content
                </Button>
              )}
            </div>
            <ArticleConnections key={`connections-${page.id}`} pageId={page.id} />
          </div>
        ) : (
          /* Reading view — constrained to 1200px reading column */
          <div
            key="article-read"
            ref={contentRef}
            className="group mx-auto max-w-[1200px] px-5 pb-16 pt-4 sm:px-10"
            data-testid="article-content-shell"
          >
            <div className="mb-4 flex items-start gap-3">
              <PageTitleIcon
                icon={page.icon}
                pageId={page.id}
                editable={page.isFrozen !== true}
                onSelect={handleSelectIcon}
                onUpload={handleUploadIcon}
                onRemove={handleRemoveIcon}
                uploading={uploadIconMutation.isPending}
                uploadError={iconUploadError}
              />
              <h1
                ref={currentArticleHeadingRef}
                tabIndex={-1}
                className="nm-focus-ring min-w-0 flex-1 text-3xl font-bold leading-[1.2] tracking-[-0.02em] text-foreground sm:text-4xl"
              >
                {page.title}
              </h1>
            </div>

            {page.summaryStatus && (
              <ArticleSummary
                // Keyed on the page so navigating between articles remounts the
                // block; without it React reconciles by position and one page's
                // collapse state would carry onto the next. Must not share that
                // key with ArticleConnections — duplicate sibling keys leak the
                // summary across Edit → Done.
                key={`summary-${page.id}`}
                pageId={page.id}
                summaryHtml={page.summaryHtml}
                summaryStatus={page.summaryStatus}
                summaryGeneratedAt={page.summaryGeneratedAt}
                summaryModel={page.summaryModel}
                summaryError={page.summaryError}
                lastModifiedAt={page.lastModifiedAt}
                // When the article opens with a lede of its own, that lede is
                // the author's summary and should win the first screen.
                deferToLede={hasSubstantialLede(page.bodyHtml)}
              />
            )}

            <FeatureErrorBoundary featureName="Page Viewer">
              <ArticleViewer
                content={page.bodyHtml}
                confluenceUrl={settings?.confluenceUrl}
                onImageClick={handleImageClick}
                // No callback, so `ArticleViewer` injects no "Edit Diagram"
                // overlay at all: a frozen article should not advertise an
                // editor it will refuse to open. `handleEditDiagram` keeps
                // its own guard for the freeze that lands after this render.
                onEditDiagram={page.isFrozen === true ? undefined : handleEditDiagram}
                onHeadingsReady={setHeadings}
                pageId={id}
                confluencePageId={page.confluenceId}
              />
            </FeatureErrorBoundary>

            <ArticleConnections key={`connections-${page.id}`} pageId={page.id} />

            {/* Feedback widget — hidden on the author's own standalone pages */}
            {!isOwnStandalonePage && <FeedbackWidget key={`feedback-${id}`} pageId={id} />}
          </div>
        )}
      </div>

      <AnimatePresence>
        {lightboxSrc ? (
          <ImageLightbox
            alt={lightboxSrc.alt}
            onClose={handleCloseLightbox}
            src={lightboxSrc.src}
          />
        ) : null}
      </AnimatePresence>

      {drawioEditingDiagram && (
        <DrawioEditor
          xml={drawioXml}
          onSave={handleDrawioSave}
          onClose={handleDrawioClose}
          loadDrawioUrl={loadDrawioUrl}
        />
      )}

      {/* #1636: the copy comes from `trash-copy.ts`, shared with the article
          inspector's dialog, so the two can never disagree about what a trash
          costs. It names the sub-article count from the server's
          `descendantCount`; while the detail is loading (or failed) it falls
          back to the copy that promises nothing extra. */}
      <ConfirmDialog
        open={confirmTrashOpen}
        title={trashCopy.title}
        description={trashCopy.description}
        confirmLabel={trashCopy.confirmLabel}
        destructive
        onConfirm={handleConfirmMoveToTrash}
        onCancel={() => setConfirmTrashOpen(false)}
      />

      {/* Discard changes — guards the Cancel path when the editor is dirty
          (#944). Confirming runs the original clearDraft + exit; Cancel /
          Escape / overlay just close the dialog and stay in edit mode so the
          in-progress work (e.g. a full AI rewrite) is not lost. */}
      <ConfirmDialog
        open={confirmDiscardOpen}
        title="Discard changes?"
        description={collabLive
          ? 'This tab has edits not confirmed by Save. Leaving drops this tab’s copy; changes already shared with the server are not undone.'
          : 'This page has unsaved changes. Discarding them cannot be undone.'}
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        destructive
        onConfirm={handleConfirmDiscard}
        onCancel={() => setConfirmDiscardOpen(false)}
        onDismiss={() => setConfirmDiscardOpen(false)}
      />

      <ConfirmDialog
        open={confirmNavigationOpen}
        title="Discard draft and leave?"
        description="This tab has edits not confirmed by Save. Leaving drops this tab’s copy; changes already shared with the server are not undone. Keep the draft open to save it."
        confirmLabel="Discard draft and leave"
        cancelLabel="Keep draft"
        destructive
        onConfirm={confirmGuardedNavigation}
        onCancel={cancelGuardedNavigation}
        onDismiss={cancelGuardedNavigation}
        onCloseAutoFocus={event => {
          if (guideAccepted.current) event.preventDefault();
          guideAccepted.current = false;
        }}
      />

      <ConfirmDialog
        open={confirmReloadOpen}
        title="Open the current version?"
        description="Download a copy first if you need this draft. Opening the current version discards this tab’s open draft; it is not merged or reapplied automatically."
        confirmLabel={openingCurrent ? 'Opening…' : 'Open current version'}
        cancelLabel="Keep draft"
        onConfirm={() => { void openCurrentVersion(); }}
        onCancel={() => { if (!openingCurrent) setConfirmReloadOpen(false); }}
        onDismiss={() => { if (!openingCurrent) setConfirmReloadOpen(false); }}
        onCloseAutoFocus={handleRecoveryCloseAutoFocus}
      />

      {/* Draft restore — drafts are autosaved to localStorage on this device
          while editing. Restoring is non-destructive; the labeled cancel
          action opens the editor on the published content. Escape/overlay
          stay neutral (onDismiss): entering edit mode would let autosave
          start overwriting the stored draft, a side effect nobody chose.
          No destructive styling: the draft is only overwritten by continued
          editing, never deleted here. */}
      <ConfirmDialog
        open={pendingDraft !== null}
        title="Restore draft?"
        description="An unsaved draft of this page was found in this browser. Restore it to continue where you left off, or edit the published version instead (the draft is overwritten as you edit)."
        confirmLabel="Restore draft"
        cancelLabel="Edit published version"
        onConfirm={handleRestoreDraft}
        onCancel={handleDeclineDraft}
        onDismiss={() => setPendingDraft(null)}
      />
    </m.div>
  );
}

function FeedbackWidget({ pageId }: { pageId: string | undefined }) {
  const [submitted, setSubmitted] = useState(false);
  const numericId = pageId ? Number(pageId) : 0;
  const submitFeedback = useSubmitFeedback(numericId);

  const handleFeedback = async (isHelpful: boolean) => {
    if (!pageId) return;
    try {
      await submitFeedback.mutateAsync({ isHelpful });
      setSubmitted(true);
      toast.success('Thank you for your feedback!');
    } catch {
      toast.error('Failed to submit feedback');
    }
  };

  if (submitted) {
    return (
      <div className="mt-12 border-t border-border pt-6 text-center" data-testid="feedback-widget">
        <p className="text-sm text-muted-foreground">Thanks for your feedback!</p>
      </div>
    );
  }

  return (
    <div className="mt-12 border-t border-border pt-6" data-testid="feedback-widget">
      <p className="mb-3 text-sm font-medium text-muted-foreground">Was this page helpful?</p>
      {/* Neutral controls, deliberately. Yes/No is a survey answer, not a
          state readout — green/red here borrowed the connected/disconnected
          vocabulary for the least consequential control on the page (the
          measurement badges). The glyphs differentiate; press feedback comes
          from the shared quiet-button recipe. */}
      <div className="flex gap-2">
        <button
          onClick={() => handleFeedback(true)}
          disabled={submitFeedback.isPending}
          className="nm-button-ghost disabled:opacity-50"
          data-testid="feedback-helpful"
        >
          <ThumbsUp size={14} /> Yes
        </button>
        <button
          onClick={() => handleFeedback(false)}
          disabled={submitFeedback.isPending}
          className="nm-button-ghost disabled:opacity-50"
          data-testid="feedback-not-helpful"
        >
          <ThumbsDown size={14} /> No
        </button>
      </div>
    </div>
  );
}
