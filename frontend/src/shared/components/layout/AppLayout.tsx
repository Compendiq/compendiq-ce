import { lazy, Suspense, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { m, AnimatePresence } from 'framer-motion';
import { AlertTriangle, ListTree, Menu, X } from 'lucide-react';
import { afterGuidePaint, useGuideNotice, useGuideReplay } from '../../hooks/use-guide-replay';
import { useGuideSession } from '../../hooks/use-onboarding';
import { useCommandPaletteStore } from '../../../stores/command-palette-store';
import { useKeyboardShortcutsStore } from '../../../stores/keyboard-shortcuts-store';
import { useUiStore } from '../../../stores/ui-store';
import { useKeyboardShortcuts, type ShortcutDefinition } from '../../hooks/use-keyboard-shortcuts';
import { CommandPalette } from './CommandPalette';
import { KeyboardShortcutsModal } from './KeyboardShortcutsModal';
import { ServiceStatus } from '../badges/ServiceStatus';
import { TrialBanner } from '../banners/TrialBanner';
import { SignOutIncompleteNotice } from './SignOutIncompleteNotice';
import { SidebarTreeView } from './SidebarTreeView';
import type { InspectorViewRequest } from '../article/ArticleRightPane';

// Code-split route-specific chrome so initial boot on `/` or `/login` does not
// eagerly download the 2.3k-line article inspector, AI conversations rail, or
// settings navigation rail.
const SettingsSidebar = lazy(() =>
  import('./SettingsSidebar').then((mod) => ({ default: mod.SettingsSidebar })),
);
const AiConversationsSidebar = lazy(() =>
  import('../../../features/ai/conversations/AiConversationsSidebar').then((mod) => ({
    default: mod.AiConversationsSidebar,
  })),
);
const ArticleRightPane = lazy(() =>
  import('../article/ArticleRightPane').then((mod) => ({ default: mod.ArticleRightPane })),
);
import { AiProvider } from '../../../features/ai/AiContext';
import { useAiDockStore } from '../../../stores/ai-dock-store';
import { LogoMark, LogoWordmark } from '../Logo';
import { HeaderSessionCluster } from './HeaderSessionCluster';
import { MainNavChassisRail } from './MainNavStrip';
import { PageTransition } from './PageTransition';
import { useIsInspectorWideLayout, useIsMobileLayout } from '../../hooks/use-media-query';
import { cn } from '../../lib/cn';
import { isArticlePath } from '../../lib/article-route';
import { isAiRoute as isAiRoutePath } from '../../lib/ai-routes';

const overlayFocusableSelector =
  'a[href], button:not([disabled]), textarea:not([disabled]), ' +
  'input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Focus containment for a hand-rolled overlay: move focus in on open, trap
 * Tab, Escape to dismiss, restore focus on close. Same contract the mobile
 * navigation drawer and the page inspector sheet both need.
 */
function useOverlayFocusTrap(
  open: boolean,
  panelRef: RefObject<HTMLDivElement | null>,
  onClose: () => void,
) {
  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    const previouslyFocused = document.activeElement as HTMLElement | null;

    const getFocusable = () =>
      panel ? Array.from(panel.querySelectorAll<HTMLElement>(overlayFocusableSelector)) : [];

    (getFocusable()[0] ?? panel)?.focus();

    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
        return;
      }
      if (event.key !== 'Tab' || !panel) return;
      const items = getFocusable();
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !panel.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !panel.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      previouslyFocused?.focus?.();
    };
  }, [open, onClose, panelRef]);
}

const guideError = 'Could not open Getting started. Try again.';

