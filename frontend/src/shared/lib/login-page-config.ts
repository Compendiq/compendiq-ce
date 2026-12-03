import { LoginPageConfigResponseSchema, type LoginPageConfigResponse } from '@compendiq/contracts';
import { apiFetch } from './api';

/**
 * `GET /auth/login-page-config`, public and limited to 30 requests a minute
 * (#2133). The login screen and `EnterpriseProvider` both read it when they
 * mount together; a request already in flight is shared so the pair costs one.
 * Nothing is remembered after a request settles: a failure is never replayed,
 * and `fresh` (the login screen's **Check again**) always sends a new request.
 */
let inFlight: Promise<LoginPageConfigResponse> | null = null;

export function loadLoginPageConfig(options?: { fresh?: boolean }): Promise<LoginPageConfigResponse> {
  if (!options?.fresh && inFlight) return inFlight;
  const request: Promise<LoginPageConfigResponse> = apiFetch<unknown>('/auth/login-page-config')
    .then((body) => LoginPageConfigResponseSchema.parse(body))
    .finally(() => {
      if (inFlight === request) inFlight = null;
    });
  inFlight = request;
  return request;
}
