import { useState, useEffect, useRef, type ReactNode } from 'react';
import type { LicenseInfo } from './types';
import { EnterpriseContext } from './enterprise-context';
import type { AppEdition } from '@compendiq/contracts';
import { apiFetch, ApiError } from '../lib/api';
import { loadLoginPageConfig } from '../lib/login-page-config';
import { useAuthStore } from '../../stores/auth-store';

/**
 * Provides license and feature state for the shared frontend.
 *
 * `/admin/license` stays admin-only on every backend, so on a community
 * deployment a logged-out or non-admin caller can only ever be refused (401 /
 * 403) and the browser logs each refusal as a console error. The public
 * deployment edition (`/auth/login-page-config`, read once per page load and
 * shared with the login screen) lets the provider skip that request: edition
 * `community` and the caller is not an admin → no request, state exactly as
 * the refusal would have set it. Every other case requests as before: an
 * enterprise or unknown edition (older backend, failed lookup) always reads
 * the license so a lapsed licence is still seen, and a transient failure keeps
 * the previous state.
 */
export function EnterpriseProvider({ children }: { children: ReactNode }) {
  // The loaded license travel with the principal they were loaded for, so
  // the render below can refuse them for anyone else in that very render.
  const [held, setHeld] = useState<{
    owner: string | null;
    license: LicenseInfo | null;
  }>({ owner: null, license: null });
  const [isLoading, setIsLoading] = useState(true);
  // Re-fetch whenever the access token changes. A login performed after mount
  // is a pure SPA transition (LoginPage/OidcCallbackPage do setAuth + navigate,
  // no reload), so without this dependency an EE admin who logs in from a fresh
  // tab would stay in the community fallback all session. The same dependency
  // clears the previous admin's license from memory on logout.
  const accessToken = useAuthStore((s) => s.accessToken);
  // A role change in the same session (an administrator demoted or promoted)
  // changes whether the license route may be asked, so it re-runs the effect.
  const role = useAuthStore((s) => s.user?.role ?? null);
  // Stale state may survive a transient failure only for the same user id and role.
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const principal = accessToken === null ? null : `${userId ?? ''}:${role ?? ''}`;
  // The deployment edition is a property of the backend, fetched until one
  // lookup succeeds and then kept for the page load. A failed lookup is not
  // kept: the effect asks again the next time it runs.
  const editionRef = useRef<AppEdition | null>(null);

  useEffect(() => {
    let cancelled = false;
    // isLoading starts true and is only ever set back to false, so skeletons
    // show on the initial load only — a token-change refetch (routine refresh)
    // keeps the current UI up while the license is re-checked, no flicker.

    async function init() {
      const isAdmin = accessToken !== null && role === 'admin';
      // An administrator asks for the license whatever the edition is, so the
      // lookup (a tightly rate-limited public route) is not needed for them.
      if (editionRef.current === null && !isAdmin) {
        try {
          editionRef.current = (await loadLoginPageConfig()).edition ?? null;
        } catch {
          // Unknown edition: request the license as always.
        }
        // A token or role change while the lookup was pending started a newer
        // run; this one must neither send the license request nor set state.
        if (cancelled) return;
      }
      if (editionRef.current === 'community' && !isAdmin) {
        // Same state a 401 / 403 from /admin/license sets, without the request.
        setHeld({ owner: principal, license: null });
        setIsLoading(false);
        return;
      }

      // License — CE returns edition:'community', EE returns actual
      // tier. The response tells us whether the backend is EE at all.
      let info: LicenseInfo | null = null;
      let transientFailure = false;
      try {
        info = await apiFetch<LicenseInfo>('/admin/license');
      } catch (err) {
        // Only a genuine auth signal (401 logged out / 403 not admin) clears
        // the license. Anything else — network error, 5xx — is transient and
        // must NOT flip an EE admin to community mid-session.
        const isAuthError =
          err instanceof ApiError && (err.statusCode === 401 || err.statusCode === 403);
        transientFailure = !isAuthError;
      }
      if (cancelled) return;
      if (transientFailure) {
        // Preserve the previously loaded license; just settle loading.
        setIsLoading(false);
        return;
      }
      // Set unconditionally so a logout (fetch now 401s → info null) drops the
      // previous session's license instead of leaving it stale in memory.
      setHeld({ owner: principal, license: info });

      setIsLoading(false);
    }

    init();
    return () => {
      cancelled = true;
    };
  }, [accessToken, role, userId, principal]);

  // What the previous principal loaded is never exposed to another one, not
  // even for the render that carries the change.
  const license = held.owner === principal ? held.license : null;

  const hasFeature = (feature: string): boolean => {
    if (!license || !license.valid) return false;
    return (license.features ?? []).includes(feature);
  };

  return (
    <EnterpriseContext.Provider
      value={{
        license,
        isEnterprise: license?.edition !== 'community' && license?.valid === true,
        hasFeature,
        isLoading,
      }}
    >
      {children}
    </EnterpriseContext.Provider>
  );
}
