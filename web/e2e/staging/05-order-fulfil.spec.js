import { createHmac, randomUUID } from 'node:crypto';
import { expect, request, test } from '@playwright/test';
import { API_URL, apiContext, apiLogin, guardStaging, signInViaUi } from './staging-support.js';

guardStaging(test);

test('replay a signed marketplace order and reconcile fulfilment, restock and refund', async () => {
  const locationId = process.env.E2E_ORDER_LOCATION;
  const { E2E_MARKETPLACE_CONNECTOR_ID: connectorId, E2E_MARKETPLACE_SECRET: secret, E2E_MARKETPLACE_SKU: sku } = process.env;
  test.skip(!(locationId && connectorId && secret && sku), 'Configure the dedicated staging marketplace connector and stock fixture.');
  const { token, user } = await apiLogin();
  expect(user.role, 'staging user must be ADMIN to create channel orders').toBe('ADMIN');
  const api = await apiContext(token);
  const publicApi = await request.newContext({ baseURL: API_URL, maxRedirects: 0 });
  try {
    const readStock = async () => {
      const response = await api.get(`/api/v1/stock/${encodeURIComponent(locationId)}`);
      expect(response.status()).toBe(200);
      return (await response.json()).items;
    };
    const search = await api.get(`/api/v1/items/search?q=${encodeURIComponent(sku)}`);
    expect(search.status()).toBe(200);
    const matches = (await search.json()).items.filter((item) => item.code === sku);
    expect(matches).toHaveLength(1);
    const initial = await readStock();
    const stocked = initial.find((row) => row.itemId === matches[0].id && Number(row.availableQuantity) >= 2);
    expect(stocked, 'The dedicated order location needs a lot with at least two available units').toBeTruthy();
    const milliUnits = (quantity) => Math.round(Number(quantity) * 1_000);
    const oneUnit = milliUnits(1);
    const totals = (rows) => rows.filter(({ itemId }) => itemId === stocked.itemId).reduce((total, row) => ({
      onHand: total.onHand + milliUnits(row.bookQuantity),
      reserved: total.reserved + milliUnits(row.reservedQuantity),
    }), { onHand: 0, reserved: 0 });
    const before = totals(initial);

    const eventId = `staging-${randomUUID()}`;
    const data = JSON.stringify({ orderId: eventId, items: [{ sku, quantity: 1 }] });
    const signature = createHmac('sha256', secret).update(data).digest('hex');
    const delivery = () => publicApi.post(`/api/v1/webhooks/marketplaces/${encodeURIComponent(connectorId)}`, {
      data, headers: { 'Content-Type': 'application/json', 'X-Invexa-Event-Id': eventId, 'X-Invexa-Signature': `sha256=${signature}` },
    });
    const create = await delivery();
    const createBody = await create.json().catch(() => ({}));
    expect(create.status(), 'Create a new order').toBe(201);
    const order = createBody.order;
    expect(order?.id, 'order create returns an order id').toBeTruthy();
    expect(order.status).toBe('RESERVED');
    expect(order.fulfillmentLocationId).toBe(locationId);
    test.info().annotations.push({ type: 'order-id', description: order.id });
    const duplicated = await delivery();
    expect(duplicated.status()).toBe(200);
    expect(await duplicated.json()).toMatchObject({ duplicate: true, order: { id: order.id } });
    expect(totals(await readStock())).toEqual({ ...before, reserved: before.reserved + oneUnit });

    const path = `/api/v1/orders/${encodeURIComponent(order.id)}/fulfill`;
    const command = { data: {}, headers: { 'X-Mutation-Id': randomUUID() } };
    const fulfil = await api.post(path, command);
    expect(fulfil.status(), 'Fulfil the reserved order').toBe(200);
    expect((await fulfil.json()).order).toMatchObject({ id: order.id, status: 'FULFILLED' });
    const after = { onHand: before.onHand - oneUnit, reserved: before.reserved };
    expect(totals(await readStock())).toEqual(after);

    const replay = await api.post(path, command);
    expect(replay.status(), 'Replay the successful fulfilment').toBe(200);
    expect(replay.headers()['idempotent-replay']).toBe('true');
    expect((await replay.json()).order).toMatchObject({ id: order.id, status: 'FULFILLED' });
    const newCommand = await api.post(path, { data: {}, headers: { 'X-Mutation-Id': randomUUID() } });
    expect(newCommand.status(), 'A new command cannot fulfil an already fulfilled order').toBe(409);
    expect(totals(await readStock())).toEqual(after);

    const orders = await api.get(`/api/v1/orders?locationId=${encodeURIComponent(locationId)}&status=FULFILLED`);
    expect(orders.status()).toBe(200);
    const line = (await orders.json()).orders.find((entry) => entry.id === order.id)?.lines.find((entry) => entry.itemId === stocked.itemId);
    expect(line?.id, 'List the fulfilled line before returning it').toBeTruthy();
    const returned = await api.post(`/api/v1/orders/${encodeURIComponent(order.id)}/returns`, {
      data: { lines: [{ orderLineId: line.id, quantity: 1 }] },
    });
    expect(returned.status()).toBe(201);
    const { id: returnId, lines } = (await returned.json()).returnRequest;
    const returnPath = `/api/v1/returns/${encodeURIComponent(returnId)}`;
    for (const action of ['APPROVE', 'RECEIVE']) {
      expect((await api.patch(`${returnPath}/status`, { data: { action } })).status()).toBe(200);
    }
    const [catalog, checklists] = await Promise.all([api.get('/api/v1/items'), api.get('/api/v1/qc-templates')]);
    expect(catalog.status()).toBe(200);
    expect(checklists.status()).toBe(200);
    const category = (await catalog.json()).items.find((item) => item.id === stocked.itemId)?.category ?? null;
    const templates = (await checklists.json()).templates.filter((template) => template.active);
    const checklist = templates.find((template) => template.category !== null && template.category === category) ??
      templates.find((template) => template.category === null);
    if (checklist) {
      const inspection = await api.post('/api/v1/qc-inspections', { data: {
        templateId: checklist.id, itemId: stocked.itemId, locationId,
        sourceDocument: returnId, sourceLineId: lines[0].id,
        results: Object.fromEntries(checklist.checks.map(({ key }) => [key, 'PASS'])),
      } });
      expect(inspection.status(), 'Record a passing inspection before restocking').toBe(201);
    }
    const restock = () => api.post(`${returnPath}/lines/${encodeURIComponent(lines[0].id)}/disposition`, {
      data: { disposition: 'RESTOCK' },
    });
    expect((await restock()).status()).toBe(200);
    expect((await restock()).status()).toBe(409);
    expect(totals(await readStock())).toEqual(before);

    const refund = () => api.patch(`${returnPath}/refund`, { data: { status: 'REFUNDED' } });
    const decisions = await Promise.all([refund(), refund()]);
    for (const response of decisions) expect(response.status()).toBe(200);
    const receipts = await Promise.all(decisions.map(async (response) => (await response.json()).returnRequest));
    expect(receipts[0]).toMatchObject({ id: returnId, refundStatus: 'REFUNDED' });
    expect(receipts[0].refundedAt).toBeTruthy();
    expect(receipts[1].refundedAt).toBe(receipts[0].refundedAt);
    const audit = await api.get('/api/v1/reports/audit-export?action=RETURN_REFUND_REFUNDED');
    expect(audit.status()).toBe(200);
    expect((await audit.text()).split(/\r?\n/).filter((row) => row.includes(returnId))).toHaveLength(1);
    expect(totals(await readStock())).toEqual(before);
    const detail = await api.get(`/api/v1/items/${encodeURIComponent(stocked.itemId)}/stock-detail`);
    expect(detail.status()).toBe(200);
    expect((await detail.json()).movements.filter((movement) => movement.sourceDocument === returnId)).toMatchObject([
      { movementType: 'SALES_RETURN', qtyDelta: 1, locationId },
    ]);

  } finally {
    await Promise.all([api.dispose(), publicApi.dispose()]);
  }
});

test('browser: the channel orders workspace is reachable', async ({ page }) => {
  await signInViaUi(page);
  const rail = page.getByRole('navigation', { name: 'Primary navigation' });
  await rail.getByRole('button', { name: 'Channel orders' }).click();
  await expect(rail.getByRole('button', { name: 'Channel orders' })).toHaveAttribute('aria-current', 'page');
});
