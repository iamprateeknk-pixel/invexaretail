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

test('assigned picking, carton correction and QC receipt reconcile stock exactly once', async ({ page }) => {
  const {
    E2E_PICKER_EMAIL: pickerEmail, E2E_PICKER_PASSWORD: pickerPassword,
    E2E_SECOND_PICKER_EMAIL: secondPickerEmail, E2E_SECOND_PICKER_PASSWORD: secondPickerPassword,
    E2E_WAREHOUSE_MANAGER_EMAIL: managerEmail, E2E_WAREHOUSE_MANAGER_PASSWORD: managerPassword,
    E2E_TRANSFER_SOURCE: sourceLocationId, E2E_TRANSFER_DESTINATION: destinationLocationId,
  } = process.env;
  test.skip(!pickerEmail || !pickerPassword || !secondPickerEmail || !secondPickerPassword || !managerEmail || !managerPassword
    || !sourceLocationId || !destinationLocationId,
  'Configure two staging pickers, a Warehouse Manager and two dedicated transfer locations.');
  expect(destinationLocationId).not.toBe(sourceLocationId);
  const admin = await apiLogin();
  const picker = await apiLogin(pickerEmail, pickerPassword);
  const secondPicker = await apiLogin(secondPickerEmail, secondPickerPassword);
  const manager = await apiLogin(managerEmail, managerPassword);
  expect(admin.user.role).toBe('ADMIN');
  expect(picker.user.role).toBe('WAREHOUSE_PICKER');
  expect(picker.user.companyId).toBe(admin.user.companyId);
  expect(secondPicker.user.role).toBe('WAREHOUSE_PICKER');
  expect(secondPicker.user.companyId).toBe(admin.user.companyId);
  expect(secondPicker.user.id).not.toBe(picker.user.id);
  expect(manager.user.role).toBe('WAREHOUSE_MANAGER');
  expect(manager.user.companyId).toBe(admin.user.companyId);
  const api = await apiContext(admin.token);
  const picking = await apiContext(picker.token);
  const competing = await apiContext(secondPicker.token);
  const warehouse = await apiContext(manager.token);
  try {
    const workspace = await result(await warehouse.get('/api/v1/warehouse-workspace'), 200, 'Read manager locations');
    expect(workspace.locations.map(({ id }) => id)).toEqual(expect.arrayContaining([sourceLocationId, destinationLocationId]));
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
    const warehouseTransfer = `/api/v1/warehouse-workspace/transfers/${encodeURIComponent(id)}`;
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

    const sealed = await result(await picking.post(`${transfer}/cartons`, { data: { lines, requestId: randomUUID() } }), 201, 'Seal carton');
    await result(await picking.post(`${transfer}/pack/complete`, { data: {} }), 200, 'Complete packing');
    const { revision } = await result(await warehouse.get(`${warehouseTransfer}/verification`), 200, 'Read sealed cartons');
    await result(await warehouse.post(`${warehouseTransfer}/verification`, { data: {
      revision, holdReason: 'Staging correction journey. Recount and reseal the carton.', pickerId: picker.user.id,
    } }), 200, 'Hold the shipment and assign correction');
    const dispatch = { carrier: 'E2E-STAGING' };
    await result(await api.post(`${transfer}/dispatch`, { data: dispatch }), 409, 'Legacy dispatch cannot bypass the hold');
    const correction = `/api/v1/picker/packing-corrections/${encodeURIComponent(id)}`;
    await result(await competing.get(correction), 404, 'Other source picker cannot see the correction');
    const { holdId } = await result(await picking.get(correction), 200, 'Open assigned packing correction');
    const correctionData = { requestId: randomUUID(), holdId, cartons: [{ lines }] };
    const corrected = await result(await picking.post(correction, { data: correctionData }), 200, 'Reseal carton with replacement label');
    const correctionReplay = await result(await picking.post(correction, { data: correctionData }), 200, 'Replay the correction');
    expect(correctionReplay).toEqual({ duplicate: true, labels: corrected.labels });
    const { packageId } = corrected.labels[0];
    const packagePath = (code) => `/api/v1/transfers/by-package/${encodeURIComponent(code)}`;
    await result(await api.get(packagePath(sealed.carton.packageId)), 404, 'Old carton label is void');
    const replacement = await result(await api.get(packagePath(packageId)), 200, 'Replacement label resolves the transfer');
    expect(replacement.transfer.id).toBe(id);
    await result(await warehouse.post(`${warehouseTransfer}/dispatch`, { data: dispatch }), 409, 'Resealing does not bypass re-verification');
    expect(units(await stock(api, sourceLocationId))).toBe(units(source) - 3);
    expect(await inTransit()).toBe(transitBefore + 3);
    const current = await result(await warehouse.get(`${warehouseTransfer}/verification`), 200, 'Read replacement carton evidence');
    expect(current.resubmitted).toBe(true);
    await result(await warehouse.post(`${warehouseTransfer}/verification`, { data: {
      revision: current.revision, challan: `STAGING-${requestId}`, cartons: [{ packageId, quantities: [3] }],
    } }), 200, 'Independently verify the replacement carton');
    await result(await warehouse.post(`${warehouseTransfer}/dispatch`, { data: dispatch }), 200, 'Dispatch the verified shipment');

    const inbound = await result(await warehouse.get(`${warehouseTransfer}/receipt`), 200, 'Read destination QC and lot details');
    const line = inbound.lines.find((entry) => entry.itemId === itemId && entry.lotId === lotId);
    expect(line?.qc?.checks.length, 'Configure an active receipt QC checklist for the transfer fixture item').toBeGreaterThan(0);
    const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/5ioAAAAASUVORK5CYII=', 'base64');
    await result(await warehouse.post(`${transfer}/evidence`, {
      multipart: { evidence: { name: 'staging-damage.png', mimeType: 'image/png', buffer: photo } },
    }), 201, 'Attach a fixture damage photo before receiving');
    const data = { requestId, receiveRevision: inbound.revision,
      lines: [{ lineId: line.lineId, itemId, lotId, receivedQty: 1, damagedQty: 1, shortageQty: 1 }], qcInspections: [] };
    const blocked = await result(await warehouse.post(`${transfer}/receive`, { data }), 400, 'Block receiving good stock without QC');
    expect(blocked.code).toBe('QC_REQUIRED');
    data.qcInspections = [{ lineId: line.lineId, templateId: line.qc.templateId, templateVersion: line.qc.templateVersion,
      results: Object.fromEntries(line.qc.checks.map(({ key }) => [key, 'PASS'])) }];
    const receipt = await result(await warehouse.post(`${transfer}/receive`, { data }), 200, 'Receive with the line checklist');
    expect(receipt.duplicate).toBe(false);
    expect(receipt.receipt.status).toBe('PARTIAL_RECEIVED');
    const replay = await result(await warehouse.post(`${transfer}/receive`, { data }), 200, 'Replay the same receipt');
    expect(replay.duplicate).toBe(true);
    expect(replay.receipt.receiptId).toBe(receipt.receipt.receiptId);
    const destinationAfter = await stock(api, destinationLocationId);
    expect(units(destinationAfter)).toBe(units(destinationBefore) + 1);
    expect(units(destinationAfter, 'quarantineQuantity')).toBe(units(destinationBefore, 'quarantineQuantity') + 1);
    expect(units(await stock(api, sourceLocationId))).toBe(units(source) - 3);
    expect(await inTransit()).toBe(transitBefore);
  } finally {
    await warehouse.dispose();
    await competing.dispose();
    await picking.dispose();
    await api.dispose();
  }

  await signInViaUi(page, managerEmail, managerPassword);
  await expect.poll(() => currentSection(page)).toBe('warehouse-workspace');
  await expect(page.getByRole('heading', { name: 'Inbound receiving' })).toBeVisible();
});
