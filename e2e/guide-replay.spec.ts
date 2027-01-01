import { expect, type Page, type Request } from '@playwright/test';
import { authenticateContext, bearerHeaders, registerUser, uniqueUsername } from './helpers/auth';
import { spaceRoleTest } from './helpers/space-role';
import { replay } from './helpers/guide';

const test = spaceRoleTest();
const filtered = '/?space=DEV&search=runbook&sort=title';
const guide = (page: Page) => page.getByRole('region', { name: 'Getting started', exact: true });
const search = (page: Page) => page.getByTestId('page-search-field').getByRole('textbox');
const rows = (page: Page) => page.locator('[data-result-id]');
const isSettings = (request: Request) => new URL(request.url()).pathname === '/api/settings';

async function dismiss(page: Page) {
  let written = false;
  const confirmed = page.waitForResponse(response => {
    if (!isSettings(response.request())) return false;
    if (response.request().method() === 'PUT') written = true;
    return written && response.request().method() === 'GET';
  });
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('onboarding-dismiss')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeFocused();
  await expect(guide(page)).toHaveCount(0);
  expect((await (await confirmed).json()).onboardingState.dismissed).toBe(true);
}

async function settle(page: Page) {
  await page.evaluate(() => {
    const frame = Promise.withResolvers<void>();
    requestAnimationFrame(() => requestAnimationFrame(() => frame.resolve()));
    return frame.promise;
  });
}

// Count only result endpoints, not tree, pin, permission or detail reads. Keep
// captures free of request headers, account data, queries and response bodies.
function observe(page: Page) {
  const counts = { pages: 0, search: 0, saves: 0 };
  const faults: string[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (isSettings(request) && request.method() === 'PUT') counts.saves++;
    if (request.method() !== 'GET') return;
    if (pathname === '/api/pages') counts.pages++;
    if (pathname === '/api/search') counts.search++;
  });
  page.on('pageerror', () => faults.push('page error'));
  page.on('console', entry => {
    if (entry.type() !== 'error') return;
    const resource = /^Failed to load resource: the server responded with a status of (401|503)/.exec(entry.text());
    faults.push(resource ? `console ${resource[1]}` : 'console error');
  });
  page.on('response', response => { if (response.status() >= 400) faults.push(`HTTP ${response.status()}`); });
  page.on('requestfailed', request => {
    if (request.failure()?.errorText !== 'net::ERR_ABORTED') faults.push('network error');
  });
  function delta(before: typeof counts) {
    return { pages: counts.pages - before.pages, search: counts.search - before.search, saves: counts.saves - before.saves };
  }
  return { counts, delta, faults };
}

