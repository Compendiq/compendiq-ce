import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { PageLifecycleEventSchema, type PageLifecycleEvent } from '@compendiq/contracts';
import { useAuthStore } from '../../stores/auth-store';
import {
  assertRefreshGeneration,
  captureRefreshGeneration,
  refreshAccessTokenOnce,
  RefreshUnavailableError,
} from '../../shared/lib/api';

export interface PresenceViewer {
  userId: string;
  name: string;
  role: string;
  isEditing: boolean;
  avatarUrl?: string;
  /** Collab-room caret colour; SSE viewers omit this. */
  caretColor?: string;
}

interface PresenceEvent {
  viewers: PresenceViewer[];
  pageId: string;
  ts: number;
}

const HEARTBEAT_MS = 10_000;
const BACKOFF_CAP_MS = 30_000;

function sortViewers(viewers: PresenceViewer[]): PresenceViewer[] {
  return [...viewers].sort((a, b) => {
    if (a.isEditing !== b.isEditing) return a.isEditing ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export function usePresence(pageId: string | null | undefined): {
  viewers: PresenceViewer[];
  selfIsEditing: boolean;
  setEditing: (v: boolean) => void;
  lifecycle: PageLifecycleEvent | null;
} {
  const queryClient = useQueryClient();
  const [lifecycle, setLifecycle] = useState<PageLifecycleEvent | null>(null);
  const [viewers, setViewers] = useState<PresenceViewer[]>([]);
  const [selfIsEditing, setSelfIsEditingState] = useState(false);
  const selfIsEditingRef = useRef(false);
  const selfUserId = useAuthStore((s) => s.user?.id);

  const sendHeartbeat = useCallback(async (isEditing: boolean) => {
    if (!pageId) return;
    const { accessToken } = useAuthStore.getState();
    try {
      await fetch(`/api/pages/${encodeURIComponent(pageId)}/presence/heartbeat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({ isEditing }),
      });
    } catch {
      // Heartbeat is best-effort; the server will evict us via ZRANGEBYSCORE.
    }
  }, [pageId]);

  const setEditing = useCallback((v: boolean) => {
    selfIsEditingRef.current = v;
    setSelfIsEditingState(v);
    void sendHeartbeat(v);
  }, [sendHeartbeat]);

  useEffect(() => {
    if (!pageId) return;
    setLifecycle(null);

    const abort = new AbortController();
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1000;
    let cancelled = false;
    let pausedToken: string | null | undefined;
    // One generation for the whole subscription (#2179), checked before every
    // connection, before a 401 admits a refresh and before acting on its
    // result: stale work parks like an indeterminate refresh and sends nothing.
    const generation = captureRefreshGeneration();

    const resumeWithNewToken = () => {
      const state = useAuthStore.getState();
      if (cancelled || pausedToken === undefined || !state.accessToken ||
          state.accessToken === pausedToken || state.user?.id !== selfUserId) return;
      pausedToken = undefined;
      void connect();
    };

    const applyEvent = (ev: PresenceEvent) => {
      const withoutSelf = selfUserId
        ? ev.viewers.filter((v) => v.userId !== selfUserId)
        : ev.viewers;
      setViewers(sortViewers(withoutSelf));
    };

    const connect = async () => {
      if (cancelled) return;
      const { accessToken } = useAuthStore.getState();
      try {
        assertRefreshGeneration(generation);
        // Re-read the token on each connection, including after recovery.
        const res = await fetch(`/api/pages/${encodeURIComponent(pageId)}/presence`, {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          },
          signal: abort.signal,
        });
        if (res.status === 403 || res.status === 404) {
          // Missing or unreadable (the server answers both with 404 so page
          // restrictions are no existence oracle) — retrying won't help.
          // Park until unmount.
          cancelled = true;
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          return;
        }
        if (res.status === 401) {
          // Only a successful refresh or retry-safe busy failure may reconnect.
          // An indeterminate rotation parks until a replacement token arrives.
          assertRefreshGeneration(generation);
          const newToken = await refreshAccessTokenOnce();
          assertRefreshGeneration(generation);
          if (!newToken) {
            cancelled = true;
            if (heartbeatTimer) {
              clearInterval(heartbeatTimer);
              heartbeatTimer = null;
            }
            return;
          }
          throw new Error('presence: token refreshed, reconnecting');
        }
        if (!res.ok || !res.body) {
          throw new Error(`Presence stream failed: ${res.status}`);
        }

        // Connected — reset backoff and fire an immediate heartbeat.
        backoffMs = 1000;
        // Reconnect may have missed a complete freeze/thaw cycle.
        void queryClient.invalidateQueries({ queryKey: ['pages', pageId] });
        void sendHeartbeat(selfIsEditingRef.current);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(() => {
          void sendHeartbeat(selfIsEditingRef.current);
        }, HEARTBEAT_MS);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            try {
              const payload: unknown = JSON.parse(dataLine.slice(6));
              const event = PageLifecycleEventSchema.safeParse(payload);
              if (event.success && event.data.pageId === Number(pageId)) {
                setLifecycle((previous) => !previous ||
                  BigInt(event.data.lifecycleRevision) > BigInt(previous.lifecycleRevision)
                  ? event.data : previous);
                void queryClient.invalidateQueries({ queryKey: ['pages', pageId] });
              } else {
                applyEvent(payload as PresenceEvent);
              }
            } catch {
              // Skip malformed frames.
            }
          }
        }
        throw new Error('stream closed');
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (err instanceof RefreshUnavailableError && !err.retrySafe) {
          pausedToken = accessToken;
          resumeWithNewToken();
          return;
        }
        const delay = backoffMs;
        backoffMs = Math.min(backoffMs * 2, BACKOFF_CAP_MS);
        reconnectTimer = setTimeout(() => { void connect(); }, delay);
      }
    };

    const unsubscribeAuth = useAuthStore.subscribe(resumeWithNewToken);
    void connect();

    const handleBeforeUnload = () => {
      const { accessToken } = useAuthStore.getState();
      try {
        void fetch(`/api/pages/${encodeURIComponent(pageId)}/presence`, {
          method: 'DELETE',
          headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
          keepalive: true,
        });
      } catch {
        // Best-effort; the server's 20s ZRANGEBYSCORE filter will evict us anyway.
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      cancelled = true;
      unsubscribeAuth();
      abort.abort();
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      handleBeforeUnload();
    };
  }, [pageId, selfUserId, sendHeartbeat, queryClient]);

  return useMemo(
    () => ({ viewers, selfIsEditing, setEditing, lifecycle }),
    [viewers, selfIsEditing, setEditing, lifecycle],
  );
}
