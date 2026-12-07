import { expect, test } from '@playwright/test';
import { mockApi, submitSignIn } from './support.js';

test('expiry recovers its branch queue and preserves a write-off draft and request identity', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, 'ADMIN');
  let reads = 0;
  let quantity = 4;
  const attempts = [];
  const catalogueRequests = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/v1/items') catalogueRequests.push(request.url());
  });
  await page.route('**/api/v1/items', (route) => route.fulfill({ json: { items: [
    { id: 'item-extra', name: 'Flour', code: 'SKU-0', lots: [{ id: 'different-lot', lotNo: 'LOT-00' }] },
    { id: 'item-1', name: 'Rice 5kg', code: 'SKU-1', lots: [{ id: 'lot-1', lotNo: 'LOT-01' }] },
  ] } }));
  await page.route('**/api/v1/expiry-alerts?*', (route) => route.fulfill({ json: { alerts: [] } }));
  await page.route('**/api/v1/expiry-board?*', (route) => {
    expect(new URL(route.request().url()).searchParams.get('locationId')).toBe('loc-1');
    if (++reads === 1) return route.fulfill({ status: 503, json: { error: 'Expiry queue temporarily unavailable' } });
    return route.fulfill({ json: { board: {
      lots: [{
        id: 'row-a', itemId: 'item-1', itemCode: 'SKU-1', itemName: 'Rice 5kg', lotId: 'lot-1', lotNo: 'LOT-01',
        lotStatus: 'AVAILABLE', category: 'Grocery', locationId: 'loc-1', unit: 'ea', quantity, expiryDate: '2026-08-01T00:00:00.000Z',
        horizon: 'EXPIRED', daysUntilExpiry: -1, recommendedAction: 'Review this lot.', purchaseValue: 30, saleValue: 46,
      }], summary: { expiredLots: 1, expiredQty: quantity, expiredValue: 30 }, categories: ['Grocery'],
    } } });
  });
  await page.route('**/api/v1/expiry-write-off', (route) => {
    attempts.push({ body: route.request().postDataJSON(), id: route.request().headers()['x-mutation-id'] });
    if (attempts.length === 1) return route.abort('connectionrefused');
    quantity = 3;
    return route.fulfill({ json: { success: true } });
  });
  await page.goto('/#/expiry');
  await submitSignIn(page);
  await expect(page.getByRole('heading', { name: 'Could not load lot expiry' })).toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).press('Enter');
  await expect(page.getByText('Rice 5kg', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Open', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Write off stock' }).click();
  const confirmation = page.getByRole('dialog', { name: 'Write off expired stock' });
  const post = confirmation.getByRole('button', { name: 'Post write-off' });
  await confirmation.getByRole('spinbutton', { name: 'Quantity' }).fill('0');
  await expect(post).toBeDisabled();
  await confirmation.getByRole('spinbutton', { name: 'Quantity' }).fill('1');
  await confirmation.getByLabel('Reason').fill('Damaged lot verified');
  await post.click();
  await expect.poll(() => attempts.length).toBe(1);
  await expect(confirmation.getByLabel('Reason')).toHaveValue('Damaged lot verified');
  await expect(post).toBeEnabled();
  await post.click();
  await expect(confirmation).toBeHidden();
  await expect.poll(() => reads).toBeGreaterThan(2);
  expect(attempts[0].id).toBeTruthy();
  expect(attempts[1]).toEqual(attempts[0]);
  expect(catalogueRequests).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByRole('button', { name: 'Start FEFO transfer' }).click();
  const transfer = page.getByRole('dialog', { name: 'Create Transfer Request' });
  await expect(transfer.getByText('Rice 5kg (SKU-1)', { exact: true })).toBeVisible();
  await expect(transfer.getByText('LOT-01', { exact: true })).toBeVisible();
  expect(catalogueRequests).toHaveLength(1);
});