test('the guide preserves a paged Library, including pending input and empty results', async ({ page, request, baseURL, temporarySpaceRoles }, info) => {
  test.setTimeout(120_000);
  const editor = await registerUser(page.request, uniqueUsername('guide'));
  const other = await registerUser(request, uniqueUsername('private'));
  const headers = bearerHeaders(editor);
  const space = await page.request.post('/api/spaces/local', { headers, data: { key: 'DEV', name: 'Development' } });
  expect(space.ok()).toBe(true);
  const role = temporarySpaceRoles.create({ baseURL, spaceKey: 'DEV', userId: editor.user.id, role: 'editor' });
  const owned: Array<{ id: string; headers: typeof headers }> = [];
  const seed = async (title: string, owner = editor) => {
    const auth = bearerHeaders(owner);
    const response = await page.request.post('/api/pages', { headers: auth,
      data: { title, bodyHtml: `<p>${title}</p>`, source: 'standalone', spaceKey: 'DEV', visibility: 'private' },
    });
    expect(response.ok()).toBe(true);
    const id = String((await response.json()).id);
    owned.push({ id, headers: auth });
    return id;
  };
  try {
    await role.grant();
    const settings = async () => (await page.request.get('/api/settings', { headers })).json();
    expect((await settings()).selectedSpaces).toContain('DEV');
    for (let i = 1; i <= 72; i++) await seed(`Runbook ${String(i).padStart(3, '0')}`);
    const excluded = [await seed('Directory'), await seed('Runbook 012 private', other)];
    const denied = await page.request.get(`/api/pages/${excluded[1]}`, { headers });
    expect([403, 404]).toContain(denied.status());
    const inaccessible = await request.get(`/api/pages/${owned[0].id}`, { headers: bearerHeaders(other) });
    expect([403, 404]).toContain(inaccessible.status());
    expect((await (await page.request.get('/api/embeddings/status', { headers })).json()).embeddedPages).toBe(0);
    await authenticateContext(page.context(), editor);
    const { counts, delta, faults } = observe(page);
    for (const keyword of [false, true]) {
      const mode = keyword ? 'keyword' : 'fallback';
      const path = filtered + (keyword ? '&mode=keyword' : '');
      const saved = await page.request.put('/api/settings', { headers, data: {
        confluenceEnabled: !keyword, confluencePatPromptDismissed: true, onboardingState: { dismissed: true },
      } });
      expect(saved.ok()).toBe(true);
      await page.emulateMedia({ colorScheme: keyword ? 'light' : 'dark', reducedMotion: 'reduce' });
      const initial = { ...counts };
      await page.goto(path);
      await expect(rows(page).first()).toBeVisible();
      await page.getByRole('button', { name: 'Next page' }).click();
      await expect(page.getByText(/^Page 2 of /)).toBeVisible();
      const pageTwo = page.url();
      expect(new URL(pageTwo).searchParams.get('sort')).toBe('title');
      expect(new URL(pageTwo).searchParams.get('space')).toBe('DEV');
      const list = page.getByTestId('library-scroll');
      // Keyword rows are virtual. Walk the same viewport range each time:
      // Next page can leave the viewport at the end, Back starts at the top.
      const ordered = async () => {
        await expect(page.getByTestId('library-results-region')).toHaveAttribute('aria-busy', 'false');
        await expect(rows(page).first()).toBeVisible();
        const ids = new Set<string>();
        const height = await list.evaluate(node => node.clientHeight);
        for (let top = 0; top <= 22 * height; top += height) {
          await list.evaluate((node, y) => node.scrollTo(0, y), top);
          await settle(page);
          const visible = await rows(page).evaluateAll(nodes => nodes.map(node => node.getAttribute('data-result-id')!));
          for (const id of visible) ids.add(id);
          if (!keyword || await list.evaluate(node => node.scrollTop + node.clientHeight >= node.scrollHeight - 1)) break;
        }
        await list.evaluate(node => node.scrollTo(0, 0));
        await settle(page);
        return [...ids];
      };
      const ids = await ordered();
      expect(ids).toHaveLength(keyword ? 22 : 10);
      expect(ids.every(id => !excluded.includes(id))).toBe(true);
      const first = ids[0];
      const loading = delta(initial);
      const roundTrip = async () => {
        const before = { ...counts };
        await page.locator(`[data-result-id="${first}"] button`).first().click();
        await expect(page).toHaveURL(new RegExp(`/pages/${first}$`));
        await expect(page.getByTestId('edit-page-btn')).toBeVisible();
        await page.goBack();
        await expect(page).toHaveURL(pageTwo);
        await expect(page.getByText(/^Page 2 of /)).toBeVisible();
        expect(await ordered()).toEqual(ids);
        return delta(before);
      };
      // The first Back also warms page two's immediate keyword cache.
      // Compare the next two returns on identical, warm query keys.
      const coldBack = await roundTrip();
      const ordinary = await roundTrip();
      const settledFaults = faults.length;
      const history = await page.evaluate(() => window.history.length);
      const watch = await page.evaluateHandle(({ allowed }) => {
        const result = { flash: false, focuses: 0 };
        const root = document.querySelector('[data-testid="library-scroll"]')!;
        root.addEventListener('focusin', event => {
          if ((event.target as HTMLElement).matches('[aria-labelledby="onboarding-checklist-heading"]')) result.focuses++;
        });
        const observer = new MutationObserver(() => {
          for (const row of root.querySelectorAll<HTMLElement>('[data-result-id]')) {
            if (!allowed.includes(row.dataset.resultId!)) result.flash = true;
          }
        });
        observer.observe(root, { childList: true, subtree: true });
        return result;
      }, { allowed: ids });
      if (!keyword) await expect(page.getByText(/No embeddings found/)).toBeVisible();
      await list.evaluate(node => node.scrollTo(0, node.scrollHeight));
      await expect.poll(() => list.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
      const baseline = { ...counts };
      await settle(page);
      const idle = delta(baseline);
      const before = { ...counts };
      await replay(page, keyword ? 'Space' : 'Enter');
      await expect(guide(page)).toBeFocused();
      await expect(guide(page)).toBeInViewport();
      await expect(guide(page).getByRole('listitem')).toHaveCount(keyword ? 3 : 5);
      await expect(guide(page)).toHaveCSS('outline-style', 'solid');
      await expect(page.locator('html')).toHaveAttribute('data-theme-type', keyword ? 'light' : 'dark');
      if (process.env.GUIDE_CAPTURE && !process.env.CI) await page.screenshot({ path: info.outputPath(`${mode}.png`) });
      if (!keyword) {
        const desktop = page.viewportSize()!;
        await page.setViewportSize({ width: 320, height: 700 });
        await expect(guide(page)).toBeFocused();
        await expect(guide(page).getByRole('listitem')).toHaveCount(5);
        expect(await guide(page).evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        if (process.env.GUIDE_CAPTURE && !process.env.CI) await page.screenshot({ path: info.outputPath('confluence-phone.png') });
        await page.setViewportSize(desktop);
      }
      await expect(page).toHaveURL(pageTwo);
      await expect(search(page)).toHaveValue('runbook');
      expect(await watch.jsonValue()).toEqual({ flash: false, focuses: 1 });
      const reveal = delta(before);
      expect(reveal).toEqual({ ...idle, saves: 1 });
      expect(await ordered()).toEqual(ids);
      await dismiss(page);
      expect(await ordered()).toEqual(ids);
      expect(await watch.jsonValue()).toEqual({ flash: false, focuses: 1 });
      expect(await page.evaluate(() => window.history.length)).toBe(history);
      const throughDismiss = delta(before);
      expect(throughDismiss).toEqual({ ...idle, saves: 2 });
      const back = await roundTrip();
      expect(back).toEqual(ordinary);
      expect(faults.slice(settledFaults)).toEqual([]);
      const type = async (withReplay: boolean) => {
        const start = { ...counts };
        await search(page).fill('absentterm');
        if (withReplay) {
          await page.locator('[data-session-menu-trigger]').press('Enter');
          const item = page.getByRole('menuitem', { name: 'Getting Started Guide' });
          await expect(item).toBeVisible();
          // The raw change already reset sort and page. Only the term waits
          // for the debounce, so it must still name the previous query here.
          expect(new URL(page.url()).searchParams.get('search')).toBe('runbook');
          await item.press('Enter');
          await expect(guide(page)).toBeFocused();
        }
        await expect(search(page)).toHaveValue('absentterm');
        await expect(page).toHaveURL(/search=absentterm/);
        await expect(rows(page)).toHaveCount(0);
        await expect(page.getByText(/No pages match "absentterm"|Keyword search found no matches/).first()).toBeVisible();
        expect(new URL(page.url()).searchParams.has('page')).toBe(false);
        return delta(start);
      };
      const typed = await type(false);
      const typedURL = page.url();
      await page.goto(pageTwo);
      await expect(page.getByText(/^Page 2 of /)).toBeVisible();
      await expect(page.getByTestId('library-results-region')).toHaveAttribute('aria-busy', 'false');
      await expect(rows(page).first()).toBeVisible();
      await settle(page);
      const replayTyped = await type(true);
      expect(replayTyped).toEqual({ ...typed, saves: 1 });
      await expect(page).toHaveURL(typedURL);
      const emptyStart = { ...counts };
      const emptyURL = page.url();
      await replay(page);
      await expect(guide(page)).toBeFocused();
      await expect(page).toHaveURL(emptyURL);
      await expect(rows(page)).toHaveCount(0);
      expect(delta(emptyStart)).toEqual({ ...idle, saves: 1 });
      console.log(mode, { loading, coldBack, idle, reveal, throughDismiss, ordinary, back, typed, replayTyped, empty: delta(emptyStart) });
    }
    console.log('cold boot 401s', faults.filter(fault => fault === 'HTTP 401').length);
    expect(faults.filter(fault => !['HTTP 401', 'console 401'].includes(fault))).toEqual([]);
  } finally {
    await page.goto('about:blank');
    for (const item of owned) {
      const removed = await page.request.delete(`/api/pages/${item.id}`, { headers: item.headers });
      expect.soft(removed.ok()).toBe(true);
    }
    await role.release();
    expect((await page.request.delete('/api/spaces/local/DEV', { headers })).ok()).toBe(true);
  }
});

test('replay owns focus only until the user moves on, and retries uncertain saves read-first', async ({ page, baseURL, temporarySpaceRoles }, info) => {
  const editor = await registerUser(page.request, uniqueUsername('guide_focus'));
  const headers = bearerHeaders(editor);
  const key = `GUIDE${Date.now()}`;
  expect((await page.request.post('/api/spaces/local', { headers, data: { key, name: 'Guide' } })).ok()).toBe(true);
  const role = temporarySpaceRoles.create({ baseURL, spaceKey: key, userId: editor.user.id, role: 'editor' });
  let article: string | undefined;
  try {
    await role.grant();
    const settings = async () => (await (await page.request.get('/api/settings', { headers })).json()).onboardingState;
    expect((await page.request.put('/api/settings', { headers, data: {
      confluenceEnabled: false, onboardingState: { dismissed: true, firstAiQueryMade: true },
    } })).ok()).toBe(true);
    await authenticateContext(page.context(), editor);
    await page.goto('/?search=absentterm&mode=keyword');
    await expect(search(page)).toHaveValue('absentterm');
    const { counts, faults } = observe(page);
    const guideURL = page.url();
    const gate = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    await page.route('**/api/settings', async route => {
      if (route.request().method() === 'PUT') {
        saving.resolve();
        await gate.promise;
      }
      await route.continue();
    });
    await replay(page);
    await saving.promise;
    await replay(page, 'Space');
    await expect(page.locator('[data-session-menu-trigger]')).toBeFocused();
    await search(page).focus();
    await search(page).blur();
    const scrolls = await page.evaluateHandle(() => {
      const calls = { guide: 0 };
      const original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (args) {
        if (this.matches('[data-testid=onboarding-checklist]')) calls.guide++;
        original.call(this, args);
      };
      return calls;
    });
    const confirmation = page.waitForResponse(response => isSettings(response.request()) && response.request().method() === 'GET');
    gate.resolve();
    expect((await (await confirmation).json()).onboardingState.dismissed).toBe(false);
    await expect(guide(page)).toBeVisible();
    await settle(page);
    await expect(guide(page)).not.toBeFocused();
    expect(await scrolls.jsonValue()).toEqual({ guide: 0 });
    expect(counts.saves).toBe(1);
    await page.unroute('**/api/settings');
    await page.reload();
    await expect(guide(page)).toBeVisible();
    await expect(guide(page)).not.toBeFocused();
    await page.setViewportSize({ width: 320, height: 700 });
    await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
    await replay(page);
    await expect(guide(page)).toBeFocused();
    await expect(guide(page)).toHaveCSS('outline-width', '2px');
    expect(await guide(page).evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    if (process.env.GUIDE_CAPTURE && !process.env.CI) await page.screenshot({ path: info.outputPath('forced-narrow.png') });
    await dismiss(page);

    // First refusal never reaches the server. The second response is lost
    // after the real commit. Retry must repeat only those exact bytes.
    const packets: string[] = [];
    const methods: string[] = [];
    let puts = 0;
    const read = Promise.withResolvers<void>();
    await page.route('**/api/settings', async route => {
      const method = route.request().method();
      methods.push(method);
      if (method === 'PUT') {
        packets.push(route.request().postData()!);
        if (puts === 2) return route.continue();
        if (++puts === 2) expect((await route.fetch()).ok()).toBe(true);
        await route.fulfill({ status: 503, json: { message: 'Unavailable' } });
      } else {
        if (puts === 1) await read.promise;
        await route.continue();
      }
    });
    const message = 'Could not open Getting started. Try again.';
    const feedback = await page.evaluateHandle(text => {
      const regions = new Set(document.querySelectorAll('[aria-live="polite"][aria-atomic="true"]'));
      const events: string[] = [];
      let retry: Element | null = null;
      const observer = new MutationObserver(records => {
        for (const { target } of records) {
          if (target.textContent === text && regions.has(target as Element)) events.push(text);
        }
      });
      for (const region of regions) observer.observe(region, { childList: true, characterData: true, subtree: true });
      document.addEventListener('focusin', event => {
        if (event.target instanceof Element && event.target.textContent === 'Retry') retry = event.target;
        if (event.target instanceof Element && event.target.matches('[data-testid=onboarding-checklist]')) {
          requestAnimationFrame(() => {
            events.push(retry?.isConnected && retry.getAttribute('aria-disabled') === 'true'
              ? 'handoff' : 'lost retry');
          });
        }
      });
      return { events };
    }, message);
    await replay(page);
    const error = page.locator('[aria-live], [role=status], [role=alert]').filter({ hasText: message });
    await expect(error).toHaveCount(1);
    await expect(error).toHaveAttribute('aria-live', 'polite');
    await expect(error).toHaveAttribute('aria-atomic', 'true');
    await expect(page.locator('[data-session-menu-trigger]')).toBeFocused();
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible();
    if (process.env.GUIDE_CAPTURE && !process.env.CI) await page.screenshot({ path: info.outputPath('retry-narrow.png') });
    await retry.press('Enter');
    const pending = page.getByRole('button', { name: 'Retrying…' });
    await expect(pending).toBeFocused();
    await expect(pending).toHaveAttribute('aria-disabled', 'true');
    await expect(error).toHaveCount(0);
    await page.keyboard.press('Space');
    read.resolve();
    await expect(retry).toBeFocused();
    await expect(error).toHaveCount(1);
    expect(await feedback.jsonValue()).toEqual({ events: [message, message] });
    await page.keyboard.press('Enter');
    await expect(guide(page)).toBeFocused();
    await expect(retry).toHaveCount(0);
    await expect(pending).toHaveCount(0);
    expect(await feedback.jsonValue()).toEqual({ events: [message, message, 'handoff'] });
    expect(methods).toEqual(['GET', 'PUT', 'GET', 'PUT', 'GET', 'PUT', 'GET']);
    expect(new Set(packets).size).toBe(1);
    await expect(page).toHaveURL(guideURL);
    expect(faults.filter(fault => fault === 'HTTP 503')).toHaveLength(2);
    expect(faults.filter(fault => !['HTTP 503', 'console 503', 'HTTP 401', 'console 401'].includes(fault))).toEqual([]);
    console.log('fault injection', { methods, faults });
    await page.unroute('**/api/settings');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ forcedColors: 'none', reducedMotion: 'no-preference' });
    const shortcuts = page.getByRole('button', { name: 'Show shortcuts' });
    await shortcuts.press('Enter');
    await expect(page.getByRole('textbox', { name: 'Search shortcuts' })).toBeFocused();
    await expect.poll(async () => (await settings()).shortcutsModalViewed).toBe(true);
    await page.keyboard.press('Escape');
    await expect(shortcuts).toBeFocused();
    await replay(page);
    await expect(guide(page)).toBeFocused();
    await dismiss(page);
    await page.goto('/pages/new');
    await page.getByLabel('Select space').selectOption(key);
    await page.getByLabel('Page title', { exact: true }).fill('Guide authoring');
    await page.locator('.tiptap').fill('Local content');
    await page.getByRole('button', { name: 'Create Page', exact: true }).click();
    await expect(page).toHaveURL(/\/pages\/\d+$/);
    article = new URL(page.url()).pathname.split('/').at(-1);
    await page.getByTestId('edit-page-btn').click();
    await page.getByLabel('Page title', { exact: true }).fill('Guide revised');
    await page.getByTestId('save-page-btn').click();
    await expect(page.getByRole('heading', { name: 'Guide revised', exact: true })).toBeVisible();
    await expect.poll(async () => (await settings()).pageCreatedOrEdited).toBe(true);
    expect(await settings()).toMatchObject({ dismissed: true, completedAt: null });
    await page.goto('/ai?unrelated=discard');
    await replay(page);
    await expect(page).toHaveURL('/');
    await expect(guide(page)).toBeFocused();
    await expect(page.getByTestId('onboarding-complete')).toHaveCount(0);
    const completed = await settings();
    expect(completed).toEqual({ dismissed: false, firstAiQueryMade: true, pageCreatedOrEdited: true,
      shortcutsModalViewed: true, completedAt: expect.any(String) });
    await page.reload();
    await expect(guide(page)).toBeVisible();
    await expect(guide(page)).not.toBeFocused();
    await replay(page);
    await expect(guide(page)).toBeFocused();
    expect(await settings()).toEqual(completed);
  } finally {
    await page.goto('about:blank');
    if (article) expect.soft((await page.request.delete(`/api/pages/${article}`, { headers })).ok()).toBe(true);
    await role.release();
    expect((await page.request.delete(`/api/spaces/local/${key}`, { headers })).ok()).toBe(true);
  }
});

for (const scenario of ['idle', 'Connect', 'All done']) test(`a real refresh leaves focus on the settled guide: ${scenario}`, async ({ page }, info) => {
  const user = await registerUser(page.request, uniqueUsername('guide_refresh'));
  await authenticateContext(page.context(), user);
  const headers = bearerHeaders(user);
  const complete = scenario === 'All done';
  if (scenario !== 'idle') {
    const initial = await page.request.put('/api/settings', { headers, data: {
      confluenceEnabled: false, confluencePatPromptDismissed: true,
      ...(complete ? { onboardingState: { firstAiQueryMade: true, shortcutsModalViewed: true, pageCreatedOrEdited: true } } : {}),
    } });
    expect(initial.ok()).toBe(true);
  }
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/pages?*', async route => {
    started.resolve();
    await release.promise;
    await route.fulfill({ status: 401, json: { error: 'Expired' } });
  }, { times: 1 });
  try {
    const completed = complete && page.waitForResponse(async response =>
      isSettings(response.request()) && response.request().method() === 'GET' &&
      response.ok() && !!(await response.json()).onboardingState.completedAt);
    await page.goto('/?mode=keyword&search=refresh');
    await started.promise;
    if (completed) {
      await completed;
      await expect(page.getByTestId('onboarding-complete')).toBeVisible();
    }
    if (scenario === 'Connect') {
      await expect(guide(page).getByRole('listitem')).toHaveCount(3);
      expect((await page.request.put('/api/settings', { headers, data: { confluenceEnabled: true } })).ok()).toBe(true);
    }
    await replay(page);
    await expect(guide(page)).toBeFocused();
    await page.keyboard.press('Tab');
    const dismiss = page.getByTestId('onboarding-dismiss');
    await expect(dismiss).toBeFocused();
    if (scenario === 'Connect') await page.keyboard.press('Tab');
    const target = scenario === 'Connect' ? guide(page).getByRole('button', { name: 'Connect' }) : dismiss;
    await expect(target).toBeFocused();
    const original = await target.evaluateHandle(button => {
      const probe = { button, lost: false };
      button.addEventListener('blur', () => { probe.lost = true; }, { once: true });
      return probe;
    });
    const refreshed = page.waitForResponse('**/api/auth/refresh');
    const retried = page.waitForResponse(reply => new URL(reply.url()).pathname === '/api/pages' && reply.status() === 200);
    release.resolve();
    expect((await refreshed).status()).toBe(200);
    await retried;
    await settle(page);
    expect(await original.evaluate(({ button, lost }) => !lost && button.isConnected && document.activeElement === button)).toBe(true);
    await expect(target).toBeFocused();
    await expect(guide(page).getByRole('listitem')).toHaveCount(complete ? 3 : 5);
    if (complete) await expect(page.getByTestId('onboarding-complete')).toBeVisible();
    await expect(search(page)).toHaveValue('refresh');
    if (process.env.GUIDE_CAPTURE && !process.env.CI) await page.screenshot({ path: info.outputPath('refresh-focus.png') });
    if (scenario === 'Connect') await page.keyboard.press('Shift+Tab');
    await expect(dismiss).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(guide(page)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeFocused();
  } finally {
    release.resolve();
  }
});

