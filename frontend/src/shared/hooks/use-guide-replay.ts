import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigate, useNavigationType, type Location, type NavigationType } from 'react-router-dom';
import { useGuideSession, useGuideStatus } from './use-onboarding';

export interface GuideFocus {
  closed: boolean;
  cancel: () => void;
  visit: (location: Location, action: NavigationType) => void;
}

// Radix dispatches its delayed close event on the outgoing menu itself. A
// second selection can already own the trigger by then, so key by that node.
const menuClosures = new WeakMap<EventTarget, () => void>();

export function closeGuideMenu(event: Event) {
  const close = event.target && menuClosures.get(event.target);
  if (!close) return;
  event.preventDefault();
  close();
}

const dialog = '[role="dialog"], [role="alertdialog"]';

// Separate accessibility-tree changes by a rendering opportunity. A single
// frame callback can still run before the current commit's first paint.
export function afterGuidePaint(run: () => void) {
  let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(run); });
  return () => cancelAnimationFrame(frame);
}

export function useGuideReplay() {
  const session = useGuideSession();
  const location = useLocation();
  const navigate = useNavigate();
  return (menu?: Element, trigger?: HTMLButtonElement | null) => {
    if (!session || session.signal.aborted) return;
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    let current = location;
    let parking = false;
    const intent: GuideFocus = {
      closed: !menu,
      cancel() {
        listeners.abort();
        dialogs.disconnect();
        session.releaseFocus(intent);
      },
      visit(next, action) {
        if (next.key === current.key) return;
        const arrival = current.pathname !== '/' && action === 'PUSH' && !next.search && !next.hash;
        const debounce = current.pathname === '/' && action === 'REPLACE';
        if (next.pathname !== '/' || !(arrival || debounce)) intent.cancel();
        current = next;
      },
    };
    // A blocked navigation can open the page discard dialog without a route
    // change. Revoke even if the user later closes it and lands on body.
    const dialogs = new MutationObserver(() => {
      if (document.querySelector(dialog)) intent.cancel();
    });
    dialogs.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('focusin', event => {
      if (parking && event.target === trigger) return;
      if (!intent.closed && event.target instanceof Node && menu?.contains(event.target)) return;
      intent.cancel();
    }, options);
    document.addEventListener('keydown', event => {
      if (event.key === 'Tab') intent.cancel();
    }, options);
    for (const type of ['pointerdown', 'wheel', 'input', 'beforeinput']) {
      document.addEventListener(type, intent.cancel, options);
    }
    window.addEventListener('blur', intent.cancel, { signal: listeners.signal });
    window.addEventListener('popstate', intent.cancel, options);
    if (menu) {
      menuClosures.set(menu, () => {
        if (session.signal.aborted || session.snapshot().focus !== intent) return;
        if (document.querySelector(dialog)) return intent.cancel();
        parking = true;
        trigger?.focus({ preventScroll: true });
        parking = false;
        // The collapsed trigger and the guide must not claim focus in one
        // paint: presenting the menu's collapse can otherwise take it back.
        if (listeners.signal.aborted) return;
        const stop = afterGuidePaint(() => session.menuClosed(intent));
        listeners.signal.addEventListener('abort', stop, { once: true });
      });
    }
    session.reopen(intent);
    if (location.pathname !== '/') navigate('/');
  };
}

/** Lives above route content, including while the Pages chunk is loading. */
export function useGuideNotice() {
  const session = useGuideSession();
  const { state, focus } = useGuideStatus(session);
  const location = useLocation();
  const action = useNavigationType();
  useLayoutEffect(() => { focus?.visit(location, action); }, [action, focus, location]);
  useLayoutEffect(() => () => session?.snapshot().focus?.cancel(), [session]);
  return state;
}

export function useGuideTarget(visible: boolean) {
  const target = useRef<HTMLElement>(null);
  const session = useGuideSession();
  const status = useGuideStatus(session);
  const location = useLocation();
  const action = useNavigationType();
  useLayoutEffect(() => {
    const { focus, state } = status;
    const node = target.current;
    if (!session || !focus?.closed || state !== 'ready' || !visible || !node?.isConnected) return;
    focus.visit(location, action);
    if (location.pathname !== '/' || session.snapshot() !== status || session.signal.aborted) return;
    if (document.querySelector(dialog) || node.checkVisibility?.() === false) return focus.cancel();
    focus.cancel();
    node.focus({ preventScroll: true });
    if (document.activeElement === node && !session.signal.aborted) {
      node.scrollIntoView({ behavior: 'instant', block: 'start', inline: 'nearest' });
    }
  }, [action, location, session, status, visible]);
  return target;
}
