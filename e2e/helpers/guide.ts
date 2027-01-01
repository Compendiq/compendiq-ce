import { expect, type Page } from '@playwright/test';

export async function replay(page: Page, key = 'Enter') {
  const trigger = page.locator('[data-session-menu-trigger]');
  await trigger.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Settings', exact: true })).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.getByRole('menuitem', { name: 'Sign out', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  const item = page.getByRole('menuitem', { name: 'Getting Started Guide' });
  await expect(item).toBeFocused();
  await page.keyboard.press(key);
  await expect(item).toHaveCount(0);
}
