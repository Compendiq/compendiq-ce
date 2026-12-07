import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LazyMotion, domAnimation } from 'framer-motion';
import { AppLayout } from './AppLayout';
import { useAiContext } from '../../../features/ai/AiContext';
import { useCommandPaletteStore } from '../../../stores/command-palette-store';
import { useUiStore } from '../../../stores/ui-store';
import { useAiDockStore } from '../../../stores/ai-dock-store';
import { useAuthStore } from '../../../stores/auth-store';
import { dismissSignOutNotice, requestSignOut } from '../../../stores/sign-out-incomplete-store';
import { ApiError } from '../../lib/api';
import * as keyboardShortcutsModule from '../../hooks/use-keyboard-shortcuts';

// The sign-out request of the notice test below: refused with the marked 503.
vi.mock('../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  logoutApi: vi.fn(() => Promise.reject(new ApiError(503, 'Sign-out did not complete.', 'logout_busy'))),
}));

// Mock SidebarTreeView to isolate AppLayout tests. It renders a couple of
// focusable controls so the mobile slide-over focus-trap can be exercised.
vi.mock('./SidebarTreeView', () => ({
  SidebarTreeView: ({
    onNavigate: _onNavigate,
  }: {
    onNavigate?: () => void;
  }) => (
    <nav data-testid="sidebar-tree-view">
      <a href="/pages/first">First page</a>
      <a href="/pages/second">Second page</a>
      <button type="button">Sidebar action</button>
    </nav>
  ),
}));

vi.mock('../article/ArticleRightPane', () => ({
  ArticleRightPane: ({
    inspectorViewRequest,
    presentation,
    onRequestClose,
  }: {
    inspectorViewRequest?: { view: string; requestId: number } | null;
    presentation?: 'rail' | 'sheet';
    onRequestClose?: () => void;
  }) => (
    <div
      data-testid="article-right-pane"
      data-inspector-view={inspectorViewRequest?.view ?? ''}
      data-presentation={presentation ?? 'rail'}
    >
      Article Right Pane
      {onRequestClose && (
        <button type="button" onClick={onRequestClose}>
          Close inspector
        </button>
      )}
    </div>
  ),
}));

vi.mock('./CommandPalette', () => ({
  CommandPalette: () => null,
}));

vi.mock('../badges/ServiceStatus', () => ({
  ServiceStatus: () => null,
}));

vi.mock('./ThemeToggle', () => ({
  ThemeToggle: () => <div data-testid="theme-toggle" />,
}));

vi.mock('./NotificationBell', () => ({
  NotificationBell: () => <div data-testid="notification-bell" />,
}));

vi.mock('./UserMenu', () => ({
  UserMenu: () => <button type="button" data-testid="user-menu">Account</button>,
}));

// AppLayout only needs the breakpoint decision in these tests. Keep it
// synchronous so shortcut-hook spies are not invalidated by a post-mount
// media-query subscription update; the hook itself has dedicated tests.
vi.mock('../../hooks/use-media-query', () => ({
  useMediaQuery: () => window.innerWidth >= 768 && window.innerWidth <= 1439,
  useIsMobileLayout: () => window.innerWidth < 768,
  useIsDockWideLayout: () => window.innerWidth >= 1100,
  useIsInspectorWideLayout: () => window.innerWidth >= 1280,
  MD_QUERY: '(min-width: 768px)',
  DOCK_WIDE_QUERY: '(min-width: 1100px)',
  INSPECTOR_WIDE_QUERY: '(min-width: 1280px)',
}));

function createWrapper(initialPath = '/') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[initialPath]}>
          <LazyMotion features={domAnimation}>
            {children}
          </LazyMotion>
        </MemoryRouter>
      </QueryClientProvider>
    );
  };
}

