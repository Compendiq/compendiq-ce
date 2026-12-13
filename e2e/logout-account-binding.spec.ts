import { test, expect, type BrowserContext, type Page, type Request } from '@playwright/test';
import pg from 'pg';
import { E2E_PASSWORD, registerUser, uniqueUsername, type E2eUser } from './helpers/auth';

/**
 * E2E (#2179): a sign-out names its account. Two real accounts in two pages
 * of one browser context (one cookie jar, one localStorage), a real backend,
 * and the `refresh_tokens` rows read from the disposable database.
 *
 * A's tab is stale: it still shows A while the browser's refresh cookie is
 * B's. Its sign-out is refused by the server (409 `logout_account_mismatch`)
 * and A's tab ends only its own session: B keeps its tokens, cookie, signed-in
 * pages, drafts and recent searches. A tab without `BroadcastChannel` stands
 * for a tab that did not adopt B's sign-in.
 */

const AUTH_KEY = 'compendiq-auth:p1';
const PROTOCOL_HEADER = { 'X-Compendiq-Client-Protocol': '1' };

const isPost = (request: Request, path: string) =>
  request.method() === 'POST' && new URL(request.url()).pathname === path;

type TokenRow = { user_id: string; jti: string; family: string; revoked: boolean };

async function withDb<T>(work: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: process.env.POSTGRES_URL });
  await db.connect();
  try {
    return await work(db);
  } finally {
    await db.end();
  }
}

/** Both accounts' refresh-token rows, in a stable order. */
function tokenRows(...users: E2eUser[]): Promise<TokenRow[]> {
  return withDb(async (db) => (await db.query<TokenRow>(
    `SELECT user_id::text, jti, family, revoked FROM refresh_tokens
      WHERE user_id = ANY($1::uuid[]) ORDER BY user_id, created_at, jti`,
    [users.map((session) => session.user.id)],
  )).rows);
}

async function refreshCookie(context: BrowserContext): Promise<string | undefined> {
  return (await context.cookies()).find((cookie) => cookie.name === 'kb_refresh')?.value;
}

const userMenu = (page: Page, session: E2eUser) =>
  page.getByRole('button', { name: `${session.username} menu` });

/** Signs `session` in through the login form of `page`. */
async function signInThroughUi(page: Page, session: E2eUser): Promise<void> {
  await page.goto('/login');
  await expect(page.getByText('Sign in to Compendiq')).toBeVisible({ timeout: 10_000 });
  await page.getByLabel('Username').fill(session.username);
  await page.locator('input[type="password"]').first().fill(E2E_PASSWORD);
  await page.getByRole('button', { name: /Sign in/i }).click();
  await expect(userMenu(page, session)).toBeVisible({ timeout: 15_000 });
}

/**
 * B signs in elsewhere in this browser: the login response sets B's cookie
 * in the shared jar, then B's page boots and publishes B (persisted blob,
 * cross-tab token message) after refreshing with that cookie. With
 * `autosaveGate` B's page gets the gate of `installAutosaveGate`.
 */
async function signInElsewhere(
  context: BrowserContext,
  session: E2eUser,
  path = '/',
  { autosaveGate = false } = {},
): Promise<Page> {
  const login = await context.request.post('/api/auth/login', {
    data: { username: session.username, password: E2E_PASSWORD },
    headers: PROTOCOL_HEADER,
  });
  expect(login.ok()).toBe(true);
  const page = await context.newPage();
  if (autosaveGate) await installAutosaveGate(page);
  await page.goto(path);
  await expect(userMenu(page, session)).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), AUTH_KEY))
    .toContain(session.user.id);
  return page;
}

type AutosaveGate = { hold: () => void; release: () => void };

/**
 * A page-local gate for the editor's 2 s autosave timers (no shared browser
 * clock, so no race with a pause point): while held, a 2 s timer is queued
 * instead of scheduled (a newer keystroke still cancels it); on release the
 * queued callbacks run, so the draft rules are evaluated at release time.
 */
