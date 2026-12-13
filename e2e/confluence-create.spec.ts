import { randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, type Page, type Response } from '@playwright/test';
import { authenticateContext, bearerHeaders, registerUser, uniqueUsername } from './helpers/auth';
import { privilegedClient } from './helpers/privileged-client';
import { privilegedFixtureCredentials, spaceRoleTest } from './helpers/space-role';

// Only Confluence is simulated. The real sync creates the space (an unsynced
// selector entry alone would make POST /pages infer standalone provenance).
function confluence(spaceKey: string, providerId: string) {
  const creates: unknown[] = [];
  let labels: unknown = [];
  const server = createServer(async (request, response) => {
    const path = new URL(request.url!, 'http://localhost').pathname;
    response.setHeader('Content-Type', 'application/json');
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      if (request.method === 'GET' && path === '/rest/api/space') {
        response.end(JSON.stringify({ results: [{ key: spaceKey, name: `Fixture ${spaceKey}`, type: 'global' }] }));
      } else if (request.method === 'GET' && ['/rest/api/content', '/rest/api/content/search'].includes(path)) {
        response.end(JSON.stringify({ results: [] }));
      } else if (request.method === 'POST' && path === '/rest/api/content') {
        const payload = JSON.parse(raw);
        creates.push(payload);
        response.end(JSON.stringify({ ...payload, id: providerId, status: 'current', version: { number: 1, when: new Date().toISOString() } }));
      } else if (path === `/rest/api/content/${providerId}/label`) {
        if (request.method === 'POST') labels = JSON.parse(raw);
        response.end(JSON.stringify({ results: labels }));
      } else {
        response.writeHead(404).end('{}');
      }
    } catch {
      response.writeHead(400).end('{}');
    }
  });
  return { server, creates };
}

type Site = { spaceKey: string; providerId: string; creates: unknown[]; fresh: Page };

