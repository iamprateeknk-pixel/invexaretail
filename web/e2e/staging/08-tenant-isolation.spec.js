import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiContext, apiLogin, guardStaging } from './staging-support.js';

guardStaging(test);

test('two staging companies with the same SKU keep stock and audit activity isolated', async () => {
  const { E2E_SECOND_COMPANY_EMAIL: email, E2E_SECOND_COMPANY_PASSWORD: password, E2E_SHARED_SKU: sku } = process.env;
  test.skip(!(email && password && sku), 'Configure the second staging company and shared fixture SKU.');
  const first = await apiLogin();
  const second = await apiLogin(email, password);
  expect(first.user.companyId).toBeTruthy();
  expect(second.user.companyId).toBeTruthy();
  expect(first.user.companyId).not.toBe(second.user.companyId);
  const a = await apiContext(first.token);
  const b = await apiContext(second.token);
  try {
    const find = async (client) => {
      const response = await client.get(`/api/v1/items/search?q=${encodeURIComponent(sku)}&limit=50`);
      expect(response.status()).toBe(200);
      const matches = (await response.json()).items.filter((item) => item.code === sku);
      expect(matches, 'The search should find exactly one company-owned fixture SKU').toHaveLength(1);
      return matches[0];
    };
    const itemA = await find(a);
    const itemB = await find(b);
    expect(itemA.id).not.toBe(itemB.id);

    const adjust = async (client, own, other) => {
      const detailPath = (item) => `/api/v1/items/${encodeURIComponent(item.id)}/stock-detail`;
      const detail = await client.get(detailPath(own));
      expect(detail.status()).toBe(200);
      const body = await detail.json();
      expect(body.itemId).toBe(own.id);
      const foreignDetail = await client.get(detailPath(other));
      expect(foreignDetail.status()).toBe(404);
      const missingId = randomUUID();
      const missingDetail = await client.get(detailPath({ id: missingId }));
      expect(missingDetail.status()).toBe(404);
      expect((await foreignDetail.text()).replaceAll(other.id, missingId)).toBe(await missingDetail.text());
      const branch = body.branches.find((entry) => entry.available >= 2);
      expect(branch, 'Both fixture SKUs need a stocked location').toBeTruthy();
      const stock = await client.get(`/api/v1/stock/${encodeURIComponent(branch.locationId)}`);
      expect(stock.status()).toBe(200);
      const lot = (await stock.json()).items.find((row) => row.itemId === own.id && Number(row.availableQuantity) >= 2);
      expect(lot, 'The fixture needs at least two available units on one lot').toBeTruthy();
      const identity = { locationId: branch.locationId, lotId: lot.lotId };
      const payload = { ...identity, qtyDelta: 1, reason: 'Staging tenant isolation fixture', idempotencyKey: randomUUID() };
      const path = (item) => `/api/v1/items/${encodeURIComponent(item.id)}/adjust`;
      expect((await client.post(path(other), { data: payload })).status()).toBe(404);
      const posted = await client.post(path(own), { data: payload });
      expect(posted.status()).toBe(201);
      const { movement } = await posted.json();
      expect(movement.id).toBeTruthy();
      const restored = await client.post(path(own), {
        data: { ...payload, qtyDelta: -1, reason: 'Restore staging tenant isolation fixture', idempotencyKey: randomUUID() },
      });
      expect(restored.status()).toBe(201);
      const after = await client.get(detailPath(own));
      expect(after.status()).toBe(200);
      const saved = (await after.json()).branches.find((entry) => entry.locationId === identity.locationId);
      expect(saved.onHand).toBe(branch.onHand);
      return movement.id;
    };
    const movementA = await adjust(a, itemA, itemB);
    const movementB = await adjust(b, itemB, itemA);
    for (const [client, own, other] of [[a, movementA, movementB], [b, movementB, movementA]]) {
      const csv = await client.get('/api/v1/reports/audit-export?action=STOCK_MOVEMENT_POSTED');
      expect(csv.status()).toBe(200);
      expect(csv.headers()['content-type']).toMatch(/^text\/csv/);
      const text = await csv.text();
      expect(text).toContain(own);
      expect(text).not.toContain(other);
    }
  } finally {
    await Promise.all([a.dispose(), b.dispose()]);
  }
});