function GuideReplayNotice() {
  const state = useGuideNotice();
  const replay = useGuideReplay();
  const [focused, setFocused] = useState(false);
  // Let the empty live region reach the accessibility tree even on an
  // immediate second refusal. On success, let the guide take focus in a
  // painted tree that still contains the old, disabled Retry button.
  const [presented, setPresented] = useState(state);
  useEffect(() => {
    if (state === 'failed' || state === 'ready') {
      return afterGuidePaint(() => setPresented(state));
    }
    setPresented(state);
  }, [state]);
  const pending = state === 'retrying' || (state === 'ready' && presented === 'retrying');
  const failed = state === 'failed';
  return (
    <>
      {/* Explicit live semantics keep this node exposed during Radix's
          hideOthers and avoid a status-bar event amid the menu teardown. */}
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {failed && presented === 'failed' ? guideError : ''}
      </div>
      {(failed || pending || focused) && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm">
          <AlertTriangle size={16} className="shrink-0 text-warning" aria-hidden="true" />
          <span aria-hidden="true" className="min-w-0 flex-1 basis-48">
            {failed ? guideError : pending ? 'Opening Getting started…' : 'Getting started is open.'}
          </span>
          <button
            type="button"
            className="nm-button-ghost h-8 text-xs"
            aria-disabled={pending}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onClick={() => { if (!pending) replay(); }}
          >
            {pending ? 'Retrying…' : failed ? 'Retry' : 'Show guide'}
          </button>
        </div>
      )}
    </>
  );
}

