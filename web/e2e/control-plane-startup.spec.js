import { expect, test } from '@playwright/test';

const controlPlaneAsset = /\/assets\/ControlPlaneApp-[^/]+\.js$/;

test('retail sign-in loads the Control Plane bundle only when its route opens', async ({ page }) => {
  const requests = [];
  page.on('request', (request) => {
    if (controlPlaneAsset.test(new URL(request.url()).pathname)) requests.push(request.url());
  });
  await page.goto('/');
  await expect(page.getByLabel('Email')).toBeVisible();
  expect(requests).toEqual([]);

  await page.evaluate(() => { window.location.hash = '#/control'; });
  await expect(page.getByText('Control Plane', { exact: true })).toBeVisible();
  expect(requests).toHaveLength(1);
});

test('a failed Control Plane asset can be reloaded with the saved theme', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('invexa_theme', 'dark'));
  await page.route(controlPlaneAsset, (route) => route.abort());
  await page.goto('/#/control');
  await expect(page.getByRole('heading', { name: 'Could not open the Control Plane' })).toBeVisible();
  await expect(page.locator('html')).toHaveClass('dark');
  await page.unroute(controlPlaneAsset);
  await page.getByRole('button', { name: 'Reload Control Plane' }).click();
  await expect(page.getByText('Control Plane', { exact: true })).toBeVisible();
});
