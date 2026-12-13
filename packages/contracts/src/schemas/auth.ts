import { z } from 'zod';

export const RegisterSchema = z.object({
  username: z.string().min(3).max(50),
  password: z.string().min(8).max(128),
  email: z.string().email().optional(),
  displayName: z.string().min(1).max(200).optional(),
});

export const LoginSchema = z.object({
  username: z.string(),
  password: z.string(),
});

export const AuthResponseSchema = z.object({
  accessToken: z.string(),
  user: z.object({
    id: z.string().uuid(),
    username: z.string(),
    role: z.enum(['user', 'admin']),
    email: z.string().email().nullable().optional(),
    displayName: z.string().nullable().optional(),
  }),
});

/**
 * `code` of the 503 body `POST /api/auth/refresh` sends when the user's
 * session lock stayed busy. The transaction rolled back before anything was
 * consumed or revoked, so the same request is safe to repeat. Any other 503
 * (an edge proxy, a lost response) carries no such guarantee.
 */
export const REFRESH_BUSY_CODE = 'refresh_busy' as const;
/**
 * `code` of the 503 body `POST /api/auth/logout` sends when sign-out is not
 * confirmed: the revocation hit its deadline (nothing was revoked) or lost its
 * database connection (#2154; a connection lost at COMMIT may have revoked
 * the session, and a later refresh then answers 401). The server kept the
 * refresh cookie, so the client keeps its session and offers a manual retry;
 * it does not promise a rollback.
 */
export const LOGOUT_BUSY_CODE = 'logout_busy' as const;

/**
 * Optional body of `POST /api/auth/logout` (#2179). `expectedUserId` names the
 * account the sign-out is for. It is a precondition only: the server refuses
 * the request when a presented credential names another account and never
 * derives identity or authority from it. A request without the field keeps
 * the legacy, unbound behaviour.
 */
export const LogoutRequestSchema = z.object({
  expectedUserId: z.string().uuid().optional(),
});
export type LogoutRequest = z.infer<typeof LogoutRequestSchema>;
/**
 * `code` of the 409 body `POST /api/auth/logout` sends when the request named
 * an account (`expectedUserId`) and a presented bearer token or refresh cookie
 * names another one (#2179). Nothing was revoked or audited and the cookie
 * was not cleared.
 */
export const LOGOUT_ACCOUNT_MISMATCH_CODE = 'logout_account_mismatch' as const;

/**
 * Public registration policy (#1051). Returned by the unauthenticated
 * `GET /api/auth/registration-policy` so the SPA knows whether to render the
 * self-service signup toggle. Deliberately minimal — it exposes only the
 * boolean the login page needs, never the underlying `open`/`closed` mode nor
 * any hint about how many admins exist. The frontend fails **closed**: any
 * parse/fetch error leaves signup hidden.
 */
export const RegistrationPolicySchema = z.object({
  allowRegistration: z.boolean(),
});
export type RegistrationPolicy = z.infer<typeof RegistrationPolicySchema>;

/**
 * Public login-page presentation config. The selected layout is deployment
 * presentation only; it never changes authentication, registration, or SSO
 * behavior.
 */
export const LoginPageVariantSchema = z.enum(['local-loop', 'change-desk']);
export type LoginPageVariant = z.infer<typeof LoginPageVariantSchema>;

export const LoginPageConfigSchema = z.object({
  variant: LoginPageVariantSchema,
});
export type LoginPageConfig = z.infer<typeof LoginPageConfigSchema>;

/** Edition badge on the login page. The login route is unauthenticated, so it
 * cannot read `GET /api/admin/license`; the public presentation endpoint
 * reports the edition instead. */
export const AppEditionSchema = z.enum(['community', 'enterprise']);
export type AppEdition = z.infer<typeof AppEditionSchema>;

/**
 * Response shape of `GET /api/auth/login-page-config`. `edition` is *optional*
 * on purpose: an EE deployment pins the CE frontend image by tag while its
 * backend is built from an older CE release, so the SPA regularly talks to a
 * backend predating this field. A required key would throw in `.parse()` and
 * take the (unrelated) `variant` down with it — absent simply means "edition
 * unknown", and the badge is omitted rather than guessed.
 *
 * `.nullish()` rather than `.optional()` for the same fail-open reason as
 * `OidcConfigSchema`: a backend that spells "unknown" as an explicit `null`
 * should still hand over a usable `variant` instead of throwing.
 */
export const LoginPageConfigResponseSchema = LoginPageConfigSchema.extend({
  edition: AppEditionSchema.nullish(),
});
export type LoginPageConfigResponse = z.infer<typeof LoginPageConfigResponseSchema>;

export type RegisterInput = z.infer<typeof RegisterSchema>;
export type LoginInput = z.infer<typeof LoginSchema>;
export type AuthResponse = z.infer<typeof AuthResponseSchema>;