export function AppLayout({ children }: { children: ReactNode }) {
  const guideSession = useGuideSession();
  const location = useLocation();
  const navigate = useNavigate();
  const openCommandPalette = useCommandPaletteStore((s) => s.open);
  const toggleShortcutsModal = useKeyboardShortcutsStore((s) => s.toggle);
  const shortcutsModalOpen = useKeyboardShortcutsStore((s) => s.isOpen);
  const pendingSequence = useKeyboardShortcutsStore((s) => s.pendingSequence);
  const setPendingSequence = useKeyboardShortcutsStore((s) => s.setPendingSequence);
  const toggleTreeSidebar = useUiStore((s) => s.toggleTreeSidebar);
  const toggleArticleSidebar = useUiStore((s) => s.toggleArticleSidebar);
  const setArticleSidebarCollapsed = useUiStore((s) => s.setArticleSidebarCollapsed);
  const setArticleSidebarLaptopExpanded = useUiStore((s) => s.setArticleSidebarLaptopExpanded);
  const dockOpen = useAiDockStore((s) => s.open);
  const closeDock = useAiDockStore((s) => s.closeDock);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [mobileContextOpen, setMobileContextOpen] = useState(false);
  const [inspectorViewRequest, setInspectorViewRequest] = useState<InspectorViewRequest | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const mobileSidebarRef = useRef<HTMLDivElement>(null);
  const mobileContextRef = useRef<HTMLDivElement>(null);
  const isArticleRoute = isArticlePath(location.pathname);
  const isLibraryRoute = location.pathname === '/';
  const isMobileLayout = useIsMobileLayout();
  const inspectorWide = useIsInspectorWideLayout();
  const articleSidebarLaptopExpanded = useUiStore((s) => s.articleSidebarLaptopExpanded);
  // On /settings* we swap the Pages tree for a Settings-specific sidebar so
  // the main nav (Pages / AI / Graph) stays accessible — otherwise users land
  // in Settings with no in-rail path back to the rest of the app, since the
  // header breadcrumb was retired in the same change.
  const isSettingsRoute = /^\/settings(\/|$)/.test(location.pathname);
  // #1361: /ai and /ai/c/:id get the conversations pane in the same slot. The
  // Pages tree leaves those routes entirely — page navigation there is the
  // command palette and MainNavStrip's Pages tab.
  const isAiRoute = isAiRoutePath(location.pathname);

  const closeMobileSidebar = useCallback(() => setMobileSidebarOpen(false), []);
  const closeMobileContext = useCallback(() => setMobileContextOpen(false), []);
  const openMobileContext = useCallback(() => {
    setMobileSidebarOpen(false);
    setMobileContextOpen(true);
  }, []);
  const toggleMobileContext = useCallback(() => {
    setMobileSidebarOpen(false);
    setMobileContextOpen((open) => !open);
  }, []);

  const requestInspectorView = useCallback((view: InspectorViewRequest['view']) => {
    setInspectorViewRequest((current) => ({
      view,
      requestId: (current?.requestId ?? 0) + 1,
    }));
  }, []);

  // "Show me the assistant" is raised as `openDock()` from Alt+I and the
  // inspector rail. On an article route it is always consumed here and
  // re-expressed as: show the inspector, select Assistant.
  // Below `md` that is the page-inspector sheet (Outline / Details / Assistant
  // together). At `md` and up it is the detached context rail.
  //
  // Left unconsumed the flag used to do real damage on desktop — the pane
  // ORed it into `collapsed` or unmounted itself — and on a phone it opened
  // an assistant-only bottom sheet while Outline and Details stayed hidden.
  // Lowering it immediately keeps `open` a request, not a second layout
  // state. Off an article route there is no inspector to select, so the flag
  // is left alone.
  useEffect(() => {
    if (!dockOpen || !isArticleRoute) return;
    requestInspectorView('assistant');
    if (isMobileLayout) {
      openMobileContext();
    } else {
      setArticleSidebarCollapsed(false);
      setArticleSidebarLaptopExpanded(true);
    }
    closeDock();
  }, [
    closeDock,
    dockOpen,
    isArticleRoute,
    isMobileLayout,
    openMobileContext,
    requestInspectorView,
    setArticleSidebarCollapsed,
    setArticleSidebarLaptopExpanded,
  ]);

  // `.` means "the page inspector". Below `md` that is the inspector sheet;
  // at `md` and up it is the detached rail. A leftover dock flag is closed
  // first so the key is never dead if a request is still in flight.
  const toggleRightSide = useCallback(() => {
    if (isMobileLayout && isArticleRoute) {
      toggleMobileContext();
      return;
    }
    if (isArticleRoute && useAiDockStore.getState().open) {
      useAiDockStore.getState().closeDock();
      return;
    }
    if (isArticleRoute && !inspectorWide) {
      setArticleSidebarLaptopExpanded(!articleSidebarLaptopExpanded);
      return;
    }
    toggleArticleSidebar();
  }, [
    articleSidebarLaptopExpanded,
    inspectorWide,
    isArticleRoute,
    isMobileLayout,
    setArticleSidebarLaptopExpanded,
    toggleArticleSidebar,
    toggleMobileContext,
  ]);

  // Toggle both panels at once (zen mode)
  const toggleBothPanels = useCallback(() => {
    toggleTreeSidebar();
    toggleRightSide();
  }, [toggleTreeSidebar, toggleRightSide]);

  // Navigate to new page
  const navigateToNewPage = useCallback(() => {
    navigate('/pages/new');
  }, [navigate]);

  // Navigation sequence callbacks
  const goToPages = useCallback(() => navigate('/'), [navigate]);
  const goToGraph = useCallback(() => navigate('/graph'), [navigate]);
  const goToAi = useCallback(() => navigate('/ai'), [navigate]);
  const goToSettings = useCallback(() => navigate('/settings'), [navigate]);
  const goToTrash = useCallback(() => navigate('/trash'), [navigate]);

  // Global keyboard shortcuts
  const shortcuts = useMemo<ShortcutDefinition[]>(() => [
    {
      key: ',',
      keys: [','],
      description: 'Toggle left sidebar',
      category: 'panels',
      action: toggleTreeSidebar,
    },
    {
      key: '.',
      keys: ['.'],
      description: 'Toggle page inspector',
      category: 'panels',
      action: toggleRightSide,
    },
    {
      key: '\\',
      keys: ['\\'],
      description: 'Toggle both panels (zen mode)',
      category: 'panels',
      action: toggleBothPanels,
    },
    {
      key: 'Ctrl+K',
      keys: ['k'],
      mod: true,
      description: 'Find',
      category: 'navigation',
      action: openCommandPalette,
    },
    {
      key: 'Alt+N',
      keys: ['n'],
      alt: true,
      description: 'Create new page',
      category: 'navigation',
      action: navigateToNewPage,
    },
    {
      key: '?',
      keys: ['?'],
      description: 'Show keyboard shortcuts',
      category: 'navigation',
      action: toggleShortcutsModal,
    },
    {
      key: 'Ctrl+/',
      keys: ['/'],
      mod: true,
      description: 'Show keyboard shortcuts',
      category: 'navigation',
      action: toggleShortcutsModal,
    },
    // Navigation sequences (G then X)
    {
      key: 'g p',
      keys: [],
      sequence: 'g p',
      description: 'Go to Pages',
      category: 'navigation',
      action: goToPages,
    },
    {
      key: 'g g',
      keys: [],
      sequence: 'g g',
      description: 'Go to Graph',
      category: 'navigation',
      action: goToGraph,
    },
    {
      key: 'g a',
      keys: [],
      sequence: 'g a',
      description: 'Go to AI',
      category: 'navigation',
      action: goToAi,
    },
    {
      key: 'g s',
      keys: [],
      sequence: 'g s',
      description: 'Go to Settings',
      category: 'navigation',
      action: goToSettings,
    },
    {
      key: 'g t',
      keys: [],
      sequence: 'g t',
      description: 'Go to Trash',
      category: 'navigation',
      action: goToTrash,
    },
  ], [openCommandPalette, toggleShortcutsModal, toggleTreeSidebar, toggleRightSide, toggleBothPanels, navigateToNewPage, goToPages, goToGraph, goToAi, goToSettings, goToTrash]);

  useKeyboardShortcuts(
    shortcutsModalOpen ? [] : shortcuts,
    { onSequenceChange: setPendingSequence },
  );

  // Close mobile overlays on navigation
  useEffect(() => {
    setMobileSidebarOpen(false);
    setMobileContextOpen(false);
  }, [location.pathname]);

  // A drawer hidden by the md breakpoint must not keep its old open state.
  useEffect(() => {
    if (!isMobileLayout) setMobileSidebarOpen(false);
  }, [isMobileLayout]);

  useOverlayFocusTrap(isMobileLayout && mobileSidebarOpen, mobileSidebarRef, closeMobileSidebar);
  useOverlayFocusTrap(
    isArticleRoute && isMobileLayout && mobileContextOpen,
    mobileContextRef,
    closeMobileContext,
  );

  // Reset scroll to top on every route change (use location.key so it fires
  // on every navigation, including between same-pathname routes like /pages/id1 → /pages/id2)
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTop = 0;
      requestAnimationFrame(() => {
        if (el) el.scrollTop = 0;
      });
      // Safety: ensure scroll is at 0 after PageTransition exit animation (220ms)
      const timer = setTimeout(() => {
        if (el) el.scrollTop = 0;
      }, 250);
      return () => clearTimeout(timer);
    }
  }, [location.key]);

  return (
    // AiProvider sits above the whole shell, not inside the /ai route (#1126),
    // so a conversation survives navigation instead of being torn down with
    // the page that started it. It is inert until an AI surface mounts and
    // registers as a consumer — see `retainAi` in AiContext.
    <AiProvider>
    {/* Chassis is the viewport ground. The rounded workspace card sits inset on
        the end and bottom on desktop; the compact destination icon rail is
        flush to the start edge (matching the header height). Edge-to-edge
        below `md`. Do not swap `app-chassis` for a `bg-*` utility: the inset
        padding is part of the same contract. */}
    <div data-testid="app-chassis" className="app-chassis flex h-screen flex-col overflow-hidden">
      {/* WCAG 2.4.1 Bypass Blocks (Level A): the first focusable element in the
          whole app, invisible until it earns focus. Without it a keyboard user
          who lands on an article route has to tab past the header controls and
          the full sidebar tree before reaching the document — the roving
          tabindex on the tree (sidebar-tree-keyboard.ts) fixes the tree itself,
          but this is the only way past the header on routes with no tree at all.
          It lives on the chassis, not inside the overflow-clipped shell. */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
      >
        Skip to content
      </a>
      <CommandPalette />
      <KeyboardShortcutsModal />

      {/* Mobile sidebar slide-over — chassis-level so it covers the inset
          and is not clipped by the shell's overflow:hidden. */}
      {isMobileLayout && <AnimatePresence>
        {mobileSidebarOpen && (
          <>
            {/* Backdrop */}
            <m.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2 }}
              className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[2px] md:hidden"
              onClick={closeMobileSidebar}
              aria-hidden="true"
            />
            {/* Slide-over panel */}
            <m.div
              ref={mobileSidebarRef}
              id="mobile-nav-sidebar"
              role="dialog"
              aria-modal="true"
              aria-label="Navigation menu"
              tabIndex={-1}
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ type: 'spring', stiffness: 400, damping: 35 }}
              // The sidebar inside animates to the persisted `treeSidebarWidth`,
              // which clamps at 600 — so a fixed `w-72` (288px) container let a
              // user who had widened the tree on desktop overflow the drawer on
              // a phone. Sizing the drawer to the viewport with a cap contains
              // it, and `overflow-hidden` makes that a clip rather than a
              // horizontal scroll. The sidebar itself carries `max-w-full`.
              className="fixed inset-y-0 left-0 z-50 flex w-fit max-w-[min(85vw,20rem)] overflow-hidden md:hidden"
            >
              <Suspense fallback={null}>
                {isAiRoute
                  ? <AiConversationsSidebar onNavigate={closeMobileSidebar} embedMainNav />
                  : isSettingsRoute
                    ? <SettingsSidebar onNavigate={closeMobileSidebar} embedMainNav />
                    : <SidebarTreeView onNavigate={closeMobileSidebar} embedMainNav />}
              </Suspense>
            </m.div>
          </>
        )}
      </AnimatePresence>}

      {/* Mobile page inspector — Outline, Details, and Assistant together.
          Chassis-level so it is not clipped by the shell. Mirrors the left
          nav drawer: same overlay recipe, opposite edge. */}
      <AnimatePresence>
        {isArticleRoute && isMobileLayout && mobileContextOpen && (
          <>
            <m.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2 }}
              className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[2px] md:hidden"
              onClick={closeMobileContext}
              aria-hidden="true"
            />
            <m.div
              ref={mobileContextRef}
              id="mobile-context-sidebar"
              role="dialog"
              aria-modal="true"
              aria-label="Page inspector"
              tabIndex={-1}
              initial={{ x: '100%' }}
              animate={{ x: 0 }}
              exit={{ x: '100%' }}
              transition={{ type: 'spring', stiffness: 400, damping: 35 }}
              className="fixed inset-y-0 right-0 z-50 flex w-[90vw] max-w-[24rem] flex-col overflow-hidden md:hidden"
            >
              <Suspense fallback={null}>
                <ArticleRightPane
                  inspectorViewRequest={inspectorViewRequest}
                  presentation="sheet"
                  onRequestClose={closeMobileContext}
                />
              </Suspense>
            </m.div>
          </>
        )}
      </AnimatePresence>

      {/* Header continues the chassis colour across the top edge, completing
          the same outer frame visible on the left, right and bottom. It sits
          outside the brighter workspace card. Height is --app-header-height
          so the side inset can grow without stretching this band. */}
      <header className="app-header relative z-10 flex shrink-0 items-center justify-between px-3 md:pl-0">
        <div className="flex min-w-0 items-center gap-3">
          {/* Mobile hamburger — opens sidebar slide-over */}
          <button
            type="button"
            onClick={() => {
              setMobileContextOpen(false);
              setMobileSidebarOpen((v) => !v);
            }}
            className="nm-icon-button md:hidden"
            aria-label={mobileSidebarOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-expanded={mobileSidebarOpen}
            aria-controls="mobile-nav-sidebar"
          >
            {mobileSidebarOpen ? <X size={18} /> : <Menu size={18} />}
          </button>

          {/* Full horizontal lockup (Q-tile + Compendiq wordmark); on desktop the
              Q-tile centers inside the --app-nav-rail-width column directly above
              the left rail icons (Pages / AI / Graph) and the wordmark aligns
              flush with the left border of the workspace card. */}
          <Link
            to="/"
            aria-label="Compendiq home"
            data-testid="header-chassis-slot"
            className="flex items-center gap-2 rounded-md text-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:gap-0"
          >
            <span className="flex shrink-0 items-center justify-center md:w-[var(--app-nav-rail-width)]">
              <LogoMark className="size-7 shrink-0" title="Compendiq" />
            </span>
            <LogoWordmark className="h-7 w-auto shrink-0" />
          </Link>
        </div>
        <div className="ml-auto flex min-w-0 items-center justify-end gap-1">
          {isArticleRoute && isMobileLayout && (
            <button
              type="button"
              onClick={toggleMobileContext}
              className="nm-icon-button"
              aria-label={mobileContextOpen ? 'Close page inspector' : 'Open page inspector'}
              aria-expanded={mobileContextOpen}
              aria-controls="mobile-context-sidebar"
            >
              {mobileContextOpen ? <X size={18} /> : <ListTree size={18} />}
            </button>
          )}
          <HeaderSessionCluster />
        </div>
      </header>

      {/* Service status & notification banners — streamlined compact container */}
      <div className="shrink-0 space-y-1 px-3">
        {/* #2182: the sign-out-did-not-complete state; first, because the
            user is acting on it. Its status node is always mounted. */}
        <SignOutIncompleteNotice />
        <GuideReplayNotice key={guideSession?.id} />
        <ServiceStatus />
        <TrialBanner />
      </div>

      {/* No overflow clip here or on panel-wrapper: the workspace card clips
          its own content, and its box-shadow must reach the chassis margin.
          app-chassis (h-screen, overflow-hidden) still stops page scroll. */}
      <div data-testid="app-shell" className="app-shell flex min-h-0 flex-1">
      <MainNavChassisRail />
      <div
        data-testid="panel-wrapper"
        className="flex min-h-0 min-w-0 flex-1"
      >
        <div data-testid="app-workspace" className="app-workspace flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {/* Route sidebar (page tree, AI conversations, or settings nav) lives
              inside the workspace card on --app-sidebar-bg (slightly darker
              than <main>), separated by a subtle 1px border-right. */}
          {!isMobileLayout && (
            <Suspense fallback={null}>
              {isAiRoute
                ? <AiConversationsSidebar embedMainNav={false} />
                : isSettingsRoute
                  ? <SettingsSidebar embedMainNav={false} />
                  : <SidebarTreeView embedMainNav={false} />}
            </Suspense>
          )}
          <main
            id="main-content"
            // Not natively focusable — the skip link above targets this id and
            // needs an explicit tabIndex to accept programmatic focus at all.
            tabIndex={-1}
            className="app-content-pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden focus:outline-none"
          >
            <div
              ref={scrollContainerRef}
              data-scroll-container
              className={cn(
                'flex min-h-0 flex-1 flex-col',
                // Article view owns its own scroller below the 48px strip, and
                // the Library owns its own scroller above the fixed bottom
                // status bar, so the workspace scrollbar cannot sit beside
                // either chrome band. Other routes keep this container as the
                // page scroller.
                isArticleRoute || isLibraryRoute
                  ? 'overflow-hidden'
                  : 'overflow-y-auto px-4 pb-5 pt-5 sm:px-6 [scrollbar-gutter:stable]',
              )}
            >
              <PageTransition>
                {/* flex flex-1 flex-col so pages that opt in (e.g. /ai) can use
                    flex-1 on a child to fill the available scroll height
                    without resorting to a `calc(100vh - chrome)` magic number.
                    Pages that don't opt in render with natural flow as before.

                    min-h-0 is one link of a four-link chain (#1218): a flex
                    item's automatic minimum size refuses to shrink below its
                    content, so this wrapper alone kept /ai's column growing to
                    its content and left this scroll container — not the
                    message pane — as the thing that scrolls. The chain is
                    scroll container -> PageTransition -> this wrapper ->
                    AiAssistantPage's page root -> the pane's own scroller;
                    every link is load-bearing, three of four fixes nothing.
                    It stays out of the max-width ternary on purpose: a link
                    that only holds on one route is not a link. Guarded by name
                    in `src/ai-scroll-chain.test.ts`.

                    Two measured side effects.

                    (1) On every route that does NOT cap its own height, the
                    content now overflows this clamped box with
                    `overflow: visible` instead of sizing it, and a scroll
                    container's end padding is not part of the scrollable
                    overflow an overflowing descendant contributes. The `pb-5`
                    below is therefore unreachable at the scroll end: the loss
                    is exactly -20px, always, on every long page. What is left
                    is whatever trailing space the last element carries itself,
                    so it is shape-dependent — 36px becomes 16px where the page
                    body has its own py-4, and on the `space-y-6` routes
                    (`/`, `/trash`, `/admin/analytics`), where a space-y stack
                    puts no margin after its last child, 20px becomes 0 and the
                    last row sits flush on the clip edge. Scrolling,
                    reachability of the last element and #1186's toolbar mask
                    are unchanged. Restoring it means moving or re-scoping this
                    container's padding, which is shared by every route —
                    rejected in #1218 as route-wide collateral for a
                    page-specific bug.

                    (2) The clamp propagates only into routes that cap their
                    own height — /ai (flex-1 chain) and /graph (h-full) — and
                    inside those, a cross-axis-stretched box with a visible
                    border and no overflow paints its excess content straight
                    past that border. All three such boxes handle it: /ai's
                    message pane scrolls, GraphPage's canvas is
                    overflow-hidden, and its filter sidebar became
                    overflow-y-auto in #1218 (it spilled 39px at 1440x560
                    before). A new one is the thing to check when adding a
                    height-capping page. */}
                <div className={cn('mx-auto flex w-full min-h-0 flex-1 flex-col', isSettingsRoute || isArticleRoute || isLibraryRoute ? 'max-w-none' : 'max-w-7xl')}>
                  {children}
                </div>
              </PageTransition>
            </div>
          </main>

          {/* Attached right panel. Lives inside the workspace card,
              attached to the main area, separated by a 1px border. */}
          {isArticleRoute && !isMobileLayout && (
            <Suspense fallback={null}>
              <ArticleRightPane inspectorViewRequest={inspectorViewRequest} />
            </Suspense>
          )}
        </div>
      </div>
      </div>

      {/* Pending sequence indicator (bottom-right) */}
      <AnimatePresence>
        {pendingSequence && (
          <m.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{ duration: 0.15 }}
            className="fixed bottom-4 right-4 z-50 flex items-center gap-1.5 nm-popover-glass px-3 py-1.5"
            role="status"
            aria-live="polite"
          >
            <kbd className="inline-flex h-5 min-w-[20px] items-center justify-center rounded border border-border bg-muted px-1.5 text-xs font-medium text-muted-foreground">
              {pendingSequence.toUpperCase()}
            </kbd>
            <span className="text-xs text-muted-foreground">...</span>
          </m.div>
        )}
      </AnimatePresence>
    </div>
    </AiProvider>
  );
}
