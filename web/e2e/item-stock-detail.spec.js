import { expect, test } from '@playwright/test';

const token = 'header.' + Buffer.from(JSON.stringify({ exp: 4102444800, tokenType: 'access' })).toString('base64url') + '.sig';

test.beforeEach(async ({ page }) => {
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === '/api/v1/auth/login') {
      return route.fulfill({ json: { token, refreshToken: 'must-never-reach-local-storage', user: { id: 'u1', name: 'Admin', email: 'admin@example.com', role: 'ADMIN', companyId: 'company-1' } } });
    }
    if (path === '/api/v1/items/search') {
      return route.fulfill({ json: { items: [{ id: 'item-1', name: 'Basmati Rice', code: 'RICE-01' }], nextCursor: null } });
    }
    if (path === '/api/v1/items/item-1/stock-detail') {
      return route.fulfill({ json: { itemId: 'item-1', itemName: 'Basmati Rice', itemCode: 'RICE-01', branches: [{ locationId: 'loc-1', locationName: 'Main Store', onHand: 10, reserved: 1, available: 9 }], lots: [{ lotId: 'lot-1', lotNo: 'LOT-1', expiryDate: null, status: 'AVAILABLE', totalOnHand: 10 }], movements: [], reconciliation: [{ onHand: 10, journalSum: 10, delta: 0, explained: true }] } });
    }
    if (path === '/api/v1/items/item-1/bundle') {
      return route.fulfill({ json: { itemId: 'item-1', isBundle: false, components: [], buildable: 0, limitingItemId: null, locationId: null } });
    }
    if (path === '/api/v1/items/item-1/studio-fields') {
      return route.fulfill({ json: { versionId: 'published-3', configVersion: 3, fields: [
        { key: 'case_size', label: 'Case size', type: 'number', value: 12, required: true, editable: true },
        { key: 'rack', label: 'Rack', type: 'text', value: 'R04', required: false, editable: false },
      ] } });
    }
    if (path === '/api/v1/items/item-1/studio-fields/case_size') {
      return route.fulfill({ json: { key: 'case_size', value: route.request().postDataJSON().value, versionId: 'published-3', configVersion: 3 } });
    }
    if (path === '/api/v1/items/item-1/adjust') {
      return route.fulfill({ json: { movement: { id: 'move-1' }, duplicate: false } });
    }
    if (path === '/api/v1/locations') return route.fulfill({ json: { locations: [{ id: 'loc-1', name: 'Main Store' }] } });
    if (path === '/api/v1/items') return route.fulfill({ json: { items: [] } });
    if (path === '/api/v1/counts') return route.fulfill({ json: { counts: [] } });
    if (path === '/api/v1/transfers/list') return route.fulfill({ json: { transfers: [] } });
    if (path === '/api/v1/dashboard') return route.fulfill({ json: { dashboard: {} } });
    if (path === '/api/v1/audit') return route.fulfill({ json: { events: [] } });
    if (path === '/api/v1/count-assignments') return route.fulfill({ json: { assignments: [] } });
    if (path === '/api/v1/users') return route.fulfill({ json: { users: [] } });
    if (path.startsWith('/api/v1/stock/')) return route.fulfill({ json: { items: [] } });
    if (path.startsWith('/api/v1/reports/')) return route.fulfill({ json: { report: null } });
    if (path === '/api/v1/reorder-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/v1/events') return route.fulfill({ status: 200, contentType: 'text/event-stream', body: '' });
    return route.fulfill({ json: {} });
  });
});

test('item adjustment retains its draft and request identity after a lost response', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Email').fill('admin@example.com');
  await page.getByLabel('Password').fill('password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();

  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('invexaretail_session')));
  expect(stored.refreshToken).toBeUndefined();

  await page.evaluate(() => { window.location.hash = '#/item-search'; });
  const search = page.getByRole('combobox', { name: 'Search items by name or code' });
  await search.fill('Rice');
  await expect(page.getByRole('option', { name: /Basmati Rice/ })).toBeVisible();
  await search.press('ArrowDown');
  await search.press('Enter');
  await expect(page.getByRole('heading', { name: 'Basmati Rice' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Main Store' })).toBeVisible();

  await page.getByLabel('Quantity change').fill('2');
  await page.getByLabel('Reason').fill('Verified browser journey');
  const attempts = [];
  await page.route('**/api/v1/items/item-1/adjust', async (route) => {
    attempts.push(route.request().postDataJSON());
    if (attempts.length === 1) return route.abort('connectionreset');
    return route.fulfill({ json: { movement: { id: 'move-1' }, duplicate: true } });
  });
  const post = page.getByRole('button', { name: 'Post adjustment' });
  await post.click();
  await expect(page.getByRole('alert')).toContainText('Cannot reach the Invexa API');
  await expect(page.getByLabel('Quantity change')).toHaveValue('2');
  await expect(page.getByLabel('Reason')).toHaveValue('Verified browser journey');
  await expect(post).toBeEnabled();
  await post.click();
  await expect(page.getByLabel('Quantity change')).toHaveValue('');
  await expect(post).toBeDisabled();
  expect(attempts).toHaveLength(2);
  expect(attempts[0].idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
  expect(attempts[1]).toEqual(attempts[0]);

  const caseSize = page.getByRole('spinbutton', { name: 'Case size' });
  await expect(caseSize).toHaveValue('12');
  await expect(page.getByText('R04', { exact: true })).toBeVisible();
  await caseSize.fill('24');
  const saveField = page.waitForRequest((request) => request.url().endsWith('/items/item-1/studio-fields/case_size') && request.method() === 'PUT');
  await caseSize.press('Enter');
  expect((await saveField).postDataJSON()).toEqual({ versionId: 'published-3', value: 24 });
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(caseSize).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
