import { expect, test } from '@playwright/test';
import { mockApi, submitSignIn } from './support.js';

test('Purchaser sees branch demand, drafts a suggestion, and can only submit their own order', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, 'PURCHASER');
  const requests = new Set();
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/v1/')) requests.add(pathname);
  });
  const ownOrder = { id: 'po-1', number: 'PO-OWN', supplierId: 's1', locationId: 'main', status: 'DRAFT', createdById: 'u-PURCHASER', lines: [] };
  await page.route('**/api/v1/purchase-orders', (route) => route.fulfill({ json: { purchaseOrders: [
    { ...ownOrder, id: 'po-2', number: 'PO-OTHER', createdById: 'other' },
  ] } }));
  await page.route('**/api/v1/purchase-orders/workspace', (route) => route.fulfill({ json: {
    locations: [{ id: 'main', name: 'Main Store' }], draftLocations: ['main'], submitLocations: ['main'],
    branchRequests: [{ id: 'request-1', sourceName: 'Central warehouse', destinationLocationId: 'main', createdAt: '2026-12-06T11:05:00Z', lines: 2 }],
    moreBranchRequests: false,
  } }));
  await page.route('**/api/v1/purchase-orders/plan?*', (route) => route.fulfill({ json: {
    locationId: 'main', skipped: [], groups: [{ supplierId: 's1', supplierName: 'Fresh supplies', lines: [{
      itemId: 'sku', name: 'Basmati rice', quantity: 4, urgency: 'HIGH', confidence: 'HIGH', explanation: ['Below target'], daysOfCover: 1,
    }] }],
  } }));
  await page.route('**/api/v1/purchase-orders/plan/draft', (route) => route.fulfill({ status: 201, json: { purchaseOrders: [ownOrder] } }));
  await page.route('**/api/v1/purchase-orders/po-1/status', (route) => {
    expect(route.request().postDataJSON().status).toBe('SUBMITTED');
    return route.fulfill({ json: { purchaseOrder: { ...ownOrder, status: 'SUBMITTED' } } });
  });
  await page.goto('/');
  await submitSignIn(page);
  await expect(page).toHaveURL(/#\/purchase-orders$/);
  await expect(page.getByRole('heading', { name: 'Branch requests' })).toBeVisible();
  await expect(page.getByText(/Central warehouse · 2 lines/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Submit for approval' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save supplier' })).toHaveCount(0);

  await page.getByRole('combobox', { name: 'Purchase plan location' }).click();
  await page.getByRole('option', { name: 'Main Store' }).click();
  await page.getByRole('button', { name: 'Build plan' }).click();
  await expect(page.getByText('Basmati rice')).toBeVisible();
  await page.getByRole('button', { name: 'Create draft PO' }).click();
  const row = page.getByRole('row').filter({ hasText: 'PO-OWN' });
  await row.getByRole('button', { name: 'Submit for approval' }).press('Enter');
  await expect(row.getByText('SUBMITTED')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.evaluate(() => { window.location.hash = '#/transfers'; });
  await expect(page.getByRole('heading', { name: 'Access restricted' })).toBeVisible();
  expect([...requests].sort()).toEqual([
    '/api/v1/auth/login',
    '/api/v1/purchase-orders',
    '/api/v1/purchase-orders/plan',
    '/api/v1/purchase-orders/plan/draft',
    '/api/v1/purchase-orders/po-1/status',
    '/api/v1/purchase-orders/workspace',
    '/api/v1/suppliers',
    '/api/v1/workspace/profile',
  ]);
});
