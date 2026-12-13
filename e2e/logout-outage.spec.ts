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

/** The SPA's own toast lifetime is 4 s; the notice must outlive it by far. */
const PAST_TOAST_LIFETIME_MS = 6_000;

const noticeStatus = (page: Page) => page.getByTestId('sign-out-incomplete-status');
// Scoped to the notice: the Getting Started card has a "Dismiss guide" button.
const noticeButton = (page: Page, name: 'Retry' | 'Dismiss') =>
  page.getByTestId('sign-out-incomplete-notice').getByRole('button', { name, exact: true });

test.describe('Sign-out during a database outage (contract)', () => {
  test('a refused sign-out keeps the notice with Retry through a wait and a reload, and Retry signs out once the fault is gone', async ({ page }) => {
    const username = await signInThroughUi(page);
    const userMenu = page.getByRole('button', { name: `${username} menu` });
    await expect(userMenu).toBeVisible();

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

    // The notice says so, and offers Retry and Dismiss beside the status text.
    await expect(noticeStatus(page)).toHaveText('Sign-out did not complete. You are still signed in.');
    await expect(noticeButton(page, 'Retry')).toBeVisible();
    await expect(noticeButton(page, 'Dismiss')).toBeVisible();

    // Still signed in as the same account: the menu, the URL, one request.
    expect(logoutRequests).toBe(1);
    await expect(userMenu).toBeVisible();
    await expect(page).toHaveURL(/\/$/);

    // Well past a toast's lifetime, before the fault is removed: still there.
    await page.waitForTimeout(PAST_TOAST_LIFETIME_MS);
    await expect(noticeStatus(page)).toHaveText('Sign-out did not complete. You are still signed in.');

    // A reload in between keeps the state and the account, and sends nothing.
    await page.reload();
    await expect(page.getByRole('button', { name: `${username} menu` })).toBeVisible({ timeout: 15_000 });
    await expect(noticeStatus(page)).toHaveText('Sign-out did not complete. You are still signed in.');
    await expect(page).toHaveURL(/\/$/);
    expect(logoutRequests).toBe(1);

    // Fault removed: Retry, by keyboard, reaches the real backend and signs out.
    await page.unroute('**/api/auth/logout', faultyLogout);
    const retry = noticeButton(page, 'Retry');
    await retry.focus();
    await expect(retry).toBeFocused();
    const signedOut = page.waitForResponse((response) => isLogoutPost(response.request()));
    await page.keyboard.press('Enter');
    expect((await signedOut).status()).toBe(200);

    await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });
    expect(logoutRequests).toBe(2);
    // Focus lands on a real control of the sign-in page, not on the removed Retry.
    await expect(page.getByLabel('Username')).toBeFocused();

    // Signed out for good: a reload stays on the sign-in page.
    await page.reload();
    await expect(page.getByText('Sign in to Compendiq')).toBeVisible({ timeout: 10_000 });
    await expect(page).toHaveURL(/\/login/);
  });

  test('Dismiss removes the notice, keeps the user signed in and does not come back after a reload', async ({ page }) => {
    const username = await signInThroughUi(page);
    const userMenu = page.getByRole('button', { name: `${username} menu` });

    let logoutRequests = 0;
    page.on('request', (request) => {
      if (isLogoutPost(request)) logoutRequests += 1;
    });
    await page.route('**/api/auth/logout', async (route) => {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify(LOGOUT_BUSY_BODY) });
    });

    await userMenu.click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await page.getByTestId('confirm-dialog-confirm').click();
    await expect(noticeStatus(page)).toHaveText('Sign-out did not complete. You are still signed in.');

    // Dismissing from the keyboard hands focus to the account menu it started from.
    await noticeButton(page, 'Dismiss').focus();
    await page.keyboard.press('Enter');
    await expect(noticeStatus(page)).toBeEmpty();
    await expect(noticeButton(page, 'Retry')).toHaveCount(0);
    await expect(userMenu).toBeFocused();

    await page.reload();
    await expect(page.getByRole('button', { name: `${username} menu` })).toBeVisible({ timeout: 15_000 });
    await expect(noticeStatus(page)).toBeEmpty();
    await expect(page).toHaveURL(/\/$/);
    expect(logoutRequests).toBe(1);
  });
});
