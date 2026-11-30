// Guide Week 15 against real Postgres: the durable webhook event log makes a
// replay one logical order, records provider event -> order, and a delivery
// from one company's connector cannot resolve another company's SKUs.
// Skipped unless TEST_DATABASE_URL is set.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac, randomUUID } from 'node:crypto';
import express from 'express';
import { prisma } from '../lib/db.js';
import { createEnhancedUser } from '../lib/enterprise-repository.js';
import { generateJWT } from '../lib/otp-auth.js';
import marketplaceWebhookRouter from './marketplace-webhook.js';
import operationsExtensionRouter from './operations-extension.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? test : test.skip;

type ApiResult = { status: number; body: any };
type PostWebhook = (connectorId: string, body: unknown, secret: string, headers?: Record<string, string>) => Promise<ApiResult>;
type OrderCommand = (method: string, path: string, token: string, body?: unknown) => Promise<ApiResult>;

async function withServer(run: (post: PostWebhook, command: OrderCommand) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', marketplaceWebhookRouter);
  app.use('/api/v1', operationsExtensionRouter);
  const server = app.listen(0);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bind failed');
  const post = async (connectorId: string, body: unknown, secret: string, headers: Record<string, string> = {}) => {
    const raw = JSON.stringify(body);
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/webhooks/marketplaces/${connectorId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Invexa-Signature': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`, ...headers },
      body: raw,
    });
    return { status: response.status, body: await response.json().catch(() => ({})) as any };
  };
  const command: OrderCommand = async (method, path, token, body) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  try { await run(post, command); } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function makeCompany(stock = 10) {
  const companyId = `mkt-co-${randomUUID()}`;
  await prisma.companyProfile.create({ data: { id: companyId, name: companyId } });
  const loc = await prisma.location.create({ data: { id: `mkt-loc-${randomUUID()}`, code: `mkt-${randomUUID()}`, name: 'Hub', type: 'warehouse', companyId } });
  const item = await prisma.item.create({ data: { code: `MKT-${randomUUID().slice(0, 8)}`, name: 'Mkt item', companyId } });
  const lot = await prisma.lot.create({ data: { itemId: item.id, lotNo: `L-${randomUUID().slice(0, 6)}` } });
  await prisma.stockLedger.create({ data: { itemId: item.id, lotId: lot.id, locationId: loc.id, onHand: stock, companyId } });
  const secret = `secret-${randomUUID()}`;
  const connector = await prisma.marketplaceConnector.create({ data: { name: 'FK', platform: 'FLIPKART', channel: 'FLIPKART', webhookSecret: secret, tenantId: companyId } });
  return { companyId, loc, item, lot, secret, connector };
}

const order = (ref: string, sku: string) => ({ orderId: ref, items: [{ sku, quantity: 2 }] });

