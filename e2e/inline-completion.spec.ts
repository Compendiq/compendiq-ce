import { expect, type Page, type Request } from '@playwright/test';
import { authenticateContext, bearerHeaders, registerUser, uniqueUsername, type E2eUser } from './helpers/auth';
import { spaceRoleTest } from './helpers/space-role';

// Temporary authority is settled by the `temporarySpaceRoles` fixture in a
// teardown slot of its own, after `afterEach` and independent of its deadline.
const test = spaceRoleTest();

const REVALIDATION_PATH = '/api/llm/inline-completion/browser-authorization';

/** The editor's real per-second permission/policy revalidation for one article. */
function isRevalidationOf(pageId: number) {
  return (request: Request) => new URL(request.url()).pathname === REVALIDATION_PATH
    && request.method() === 'POST' && request.postDataJSON()?.pageId === pageId;
}

test.describe('AI inline completion (#1417)', () => {
  let auth: E2eUser;
  let fixturePageId: string | null = null;

  test.afterEach(async ({ page }) => {
    // Leave the editor and trash only this test's article. Every step runs
    // even after a failed assertion or request, and each failure is reported
    // next to (never instead of) the test's own. Role settlement follows in the
    // `temporarySpaceRoles` fixture teardown: it may delete the fixture
    // account whose token trashes the article.
    const failures: unknown[] = [];
    const attempt = async (step: () => Promise<void>) => {
      try { await step(); } catch (error) { failures.push(error); }
    };
    await attempt(async () => { await page.goto('about:blank'); });
    const pageId = fixturePageId;
    if (pageId !== null) {
      await attempt(async () => {
        const removed = await page.request.delete(`/api/pages/${pageId}`, { headers: bearerHeaders(auth) });
        expect(removed.ok(), await removed.text()).toBeTruthy();
      });
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Inline completion cleanup failed');
  });

  test.beforeEach(async ({ page }) => {
    fixturePageId = null;
    auth = await registerUser(page.request, uniqueUsername('e2e_inline'));
    await authenticateContext(page.context(), auth);

    await page.route('**/api/settings', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          confluenceUrl: null,
          hasConfluencePat: false,
          selectedSpaces: [],
          theme: 'graphite',
          syncIntervalMin: 15,
          confluenceConnected: false,
          showSpaceHomeContent: true,
          customPrompts: {},
          confluencePatPromptDismissed: false,
          inlineCompletionEnabled: true,
          inlineCompletionDelay: 'fast',
          inlineCompletionMode: 'full',
          inlineCompletionCodeOnly: false,
        }),
      });
    });
    // The SPA asks with the opt-in `&unassigned=empty` (#2133); an older
    // request without it is matched too.
    await page.route(
      (url) => url.pathname === '/api/llm/usecase-default'
        && url.searchParams.get('usecase') === 'inline_completion',
      (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            usecase: 'inline_completion',
            providerId: '00000000-0000-4000-8000-000000000141',
            providerName: 'E2E provider',
            model: 'e2e-inline',
            vision: null,
          }),
        }),
    );
  });

  /**
   * A private standalone article owned by the fixture user, with its identity,
   * ownership and policy read back from the real API. Only the generated text
   * is synthetic: the completion POST answers per exact cursor context, so a
   * request sent mid-typing gets no suggestion instead of a later step's text.
   */
  async function openFixtureArticle(page: Page, completions: Record<string, string>) {
    const spaceKey = `INLINE${Date.now()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const space = await page.request.post('/api/spaces/local', {
      headers: bearerHeaders(auth), data: { key: spaceKey, name: spaceKey },
    });
    expect(space.ok(), await space.text()).toBeTruthy();
    const created = await page.request.post('/api/pages', {
      headers: bearerHeaders(auth),
      data: { title: 'Inline completion fixture', bodyHtml: '<p></p>', spaceKey, source: 'standalone', visibility: 'private', aiPolicy: 'all' },
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    const { id } = await created.json();
    // Capture the API-created identity before any subsequent assertion so a
    // failed detail/keyboard check cannot leave a live fixture behind.
    fixturePageId = String(id);
    expect(fixturePageId).toMatch(/^[1-9]\d*$/);
    const detail = await page.request.get(`/api/pages/${id}`, { headers: bearerHeaders(auth) });
    expect(detail.ok(), await detail.text()).toBeTruthy();
    const article = await detail.json();
    expect(String(article.id)).toBe(fixturePageId);
    expect(String(article.createdByUserId)).toBe(String(auth.user.id));
    expect(article).toMatchObject({
      spaceKey, source: 'standalone', visibility: 'private',
      aiPolicy: 'all', aiPolicyRevision: expect.any(Number),
    });
    await page.route('**/api/llm/inline-completion', (route) => {
      const body = route.request().postDataJSON();
      expect(body.pageId).toBe(Number(id));
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ completion: Object.hasOwn(completions, body.prefix) ? completions[body.prefix] : '', provider: 'E2E provider', model: 'e2e-inline' }),
      });
    });
    return { pageId: Number(id), spaceKey, aiPolicyRevision: article.aiPolicyRevision as number };
  }

  async function revalidationAsUser(page: Page, pageId: number) {
    return page.request.post(REVALIDATION_PATH, { headers: bearerHeaders(auth), data: { pageId } });
  }

  test('shows ghost text, accepts full/word continuations, and dismisses with Escape', async ({ page, baseURL, temporarySpaceRoles }) => {
    const fixture = await openFixtureArticle(page, {
      Start: ' continuation',
      'Start continuation with': ' next words remain',
    });
    // The editor revalidates a pending or visible suggestion every second
    // against the real browser-authorization route, which requires the global
    // llm:query permission; a freshly registered account holds none (#2120).
    // `viewer` is the least built-in role carrying it. The cleanup handle is
    // held before the write, so the fixture's teardown settles the assignment
    // whatever the grant's outcome.
    const spaceRole = temporarySpaceRoles.create({ baseURL, spaceKey: fixture.spaceKey, userId: auth.user.id, role: 'viewer' });
    await spaceRole.grant();
    const authorization = await revalidationAsUser(page, fixture.pageId);
    expect(authorization.status(), await authorization.text()).toBe(200);
    expect(await authorization.json()).toEqual({
      pageId: fixture.pageId, authorized: true, aiPolicy: 'all', aiPolicyRevision: fixture.aiPolicyRevision,
    });

    await page.goto(`/pages/${fixture.pageId}`);
    await page.getByTestId('edit-page-btn').click();
    const editor = page.locator('.tiptap');
    await expect(editor).toBeVisible({ timeout: 15_000 });
    await editor.click();
    await page.keyboard.type('Start');
    const ghost = page.getByTestId('inline-completion-ghost');
    await expect(ghost).toHaveText(' continuation');
    await expect(page.getByTestId('inline-completion-hint')).toBeVisible();

    // The next real revalidation is issued while this ghost is visible; it must
    // answer the article's current policy and leave the ghost in place.
    const revalidation = await page.waitForRequest(isRevalidationOf(fixture.pageId), { timeout: 5_000 });
    const revalidated = await revalidation.response();
    expect(revalidated, `revalidation request failed: ${revalidation.failure()?.errorText}`).not.toBeNull();
    expect(revalidated!.status(), await revalidated!.text()).toBe(200);
    expect(await revalidated!.json()).toEqual({
      pageId: fixture.pageId, authorized: true, aiPolicy: 'all', aiPolicyRevision: fixture.aiPolicyRevision,
    });
    await expect(ghost).toHaveText(' continuation');

    await page.keyboard.press('Tab');
    await expect(editor).toContainText('Start continuation');
    await expect(ghost).toHaveCount(0);

    await page.keyboard.type(' with');
    await expect(ghost).toHaveText(' next words remain');
    await page.keyboard.press(process.platform === 'darwin' ? 'Alt+]' : 'Control+]');
    await expect(editor).toContainText('Start continuation with next ');
    await expect(ghost).toHaveText('words remain');

    await page.keyboard.press('Escape');
    await expect(ghost).toHaveCount(0);
    await expect(page.getByTestId('inline-completion-hint')).toHaveCount(0);
  });

  test('a real llm:query denial on revalidation clears the ghost without touching the draft', async ({ page }) => {
    const fixture = await openFixtureArticle(page, { Start: ' continuation' });
    const denied = await revalidationAsUser(page, fixture.pageId);
    expect(denied.status(), await denied.text()).toBe(403);
    expect(await denied.json()).toMatchObject({ message: 'Permission "llm:query" required' });

    // Order, not content: hold the editor's real revalidation answer until the
    // ghost has been observed, so the denial deterministically meets a visible
    // ghost. The backend's own response is passed through unchanged.
    const gate = Promise.withResolvers<void>();
    const fetchFailures: string[] = [];
    await page.route(`**${REVALIDATION_PATH}`, async (route) => {
      try {
        const response = await route.fetch();
        await gate.promise;
        await route.fulfill({ response });
      } catch (error) {
        fetchFailures.push(String(error));
        throw error;
      }
    });
    try {
      await page.goto(`/pages/${fixture.pageId}`);
      await page.getByTestId('edit-page-btn').click();
      const editor = page.locator('.tiptap');
      await expect(editor).toBeVisible({ timeout: 15_000 });
      await editor.click();
      await page.keyboard.type('Start');
      const ghost = page.getByTestId('inline-completion-ghost');
      await expect(ghost).toHaveText(' continuation');
      await expect(page.getByTestId('inline-completion-hint')).toBeVisible();

      const [revalidated] = await Promise.all([
        page.waitForResponse((response) => isRevalidationOf(fixture.pageId)(response.request()), { timeout: 5_000 }),
        gate.resolve(),
      ]);
      expect(fetchFailures).toEqual([]);
      expect(revalidated.status(), await revalidated.text()).toBe(403);
      await expect(ghost).toHaveCount(0);
      await expect(page.getByTestId('inline-completion-hint')).toHaveCount(0);
      await expect(editor).toHaveText('Start');
    } finally {
      gate.resolve();
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });

  test('unsaved drafts issue no inline completion request', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/llm/inline-completion') requests.push(request.url());
    });
    await page.clock.install();
    const settings = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/settings' && response.request().method() === 'GET');
    await page.goto('/pages/new');
    await settings;
    const editor = page.locator('.tiptap');
    await expect(editor).toBeVisible({ timeout: 15_000 });
    await editor.click();
    await page.keyboard.type('An unsaved draft must not dispatch');
    // Run beyond the completion debounce, rather than asserting before it fires.
    await page.clock.runFor(2_000);
    expect(requests).toEqual([]);
    await expect(page.getByTestId('inline-completion-ghost')).toHaveCount(0);
    await expect(editor).toContainText('An unsaved draft must not dispatch');
  });
});
