import { expect, test } from '@playwright/test';
import { mockApi, submitSignIn } from './support.js';

test('the delivery calendar loads on demand and filters upcoming deliveries by destination', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page);
  const requests = [];
  await page.route('**/api/v1/purchase-orders/deliveries**', (route) => {
    const destination = new URL(route.request().url()).searchParams.get('locationId');
    requests.push(destination);
    if (requests.length === 1) return route.fulfill({ status: 503, json: { error: 'Delivery service unavailable' } });
    const order = (number, location) => ({
      id: number, number, location, supplier: 'Test supplier', status: 'SENT', expectedDate: '2026-12-10',
    });
    return route.fulfill({ json: {
      today: '2026-12-06', through: '2027-01-04', limitPerGroup: 25,
      overdue: { orders: [], more: false }, unscheduled: { orders: [], more: false },
      scheduled: { more: false, orders: [
        order('PO-MAIN', 'Main Store'),
        ...(destination ? [] : [order('PO-OTHER', 'Other Store')]),
      ] },
    } });
  });
  await page.goto('/#/purchase-orders');
  await submitSignIn(page);
  const entry = page.getByText('Replenishment calendar', { exact: true });
  await expect(entry).toBeVisible();
  expect(requests).toEqual([]);
  await entry.press('Enter');
  await expect(page.getByRole('heading', { name: 'Could not load deliveries' })).toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).press('Enter');
  await expect(page.getByText('PO-MAIN', { exact: true })).toBeVisible();
  await expect(page.getByText('PO-OTHER', { exact: true })).toBeVisible();

  await page.getByRole('combobox', { name: 'Delivery destination' }).click();
  await page.getByRole('option', { name: 'Main Store' }).click();
  await expect(page.getByText('PO-MAIN', { exact: true })).toBeVisible();
  await expect(page.getByText('PO-OTHER', { exact: true })).toHaveCount(0);
  expect(requests).toEqual([null, null, 'loc-1']);
});
