import { expect, test } from '@playwright/test';
import { mockApi, submitSignIn } from './support.js';

test('Warehouse Manager independently checks cartons before dispatching', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, 'WAREHOUSE_MANAGER');
  let verified = false;
  let dispatched = false;
  const revision = 'a'.repeat(64);
  const transfer = { id: 'WH-123', source: 'Central Warehouse', destination: 'North Store',
    status: 'CONFIRMED', createdAt: '2026-12-06T11:05:00Z', cartonCount: 1, lines: 1, packed: true };
  const queue = (rows = []) => ({ rows, more: false });
  await page.route('**/api/v1/warehouse-workspace', (route) => route.fulfill({ json: {
    locations: [{ id: 'east', name: 'Central Warehouse' }],
    picking: queue(), outbound: queue(dispatched ? [] : [transfer]), receiving: queue(), exceptions: queue(),
  } }));
  await page.route('**/api/v1/warehouse-workspace/transfers/WH-123/verification', (route) => {
    if (route.request().method() === 'POST') {
      const { challan, cartons } = route.request().postDataJSON();
      expect(challan).toBe('CH-24');
      if (cartons[0].quantities[0] !== 3.125) {
        return route.fulfill({ status: 409, json: { error: 'Observed quantities do not match the sealed shipment.' } });
      }
      expect(cartons[0]).toEqual({ packageId: 'PKG-1', quantities: [3.125] });
      verified = true;
      return route.fulfill({ json: { success: true } });
    }
    return route.fulfill({ json: {
      status: dispatched ? 'DISPATCHED' : 'CONFIRMED', revision, canVerify: !dispatched, canDispatch: verified && !dispatched,
      verification: verified ? { revision, challan: 'CH-24' } : null, holdReason: null,
      cartons: [{ cartonNumber: '1', lines: [{ item: 'Rice', code: 'SKU-1', lot: 'LOT-A', quantity: 3.125 }] }],
    } });
  });
  await page.route('**/api/v1/warehouse-workspace/transfers/WH-123/dispatch', (route) => {
    expect(route.request().postDataJSON().vehicleNo).toBe('TRUCK-01');
    dispatched = true;
    return route.fulfill({ json: { status: 'DISPATCHED', duplicate: false } });
  });
  await page.goto('/');
  await submitSignIn(page);
  await expect(page).toHaveURL(/#\/warehouse-workspace$/);
  await expect(page.getByRole('heading', { name: 'QC and inbound exceptions' })).toBeVisible();
  await page.getByRole('button', { name: 'Review cartons' }).press('Enter');
  const sheet = page.getByRole('dialog', { name: 'Warehouse transfer' });
  await expect(sheet.getByRole('button', { name: 'Dispatch transfer' })).toHaveCount(0);
  await sheet.getByLabel('Challan reference').fill('CH-24');
  await sheet.getByLabel('Scan or enter carton label').fill('PKG-1');
  const quantity = sheet.getByRole('spinbutton', { name: /Observed quantity for Rice/ });
  await quantity.fill('3');
  await sheet.getByRole('button', { name: 'Verify cartons' }).press('Enter');
  await expect(sheet.getByRole('alert')).toHaveText('Observed quantities do not match the sealed shipment.');
  await quantity.fill('3.125');
  await sheet.getByRole('button', { name: 'Verify cartons' }).press('Enter');
  await expect(sheet.getByText('Verified challan CH-24')).toBeVisible();
  await sheet.getByLabel('Vehicle number').fill('TRUCK-01');
  await sheet.getByRole('button', { name: 'Dispatch transfer' }).press('Enter');
  await expect(sheet.getByText(/Transfer status DISPATCHED/)).toBeVisible();
  await sheet.getByRole('button', { name: 'Close' }).press('Escape');
  await expect(page.getByRole('button', { name: 'Refresh warehouse queues' })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.evaluate(() => { window.location.hash = '#/stock-update'; });
  await expect(page.getByRole('heading', { name: 'Access restricted' })).toBeVisible();
});