describe('AppLayout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCommandPaletteStore.setState({ isOpen: false });
    useAiDockStore.setState({ open: false });
    useUiStore.setState({
      treeSidebarCollapsed: false,
      articleSidebarCollapsed: false,
    });
    window.innerWidth = 1024;
    // jsdom does not implement Element.scrollTo — stub it so the scroll-reset
    // useEffect in AppLayout does not throw
    Element.prototype.scrollTo = vi.fn();
    // The conversations pane mounts on every AI route (#1361) and consumes
    // AiContext, which wakes AiProvider — so any test rendering /ai now issues
    // requests. Answer them here, at the network boundary, once for the suite;
    // tests that assert on requests read this same spy rather than layering a
    // second one over it.
    //
    // `/ai/c/:id` additionally makes AiProvider's own route effect fetch that
    // one conversation (`GET /llm/conversations/:id`) to hydrate its thread —
    // independent of whether the pane is mounted. That response is read as a
    // ConversationDetail (`.messages.filter(...)` runs on it unconditionally),
    // so the list shape alone crashes that route; branch on the URL so both
    // shapes are answered correctly.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (/\/llm\/conversations\/[^/?]+$/.test(url)) {
        return new Response(
          JSON.stringify({
            id: 'stub-conversation',
            title: 'Stub conversation',
            titleSource: 'question',
            model: 'stub-model',
            pageId: null,
            pageTitle: null,
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            messages: [],
            historyTruncated: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps destination tabs out of the top header and renders them in the left icon rail', () => {
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    const header = document.querySelector('header')!;
    expect(header.querySelector('a[href="/"]')).toBeInTheDocument(); // Logo home link
    expect(header.querySelector('a[href="/ai"]')).toBeNull();
    expect(header.querySelector('a[href="/graph"]')).toBeNull();
    expect(screen.queryByTestId('main-nav-header')).toBeNull();

    const chassisRail = screen.getByTestId('main-nav-chassis');
    expect(chassisRail.querySelector('a[href="/"]')).toBeInTheDocument();
    expect(chassisRail.querySelector('a[href="/ai"]')).toBeInTheDocument();
    expect(chassisRail.querySelector('a[href="/graph"]')).toBeInTheDocument();
  });

  it('does not put a route title in the header', () => {
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/ai') },
    );
    const header = document.querySelector('header')!;
    expect(header.querySelector('h1')).toBeNull();
  });

  it('keeps route titles out of the header', () => {
    render(
      <AppLayout>
        <div id="from-page" />
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    expect(document.querySelector('header h1')).toBeNull();
  });

  it('renders app logo in top header bar on all routes', () => {
    const { unmount } = render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    // Logo SVG (role="img" with aria-label) is always in the top header bar
    expect(screen.getByRole('img', { name: 'Compendiq' })).toBeInTheDocument();
    unmount();

    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/ai') },
    );
    expect(screen.getByRole('img', { name: 'Compendiq' })).toBeInTheDocument();
  });

  it('header sits on the chassis grey, outside the brighter workspace card', async () => {
    render(
      <AppLayout>
        <div>article</div>
      </AppLayout>,
      { wrapper: createWrapper('/pages/123') },
    );
    const chassis = screen.getByTestId('app-chassis');
    const shell = screen.getByTestId('app-shell');
    const workspace = screen.getByTestId('app-workspace');
    expect(chassis.className).toContain('flex-col');
    expect(shell.parentElement).toBe(chassis);

    const header = chassis.querySelector('header');
    expect(header).toBeTruthy();
    expect(workspace.contains(header!)).toBe(false);
    expect(workspace.contains(await screen.findByTestId('article-right-pane'))).toBe(true);
    expect(header!.contains(screen.getByTestId('header-session-cluster'))).toBe(true);
  });

  it('puts icon-only primary destinations on the chassis rail outside the workspace card', () => {
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    const chassisRail = screen.getByTestId('main-nav-chassis');
    expect(chassisRail).toHaveAccessibleName('Main navigation');
    expect(screen.getByTestId('app-workspace').contains(chassisRail)).toBe(false);
    const pages = within(chassisRail).getByRole('link', { name: 'Pages' });
    const ai = within(chassisRail).getByRole('link', { name: 'AI chat, full page' });
    const graph = within(chassisRail).getByRole('link', { name: 'Graph' });
    expect(pages).toHaveAttribute('aria-current', 'page');
    expect(pages.textContent).toBe('');
    expect(ai.textContent).toBe('');
    expect(graph.textContent).toBe('');
    expect(screen.queryByTestId('main-nav-header')).toBeNull();
    const shell = screen.getByTestId('app-shell');
    expect(shell.className).not.toMatch(/\bgap-/);
    expect(screen.getByTestId('panel-wrapper').className).not.toMatch(/\bml-2\b/);
    const logo = screen.getByTestId('header-chassis-slot');
    expect(logo).toBeInTheDocument();
    expect(logo.innerHTML).toContain('md:w-[var(--app-nav-rail-width)]');
    expect(screen.getByLabelText('Compendiq home')).toBeInTheDocument();
  });

  it('keeps the command palette out of persistent header chrome', () => {
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/ai') },
    );
    const header = document.querySelector('header')!;
    expect(header.querySelector('[data-testid="header-find"]')).toBeNull();
    expect(header.querySelector('[data-testid="header-session-cluster"]')).toBeTruthy();
  });

  it('separates route content from the surrounding workspace chrome', () => {
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );

    expect(document.getElementById('main-content')).toHaveClass('app-content-pane');
  });

  it('keeps session chrome in the header landmark', () => {
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/ai') },
    );
    const header = document.querySelector('header')!;
    expect(header.querySelector('[data-testid="header-session-cluster"]')).toBeTruthy();
    expect(header.querySelector('[data-testid="theme-toggle"]')).toBeTruthy();
    expect(header.querySelector('[data-testid="notification-bell"]')).toBeTruthy();
    expect(header.querySelector('[data-testid="user-menu"]')).toBeTruthy();
  });

  it('registers Cmd/Ctrl+K to open the command palette', () => {
    let captured: keyboardShortcutsModule.ShortcutDefinition[] = [];
    vi.spyOn(keyboardShortcutsModule, 'useKeyboardShortcuts').mockImplementation((shortcuts) => {
      captured = shortcuts;
    });
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    const search = captured.find((s) => s.keys.includes('k') && s.mod);
    expect(search).toBeTruthy();
    expect(search!.key).toBe('Ctrl+K');
    useCommandPaletteStore.setState({ isOpen: false });
    search!.action();
    expect(useCommandPaletteStore.getState().isOpen).toBe(true);
  });

  it('mobile slide-over exposes dialog semantics and closes on Escape', async () => {
    window.innerWidth = 390;
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );

    // Open the slide-over via the hamburger toggle.
    fireEvent.click(screen.getByLabelText('Open navigation menu'));

    const slideOver = screen.getByRole('dialog', { name: 'Navigation menu' });
    expect(slideOver).toHaveAttribute('aria-modal', 'true');

    // Escape must dismiss it (AnimatePresence exit defers the unmount).
    fireEvent.keyDown(slideOver, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Navigation menu' })).not.toBeInTheDocument();
    });
  });

  it('mobile slide-over moves focus inside on open, traps Tab, and restores focus on close', async () => {
    window.innerWidth = 390;
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );

    // Focus the hamburger the way a keyboard user would before activating it,
    // so we can assert focus is restored here after the slide-over closes.
    const toggle = screen.getByLabelText('Open navigation menu');
    toggle.focus();
    expect(document.activeElement).toBe(toggle);

    fireEvent.click(toggle);
    const slideOver = screen.getByRole('dialog', { name: 'Navigation menu' });

    // Focus must move into the slide-over on open (not left on the trigger).
    await waitFor(() => {
      expect(slideOver.contains(document.activeElement)).toBe(true);
    });

    const focusables = [
      ...within(slideOver).getAllByRole('link'),
      ...within(slideOver).getAllByRole('button'),
    ] as HTMLElement[];
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    expect(focusables.length).toBeGreaterThan(1);

    // Tab from the last focusable wraps back to the first (contained).
    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    // Shift+Tab from the first focusable wraps to the last (contained).
    first.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);

    // Closing restores focus to the element that opened the slide-over.
    fireEvent.keyDown(slideOver, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Navigation menu' })).not.toBeInTheDocument();
    });
    expect(document.activeElement).toBe(toggle);
  });

  it('releases the navigation trap and resets the drawer when leaving mobile', async () => {
    window.innerWidth = 390;
    const { rerender } = render(
      <AppLayout><button type="button">Outside control</button></AppLayout>,
      { wrapper: createWrapper('/') },
    );
    fireEvent.click(screen.getByLabelText('Open navigation menu'));
    expect(screen.getByRole('dialog', { name: 'Navigation menu' })).toBeInTheDocument();

    window.innerWidth = 1024;
    rerender(<AppLayout><button type="button">Outside control</button></AppLayout>);
    const outside = screen.getByRole('button', { name: 'Outside control' });
    outside.focus();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    document.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(false);
    const shiftTab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(shiftTab);
    expect(shiftTab.defaultPrevented).toBe(false);

    window.innerWidth = 390;
    rerender(<AppLayout><button type="button">Outside control</button></AppLayout>);
    expect(screen.getByLabelText('Open navigation menu')).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Navigation menu' })).not.toBeInTheDocument();
    });
  });

  it('shows the tree sidebar on /pages, swaps to the settings sidebar on /settings', async () => {
    // Pages root — Pages tree visible
    const { unmount } = render(
      <AppLayout>
        <div>page content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    expect(screen.getByTestId('sidebar-tree-view')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-sidebar')).not.toBeInTheDocument();
    unmount();

    // Settings route — Pages tree replaced by SettingsSidebar so the main
    // nav strip stays visible alongside the Settings section nav.
    render(
      <AppLayout>
        <div>settings</div>
      </AppLayout>,
      { wrapper: createWrapper('/settings') },
    );
    expect(screen.queryByTestId('sidebar-tree-view')).not.toBeInTheDocument();
    expect(await screen.findByTestId('settings-sidebar')).toBeInTheDocument();
  });

  // #1361: the Pages tree leaves /ai entirely. Page navigation there is the
  // command palette and the Pages tab of MainNavStrip; the rail is the
  // conversation history, mirroring what /settings already does.
  it('swaps the tree for the conversations pane on /ai and /ai/c/:id', async () => {
    const { unmount } = render(
      <AppLayout>
        <div>ai page</div>
      </AppLayout>,
      { wrapper: createWrapper('/ai') },
    );
    expect(await screen.findByTestId('ai-conversations-sidebar')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-tree-view')).not.toBeInTheDocument();
    expect(screen.queryByTestId('settings-sidebar')).not.toBeInTheDocument();
    unmount();

    render(
      <AppLayout>
        <div>one conversation</div>
      </AppLayout>,
      { wrapper: createWrapper('/ai/c/11111111-1111-4111-8111-111111111111') },
    );
    expect(await screen.findByTestId('ai-conversations-sidebar')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-tree-view')).not.toBeInTheDocument();
  });

  it('puts the pane in the mobile drawer and closes it on a New chat tap', async () => {
    window.innerWidth = 390;
    render(
      <AppLayout>
        <div>ai page</div>
      </AppLayout>,
      { wrapper: createWrapper('/ai') },
    );

    fireEvent.click(screen.getByLabelText('Open navigation menu'));
    const drawer = await screen.findByRole('dialog', { name: 'Navigation menu' });
    expect(within(drawer).getByTestId('ai-conversations-sidebar')).toBeInTheDocument();

    // New chat on /ai does not change the pathname, so only the pane's own
    // onNavigate can close the drawer — the discriminating half of the
    // "every row and New chat call onNavigate" rule.
    fireEvent.click(within(drawer).getByTestId('conversations-new-chat'));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Navigation menu' })).not.toBeInTheDocument();
    });
  });

  it('fetches the conversation list once on /ai and never on /pages/:id', async () => {
    const fetchSpy = vi.mocked(globalThis.fetch);
    const listCalls = () =>
      fetchSpy.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/llm/conversations'));

    fetchSpy.mockClear();
    const { unmount } = render(
      <AppLayout>
        <div>ai page</div>
      </AppLayout>,
      { wrapper: createWrapper('/ai') },
    );
    await screen.findByTestId('ai-conversations-sidebar');
    await waitFor(() => expect(listCalls()).toHaveLength(1));
    unmount();

    fetchSpy.mockClear();
    render(
      <AppLayout>
        <div>just a page</div>
      </AppLayout>,
      { wrapper: createWrapper('/pages/abc') },
    );
    await waitFor(() => expect(screen.getByText('just a page')).toBeInTheDocument());
    expect(listCalls()).toEqual([]);
  });

  it('shows tree sidebar on /pages/:id route', () => {
    render(
      <AppLayout>
        <div>page detail</div>
      </AppLayout>,
      { wrapper: createWrapper('/pages/123') },
    );
    expect(screen.getByTestId('sidebar-tree-view')).toBeInTheDocument();
  });

  it('renders children content', () => {
    render(
      <AppLayout>
        <div>test content here</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    expect(screen.getByText('test content here')).toBeInTheDocument();
  });

  it('shows article right pane on /pages/:id route', () => {
    render(
      <AppLayout>
        <div>article</div>
      </AppLayout>,
      { wrapper: createWrapper('/pages/123') },
    );
    expect(screen.getByTestId('article-right-pane')).toBeInTheDocument();
  });

  // WCAG 2.4.1 Bypass Blocks (Level A): a keyboard user with no route-level
  // tree (e.g. /ai, /graph, /settings) had no way past the header at all.
  it('renders a skip link as the first focusable element, targeting the main content region', () => {
    render(
      <AppLayout>
        <div>page body</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    const skipLink = screen.getByText('Skip to content');
    expect(skipLink.tagName).toBe('A');
    expect(skipLink.getAttribute('href')).toBe('#main-content');

    const main = document.getElementById('main-content');
    expect(main).not.toBeNull();
    expect(main!.tagName).toBe('MAIN');
    expect(main!.getAttribute('tabindex')).toBe('-1');
  });

  it('gives the skip link\'s target real DOM focusability so activating it actually moves focus', () => {
    render(
      <AppLayout>
        <div>page body</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    const main = document.getElementById('main-content')!;
    main.focus();
    expect(document.activeElement).toBe(main);
  });

  it('does not render a layout preset selector in the shell', () => {
    render(
      <AppLayout>
        <div>article</div>
      </AppLayout>,
      { wrapper: createWrapper('/pages/123') },
    );
    expect(screen.queryByRole('button', { name: 'Layout presets' })).not.toBeInTheDocument();
  });

  it('treats the create form as an article route with side panel', () => {
    render(
      <AppLayout>
        <div>new page</div>
      </AppLayout>,
      { wrapper: createWrapper('/pages/new') },
    );
    expect(screen.getByTestId('article-right-pane')).toBeInTheDocument();
  });


  it('does not force-collapse the tree when the inspector is open at laptop widths', () => {
    window.innerWidth = 900;
    useUiStore.setState({ treeSidebarCollapsed: false, articleSidebarCollapsed: false });
    render(
      <AppLayout>
        <div>article</div>
      </AppLayout>,
      { wrapper: createWrapper('/pages/123') },
    );

    expect(screen.getByTestId('sidebar-tree-view')).toBeInTheDocument();
    expect(useUiStore.getState().treeSidebarCollapsed).toBe(false);
    expect(screen.getByTestId('article-right-pane')).toBeInTheDocument();
  });

  it('hides article right pane on non-article routes', () => {
    render(
      <AppLayout>
        <div>ai page</div>
      </AppLayout>,
      { wrapper: createWrapper('/ai') },
    );
    expect(screen.queryByTestId('article-right-pane')).not.toBeInTheDocument();
  });

  it('hides article right pane on root route', () => {
    render(
      <AppLayout>
        <div>pages</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    expect(screen.queryByTestId('article-right-pane')).not.toBeInTheDocument();
  });

  it('has exactly one scroll container (data-scroll-container) to prevent duplicate scrollbars', () => {
    const { container } = render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/trash') },
    );
    const scrollContainers = container.querySelectorAll('[data-scroll-container]');
    expect(scrollContainers).toHaveLength(1);

    const scrollEl = scrollContainers[0] as HTMLElement;
    expect(scrollEl.className).toContain('overflow-y-auto');
  });

  it('delegates scrolling to the Library route so its bottom status bar stays fixed', () => {
    const { container } = render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    const scrollEl = container.querySelector('[data-scroll-container]') as HTMLElement;
    expect(scrollEl.className).toContain('overflow-hidden');
  });

  it('stops outer scrolling at the chassis without clipping the workspace shadow', () => {
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    const chassis = screen.getByTestId('app-chassis');
    expect(chassis.className).toContain('overflow-hidden');
    expect(chassis.className).toContain('h-screen');
    // The workspace card's box-shadow reaches into the chassis margin; a clip
    // on either ancestor between them cuts it off on every side.
    expect(screen.getByTestId('app-shell').className).not.toContain('overflow-hidden');
    expect(screen.getByTestId('panel-wrapper').className).not.toContain('overflow-hidden');
    expect(screen.getByTestId('app-workspace').className).toContain('overflow-hidden');
  });

  it('panel wrapper is edge-to-edge (no padding) for flat chrome layout', () => {
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    const panelWrapper = screen.getByTestId('panel-wrapper');
    // Was p-3 + gap-2.5 in the v0.4-early floating-chrome layout. The
    // inset shell's rail gutter is a CSS variable on article routes, not
    // those retired magic classes.
    expect(panelWrapper.className).not.toContain('p-3');
    expect(panelWrapper.className).not.toContain('gap-2.5');
  });

  it('mounts the icon rail on the chassis, and the route sidebar, main content, and inspector inside the workspace card', async () => {
    const { unmount } = render(
      <AppLayout>
        <div>article</div>
      </AppLayout>,
      { wrapper: createWrapper('/pages/123') },
    );
    const workspace = screen.getByTestId('app-workspace');
    const chassisRail = screen.getByTestId('main-nav-chassis');
    const treeSidebar = screen.getByTestId('sidebar-tree-view');
    const pane = screen.getByTestId('article-right-pane');
    const main = document.getElementById('main-content')!;
    expect(workspace.contains(chassisRail)).toBe(false);
    expect(chassisRail.contains(treeSidebar)).toBe(false);
    expect(workspace.contains(treeSidebar)).toBe(true);
    expect(workspace.contains(main)).toBe(true);
    expect(workspace.contains(pane)).toBe(true);
    expect(treeSidebar.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    unmount();

    const { unmount: unmountAi } = render(
      <AppLayout>
        <div>ai</div>
      </AppLayout>,
      { wrapper: createWrapper('/ai') },
    );
    const aiSidebar = await screen.findByTestId('ai-conversations-sidebar');
    const aiWorkspace = screen.getByTestId('app-workspace');
    const aiMain = document.getElementById('main-content')!;
    expect(aiWorkspace.contains(aiSidebar)).toBe(true);
    expect(aiSidebar.compareDocumentPosition(aiMain) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    unmountAi();

    render(
      <AppLayout>
        <div>settings</div>
      </AppLayout>,
      { wrapper: createWrapper('/settings') },
    );
    const settingsSidebar = screen.getByTestId('settings-sidebar');
    const settingsWorkspace = screen.getByTestId('app-workspace');
    const settingsMain = document.getElementById('main-content')!;
    expect(settingsWorkspace.contains(settingsSidebar)).toBe(true);
    expect(settingsSidebar.compareDocumentPosition(settingsMain) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('mounts the inspector only on article routes', () => {
    const { unmount } = render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    expect(screen.getByTestId('app-workspace')).toBeInTheDocument();
    expect(screen.queryByTestId('article-right-pane')).not.toBeInTheDocument();
    unmount();

    render(
      <AppLayout>
        <div>article</div>
      </AppLayout>,
      { wrapper: createWrapper('/pages/123') },
    );
    expect(screen.getByTestId('article-right-pane')).toBeInTheDocument();
    expect(screen.getByTestId('app-workspace').contains(screen.getByTestId('article-right-pane'))).toBe(true);
  });

  it('has mobile sidebar toggle button', () => {
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    expect(screen.getByLabelText('Open navigation menu')).toBeInTheDocument();
  });

  it('does not have sidebar toggle button in header (moved to sidebar panel)', () => {
    useUiStore.setState({ treeSidebarCollapsed: false });
    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );
    const header = document.querySelector('header');
    expect(header).toBeTruthy();
    // Toggle button should not exist in the header — it lives in SidebarTreeView now
    expect(header!.querySelector('[aria-label="Collapse sidebar"]')).toBeNull();
    expect(header!.querySelector('[aria-label="Expand sidebar"]')).toBeNull();
  });



  describe('the `.` shortcut', () => {
    function captureShortcuts(path: string) {
      let captured: keyboardShortcutsModule.ShortcutDefinition[] = [];
      vi.spyOn(keyboardShortcutsModule, 'useKeyboardShortcuts').mockImplementation((shortcuts) => {
        captured = shortcuts;
      });
      render(<AppLayout><div>content</div></AppLayout>, { wrapper: createWrapper(path) });
      return () => captured.find((s) => s.key === '.')!;
    }

    it('opens the page inspector sheet below md', () => {
      window.innerWidth = 500;
      const dotShortcut = captureShortcuts('/pages/page-1');

      expect(screen.queryByRole('dialog', { name: 'Page inspector' })).not.toBeInTheDocument();
      act(() => dotShortcut().action());
      expect(screen.getByRole('dialog', { name: 'Page inspector' })).toBeInTheDocument();
      expect(screen.getByTestId('article-right-pane')).toHaveAttribute(
        'data-presentation',
        'sheet',
      );
    });

    it('closes the page inspector sheet when it is already open', async () => {
      window.innerWidth = 500;
      const dotShortcut = captureShortcuts('/pages/page-1');

      act(() => dotShortcut().action());
      expect(screen.getByRole('dialog', { name: 'Page inspector' })).toBeInTheDocument();
      act(() => dotShortcut().action());
      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: 'Page inspector' })).not.toBeInTheDocument();
      });
    });

    it('still toggles the article pane at md and up', () => {
      window.innerWidth = 1440;
      const dotShortcut = captureShortcuts('/pages/page-1');

      act(() => dotShortcut().action());

      expect(useUiStore.getState().articleSidebarCollapsed).toBe(true);
    });

    it('toggles the laptop expand flag below xl instead of the wide persist', () => {
      window.innerWidth = 1024;
      useUiStore.setState({ articleSidebarLaptopExpanded: false });
      const dotShortcut = captureShortcuts('/pages/page-1');

      act(() => dotShortcut().action());

      expect(useUiStore.getState().articleSidebarLaptopExpanded).toBe(true);
      expect(useUiStore.getState().articleSidebarCollapsed).toBe(false);
    });

    it('leaves the pane toggle alone off article routes', () => {
      useAiDockStore.setState({ open: true });
      const dotShortcut = captureShortcuts('/');

      act(() => dotShortcut().action());

      expect(useAiDockStore.getState().open).toBe(true);
      expect(useUiStore.getState().articleSidebarCollapsed).toBe(true);
    });
  });

  it('does not register an Escape shortcut (Radix Dialog handles Escape natively)', () => {
    // Spy on the hook to capture the shortcuts array passed from AppLayout
    let capturedShortcuts: keyboardShortcutsModule.ShortcutDefinition[] = [];
    const spy = vi.spyOn(keyboardShortcutsModule, 'useKeyboardShortcuts').mockImplementation((shortcuts) => {
      capturedShortcuts = shortcuts;
    });

    render(
      <AppLayout>
        <div>content</div>
      </AppLayout>,
      { wrapper: createWrapper('/') },
    );

    // The shortcuts array should NOT contain an Escape entry — Radix Dialog
    // in KeyboardShortcutsModal handles Escape via onOpenChange natively.
    const escapeShortcut = capturedShortcuts.find(
      (s) => s.keys.includes('Escape') || s.key === 'Escape',
    );
    expect(escapeShortcut).toBeUndefined();

    spy.mockRestore();
  });

  // AiProvider was hoisted out of the /ai route into the shell (#1126) so a
  // conversation outlives navigation. Mounting it on every route only works if
  // it does nothing at all until an AI surface asks for it.
  describe('AI provider (#1126)', () => {
    /** Renders the page id the provider resolved — proves the context exists. */
    function AiConsumerProbe() {
      const { pageId } = useAiContext();
      return <span data-testid="ai-consumer">{pageId ?? 'no page'}</span>;
    }

    /**
     * The suite-wide beforeEach already answers every request. Reuse that spy —
     * two layers of fetch mocks would disagree about which one recorded a call.
     */
    function spyOnFetch() {
      const spy = vi.mocked(globalThis.fetch);
      spy.mockClear();
      return spy;
    }

    /** Requests only the AI provider issues. */
    function aiRequests(spy: ReturnType<typeof spyOnFetch>): string[] {
      return spy.mock.calls
        .map((call) => String(call[0]))
        .filter((url) => /\/(llm|ollama|embeddings)\//.test(url));
    }

    it('provides the AI context to the whole shell', () => {
      render(
        <AppLayout>
          <AiConsumerProbe />
        </AppLayout>,
        { wrapper: createWrapper('/pages/abc') },
      );
      // Resolved from the article route, without a ?pageId= search param.
      expect(screen.getByTestId('ai-consumer')).toHaveTextContent('abc');
    });

    it('issues no AI requests on a route with no AI surface mounted', async () => {
      const fetchSpy = spyOnFetch();
      render(
        <AppLayout>
          <div>just a page</div>
        </AppLayout>,
        { wrapper: createWrapper('/pages/abc') },
      );

      await waitFor(() => {
        expect(screen.getByText('just a page')).toBeInTheDocument();
      });
      expect(aiRequests(fetchSpy)).toEqual([]);

      fetchSpy.mockRestore();
    });

    it('issues them once an AI surface mounts (control for the assertion above)', async () => {
      const fetchSpy = spyOnFetch();
      render(
        <AppLayout>
          <AiConsumerProbe />
        </AppLayout>,
        { wrapper: createWrapper('/pages/abc') },
      );

      await waitFor(() => {
        expect(aiRequests(fetchSpy).length).toBeGreaterThan(0);
      });

      fetchSpy.mockRestore();
    });

    // Consumer registration is a mount effect, and StrictMode runs it
    // mount -> cleanup -> mount. Both the gate and the wake-up have to survive
    // that; the app renders under StrictMode in development.
    it('holds the gate under StrictMode double-invoked effects', async () => {
      const inertSpy = spyOnFetch();
      const { unmount } = render(
        <StrictMode>
          <AppLayout>
            <div>just a page</div>
          </AppLayout>
        </StrictMode>,
        { wrapper: createWrapper('/pages/abc') },
      );
      await waitFor(() => {
        expect(screen.getByText('just a page')).toBeInTheDocument();
      });
      expect(aiRequests(inertSpy)).toEqual([]);
      unmount();

      // spyOnFetch() below reuses the same shared spy and clears its call
      // log itself — mockRestore() here would tear down the suite-wide fetch
      // mock installed in beforeEach, leaving the next spyOnFetch() call with
      // a non-mock globalThis.fetch to clear.
      const wokenSpy = spyOnFetch();
      render(
        <StrictMode>
          <AppLayout>
            <AiConsumerProbe />
          </AppLayout>
        </StrictMode>,
        { wrapper: createWrapper('/pages/abc') },
      );
      await waitFor(() => {
        expect(aiRequests(wokenSpy).length).toBeGreaterThan(0);
      });
      wokenSpy.mockRestore();
    });
  });

  describe('"show me the assistant" on an article route', () => {
    /**
     * `openDock()` is raised by Alt+I and by the inspector's rail button.
     * AppLayout consumes it at every width on an article route and turns it
     * into: show the inspector, select Assistant. Below `md` that is the
     * inspector sheet; at `md` and up it is the detached rail.
     */
    beforeEach(() => {
      useAiDockStore.setState({ open: false });
      useUiStore.setState({ articleSidebarCollapsed: false });
    });

    it.each([1440, 1200, 900, 800])(
      'at %ipx it selects the Assistant tab and lowers the flag',
      async (width) => {
        window.innerWidth = width;
        render(<AppLayout>content</AppLayout>, { wrapper: createWrapper('/pages/abc') });

        act(() => {
          useAiDockStore.getState().openDock();
        });

        await waitFor(() => {
          expect(screen.getByTestId('article-right-pane')).toHaveAttribute(
            'data-inspector-view',
            'assistant',
          );
        });
        expect(useAiDockStore.getState().open).toBe(false);
      },
    );

    it('expands a collapsed inspector rather than asking a rail to show a tab', async () => {
      window.innerWidth = 1440;
      useUiStore.setState({ articleSidebarCollapsed: true });
      render(<AppLayout>content</AppLayout>, { wrapper: createWrapper('/pages/abc') });

      act(() => {
        useAiDockStore.getState().openDock();
      });

      await waitFor(() => {
        expect(useUiStore.getState().articleSidebarCollapsed).toBe(false);
      });
    });

    it('below md it opens the inspector sheet on Assistant and lowers the flag', async () => {
      window.innerWidth = 500;
      render(<AppLayout>content</AppLayout>, { wrapper: createWrapper('/pages/abc') });

      act(() => {
        useAiDockStore.getState().openDock();
      });

      await waitFor(() => {
        expect(screen.getByRole('dialog', { name: 'Page inspector' })).toBeInTheDocument();
      });
      expect(screen.getByTestId('article-right-pane')).toHaveAttribute(
        'data-inspector-view',
        'assistant',
      );
      expect(screen.getByTestId('article-right-pane')).toHaveAttribute(
        'data-presentation',
        'sheet',
      );
      expect(useAiDockStore.getState().open).toBe(false);
    });
  });

  describe('mobile page inspector', () => {
    it('offers an inspector trigger on article routes below md', () => {
      window.innerWidth = 500;
      render(<AppLayout><div>article</div></AppLayout>, { wrapper: createWrapper('/pages/123') });

      expect(screen.getByLabelText('Open page inspector')).toBeInTheDocument();
      expect(screen.queryByRole('dialog', { name: 'Page inspector' })).not.toBeInTheDocument();

      fireEvent.click(screen.getByLabelText('Open page inspector'));
      expect(screen.getByRole('dialog', { name: 'Page inspector' })).toBeInTheDocument();
      expect(screen.getByTestId('article-right-pane')).toHaveAttribute(
        'data-presentation',
        'sheet',
      );
    });

    it('does not offer the inspector trigger off article routes', () => {
      window.innerWidth = 500;
      render(<AppLayout><div>pages</div></AppLayout>, { wrapper: createWrapper('/') });
      expect(screen.queryByLabelText('Open page inspector')).not.toBeInTheDocument();
    });

    it('does not offer the inspector trigger at md and up', () => {
      window.innerWidth = 1024;
      render(<AppLayout><div>article</div></AppLayout>, { wrapper: createWrapper('/pages/123') });
      expect(screen.queryByLabelText('Open page inspector')).not.toBeInTheDocument();
    });
  });
  // #2182: the "sign-out did not complete" state lives in the chassis banner
  // slot, so it is on every authenticated route and survives navigation.
  describe('sign-out did not complete notice', () => {
    afterEach(() => {
      act(() => {
        dismissSignOutNotice();
        useAuthStore.getState().clearAuth();
      });
    });

    it('mounts an empty status node between the header and the workspace, with the layout', () => {
      render(<AppLayout><div>content</div></AppLayout>, { wrapper: createWrapper('/') });
      const status = screen.getByTestId('sign-out-incomplete-status');
      expect(status).toHaveAttribute('role', 'status');
      expect(status).toBeEmptyDOMElement();

      const chassis = screen.getByTestId('app-chassis');
      const header = chassis.querySelector('header')!;
      const shell = screen.getByTestId('app-shell');
      expect(header.compareDocumentPosition(status)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(status.compareDocumentPosition(shell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(header.contains(status)).toBe(false);
      expect(screen.getByTestId('app-workspace').contains(status)).toBe(false);
    });

    it('shows the notice with Retry and Dismiss on every route and keeps it across a route change', async () => {
      act(() => useAuthStore.getState().setAuth('token-a', { id: 'user-a', username: 'alice', role: 'user' }));
      render(
        <AppLayout>
          <Link to="/settings">to settings</Link>
        </AppLayout>,
        { wrapper: createWrapper('/') },
      );
      act(() => requestSignOut('user-a'));
      await act(async () => {
        await Promise.resolve();
      });

      const status = screen.getByTestId('sign-out-incomplete-status');
      await waitFor(() =>
        expect(status).toHaveTextContent('Sign-out did not complete. You are still signed in.'),
      );
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('link', { name: 'to settings' }));
      expect(screen.getByTestId('sign-out-incomplete-status')).toBe(status);
      expect(status).toHaveTextContent('Sign-out did not complete. You are still signed in.');
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });
  });
});
