import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigate, useNavigationType, type Location, type NavigationType } from 'react-router-dom';
import { type GuideSession, useGuideSession, useGuideStatus } from './use-onboarding';
import { guideNonce } from '../lib/guide-storage';

export interface GuideFocus {
  cancelled: boolean;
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

interface Arrival {
  origin: string;
  token: string;
  focus: GuideFocus;
  open: GuideSession['reopen'];
}

// A history entry alone is never a command. It must match the unconsumed
// handoff of this login, on the PUSH that actually mounted Pages.
const arrivals = new WeakMap<GuideSession, Arrival>();
export interface GuideDecision {
  discard: () => void;
  keep: () => void;
}
const guards = new WeakMap<object, () => GuideDecision>();

export function deferGuidePush(state: unknown) {
  if (state && typeof state === 'object') return guards.get(state)?.();
}

function matches(arrival: Arrival, location: Location, action: NavigationType) {
  return action === 'PUSH' && location.pathname === '/' && !location.search && !location.hash
    && location.state?.guideReplay === arrival.token;
}

function abandon(session: GuideSession) {
  arrivals.get(session)?.focus.cancel();
  arrivals.delete(session);
}

function watchFocus(session: GuideSession, location: Location, menu?: Element, trigger?: HTMLButtonElement | null) {
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  let current = location;
  let parking = false;
  const intent: GuideFocus = {
    cancelled: false,
    closed: !menu,
    cancel() {
      intent.cancelled = true;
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
  session.signal.addEventListener('abort', intent.cancel, { once: true, signal: listeners.signal });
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
      if (listeners.signal.aborted || session.signal.aborted) return;
      if (document.querySelector(dialog)) return intent.cancel();
      parking = true;
      trigger?.focus({ preventScroll: true });
      parking = false;
      // The collapsed trigger and guide must not claim focus in one paint.
      if (listeners.signal.aborted) return;
      const stop = afterGuidePaint(() => {
        intent.closed = true;
        session.menuClosed(intent);
      });
      listeners.signal.addEventListener('abort', stop, { once: true });
    });
  }
  return intent;
}

export function useGuideReplay() {
  const session = useGuideSession();
  const location = useLocation();
  const navigate = useNavigate();
  return (menu?: Element, trigger?: HTMLButtonElement | null) => {
    if (!session || session.signal.aborted) return;
    abandon(session);
    const focus = watchFocus(session, location, menu, trigger);
    if (location.pathname === '/') return session.reopen(focus);

    const arrival = { origin: location.key, token: guideNonce(), focus, open: session.prepareReopen() };
    arrivals.set(session, arrival);
    const state = { guideReplay: arrival.token };
    guards.set(state, () => {
      // The guard, not the menu, owns the keyboard until the decision.
      focus.cancel();
      return {
        keep() {
          if (arrivals.get(session) === arrival) abandon(session);
        },
        discard() {
          if (arrivals.get(session) !== arrival || session.signal.aborted) return;
          arrival.focus = watchFocus(session, location);
        },
      };
    });
    navigate('/', { state });
  };
}

/** Lives above route content, including while the Pages chunk is loading. */
export function useGuideNotice() {
  const session = useGuideSession();
  const { state, focus } = useGuideStatus(session);
  const location = useLocation();
  const action = useNavigationType();
  useLayoutEffect(() => {
    const pending = session && arrivals.get(session);
    if (pending && pending.origin !== location.key && !matches(pending, location, action)) abandon(session);
    focus?.visit(location, action);
  }, [action, focus, location, session]);
  useLayoutEffect(() => () => {
    if (session) abandon(session);
    session?.snapshot().focus?.cancel();
  }, [session]);
  return state;
}

export function useGuideTarget(visible: boolean) {
  const target = useRef<HTMLElement>(null);
  const session = useGuideSession();
  const status = useGuideStatus(session);
  const location = useLocation();
  const action = useNavigationType();
  useLayoutEffect(() => {
    const pending = session && arrivals.get(session);
    if (!pending || !matches(pending, location, action)) return;
    arrivals.delete(session);
    pending.open(pending.focus.cancelled ? undefined : pending.focus);
  }, [action, location, session]);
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
