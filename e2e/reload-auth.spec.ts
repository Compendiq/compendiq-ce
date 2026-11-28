import { test, expect, type Page, type Request } from '@playwright/test';

/**
 * E2E: Refresh/reload session retention test
 *
 * Verifies that a logged-in user retains their session across browser page reloads/refreshes.
 */

const isRefreshPost = (request: Request) =>
  request.method() === 'POST' && new URL(request.url()).pathname === '/api/auth/refresh';

/** Registers a fresh user and signs in through the login form; resolves the username. */
async function signInThroughUi(page: Page): Promise<string> {
  const testUser = `ui_reload_user_${Date.now()}`;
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
  // The 503 is injected at the network boundary with the backend's exact
  // body, so the cookie is never consumed and this passes for the SPA alone.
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
    const isProtectedCall = (request: Request) => {
      const { pathname } = new URL(request.url());
      return pathname.startsWith('/api/') && !pathname.startsWith('/api/auth/');
    };

    const refreshPosts: number[] = [];
    page.on('response', (response) => {
      if (isRefreshPost(response.request())) refreshPosts.push(response.status());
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
    const firstProtectedCall = page.waitForResponse((response) =>
      isProtectedCall(response.request()) && response.status() === 401);
    await page.reload();
    expect((await unavailable).status()).toBe(503);

    // (b) Settled: a protected call was refused for lack of a token and the
    // app is still signed in, in its shell and in its persisted identity.
    await firstProtectedCall;
    await expect(userMenu).toBeVisible();
    await expect(page).not.toHaveURL(/\/login/);
    expect(await persistedSession()).toEqual({ isAuthenticated: true, username: testUser });

    // (c) A second caller in the same document: an in-app navigation whose
    // own protected request is refused, and still no further refresh POST.
    // The request's referer shows it was issued from the Settings route, so
    // it is not a late request of the reload itself. A document keeps its
    // `performance.timeOrigin`; a reload gets a new one.
    const documentOrigin = await page.evaluate(() => performance.timeOrigin);
    const secondCaller = page.waitForRequest((request) =>
      isProtectedCall(request) && new URL(request.headers().referer ?? 'about:blank').pathname.startsWith('/settings'));
    await userMenu.click();
    await page.getByRole('menuitem', { name: 'Settings' }).click();
    await expect(page).toHaveURL(/\/settings/);
    expect((await (await secondCaller).response())?.status()).toBe(401);
    await expect(userMenu).toBeVisible();
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentOrigin);
    expect(await persistedSession()).toEqual({ isAuthenticated: true, username: testUser });
    expect(refreshPosts).toEqual([503]);

    // Recovery: with the fault gone, an explicit reload refreshes for real.
    await page.unroute('**/api/auth/refresh');
    const recovered = page.waitForResponse((response) => isRefreshPost(response.request()));
    await page.reload();
    expect((await recovered).status()).toBe(200);
    await expect(userMenu).toBeVisible();
    await expect(page).not.toHaveURL(/\/login/);
  });
});
