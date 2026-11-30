import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiContext, apiLogin, guardStaging } from './staging-support.js';

guardStaging(test);

test('purchase receipt reconciles accepted stock, quarantine, putaway and the journal', async () => {
  const { E2E_PURCHASE_LOCATION: locationId, E2E_PURCHASE_ITEM: itemId, E2E_PURCHASE_SUPPLIER: supplierId } = process.env;
  test.skip(!(locationId && itemId && supplierId), 'Configure the dedicated staging purchase fixtures.');
  const { token, user } = await apiLogin();
  expect(user.role).toBe('ADMIN');
  const api = await apiContext(token);
  try {
    const call = async (method, path, status, data) => {
      const response = await api[method](`/api/v1${path}`, { data });
      expect(response.status(), `${method.toUpperCase()} ${path}`).toBe(status);
      return response.json();
    };
    const locationQuery = encodeURIComponent(locationId);
    const itemPath = `/items/${encodeURIComponent(itemId)}/stock-detail`;
    const branch = (detail) => detail.branches.find((row) => row.locationId === locationId);
    const initial = branch(await call('get', itemPath, 200));
    const created = await call('post', '/purchase-orders', 201, {
      supplierId, locationId, lines: [{ itemId, quantity: 20, unitCost: 1 }],
    });
    const { id, number, lines } = created.purchaseOrder;
    const lineId = lines[0].id;
    const orderPath = `/purchase-orders/${encodeURIComponent(id)}`;
    await call('patch', `${orderPath}/status`, 200, { status: 'SUBMITTED' });
    await call('patch', `${orderPath}/status`, 200, { status: 'APPROVED' });

    const lotNo = `STAGE-PO-${randomUUID()}`;
    const expiryDate = new Date(Date.now() + 180 * 86_400_000).toISOString().slice(0, 10);
    const receipt = { requestId: randomUUID(), lines: [{ lineId, receivedQty: 8, damagedQty: 2, lotNo, expiryDate }] };
    const receiptPath = `${orderPath}/receive`;
    const missingQc = await call('post', receiptPath, 400, receipt);
    expect(missingQc.code).toBe('QC_REQUIRED');
    const inspected = { ...receipt, qcInspections: [{ itemId, lineId, results: { packaging: 'PASS' } }] };
    const received = await call('post', receiptPath, 200, inspected);
    expect(received).toMatchObject({ duplicate: false, purchaseOrder: { status: 'PARTIALLY_RECEIVED' } });
    expect(await call('post', receiptPath, 200, inspected)).toMatchObject({ duplicate: true });
    await call('post', receiptPath, 200, {
      requestId: randomUUID(), lines: [{ lineId, receivedQty: 4, lotNo: `${lotNo}-QC`, expiryDate }],
      qcInspections: [{ itemId, lineId, results: { packaging: 'FAIL' } }],
    });

    const { tasks } = await call('get', `/putaway-tasks?locationId=${locationQuery}`, 200);
    const related = tasks.filter((task) => task.sourceDocument === id);
    expect(related).toHaveLength(1);
    const [task] = related;
    expect(task).toMatchObject({ lot: { lotNo }, quantity: 8 });
    expect(task.suggestedBin?.code, 'The fixture needs an active putaway bin').toBeTruthy();
    await call('post', `/putaway-tasks/${encodeURIComponent(task.id)}/confirm`, 200, {
      scannedBinCode: task.suggestedBin.code, requireScan: true,
    });
    const confirmed = await call('get', `/putaway-tasks?locationId=${locationQuery}&status=CONFIRMED`, 200);
    expect(confirmed.tasks.find((entry) => entry.id === task.id)).toMatchObject({ confirmedBin: { code: task.suggestedBin.code } });

    const detail = await call('get', itemPath, 200);
    expect(branch(detail)).toMatchObject({
      onHand: (initial?.onHand ?? 0) + 8,
      available: (initial?.available ?? 0) + 8,
      quarantine: (initial?.quarantine ?? 0) + 6,
    });
    expect(detail.movements.filter((row) => row.sourceDocument === number)).toMatchObject([
      { movementType: 'PURCHASE_RECEIPT', qtyDelta: 8 },
    ]);
    const report = await call('get', `/reports/inventory-health?locationId=${locationQuery}`, 200);
    expect(report.items.find((row) => row.itemId === itemId)?.onHand).toBe((initial?.onHand ?? 0) + 8);
    const audit = await call('get', '/audit', 200);
    expect(audit.events.filter((event) => event.entityId === task.id && event.action === 'PUTAWAY_CONFIRMED')).toHaveLength(1);
  } finally {
    await api.dispose();
  }
});
