import { useAuthStore } from '../../stores/auth-store';
import { withClientProtocol } from './client-protocol';

/** Single send. A late 401 must never rotate the cookie, adopt a new login,
 * clear auth or resend. PUTs already dispatched may finish for their bearer. */
export function guideRequest(userId: string, signal: AbortSignal, body?: string, verify?: () => void) {
  signal.throwIfAborted();
  const { user, isAuthenticated, accessToken } = useAuthStore.getState();
  if (!isAuthenticated || user?.id !== userId || !accessToken) throw new Error('Guide session ended');
  const headers = withClientProtocol({ Authorization: `Bearer ${accessToken}` });
  if (body) headers.set('Content-Type', 'application/json');
  verify?.();
  signal.throwIfAborted();
  return fetch('/api/settings', {
    headers, credentials: 'include', redirect: 'error', cache: 'no-store',
    ...(body ? { method: 'PUT', body } : { signal }),
  });
}
