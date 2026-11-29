import { expect } from '@playwright/test';

/** Browser time from navigation start until the authenticated command center has rendered data. */
export async function measureWorkspaceStartup(page) {
  await page.goto('/#/command-center');
  await page.reload({ waitUntil: 'commit' });
  await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
  await expect(page.getByText('Needs attention now', { exact: true })).toBeVisible();
  return page.evaluate(() => Math.ceil(performance.now()));
}
