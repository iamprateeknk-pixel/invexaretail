import { expect, test } from '@playwright/test';
import { mockApi, submitSignIn } from './support.js';

test('switching destination hides the previous purchase plan before a draft can be created', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page);
  await page.route('**/api/v1/locations', (route) => route.fulfill({ json: { locations: [
    { id: 'loc-1', name: 'North Store' },
    { id: 'loc-2', name: 'South Store' },
  ] } }));
  await page.route('**/api/v1/purchase-orders/plan?*', (route) => {
    const locationId = new URL(route.request().url()).searchParams.get('locationId');
    return route.fulfill({ json: {
      locationId,
      groups: [{ supplierId: 'supplier', supplierName: 'Test supplier', lines: [{
        itemId: 'item', name: locationId === 'loc-1' ? 'North stock' : 'South stock',
        quantity: 4, urgency: 'HIGH', confidence: 'HIGH', explanation: ['Below target'], daysOfCover: 1,
      }] }],
      skipped: [],
    } });
  });
  let destination;
  await page.route('**/api/v1/purchase-orders/plan/draft', (route) => {
    destination = route.request().postDataJSON().locationId;
    return route.fulfill({ status: 201, json: { purchaseOrders: [] } });
  });
  await page.goto('/#/purchase-orders');
  await submitSignIn(page);

  const locations = page.getByRole('combobox', { name: 'Purchase plan location' });
  const build = page.getByRole('button', { name: 'Build plan' });
  const draft = page.getByRole('button', { name: 'Create draft PO' });
  await locations.click();
  await page.getByRole('option', { name: 'North Store' }).click();
  await build.click();
  await expect(page.getByText('North stock')).toBeVisible();
  await expect(draft).toBeEnabled();

  await locations.click();
  await page.getByRole('option', { name: 'South Store' }).click();
  await expect(page.getByText('North stock')).toHaveCount(0);
  await expect(draft).toHaveCount(0);
  await build.click();
  await expect(page.getByText('South stock')).toBeVisible();
  await draft.click();
  await expect.poll(() => destination).toBe('loc-2');
});

test('the purchase register remains readable when suppliers fail, then recovers on retry', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page);
  let attempts = 0;
  await page.route('**/api/v1/suppliers', (route) => {
    attempts += 1;
    if (attempts === 1) return route.fulfill({ status: 503, json: { message: 'Supplier service unavailable' } });
    return route.fulfill({ json: { suppliers: [] } });
  });
  await page.route('**/api/v1/purchase-orders', (route) => route.fulfill({ json: { purchaseOrders: [{
    id: 'po-1', number: 'PO-0001', supplierId: 'supplier', supplier: { name: 'Test supplier' },
    locationId: 'loc-1', status: 'SENT', totalAmount: 42, lines: [],
  }] } }));
  await page.goto('/#/purchase-orders');
  await submitSignIn(page);

  await expect(page.getByRole('heading', { name: 'Could not load suppliers' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'PO-0001' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Build plan' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Try again' }).press('Enter');
  await expect(page.getByRole('button', { name: 'Build plan' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'PO-0001' })).toBeVisible();
  expect(attempts).toBe(2);
});

test('older purchase orders can be retried without losing the loaded register', async ({ page }) => {
  await mockApi(page);
  const cursors = [];
  const row = (id, number) => ({ id, number, supplierId: 'supplier', locationId: 'loc-1', status: 'SENT', lines: [] });
  await page.route('**/api/v1/purchase-orders**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/v1/purchase-orders') return route.fallback();
    const cursor = url.searchParams.get('cursor');
    if (!cursor) return route.fulfill({ json: { purchaseOrders: [row('po-2', 'PO-NEWER')], nextCursor: 'po-2' } });
    cursors.push(cursor);
    if (cursors.length === 1) return route.fulfill({ status: 503, json: { message: 'Page temporarily unavailable' } });
    return route.fulfill({ json: { purchaseOrders: [row('po-1', 'PO-OLDER')], nextCursor: null } });
  });
  await page.goto('/#/purchase-orders');
  await submitSignIn(page);
  const older = page.getByRole('button', { name: 'Load older orders' });
  await expect(page.getByRole('cell', { name: 'PO-NEWER' })).toBeVisible();
  await older.press('Enter');
  await expect(page.getByRole('alert')).toHaveText('Page temporarily unavailable');
  await expect(page.getByRole('cell', { name: 'PO-NEWER' })).toBeVisible();
  await older.press('Enter');
  await expect(page.getByRole('cell', { name: 'PO-OLDER' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'PO-NEWER' })).toHaveCount(1);
  await expect(older).toHaveCount(0);
  expect(cursors).toEqual(['po-2', 'po-2']);
});