integration('a replayed delivery reserves once and reconciles through fulfilment, restock and refund', async () => {
  const a = await makeCompany(10);
  const ref = `FK-${randomUUID().slice(0, 8)}`;
  const id = `mkt-admin-${randomUUID()}`;
  const admin = { id, email: `${id}@example.test`, name: 'Marketplace test admin', role: 'ADMIN' as const, companyId: a.companyId, passwordHash: 'x' };
  await prisma.user.create({ data: { ...admin, assignedLocations: JSON.stringify([a.loc.id]) } });
  createEnhancedUser({ ...admin, branchIds: [], locationIds: [a.loc.id], status: 'active' });
  const token = generateJWT(id, a.companyId);
  const stockScope = { companyId: a.companyId, itemId: a.item.id, locationId: a.loc.id };
  const loadLedger = () => prisma.stockLedger.findFirstOrThrow({ where: { ...stockScope, lotId: a.lot.id } });
  await withServer(async (post, command) => {
    const first = await post(a.connector.id, order(ref, a.item.code), a.secret);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const replay = await post(a.connector.id, order(ref, a.item.code), a.secret);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.duplicate, true);
    assert.equal(replay.body.order.id, first.body.order.id);
    const orderId = first.body.order.id;
    assert.equal(Number((await loadLedger()).reserved), 2);

    const fulfilled = await command('POST', `/orders/${orderId}/fulfill`, token);
    assert.equal(fulfilled.status, 200, JSON.stringify(fulfilled.body));
    const afterFulfilment = await loadLedger();
    assert.equal(Number(afterFulfilment.onHand), 8);
    assert.equal(Number(afterFulfilment.reserved), 0);
    const line = await prisma.orderLine.findFirstOrThrow({ where: { orderId, itemId: a.item.id } });

    const returned = await command('POST', `/orders/${orderId}/returns`, token, { lines: [{ orderLineId: line.id, quantity: 2 }] });
    assert.equal(returned.status, 201, JSON.stringify(returned.body));
    const { id: returnId, lines } = returned.body.returnRequest;
    for (const action of ['APPROVE', 'RECEIVE']) {
      const result = await command('PATCH', `/returns/${returnId}/status`, token, { action });
      assert.equal(result.status, 200, JSON.stringify(result.body));
    }
    const restockPath = `/returns/${returnId}/lines/${lines[0].id}/disposition`;
    const restocked = await command('POST', restockPath, token, { disposition: 'RESTOCK' });
    assert.equal(restocked.status, 200, JSON.stringify(restocked.body));
    const restockReplay = await command('POST', restockPath, token, { disposition: 'RESTOCK' });
    assert.equal(restockReplay.status, 409);
    const refundPath = `/returns/${returnId}/refund`;
    const [refund, refundReplay] = await Promise.all([
      command('PATCH', refundPath, token, { status: 'REFUNDED' }),
      command('PATCH', refundPath, token, { status: 'REFUNDED' }),
    ]);
    assert.equal(refund.status, 200, JSON.stringify(refund.body));
    assert.equal(refund.body.returnRequest.refundStatus, 'REFUNDED');
    assert.equal(refundReplay.status, 200);
    assert.equal(refundReplay.body.returnRequest.refundedAt, refund.body.returnRequest.refundedAt);
    assert.equal(await prisma.auditLog.count({ where: { entityId: returnId, action: 'RETURN_REFUND_REFUNDED' } }), 1);

    const finalStock = await prisma.stockLedger.aggregate({ where: stockScope, _sum: { onHand: true, reserved: true, quarantine: true } });
    assert.equal(Number(finalStock._sum.onHand), 10);
    assert.equal(Number(finalStock._sum.reserved), 0);
    assert.equal(Number(finalStock._sum.quarantine), 0);
    const movements = await prisma.stockMovement.findMany({ where: stockScope });
    assert.deepEqual(movements.map(({ qtyDelta }) => Number(qtyDelta)).sort((a, b) => a - b), [-2, 2]);
  });
  assert.equal(await prisma.order.count({ where: { externalReference: ref, companyId: a.companyId } }), 1);
  const events = await prisma.channelWebhookEvent.findMany({ where: { connectorId: a.connector.id } });
  assert.equal(events.length, 1);
  assert.equal(events[0].state, 'PROCESSED');
  assert.equal(events[0].eventId, ref);
  assert.equal(events[0].companyId, a.companyId);
  assert.match(events[0].payloadChecksum, /^[0-9a-f]{64}$/);
  assert.ok(events[0].orderId);
});

integration('an explicit X-Invexa-Event-Id is the dedupe key', async () => {
  const a = await makeCompany(10);
  await withServer(async (post) => {
    const eventId = `evt-${randomUUID()}`;
    const first = await post(a.connector.id, order(`FK-${randomUUID().slice(0, 8)}`, a.item.code), a.secret, { 'X-Invexa-Event-Id': eventId });
    assert.equal(first.status, 201);
    // Same event id redelivered with a different order reference is still the same event.
    const again = await post(a.connector.id, order(`FK-${randomUUID().slice(0, 8)}`, a.item.code), a.secret, { 'X-Invexa-Event-Id': eventId });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
  });
  assert.equal(await prisma.order.count({ where: { companyId: a.companyId } }), 1);
});

integration('a rejected delivery (unknown SKU) is logged REJECTED and can be retried once the SKU exists', async () => {
  const a = await makeCompany(10);
  const ref = `FK-${randomUUID().slice(0, 8)}`;
  await withServer(async (post) => {
    const bad = await post(a.connector.id, order(ref, 'NO-SUCH-SKU'), a.secret);
    assert.equal(bad.status, 409);
    assert.equal((await prisma.channelWebhookEvent.findFirstOrThrow({ where: { connectorId: a.connector.id } })).state, 'REJECTED');
    const ok = await post(a.connector.id, order(ref, a.item.code), a.secret);
    assert.equal(ok.status, 201);
  });
  assert.equal((await prisma.channelWebhookEvent.findFirstOrThrow({ where: { connectorId: a.connector.id } })).state, 'PROCESSED');
});

integration('company B\'s connector cannot resolve company A\'s SKU or reserve A\'s stock', async () => {
  const a = await makeCompany(10);
  const b = await makeCompany(10);
  await withServer(async (post) => {
    const res = await post(b.connector.id, order(`FK-${randomUUID().slice(0, 8)}`, a.item.code), b.secret);
    assert.equal(res.status, 409);
  });
  assert.equal(Number((await prisma.stockLedger.findFirstOrThrow({ where: { itemId: a.item.id } })).reserved), 0);
  assert.equal(await prisma.order.count({ where: { companyId: b.companyId } }), 0);
});
