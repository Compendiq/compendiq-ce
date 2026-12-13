import { randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, type Page, type Response } from '@playwright/test';
import { authenticateContext, registerUser, uniqueUsername } from './helpers/auth';
import { privilegedClient, type PrivilegedCall } from './helpers/privileged-client';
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

type Cleanup = () => Promise<unknown>;
type SiteOwner = { check(): void; defer(step: Cleanup): void };

const test = spaceRoleTest().extend<{ siteOwner: SiteOwner; site: Site }>({
  // Playwright shares each fixture's slot between setup and teardown, and can
  // skip teardown entirely after a setup timeout. Establish this owner first.
  siteOwner: [async ({}, use, info) => {
    const steps: Cleanup[] = [];
    let closed = false;
    function check() {
      if (closed || info.status !== 'passed') throw new Error('Confluence fixture setup has ended');
    }
    await use({ check, defer(step) { check(); steps.push(step); } });
    closed = true;
    const failures: unknown[] = [];
    for (const step of steps.reverse()) {
      try { await step(); } catch (error) { failures.push(error); }
    }
    // Playwright reports these alongside the original setup/test failure.
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, `Confluence cleanup failed: ${failures.join('; ')}`);
  }, { timeout: 75_000 }],

  site: [async ({ baseURL, context, temporarySpaceRoles, siteOwner }, use) => {
    const { check, defer } = siteOwner;
    const credentials = privilegedFixtureCredentials(baseURL);
    const call = privilegedClient(baseURL!, new AbortController().signal);
    // Register the drain before dispatch. An HTTP timeout destroys the
    // request, not the server's transaction: look for the committed effect
    // before undoing it. Still attempt restoration if that proof fails.
    function write(action: string, init: PrivilegedCall, committed: () => Promise<boolean>) {
      defer(async () => {
        if (!await answered) {
          await expect.poll(committed, { timeout: 10_000, message: `${action}: write outcome uncertain` }).toBe(true);
        }
      });
      const sent = call(action, init);
      const answered = sent.then(() => true, () => false);
      return sent;
    }
    const login = await call('Admin login', {
      method: 'POST', path: '/api/auth/login', body: credentials, expected: 200, timeoutMs: 5000, readJson: true,
    });
    if (!login || typeof login !== 'object' || !('accessToken' in login) || typeof login.accessToken !== 'string' || !login.accessToken) {
      throw new Error('Admin login did not return a token');
    }
    const admin = { bearer: login.accessToken, expected: 200, timeoutMs: 5000 };
    const path = '/api/admin/ai-policy/activation';
    async function activationEnabled() {
      const state = await call('Reading AI policy activation', { ...admin, method: 'GET', path, readJson: true });
      if (!state || typeof state !== 'object' || !('enabled' in state) || typeof state.enabled !== 'boolean') {
        throw new Error('Cannot establish the AI policy activation state');
      }
      return state.enabled;
    }
    const enabled = await activationEnabled();
    if (!enabled && process.env.E2E_CI !== '1') {
      throw new Error('Run with the disposable E2E_CI stack or enable article AI policy on the disposable loopback instance first');
    }
    const spaceKey = `NAV${randomBytes(10).toString('hex').toUpperCase()}`;
    const providerId = String(randomInt(10_000_000, 100_000_000));
    const { server, creates } = confluence(spaceKey, providerId);
    async function fixtureSpace() {
      const spaces = await call('Checking fixture space ownership', { ...admin, method: 'GET', path: '/api/spaces', readJson: true });
      if (!Array.isArray(spaces)) throw new Error('Could not check space ownership');
      return spaces.find(space => space.key === spaceKey);
    }
    if (await fixtureSpace()) throw new Error('Refusing to reuse an existing space');
    defer(async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback Confluence port');
    const confluenceUrl = `http://127.0.0.1:${address.port}`;
    const username = uniqueUsername('e2e_nav');
    check();
    const editor = await registerUser(context.request, username);
    expect(editor.user.username).toBe(username);
    expect(editor.user.role).toBe('user');
    // Open both blank tabs before the auth init script: about:blank has no
    // localStorage origin. The second tab first navigates after publication.
    const fresh = await context.newPage();
    await authenticateContext(context, editor);
    const user = { bearer: editor.accessToken, expected: 200, timeoutMs: 5000 };
    let rolePending = false;
    defer(async () => {
      if (rolePending) throw new Error(`Cannot disconnect ${spaceKey} before role settlement`);
      await call('Disconnecting the fixture provider', {
        ...user, method: 'PUT', path: '/api/settings', body: { confluenceUrl: null, confluencePat: null },
      });
    });
    await write('Connecting the fixture provider', {
      ...user, method: 'PUT', path: '/api/settings', body: { confluenceUrl, confluencePat: 'loopback-fixture', confluenceEnabled: true },
    }, async () => {
      const settings = await call('Checking fixture connection', { ...user, method: 'GET', path: '/api/settings', readJson: true });
      return !!settings && typeof settings === 'object' && 'confluenceUrl' in settings && settings.confluenceUrl === confluenceUrl;
    });

    check();
    const role = temporarySpaceRoles.create({ baseURL, spaceKey, userId: editor.user.id, role: 'editor' });
    let synced = false;
    defer(async () => {
      if (!synced) return;
      if (rolePending) throw new Error(`Cannot unsync ${spaceKey} before role settlement`);
      const space = await fixtureSpace();
      if (!space) return;
      if (space.name !== `Fixture ${spaceKey}` || space.source !== 'confluence') {
        throw new Error('Refusing to remove an unconfirmed fixture space');
      }
      await call('Removing the fixture space', { ...admin, method: 'DELETE', path: `/api/spaces/${spaceKey}` });
    });
    // Both unsync and disconnect delete assignments. release() fences even a
    // pending grant; temporarySpaceRoles also owns its independent fallback.
    rolePending = true;
    defer(async () => {
      await role.release();
      rolePending = false;
    });
    await role.grant();

    // Bare idle can precede dispatch. A stamped embedding status means the
    // space walk finished; the remaining dirty-page scan is global.
    async function waitForSync() {
      let failed = false;
      await expect.poll(async () => {
        const state = await call('Checking fixture sync', { ...user, method: 'GET', path: '/api/sync/status', readJson: true });
        if (!state || typeof state !== 'object' || !('status' in state)) return false;
        failed = state.status === 'error';
        return failed || ((state.status === 'embedding' || state.status === 'idle')
          && 'lastSynced' in state && typeof state.lastSynced === 'string');
      }, { timeout: 15_000, message: `Could not confirm sync completion for ${spaceKey}` }).toBe(true);
      synced = true;
      return !failed;
    }
    defer(async () => {
      await Promise.allSettled([sync]);
      if (!synced) await waitForSync();
    });
    const sync = call('Starting fixture sync', { ...user, method: 'POST', path: '/api/sync' });
    await sync;
    expect(await waitForSync()).toBe(true);
    const spaces = await call('Reading synced spaces', { ...user, method: 'GET', path: '/api/spaces', readJson: true });
    expect(spaces).toContainEqual(expect.objectContaining({
      key: spaceKey, name: `Fixture ${spaceKey}`, source: 'confluence', lastSynced: expect.any(String),
    }));
    if (!enabled) {
      defer(async () => {
        await call('Restoring AI policy activation', { ...admin, method: 'PUT', path, body: { enabled: false } });
        if (await activationEnabled()) throw new Error('AI policy activation was not restored');
      });
      await write('Enabling article AI policy', {
        ...admin, method: 'PUT', path, body: { enabled: true, acknowledgeLegacyClients: true },
      }, activationEnabled);
    }
    check();
    await use({ spaceKey, providerId, creates, fresh });
  }, { timeout: 45_000 }],
});

test('a newly created Confluence article keeps its local URL, body and policy through reload and sidebar navigation', async ({ page, site }) => {
  const { providerId, spaceKey, creates, fresh } = site;
  const pageErrors: Error[] = [];
  page.context().on('weberror', event => pageErrors.push(event.error()));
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
  expect(pageErrors).toEqual([]);
});
