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