// Privileged requests stay out of Playwright traces. Restore the activation
// switch only if this fixture changed it, and only on the fresh CI stack.
const test = spaceRoleTest().extend<{ site: Site }>({
  site: [async ({ baseURL, context, temporarySpaceRoles }, use) => {
    const credentials = privilegedFixtureCredentials(baseURL);
    const call = privilegedClient(baseURL!, new AbortController().signal);
    const login = await call('Admin login', {
      method: 'POST', path: '/api/auth/login', body: credentials, expected: 200, timeoutMs: 5000, readJson: true,
    });
    if (!login || typeof login !== 'object' || !('accessToken' in login) || typeof login.accessToken !== 'string' || !login.accessToken) {
      throw new Error('Admin login did not return a token');
    }
    const admin = { bearer: login.accessToken, expected: 200, timeoutMs: 5000 };
    const path = '/api/admin/ai-policy/activation';
    const state = await call('Reading AI policy activation', { ...admin, method: 'GET', path, readJson: true });
    if (!state || typeof state !== 'object' || !('enabled' in state) || typeof state.enabled !== 'boolean') {
      throw new Error('Cannot establish the original AI policy activation state');
    }
    if (!state.enabled && process.env.E2E_CI !== '1') {
      throw new Error('Run with the disposable E2E_CI stack or enable article AI policy on the disposable loopback instance first');
    }
    const spaceKey = `NAV${randomBytes(10).toString('hex').toUpperCase()}`;
    const providerId = String(randomInt(10_000_000, 100_000_000));
    const { server, creates } = confluence(spaceKey, providerId);
    const cleanup: Array<() => Promise<unknown>> = [];
    async function fixtureSpace() {
      const spaces = await call('Checking fixture space ownership', { ...admin, method: 'GET', path: '/api/spaces', readJson: true });
      if (!Array.isArray(spaces)) throw new Error('Could not check space ownership');
      return spaces.find(space => space.key === spaceKey);
    }
    if (await fixtureSpace()) throw new Error('Refusing to reuse an existing space');
    const failures: unknown[] = [];
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      cleanup.push(async () => {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback Confluence port');
      const username = uniqueUsername('e2e_nav');
      const editor = await registerUser(context.request, username);
      expect(editor.user.username).toBe(username);
      expect(editor.user.role).toBe('user');
      // Open both blank tabs before the auth init script: about:blank has no
      // localStorage origin. The second tab first navigates after publication.
      const fresh = await context.newPage();
      await authenticateContext(context, editor);
      const headers = bearerHeaders(editor);
      cleanup.push(() => call('Disconnecting the fixture provider', {
        method: 'PUT', path: '/api/settings', bearer: editor.accessToken, expected: 200, timeoutMs: 5000,
        body: { confluenceUrl: null, confluencePat: null },
      }));
      const settings = await context.request.put('/api/settings', {
        headers, data: { confluenceUrl: `http://127.0.0.1:${address.port}`, confluencePat: 'loopback-fixture', confluenceEnabled: true },
      });
      expect(settings.ok()).toBe(true);
      const role = temporarySpaceRoles.create({ baseURL, spaceKey, userId: editor.user.id, role: 'editor' });
      await role.grant();
      // Unsync deletes assignments too, so settle the confirmed grant first.
      cleanup.push(async () => {
        const space = await fixtureSpace();
        if (!space) return;
        if (space.name !== `Fixture ${spaceKey}` || space.source !== 'confluence') {
          throw new Error('Refusing to remove an unconfirmed fixture space');
        }
        await call('Removing the fixture space', { ...admin, method: 'DELETE', path: `/api/spaces/${spaceKey}` });
      });
      cleanup.push(() => role.release());
      const sync = await context.request.post('/api/sync', { headers });
      expect(sync.ok()).toBe(true);
      await expect.poll(async () => {
        const status = await context.request.get('/api/sync/status', { headers });
        return (await status.json()).status;
      }, { timeout: 15_000 }).toBe('idle');
      const spaces = await context.request.get('/api/spaces', { headers });
      expect(await spaces.json()).toContainEqual(expect.objectContaining({
        key: spaceKey, name: `Fixture ${spaceKey}`, source: 'confluence', lastSynced: expect.any(String),
      }));
      if (!state.enabled) {
        cleanup.push(() => call('Restoring AI policy activation', { ...admin, method: 'PUT', path, body: { enabled: false } }));
        await call('Enabling article AI policy', { ...admin, method: 'PUT', path, body: { enabled: true, acknowledgeLegacyClients: true } });
      }
      await use({ spaceKey, providerId, creates, fresh });
    } catch (error) {
      failures.push(error);
    } finally {
      for (const step of cleanup.reverse()) {
        try { await step(); } catch (error) { failures.push(error); }
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'Confluence fixture failed');
  }, { timeout: 45_000 }],
});

test('a newly created Confluence article keeps its local URL, body and policy through reload and sidebar navigation', async ({ page, site }) => {
  const { providerId, spaceKey, creates, fresh } = site;
  const title = `Published article ${providerId}`;
  const body = 'This paragraph was saved through the Confluence editor.';
  await page.goto('/pages/new');
  await page.getByTestId('article-type-confluence').click();
  await page.getByLabel('Select space').selectOption(spaceKey);
  await page.getByLabel('Page title', { exact: true }).fill(title);
  await page.locator('.tiptap').fill(body);
  await page.getByTestId('tag-popover-trigger').click();
  const tag = page.getByPlaceholder('Add a tag...');
  await tag.fill('local-ai-only');
  await tag.press('Enter');
  await page.getByTestId('tag-popover-trigger').click();

  const detail = (tab: Page) => tab.waitForResponse(res => res.request().method() === 'GET' && /\/api\/pages\/\d+$/.test(res.url()));
  const [created, initial] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && res.url().endsWith('/api/pages')),
    detail(page),
    page.getByRole('button', { name: 'Create Page', exact: true }).click(),
  ]);
  expect(created.status()).toBe(200);
  const result = await created.json();
  expect(result).toMatchObject({ id: providerId, source: 'confluence', localPageId: expect.any(Number) });
  const id = String(result.localPageId);
  expect(id).not.toBe(providerId);
  const path = `/pages/${id}`;
  async function assertArticle(tab: Page, response: Response) {
    await expect(tab).toHaveURL(path);
    expect(new URL(response.url()).pathname).toBe(`/api${path}`);
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ id, confluenceId: providerId, source: 'confluence', spaceKey, title, bodyText: body, aiPolicy: 'local_only' });
    await expect(tab.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expect(tab.getByRole('main').getByText(body, { exact: true })).toBeVisible();
    const policy = tab.getByTestId('ai-policy-chip-compact');
    await expect(policy).toBeVisible();
    await expect(policy).toHaveAttribute('data-policy', 'local_only');
  }
  await assertArticle(page, initial);
  const url = page.url();
  await assertArticle(page, (await Promise.all([detail(page), page.reload()]))[0]);
  await fresh.setViewportSize({ width: 390, height: 844 });
  await assertArticle(fresh, (await Promise.all([detail(fresh), fresh.goto(url)]))[0]);
  await fresh.close();

  await page.goto('/');
  const row = page.getByRole('treeitem').filter({ hasText: title });
  await expect(row).toHaveAttribute('data-page-id', id);
  await assertArticle(page, (await Promise.all([detail(page), row.click()]))[0]);
  await assertArticle(page, (await Promise.all([detail(page), page.reload()]))[0]);
  expect(creates).toEqual([expect.objectContaining({
    title, space: { key: spaceKey },
    body: { storage: { representation: 'storage', value: expect.stringContaining(body) } },
  })]);
});
