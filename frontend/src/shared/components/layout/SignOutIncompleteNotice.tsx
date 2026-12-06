import { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import {
  dismissSignOutNotice,
  retrySignOut,
  useSignOutIncompleteStore,
} from '../../../stores/sign-out-incomplete-store';
import { cn } from '../../lib/cn';

export const SIGN_OUT_INCOMPLETE_MESSAGE = 'Sign-out did not complete. You are still signed in.';

/**
 * How long a newly mounted status node stays empty before it receives the
 * text. A notice restored after a reload exists before the layout does, so
 * the node would otherwise be inserted already populated, which assistive
 * technology is not guaranteed to announce. A node that was in the document
 * empty first gets one text update, which it does.
 */
const LIVE_REGION_SETTLE_MS = 100;

/** The account menu trigger carries this attribute (`UserMenu`). */
const SESSION_MENU_TRIGGER = '[data-session-menu-trigger]';

/**
 * The state "sign-out did not complete, you are still signed in" (#2182):
 * one in-flow strip in the chassis banner slot, on every authenticated route.
 * It is amber (attention, not failure: nothing was lost), has no timer and
 * takes no focus when it appears. The state it shows lives in
 * `sign-out-incomplete-store`; this component only renders it.
 *
 * The status node is mounted with the layout and empty until the state
 * exists, and, for a newly mounted layout, for `LIVE_REGION_SETTLE_MS` more,
 * so assistive technology announces the text when it is inserted, once. It is
 * visually hidden and carries the text only; the strip's own copy of the text
 * is `aria-hidden` and shows at once, also for a restored notice. Retry and
 * Dismiss are beside the status node, outside the announcement, and keep one
 * identity through a refused Retry so focus stays on Retry. The announced text
 * never changes while the notice shows, so Retry and ordinary renders announce
 * nothing.
 */
export function SignOutIncompleteNotice() {
  const notice = useSignOutIncompleteStore((s) => s.notice);
  const stripRef = useRef<HTMLDivElement>(null);
  const [regionEstablished, setRegionEstablished] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setRegionEstablished(true), LIVE_REGION_SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);
  const visible = notice.status === 'incomplete';
  const retrying = notice.status === 'incomplete' && notice.retrying;

  const dismiss = () => {
    // Only a keyboard or pointer user who is in the strip loses their place
    // when it goes: hand focus to the control the sign-out started from. A
    // user who has moved on elsewhere keeps their focus.
    const hadFocus = stripRef.current?.contains(document.activeElement) ?? false;
    dismissSignOutNotice();
    if (hadFocus) {
      const target =
        document.querySelector<HTMLElement>(SESSION_MENU_TRIGGER) ??
        document.getElementById('main-content');
      target?.focus();
    }
  };

  return (
    <div
      ref={stripRef}
      data-testid="sign-out-incomplete-notice"
      className={cn(
        visible
          ? 'my-1 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-foreground'
          // Empty and out of the banner slot's spacing, but still mounted.
          : 'mb-0',
      )}
    >
      {visible && <AlertTriangle size={16} aria-hidden="true" className="shrink-0 text-warning" />}
      {visible && (
        <span aria-hidden="true" className="min-w-0 flex-1 basis-56 text-balance">
          {SIGN_OUT_INCOMPLETE_MESSAGE}
        </span>
      )}
      <p role="status" data-testid="sign-out-incomplete-status" className="sr-only">
        {visible && regionEstablished ? SIGN_OUT_INCOMPLETE_MESSAGE : ''}
      </p>
      {visible && (
        <div className="flex shrink-0 items-center gap-2 max-sm:pl-7">
          <button
            type="button"
            className={cn(
              'nm-button-ghost',
              retrying && 'cursor-progress opacity-60 hover:bg-transparent',
            )}
            aria-disabled={retrying ? true : undefined}
            onClick={() => {
              if (!retrying) retrySignOut();
            }}
          >
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
          <button type="button" className="nm-button-ghost" onClick={dismiss}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
