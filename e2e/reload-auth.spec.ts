import { test, expect, type Page, type Request } from '@playwright/test';
import { uniqueUsername } from './helpers/auth';

/**
 * E2E: Refresh/reload session retention test
 *
 * Verifies that a logged-in user retains their session across browser page reloads/refreshes.
 */

const isRefreshPost = (request: Request) =>
  request.method() === 'POST' && new URL(request.url()).pathname === '/api/auth/refresh';

/** Registers a fresh user and signs in through the login form; resolves the username. */
async function signInThroughUi(page: Page): Promise<string> {
  // Unique per call: both tests register, and local runs are fully parallel.
  const testUser = uniqueUsername('ui_reload_user');
  const testPass = 'TestPassword123!';

  // 1. Register user via API
  const regRes = await page.request.post('/api/auth/register', {
    data: { username: testUser, password: testPass },
  });
  expect(regRes.ok()).toBe(true);

  // The refresh cookie is the session; localStorage alone cannot log out.
  await page.context().clearCookies();
  await page.goto('/login');

  // 2. Fill login form
  await expect(page.getByText('Sign in to Compendiq')).toBeVisible({ timeout: 10_000 });
  await page.getByLabel('Username').fill(testUser);
  await page.locator('input[type="password"]').first().fill(testPass);
  await page.getByRole('button', { name: /Sign in/i }).click();

  // 3. Verify successful login redirect to /
  await expect(page).toHaveURL(/\/$/, { timeout: 10_000 });
  return testUser;
}

test.describe('Session refresh retention', () => {
  test('user logs in via UI form and stays logged in after page reload/refresh', async ({ page }) => {
    const testUser = await signInThroughUi(page);

    // Observe the app's own refresh; a manual second POST races rotation.
    const refreshed = page.waitForResponse((res) =>
      res.url().endsWith('/api/auth/refresh') && res.request().method() === 'POST',
    );
    await page.reload();
    expect((await refreshed).status()).toBe(200);
    await expect(page.getByRole('button', { name: `${testUser} menu` })).toBeVisible();
    await expect(page).toHaveURL(/\/$/, { timeout: 10_000 });
  });

  // #2013: while the backend cannot reach its database, refresh answers an
  // unmarked 503. The SPA must keep the session and must not present the
  // cookie again in the same document; a later reload restores the session.
  // The 503 is injected at the network boundary with the handler's exact
  // body, so the cookie is never consumed and this passes for the SPA alone.
  //
  // "Not presented again" is decided on refresh REQUESTS, counted while the
  // fault is still installed and only after a second protected caller has
  // visibly finished failing: a replay it started would keep it pending.
  test('a reload whose refresh answers 503 keeps the session without replaying the cookie, and the next reload recovers', async ({ page }) => {
    const testUser = await signInThroughUi(page);
    const userMenu = page.getByRole('button', { name: `${testUser} menu` });
    await expect(userMenu).toBeVisible();

    const persistedSession = () => page.evaluate(() => {
      // Versioned with the client protocol (#1881): frontend AUTH_STORAGE_KEY.
      const stored = localStorage.getItem('compendiq-auth:p1');
      const state = stored === null ? null : JSON.parse(stored).state;
      return { isAuthenticated: state?.isAuthenticated, username: state?.user?.username };
    });
    const pagesError = page.getByTestId('pages-error-state');
    const retryPages = page.getByTestId('pages-error-retry');
    const refreshUnavailable = 'Your session could not be refreshed safely';

    let refreshRequests = 0;
    page.on('request', (request) => {
      if (isRefreshPost(request)) refreshRequests += 1;
    });
    await page.route('**/api/auth/refresh', (route) => route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'ServiceUnavailableError',
        message: 'Service temporarily unavailable',
        statusCode: 503,
      }),
    }));

    // (a) The reloaded document refreshes once and receives the 503.
    const unavailable = page.waitForResponse((response) => isRefreshPost(response.request()));
    await page.reload();
    expect((await unavailable).status()).toBe(503);

    // (b) Settled: the Library's own read has failed as "refresh unavailable"
    // (not as a lost session) and the app is still signed in, in its shell
    // and in its persisted identity.
    await expect(pagesError).toContainText(refreshUnavailable);
    await expect(retryPages).toBeEnabled();
    await expect(userMenu).toBeVisible();
    await expect(page).not.toHaveURL(/\/login/);
    expect(await persistedSession()).toEqual({ isAuthenticated: true, username: testUser });
    expect(refreshRequests).toBe(1);

    // (c) A second caller in the same document: Retry re-reads the page list.
    // Its request is held so the pending state is observed (the error gives
    // way to the loading rows), then released to the real backend, which
    // refuses it for lack of a token. The read is over only when the error
    // is rendered again; a refresh it had started would have been requested
    // by then. A document keeps its `performance.timeOrigin`; a reload gets
    // a new one.
    const documentOrigin = await page.evaluate(() => performance.timeOrigin);
    const isPageList = (url: URL) => url.pathname === '/api/pages';
    const heldRead = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const readStatuses: number[] = [];
    await page.route(isPageList, async (route) => {
      heldRead.resolve();
      await releaseRead.promise;
      const response = await route.fetch();
      readStatuses.push(response.status());
      await route.fulfill({ response });
    });
    await retryPages.click();
    await heldRead.promise;
    await expect(pagesError).toBeHidden();
    releaseRead.resolve();
    await expect(pagesError).toContainText(refreshUnavailable);
    await expect(retryPages).toBeEnabled();

    expect(new Set(readStatuses)).toEqual(new Set([401]));
    expect(refreshRequests).toBe(1);
    await expect(userMenu).toBeVisible();
    await expect(page).not.toHaveURL(/\/login/);
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentOrigin);
    expect(await persistedSession()).toEqual({ isAuthenticated: true, username: testUser });

    // Recovery: with the fault gone, an explicit reload refreshes for real.
    await page.unroute(isPageList);
    await page.unroute('**/api/auth/refresh');
    const recovered = page.waitForResponse((response) => isRefreshPost(response.request()));
    await page.reload();
    expect((await recovered).status()).toBe(200);
    await expect(userMenu).toBeVisible();
    await expect(page).not.toHaveURL(/\/login/);
  });
});
