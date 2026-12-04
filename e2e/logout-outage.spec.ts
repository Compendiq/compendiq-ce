import { test, expect, type Page, type Request } from '@playwright/test';
import { uniqueUsername } from './helpers/auth';

/**
 * E2E (#2154): sign-out while the backend cannot reach its database.
 *
 * Contract test, labelled as such: the logout handler's exact marked 503 is
 * injected at the network boundary, so this checks the SPA's side of the
 * contract only. The real outage (stopped PostgreSQL, the backend's own
 * answer, the revocation once the database is back) is exercised separately
 * against a compiled backend.
 */

/** The body `POST /api/auth/logout` sends when sign-out is not confirmed. */
const LOGOUT_BUSY_BODY = {
  error: 'ServiceUnavailableError',
  message: 'Sign-out did not complete. Please try again.',
  statusCode: 503,
  code: 'logout_busy',
};

const isLogoutPost = (request: Request) =>
  request.method() === 'POST' && new URL(request.url()).pathname === '/api/auth/logout';

/** Registers a fresh user and signs in through the login form; resolves the username. */
async function signInThroughUi(page: Page): Promise<string> {
  const username = uniqueUsername('ui_logout_outage');
  const password = 'TestPassword123!';
  const registered = await page.request.post('/api/auth/register', { data: { username, password } });
  expect(registered.ok()).toBe(true);

  // The refresh cookie is the session; start from the login form.
  await page.context().clearCookies();
  await page.goto('/login');
  await expect(page.getByText('Sign in to Compendiq')).toBeVisible({ timeout: 10_000 });
  await page.getByLabel('Username').fill(username);
  await page.locator('input[type="password"]').first().fill(password);
  await page.getByRole('button', { name: /Sign in/i }).click();
  await expect(page).toHaveURL(/\/$/, { timeout: 10_000 });
  return username;
}

test.describe('Sign-out during a database outage (contract)', () => {
  test('a refused sign-out keeps the user signed in with a Retry, and Retry signs out once the fault is gone', async ({ page }) => {
    const username = await signInThroughUi(page);
    const userMenu = page.getByRole('button', { name: `${username} menu` });
    await expect(userMenu).toBeVisible();

    const persistedSession = () => page.evaluate(() => {
      // Versioned with the client protocol (#1881): frontend AUTH_STORAGE_KEY.
      const stored = localStorage.getItem('compendiq-auth:p1');
      const state = stored === null ? null : JSON.parse(stored).state;
      return { isAuthenticated: state?.isAuthenticated, username: state?.user?.username };
    });

    let logoutRequests = 0;
    page.on('request', (request) => {
      if (isLogoutPost(request)) logoutRequests += 1;
    });
    const faultyLogout = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify(LOGOUT_BUSY_BODY) });
    };
    await page.route('**/api/auth/logout', faultyLogout);

    await userMenu.click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await page.getByTestId('confirm-dialog-confirm').click();

    const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Sign-out did not complete. Please try again.' });
    await expect(toast).toBeVisible();
    const retry = toast.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();

    // Still signed in: the same account in the menu, the URL and the persisted identity.
    expect(logoutRequests).toBe(1);
    await expect(userMenu).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    expect(await persistedSession()).toEqual({ isAuthenticated: true, username });

    // Fault removed: Retry reaches the real backend and signs out.
    await page.unroute('**/api/auth/logout', faultyLogout);
    const signedOut = page.waitForResponse((response) => isLogoutPost(response.request()));
    await retry.click();
    expect((await signedOut).status()).toBe(200);

    await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });
    expect(logoutRequests).toBe(2);
    expect((await persistedSession()).isAuthenticated).not.toBe(true);
  });
});