async function installAutosaveGate(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const AUTOSAVE_DELAY_MS = 2_000;
    const schedule = window.setTimeout.bind(window);
    const cancel = window.clearTimeout.bind(window);
    const held = new Map<number, () => void>();
    let holding = false;
    let nextId = -1;
    const gated = (handler: TimerHandler, delay?: number, ...args: unknown[]): number => {
      if (!holding || delay !== AUTOSAVE_DELAY_MS || typeof handler !== 'function') {
        return schedule(handler, delay, ...args);
      }
      const id = nextId;
      nextId -= 1;
      held.set(id, () => handler(...args));
      return id;
    };
    window.setTimeout = gated as typeof window.setTimeout;
    window.clearTimeout = ((id?: number) => {
      if (id !== undefined && held.delete(id)) return;
      cancel(id);
    }) as typeof window.clearTimeout;
    const gate: AutosaveGate = {
      hold: () => { holding = true; },
      release: () => {
        holding = false;
        for (const run of held.values()) schedule(run, 0);
        held.clear();
      },
    };
    Object.assign(window, { __autosaveGate: gate });
  });
}

const autosaveGate = (page: Page, action: keyof AutosaveGate) =>
  page.evaluate((name) => (window as Window & { __autosaveGate: AutosaveGate }).__autosaveGate[name](), action);

/** A tab that cannot hear other tabs' messages: it does not adopt B's sign-in. */
async function withoutBroadcastChannel(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'BroadcastChannel');
  });
}

/** Counts this page's `POST /api/auth/refresh` requests once `start()` was called. */
function countRefreshesAfter(page: Page) {
  let counting = false;
  let count = 0;
  page.on('request', (request) => {
    if (counting && isPost(request, '/api/auth/refresh')) count += 1;
  });
  return { start: () => { counting = true; }, count: () => count };
}

/** Opens the user menu and confirms "Sign out"; resolves the logout response. */
async function signOutFromMenu(page: Page, session: E2eUser) {
  const response = page.waitForResponse((candidate) => isPost(candidate.request(), '/api/auth/logout'));
  await userMenu(page, session).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await page.getByTestId('confirm-dialog-confirm').click();
  return response;
}

/** B's local data as the app stores it: draft, recent searches, persisted session. */
function localDataOf(page: Page, session: E2eUser) {
  return page.evaluate(({ id, authKey }) => ({
    draft: localStorage.getItem(`draft:u:${id}:new-page`),
    recent: localStorage.getItem(`compendiq-recent-searches:u:${id}`),
    session: localStorage.getItem(authKey),
  }), { id: session.user.id, authKey: AUTH_KEY });
}

/** B stays signed in: in its page, after a reload, and in a brand-new page. */
async function expectStillSignedIn(context: BrowserContext, page: Page, session: E2eUser) {
  await expect(userMenu(page, session)).toBeVisible();
  await page.reload();
  await expect(userMenu(page, session)).toBeVisible({ timeout: 15_000 });
  const fresh = await context.newPage();
  await fresh.goto('/');
  await expect(userMenu(fresh, session)).toBeVisible({ timeout: 15_000 });
  await fresh.close();
}

/** The liveness probe, used only after rows and cookie were compared: the session is B's. */
async function expectRefreshIdentity(context: BrowserContext, session: E2eUser) {
  const probe = await context.request.post('/api/auth/refresh', { headers: PROTOCOL_HEADER });
  expect(probe.status()).toBe(200);
  expect((await probe.json()).user.id).toBe(session.user.id);
}

