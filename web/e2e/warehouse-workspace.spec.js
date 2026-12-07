import { expect, test } from '@playwright/test';
import { mockApi, submitSignIn } from './support.js';

test('assigned picker replaces cartons and recovers labels after closing the sheet', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, 'WAREHOUSE_PICKER');
  const base = '**/api/v1/picker/packing-corrections';
  const attempts = [];
  const prints = [];
  const task = { transferId: 'WH-456', source: 'Central', destination: 'North', reason: 'Check lot on carton 1' };
  const labels = [{ cartonNumber: '2', packageId: 'PKG-REPLACEMENT' }];
  let submitted = false;
  await page.route(base, (route) => route.fulfill({ json: {
    rows: [{ ...task, status: submitted ? 'SUBMITTED' : 'OPEN' }], more: false,
  } }));
  await page.route(base + '/WH-456', (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      holdId: 'hold-a', reason: task.reason, canSubmit: !submitted,
      lots: submitted ? [] : [{ itemId: 'rice', lotId: 'lot-1', item: 'Rice', lot: 'L1', requestedQty: 3.125 }],
      cartons: [{ cartonNumber: '1', packageId: 'PKG-OLD' }],
      submittedLabels: submitted ? labels : undefined,
    } });
    attempts.push(route.request().postDataJSON());
    if (attempts.length === 1) return route.abort('connectionrefused');
    submitted = true;
    return route.fulfill({ json: { duplicate: false, labels } });
  });
  await page.route(base + '/WH-456/labels', (route) => {
    const request = route.request().postDataJSON();
    expect(request).toMatchObject({ firstPackageId: 'PKG-REPLACEMENT' });
    prints.push(request.requestId);
    return route.fulfill({ json: { labels, duplicate: false, reprint: prints.length > 1 } });
  });
  await page.goto('/');
  await submitSignIn(page);
  await page.getByRole('button', { name: 'Open correction' }).press('Enter');
  const sheet = page.getByRole('dialog', { name: 'Correct packing' });
  await expect(sheet.getByText(task.reason)).toBeVisible();
  const send = sheet.getByRole('button', { name: 'Submit corrected cartons' });
  await expect(send).toBeDisabled();
  await sheet.getByLabel('Rice · Lot L1 · Confirmed 3.125').fill('3.125');
  await send.press('Enter');
  await expect(sheet.getByRole('alert')).toBeVisible();
  await send.press('Enter');
  await expect(sheet.getByRole('status')).toHaveText('Correction submitted for independent verification.');
  await expect(sheet.getByText('PKG-REPLACEMENT')).toBeVisible();
  expect(attempts[1]).toEqual(attempts[0]);
  expect(attempts[0].cartons[0].lines[0]).toEqual({ itemId: 'rice', lotId: 'lot-1', quantity: 3.125 });
  await sheet.getByRole('button', { name: 'Close' }).press('Escape');
  await expect(page.getByRole('button', { name: 'Refresh corrections' })).toBeFocused();
  await page.getByRole('button', { name: 'View replacement labels' }).press('Enter');
  await expect(sheet.getByText('PKG-REPLACEMENT')).toBeVisible();
  const [printPage] = await Promise.all([
    page.waitForEvent('popup'), sheet.getByRole('button', { name: 'Open printable labels' }).press('Enter'),
  ]);
  await expect(printPage.getByRole('img', { name: 'QR code for PKG-REPLACEMENT' })).toBeVisible();
  await expect(printPage.getByRole('button', { name: 'Print' })).toBeVisible();
  await printPage.close();
  await page.evaluate(() => { window.open = () => null; });
  const [download] = await Promise.all([
    page.waitForEvent('download'), sheet.getByRole('button', { name: 'Open printable labels' }).press('Enter'),
  ]);
  expect(download.suggestedFilename()).toBe('invexa-carton-labels.html');
  expect(new Set(prints).size).toBe(2);
  await expect(sheet.getByText('Labels downloaded. Open the file and select Print.')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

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