test('a reload retires an uncertain dismissal and fences its late delivery without Web Locks', async ({ page }) => {
  const user = await registerUser(page.request, uniqueUsername('guide_reload'));
  const headers = bearerHeaders(user);
  await authenticateContext(page.context(), user);
  // Loopback is a secure context; exercise the two missing capabilities of
  // plain HTTP with the browser's real IndexedDB and getRandomValues.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'locks', { value: undefined });
    Object.defineProperty(crypto, 'randomUUID', { value: undefined });
  });
  await page.goto('/?mode=keyword&search=runbook');
  await expect(search(page)).toHaveValue('runbook');
  await replay(page);
  await expect(guide(page)).toBeFocused();
  const packets: string[] = [];
  await page.route('**/api/settings', async route => {
    if (route.request().method() === 'PUT') {
      packets.push(route.request().postData()!);
      if (packets.length === 1) return route.abort();
    }
    await route.continue();
  });
  await page.getByTestId('onboarding-dismiss').press('Enter');
  await expect(page.getByText('Could not dismiss the guide. Try again.')).toBeVisible();
  await page.reload();
  await expect(guide(page)).toBeVisible();
  await expect(guide(page)).not.toBeFocused();
  expect(packets).toHaveLength(1);
  await replay(page);
  await expect(guide(page)).toBeFocused();
  expect(packets.map(body => JSON.parse(body).onboardingState.guideAction)).toMatchObject([
    { kind: 'choice', order: 1 }, { kind: 'choice', order: 2 },
  ]);
  const delayed = await page.request.put('/api/settings', { headers, data: JSON.parse(packets[0]!) });
  expect(delayed.status()).toBe(409);
  expect(await delayed.json()).toMatchObject({ outcome: 'superseded', dismissed: false });
  await page.reload();
  await expect(guide(page)).toBeVisible();
  await expect(guide(page)).not.toBeFocused();
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
  expect(packets).toHaveLength(2);
});
