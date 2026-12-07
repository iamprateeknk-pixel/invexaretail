import { expect, test } from '@playwright/test';
import { mockApi, submitSignIn } from './support.js';

test('pending approvals select submitted counts and retry only the failed approval', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, 'ADMIN');
  const counts = ['Rice', 'Oil', 'Sugar'].map((itemName, index) => ({
    id: `count-${index + 1}`, itemId: `item-${index + 1}`, itemName, lotNo: 'LOT-01',
    locationId: 'loc-1', status: 'PENDING_REVIEW', physicalQuantity: 12, bookQuantity: 10,
    submittedBy: index === 2 ? 'u-ADMIN' : 'counter',
  }));
  const attempts = [];
  await page.route('**/api/v1/counts', (route) => route.fulfill({ json: { counts } }));
  await page.route('**/api/v1/count-assignments', (route) => route.fulfill({ json: { assignments: [
    { id: 'assignment-1', itemId: 'item-4', itemName: 'Unsubmitted flour', locationId: 'loc-1', status: 'ASSIGNED' },
  ] } }));
  await page.route('**/api/v1/stock-counts/*/review', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    attempts.push({ id, ...route.request().postDataJSON() });
    if (attempts.length === 2) return route.fulfill({ status: 503, json: { error: 'Please retry the review.' } });
    const count = counts.find((entry) => entry.id === id);
    count.status = 'APPROVED';
    return route.fulfill({ json: { count } });
  });

  await page.goto('/#/approvals');
  await submitSignIn(page);
  await expect(page.getByRole('button', { name: 'Rice', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Pending', exact: true }).click();
  const selectAll = page.getByRole('checkbox', { name: 'Select all eligible visible tasks' });
  await selectAll.press('Space');
  await expect(page.getByRole('button', { name: 'Unsubmitted flour' })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: /Select Sugar/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Delete selected' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Approve selected (2)' }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Approve 2 stock counts' });
  const note = 'Verified against the physical count sheets.';
  await dialog.getByLabel('Review note').fill(note);
  await dialog.getByRole('button', { name: 'Confirm approvals' }).click();

  await expect(page.getByRole('status').getByText('1 approved. 1 could not be approved.')).toBeVisible();
  await expect(page.getByText(/Oil.*Please retry the review/)).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /Select Oil/ })).toBeChecked();
  await page.getByRole('button', { name: 'Approve selected (1)' }).click();
  await page.getByLabel('Review note').fill(note);
  await page.getByRole('button', { name: 'Confirm approvals' }).click();
  await expect(page.getByText('1 approved. 0 could not be approved.')).toBeVisible();
  expect(attempts).toEqual(['count-1', 'count-2', 'count-2'].map((id) => ({
    id, status: 'APPROVED', reviewReason: note,
  })));

  await page.evaluate(() => { window.location.hash = '#/counts'; });
  await page.getByRole('checkbox', { name: /Select Unsubmitted flour/ }).press('Space');
  await expect(page.getByRole('button', { name: 'Delete selected' })).toBeVisible();
  await expect(page.getByText('Select counts marked Pending review to approve them.')).toBeVisible();
});