test.describe('A sign-out names its account (#2179)', () => {
  for (const bearer of ['valid', 'stripped'] as const) {
    test(`A's stale tab with B's cookie (${bearer} bearer) ends only its own session; B keeps everything`, async ({ browser, request }) => {
      const a = await registerUser(request, uniqueUsername('a2_bind_a'));
      const b = await registerUser(request, uniqueUsername('a2_bind_b'));
      const context = await browser.newContext();
      try {
        const pageA = await context.newPage();
        await withoutBroadcastChannel(pageA);
        await signInThroughUi(pageA, a);

        // B signs in elsewhere and starts a new page: one stored draft, then a
        // different pending edit, and a recent search in B's scope.
        const pageB = await signInElsewhere(context, b, '/pages/new', { autosaveGate: true });
        const editor = pageB.locator('.ProseMirror');
        await editor.click();
        await pageB.keyboard.type('Stored by B SB31');
        await expect.poll(async () => (await localDataOf(pageB, b)).draft ?? '', { timeout: 10_000 }).toContain('SB31');
        await pageB.evaluate((id) => {
          localStorage.setItem(`compendiq-recent-searches:u:${id}`, JSON.stringify(['bob terms']));
        }, b.user.id);
        // Hold B's autosave: the second edit stays pending until released.
        await autosaveGate(pageB, 'hold');
        await pageB.keyboard.type(' pending PB32');

        // A's tab still shows A and did not adopt B.
        await expect(userMenu(pageA, a)).toBeVisible();
        const rowsBefore = await tokenRows(a, b);
        const cookieBefore = await refreshCookie(context);
        if (bearer === 'stripped') {
          await pageA.route('**/api/auth/logout', async (route) => {
            const headers = { ...route.request().headers() };
            delete headers.authorization;
            await route.continue({ headers });
          });
        }
        const refreshes = countRefreshesAfter(pageA);

        const logout = await signOutFromMenu(pageA, a);
        refreshes.start();
        expect(logout.status()).toBe(409);
        expect((await logout.json()).code).toBe('logout_account_mismatch');
        expect(logout.request().postDataJSON()).toEqual({ expectedUserId: a.user.id });
        await expect(pageA).toHaveURL(/\/login/, { timeout: 10_000 });

        // At the refusal B's second edit is still pending, not stored.
        expect((await localDataOf(pageB, b)).draft ?? '').not.toContain('PB32');
        // Released, it is written: no sign-out epoch reached B's page.
        await autosaveGate(pageB, 'release');
        await expect.poll(async () => (await localDataOf(pageB, b)).draft ?? '', { timeout: 10_000 }).toContain('PB32');
        // The server changed nothing; compared before any refresh is used.
        expect(await tokenRows(a, b)).toEqual(rowsBefore);
        expect(await refreshCookie(context)).toBe(cookieBefore);
        const local = await localDataOf(pageB, b);
        expect(local.draft).toContain('SB31');
        expect(local.recent).toBe(JSON.stringify(['bob terms']));
        expect(JSON.parse(local.session!).state.user.id).toBe(b.user.id);

        await expectRefreshIdentity(context, b);
        await expectStillSignedIn(context, pageB, b);
        expect(refreshes.count()).toBe(0);
      } finally {
        await context.close();
      }
    });
  }

  test('a stale blob still naming A: after the refusal, a reload with refresh unavailable shows A again (accepted)', async ({ browser, request }) => {
    const a = await registerUser(request, uniqueUsername('a2_bind_a'));
    const b = await registerUser(request, uniqueUsername('a2_bind_b'));
    const context = await browser.newContext();
    try {
      const pageA = await context.newPage();
      await signInThroughUi(pageA, a);
      // B's cookie replaces A's in the jar; B's session is published nowhere.
      const login = await context.request.post('/api/auth/login', {
        data: { username: b.username, password: E2E_PASSWORD },
        headers: PROTOCOL_HEADER,
      });
      expect(login.ok()).toBe(true);
      const rowsBefore = await tokenRows(a, b);

      const logout = await signOutFromMenu(pageA, a);
      expect(logout.status()).toBe(409);
      await expect(pageA).toHaveURL(/\/login/, { timeout: 10_000 });
      expect(await tokenRows(a, b)).toEqual(rowsBefore);
      expect(JSON.parse((await pageA.evaluate((key) => localStorage.getItem(key), AUTH_KEY))!).state.user.id)
        .toBe(a.user.id);

      // The end was this document's only; a reload boots from the blob.
      await pageA.route('**/api/auth/refresh', (route) => route.abort('connectionrefused'));
      await pageA.goto('/');
      await expect(userMenu(pageA, a)).toBeVisible({ timeout: 15_000 });
    } finally {
      await context.close();
    }
  });

  /**
   * B replaces A between A's logout response and A's cleanup: the logout's
   * cookie lock is released, then A's tab waits at a controlled boundary
   * while B signs in and publishes.
   */
  for (const adopted of [true, false]) {
    const outcome = adopted ? 'account_changed' : 'signed_out_locally';
    test(`B replacing A before A's cleanup, ${adopted ? 'adopted by' : 'visible to but not adopted by'} A's tab: ${outcome}`, async ({ browser, request }) => {
      const a = await registerUser(request, uniqueUsername('a2_bind_a'));
      const b = await registerUser(request, uniqueUsername('a2_bind_b'));
      const context = await browser.newContext();
      try {
        const pageA = await context.newPage();
        if (!adopted) await withoutBroadcastChannel(pageA);
        // The boundary: a logout lock request settles only once the test
        // opens it, after the lock itself was released.
        await pageA.addInitScript(() => {
          const gate = window as Window & { __logoutHold?: Promise<void> };
          const locks = navigator.locks;
          const request = locks.request.bind(locks) as (...args: unknown[]) => Promise<unknown>;
          Object.defineProperty(locks, 'request', {
            configurable: true,
            value: async (...args: unknown[]) => {
              const result = await request(...args);
              if (result instanceof Response && new URL(result.url).pathname === '/api/auth/logout' && gate.__logoutHold) {
                await gate.__logoutHold;
              }
              return result;
            },
          });
        });
        await signInThroughUi(pageA, a);
        await pageA.evaluate(() => {
          const gate = window as Window & { __logoutHold?: Promise<void>; __openLogoutHold?: () => void };
          const hold = Promise.withResolvers<void>();
          gate.__logoutHold = hold.promise;
          gate.__openLogoutHold = hold.resolve;
        });
        const refreshes = countRefreshesAfter(pageA);

        const logout = await signOutFromMenu(pageA, a);
        expect(logout.status()).toBe(200);
        // A's own sign-out completed on the server.
        await expect.poll(async () => (await tokenRows(a)).every((row) => row.revoked)).toBe(true);

        const pageB = await signInElsewhere(context, b);
        await pageB.evaluate((id) => {
          localStorage.setItem(`draft:u:${id}:new-page`, '<p>bob draft BD41</p>');
          localStorage.setItem(`compendiq-recent-searches:u:${id}`, JSON.stringify(['bob terms']));
        }, b.user.id);
        if (adopted) await expect(userMenu(pageA, b)).toBeVisible({ timeout: 10_000 });
        else await expect(userMenu(pageA, a)).toBeVisible();
        const rowsB = await tokenRows(b);
        const cookieB = await refreshCookie(context);

        refreshes.start();
        await pageA.evaluate(() => {
          (window as Window & { __openLogoutHold?: () => void }).__openLogoutHold?.();
        });
        if (adopted) {
          // account_changed: nothing was cleared for B in A's tab.
          await expect(userMenu(pageA, b)).toBeVisible();
        } else {
          await expect(pageA).toHaveURL(/\/login/, { timeout: 10_000 });
        }

        expect((await tokenRows(a)).every((row) => row.revoked)).toBe(true);
        expect(await tokenRows(b)).toEqual(rowsB);
        expect(await refreshCookie(context)).toBe(cookieB);
        const local = await localDataOf(pageB, b);
        expect(local.draft).toBe('<p>bob draft BD41</p>');
        expect(local.recent).toBe(JSON.stringify(['bob terms']));
        expect(JSON.parse(local.session!).state.user.id).toBe(b.user.id);
        if (!adopted) expect(refreshes.count()).toBe(0);

        await expectRefreshIdentity(context, b);
        await expectStillSignedIn(context, pageB, b);
      } finally {
        await context.close();
      }
    });
  }
});
