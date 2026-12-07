import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { mockApi, submitSignIn } from './support.js';

test('Director lands on company comparisons, recovers a read failure, and opens evidence by keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, 'DIRECTOR');
  await page.route('**/api/v1/workspace/bootstrap', (route) => route.fulfill({ json: {
    profile: { pack: { hide: [] } },
  } }));
  const totals = { stockValue: '18000.00', unvaluedLots: 1, reviewedCounts: 4, withinTolerance: 3, expiryAlerts: 2, openExceptions: 1 };
  let attempts = 0;
  const paths = new Set();
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/v1/')) paths.add(path);
  });
  await page.route('**/api/v1/director/overview', (route) => {
    attempts += 1;
    if (attempts === 1) return route.fulfill({ status: 503, json: { message: 'Reporting service unavailable' } });
    return route.fulfill({ json: {
      branches: [{ id: 'north', name: 'North Store', ...totals }], countWindowDays: 90, totals,
    } });
  });
  await page.route('**/api/v1/director/locations/north/evidence', (route) => route.fulfill({ json: {
    location: { id: 'north', name: 'North Store' }, limitPerSection: 10, stock: [], expiry: [], counts: [],
    exceptions: [{ id: 'case', title: 'Damaged receipt', status: 'OPEN', priority: 'HIGH' }],
  } }));

  await page.goto('/');
  await submitSignIn(page);
  await expect(page).toHaveURL(/#\/director$/);
  await expect(page.getByRole('heading', { name: 'Could not load company overview' })).toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).press('Enter');
  await expect(page.getByRole('table', { name: 'Company location comparison' })).toBeVisible();
  await expect(page.getByText('75%', { exact: true }).first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(axe.violations.filter((rule) => ['critical', 'serious'].includes(rule.impact))).toEqual([]);
  const evidence = page.getByRole('button', { name: 'North Store: view evidence' });
  await evidence.press('Enter');
  const drawer = page.getByRole('dialog', { name: 'North Store evidence' });
  await expect(drawer.getByText('Damaged receipt')).toBeVisible();
  await drawer.getByRole('button', { name: 'Close' }).press('Escape');
  await expect(evidence).toBeFocused();
  await page.evaluate(() => { window.location.hash = '#/stock-update'; });
  await expect(page.getByRole('heading', { name: 'Access restricted' })).toBeVisible();
  expect([...paths].sort()).toEqual([
    '/api/v1/auth/login',
    '/api/v1/director/locations/north/evidence',
    '/api/v1/director/overview',
    '/api/v1/workspace/bootstrap',
  ]);
});
