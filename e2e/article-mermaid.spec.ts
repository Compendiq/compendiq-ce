import { test, expect } from '@playwright/test';
import { authenticateContext, bearerHeaders, registerUser, uniqueUsername } from './helpers/auth';

test('a saved article renders Mermaid nodes in the diagram SVG', async ({ page }) => {
  const session = await registerUser(page.request, uniqueUsername('mermaid'));
  await authenticateContext(page.context(), session);
  const headers = bearerHeaders(session);
  const spaceKey = `FLOW${Date.now()}`;
  const space = await page.request.post('/api/spaces/local', {
    headers, data: { key: spaceKey, name: spaceKey },
  });
  expect(space.ok(), await space.text()).toBeTruthy();
  try {
    const title = 'Article review workflow';
    const bodyHtml = '<pre><code class="language-mermaid">flowchart LR\nA[Draft] --&gt; B[Published]</code></pre>';
    const created = await page.request.post('/api/pages', {
      headers, data: { title, bodyHtml, spaceKey, visibility: 'private' },
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    const { id } = await created.json();
    try {
      await page.goto(`/pages/${id}`);
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
      const diagram = page.getByTestId('mermaid-block').locator('.mermaid-container svg');
      await expect(diagram).toBeVisible({ timeout: 15_000 });
      await expect(diagram.getByText('Draft', { exact: true })).toBeVisible();
      await expect(diagram.getByText('Published', { exact: true })).toBeVisible();
    } finally {
      const removed = await page.request.delete(`/api/pages/${id}?permanent=true`, { headers });
      expect(removed.ok(), await removed.text()).toBeTruthy();
    }
  } finally {
    const removed = await page.request.delete(`/api/spaces/local/${spaceKey}`, { headers });
    expect(removed.ok(), await removed.text()).toBeTruthy();
  }
});
