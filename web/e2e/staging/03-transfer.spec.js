import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { currentSection } from '../support.js';
import { apiContext, apiLogin, guardStaging, signInViaUi } from './staging-support.js';

guardStaging(test);

async function result(response, status, step) {
  expect(response.status(), step).toBe(status);
  return response.json();
}

async function stock(api, locationId) {
  const body = await result(await api.get(`/api/v1/stock/${encodeURIComponent(locationId)}`), 200, 'Read location stock');
  return body.items;
}

test('assigned picking prevents competing picks and reconciles a short, damaged receipt exactly once', async ({ page }) => {
  const {
    E2E_PICKER_EMAIL: pickerEmail, E2E_PICKER_PASSWORD: pickerPassword,
    E2E_SECOND_PICKER_EMAIL: secondPickerEmail, E2E_SECOND_PICKER_PASSWORD: secondPickerPassword,
    E2E_TRANSFER_SOURCE: sourceLocationId, E2E_TRANSFER_DESTINATION: destinationLocationId,
  } = process.env;
  test.skip(!pickerEmail || !pickerPassword || !secondPickerEmail || !secondPickerPassword || !sourceLocationId || !destinationLocationId,
    'Set credentials for two staging pickers and two dedicated transfer fixture location IDs.');
  expect(destinationLocationId).not.toBe(sourceLocationId);
  const admin = await apiLogin();
  const picker = await apiLogin(pickerEmail, pickerPassword);
  const secondPicker = await apiLogin(secondPickerEmail, secondPickerPassword);
  expect(admin.user.role).toBe('ADMIN');
  expect(picker.user.role).toBe('WAREHOUSE_PICKER');
  expect(picker.user.companyId).toBe(admin.user.companyId);
  expect(secondPicker.user.role).toBe('WAREHOUSE_PICKER');
  expect(secondPicker.user.companyId).toBe(admin.user.companyId);
  expect(secondPicker.user.id).not.toBe(picker.user.id);
  const api = await apiContext(admin.token);
  const picking = await apiContext(picker.token);
  const competing = await apiContext(secondPicker.token);
  try {
    const source = await stock(api, sourceLocationId);
    const stocked = source.find((row) => row.lotId &&
      Number(row.availableQuantity ?? Number(row.bookQuantity) - Number(row.reservedQuantity ?? 0)) >= 4);
    expect(stocked, 'The dedicated source needs a lot with at least four available units').toBeTruthy();
    const { itemId, lotId } = stocked;
    const catalog = await result(await api.get('/api/v1/items'), 200, 'Read the fixture item');
    const item = catalog.items.find(({ id }) => id === itemId);
    expect(item?.code, 'Fixture item has a scannable code').toBeTruthy();
    const units = (rows, field = 'bookQuantity') => Number(rows.find((row) => row.itemId === itemId && row.lotId === lotId)?.[field] ?? 0);
    const destinationBefore = await stock(api, destinationLocationId);
    const inTransit = async () => {
      const report = await result(await api.get('/api/v1/reports/in-transit'), 200, 'Read in-transit balances');
      return (report.items.find((row) => row.itemId === itemId)?.locations ?? [])
        .filter((entry) => entry.locationId === sourceLocationId)
        .reduce((total, entry) => total + entry.inTransit, 0);
    };
    const transitBefore = await inTransit();
    const requestId = randomUUID();
    const lines = [{ itemId, lotId, quantity: 3 }];
    const created = await result(await api.post('/api/v1/transfers', {
      data: { sourceLocationId, destinationLocationId, lines, notes: `R10 staging golden journey ${requestId}` },
    }), 201, 'Create transfer');
    const id = created.transfer.id;
    test.info().annotations.push({ type: 'transfer-id', description: id });
    const transfer = `/api/v1/transfers/${encodeURIComponent(id)}`;
    const task = `/api/v1/picker/transfers/${encodeURIComponent(id)}`;
    const eligible = await result(await api.get(`${transfer}/eligible-pickers`), 200, 'Find eligible pickers');
    expect(eligible.pickers.some(({ id }) => id === picker.user.id), 'Picker is eligible for the dedicated source').toBe(true);
    expect(eligible.pickers.some(({ id }) => id === secondPicker.user.id), 'Second picker is eligible for the same source').toBe(true);
    await result(await api.patch(`${transfer}/picker`, { data: { pickerId: picker.user.id } }), 200, 'Assign picker');

    const { transfer: assigned } = await result(await picking.get(task), 200, 'Open assigned pick task');
    const scan = { ...lines[0], inputMethod: 'SCAN', scanCode: item.code };
    const submitPick = (client, quantity) => client.post(`${task}/pick-slips`, { data: {
      requestId: randomUUID(), pickRevision: assigned.pickRevision, finished: true, lines: [{ ...scan, quantity }],
    } });
    await result(await submitPick(competing, 3), 403, 'Refuse a competing picker');
    await result(await submitPick(picking, 4), 400, 'Refuse a quantity above the transfer request');
    const picked = await result(await submitPick(picking, 3), 201, 'Finish picking');
    expect(picked.transfer.status).toBe('READY_FOR_ADMIN');
    await result(await api.post(`${transfer}/confirm`, { data: {} }), 200, 'Confirm transfer');
    expect(units(await stock(api, sourceLocationId))).toBe(units(source) - 3);
    expect(await inTransit()).toBe(transitBefore + 3);

    await result(await picking.post(`${transfer}/cartons`, { data: { lines, requestId: randomUUID() } }), 201, 'Seal carton');
    await result(await picking.post(`${transfer}/pack/complete`, { data: {} }), 200, 'Complete packing');
    await result(await api.post(`${transfer}/dispatch`, { data: { carrier: 'E2E-STAGING' } }), 200, 'Dispatch transfer');
    const data = { requestId, lines: [{ itemId, lotId, receivedQty: 1, damagedQty: 1, shortageQty: 1 }] };
    const receipt = await result(await api.post(`${transfer}/receive`, { data }), 200, 'Receive transfer');
    expect(receipt.duplicate).toBe(false);
    expect(receipt.receipt.status).toBe('PARTIAL_RECEIVED');
    const replay = await result(await api.post(`${transfer}/receive`, { data }), 200, 'Replay the same receipt');
    expect(replay.duplicate).toBe(true);
    expect(replay.receipt.receiptId).toBe(receipt.receipt.receiptId);
    const destinationAfter = await stock(api, destinationLocationId);
    expect(units(destinationAfter)).toBe(units(destinationBefore) + 1);
    expect(units(destinationAfter, 'quarantineQuantity')).toBe(units(destinationBefore, 'quarantineQuantity') + 1);
    expect(units(await stock(api, sourceLocationId))).toBe(units(source) - 3);
    expect(await inTransit()).toBe(transitBefore);
  } finally {
    await competing.dispose();
    await picking.dispose();
    await api.dispose();
  }

  await signInViaUi(page);
  const rail = page.getByRole('navigation', { name: 'Primary navigation' });
  await rail.getByRole('button', { name: 'Transfers' }).click();
  await expect.poll(() => currentSection(page)).toBe('transfers');
});
