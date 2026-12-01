import { randomInt, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiContext, apiLogin, guardStaging } from './staging-support.js';

guardStaging(test);

test('late sales import reconciles once, reports the rejected row and reverses without moving the checkpoint', async () => {
  const locationId = process.env.E2E_IMPORT_LOCATION;
  test.skip(!locationId, 'Set E2E_IMPORT_LOCATION to a dedicated late-import fixture.');
  const { token, user } = await apiLogin();
  expect(user.role).toBe('ADMIN');
  const api = await apiContext(token);
  try {
    const read = async (path) => {
      const response = await api.get(`/api/v1${path}`);
      expect(response.status(), `Read ${path}`).toBe(200);
      return response.json();
    };
    const checkpoint = async () => (await read('/sync-status')).locations.find((entry) => entry.locationId === locationId);
    const beforeCheckpoint = await checkpoint();
    const syncedThrough = Date.parse(beforeCheckpoint?.salesSyncedThrough);
    expect(Number.isFinite(syncedThrough), 'The fixture requires an existing sales checkpoint').toBe(true);
    const stock = () => read(`/stock/${encodeURIComponent(locationId)}`);
    const { items } = await read('/items');
    const catalog = new Map(items.map((item) => [item.id, item]));
    const initial = (await stock()).items.find((row) => Number(row.availableQuantity) >= 2 &&
      catalog.get(row.itemId)?.lots?.some((lot) => lot.id === row.lotId && lot.lotNo));
    expect(initial, 'The dedicated branch needs an available lot with at least two units').toBeTruthy();
    const item = catalog.get(initial.itemId);
    const lot = item.lots.find((entry) => entry.id === initial.lotId);
    const quantity = async () => Number((await stock()).items.find((row) => row.lotId === initial.lotId)?.bookQuantity);
    const transactionAt = new Date(syncedThrough - randomInt(86_400_000, 604_800_000)).toISOString();
    const valid = { itemCode: item.code, lotNo: lot.lotNo, branchName: beforeCheckpoint.locationName, transactionAt, quantity: 1 };
    const data = { type: 'SALES', fileName: `staging-late-sale-${randomUUID()}.json`, rows: [valid, { ...valid, quantity: 'invalid' }] };
    const base = '/api/v1/imports/staged/batches';
    const created = await api.post(base, { data });
    expect(created.status()).toBe(201);
    const { batch } = await created.json();
    expect(batch.id).toBeTruthy();
    const duplicate = await api.post(base, { data: { ...data, fileName: `duplicate-${data.fileName}` } });
    expect(duplicate.status()).toBe(200);
    expect(await duplicate.json()).toMatchObject({ duplicate: true, batch: { id: batch.id } });

    const batchPath = `/imports/staged/batches/${encodeURIComponent(batch.id)}`;
    const post = (action, payload) => api.post(`/api/v1${batchPath}/${action}`, { data: payload });
    const validation = await post('validate');
    expect(validation.status()).toBe(200);
    expect(await validation.json()).toEqual({ validRows: 1, invalidRows: 1 });
    expect((await post('commit')).status()).toBe(202);
    await expect.poll(async () => (await read(batchPath)).batch.status, { timeout: 30_000 }).toBe('PARTIALLY_COMMITTED');
    expect((await read(`${batchPath}/failures`)).rows).toMatchObject([
      { rowNumber: 2, field: 'quantity', code: 'INVALID_QUANTITY' },
    ]);
    expect(await quantity()).toBeCloseTo(Number(initial.bookQuantity) - 1, 3);
    expect((await checkpoint()).salesSyncedThrough).toBe(beforeCheckpoint.salesSyncedThrough);

    const reversal = { reason: 'Staging golden journey reversal' };
    const reversalId = randomUUID();
    const reverse = () => api.post(`/api/v1${batchPath}/reverse`, { data: reversal, headers: { 'X-Mutation-Id': reversalId } });
    expect((await reverse()).status()).toBe(200);
    expect((await reverse()).status()).toBe(200);
    expect((await post('reverse', reversal)).status()).toBe(409);
    expect((await read(batchPath)).batch.status).toBe('REVERSED');
    expect(await quantity()).toBeCloseTo(Number(initial.bookQuantity), 3);
    expect((await checkpoint()).salesSyncedThrough).toBe(beforeCheckpoint.salesSyncedThrough);
  } finally {
    await api.dispose();
  }
});
