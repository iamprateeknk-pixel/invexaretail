// Bare-id call-site migration, slice 2 (see docs/tenant-scope-coverage.md):
// HTTP-level cross-tenant coverage for the PurchaseOrder routes in
// routes/catalog-procurement.ts fixed to filter by companyId instead of
// looking a row up by bare id alone. DB-only - skipped unless
// TEST_DATABASE_URL is set. Reuses the withServer/makeFixture pattern from
// operations-extension-orders.postgres.test.ts (Order routes, slice 1).
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { prisma } from '../lib/db.js';
import { generateJWT } from '../lib/otp-auth.js';
import { createEnhancedUser } from '../lib/enterprise-repository.js';
import { drainStudioAutomationRuns } from '../lib/saas/studio-automation-worker.js';
import { STAGING_BIN_ID } from '../lib/bin-stock.js';
import { seedStockParityFixture } from '../lib/repositories/stock-parity-harness.js';
import catalogProcurementRouter from './catalog-procurement.js';
import itemsRouter from './items.js';
import operationsExtensionRouter from './operations-extension.js';
import reportsRouter from './reports.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? test : test.skip;

type Api = (method: string, path: string, token: string, body?: unknown) => Promise<{ status: number; body: any }>;

async function withServer(run: (call: Api) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', itemsRouter, reportsRouter);
  // catalogProcurementRouter applies its own extractToken/requireAuth
  // internally - no external auth middleware needed.
  app.use('/api/v1', catalogProcurementRouter);
  app.use('/api/v1', operationsExtensionRouter);
  const server = app.listen(0);
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('failed to bind test server');
  }
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  const call: Api = async (method, path, token, body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as any };
  };
  try {
    await run(call);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function makeFixture(role: 'ADMIN' | 'AUDITOR' = 'ADMIN') {
  const companyId = `catalog-po-test-${randomUUID()}`;
  await prisma.companyProfile.create({ data: { id: companyId, name: companyId } });
  const userId = `catalog-po-user-${randomUUID()}`;
  // PurchaseOrder.createdById is a real FK to User.
  await prisma.user.create({
    data: { id: userId, name: 'Catalog PO Test User', email: `${userId}@test.invexa.local`, passwordHash: 'x', role, assignedLocations: '[]', companyId },
  });
  createEnhancedUser({
    id: userId, companyId, email: `${userId}@test.invexa.local`, name: 'Catalog PO Test User',
    role, branchIds: [], locationIds: [], passwordHash: 'x', status: 'active',
  });
  const locationId = `catalog-po-loc-${randomUUID()}`;
  await prisma.location.create({ data: { id: locationId, code: locationId, name: 'Test Loc', type: 'warehouse', companyId } });
  const supplier = await prisma.supplier.create({ data: { id: `catalog-po-supplier-${randomUUID()}`, name: 'Test Supplier', companyId } });
  const token = generateJWT(userId, companyId);
  return { companyId, userId, locationId, supplierId: supplier.id, token };
}

async function makePo(companyId: string, locationId: string, supplierId: string, createdById: string) {
  return prisma.purchaseOrder.create({
    data: { number: `PO-${randomUUID().slice(0, 8)}`, supplierId, locationId, createdById, companyId, status: 'DRAFT' },
  });
}

integration('Purchaser decides assigned branch requests once and hands packing to an eligible source picker', async () => {
  const fixture = await seedStockParityFixture();
  async function makeUser(companyId: string, role: 'PURCHASER' | 'WAREHOUSE_PICKER' | 'ADMIN', locationId: string) {
    const id = randomUUID();
    const email = `${id}@test.invexa.local`;
    const name = `Fixture ${role}`;
    await prisma.user.create({ data: { id, name, email, companyId, role, passwordHash: 'fixture', assignedLocations: JSON.stringify([locationId]) } });
    createEnhancedUser({ id, name, email, companyId, role, passwordHash: 'fixture', status: 'active', branchIds: [], locationIds: [locationId] });
    return { id, token: generateJWT(id, companyId) };
  }
  const buyer = await makeUser(fixture.companyA, 'PURCHASER', fixture.locationA2);
  const requester = await makeUser(fixture.companyA, 'ADMIN', fixture.locationA);
  const picker = await makeUser(fixture.companyA, 'WAREHOUSE_PICKER', fixture.locationA);
  const wrongLocation = await makeUser(fixture.companyA, 'WAREHOUSE_PICKER', fixture.locationA2);
  const foreign = await makeUser(fixture.companyB, 'PURCHASER', fixture.locationB);
  const transfer = () => prisma.transfer.create({ data: {
    companyId: fixture.companyA, sourceLocationId: fixture.locationA, destinationLocationId: fixture.locationA2,
    requestedById: requester.id, lines: { create: { itemId: fixture.itemA1, lotId: fixture.lotA1, requestedQty: 2 } },
  } });
  const approved = await transfer();
  const rejected = await transfer();
  await prisma.auditLog.create({ data: { actorId: requester.id, actorRole: 'ADMIN', entityType: 'Transfer',
    entityId: rejected.id, action: 'TRANSFER_REQUESTED' } });
  const path = (id: string) => `/purchase-orders/branch-requests/${id}/review`;
  await withServer(async (call) => {
    const detail = await call('GET', path(approved.id), buyer.token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(detail.body.pickers.map(({ id }: { id: string }) => id), [picker.id]);
    assert.equal(detail.body.lines[0].quantity, 2);
    assert.equal((await call('GET', path(approved.id), foreign.token)).status, 404);
    assert.equal((await call('GET', path(approved.id), requester.token)).status, 403);
    const body = { decision: 'APPROVE', pickerId: picker.id, priority: 'URGENT', revision: detail.body.revision, requestId: randomUUID() };
    assert.equal((await call('POST', path(approved.id), foreign.token, body)).status, 404);
    assert.equal((await call('POST', path(approved.id), buyer.token, { ...body, revision: 'a'.repeat(64) })).status, 409);
    assert.equal((await call('POST', path(approved.id), buyer.token, { decision: 'REJECT', reason: 'Check reservation history.',
      revision: detail.body.revision, requestId: randomUUID() })).status, 409);
    assert.equal((await call('POST', path(approved.id), buyer.token, { ...body, pickerId: wrongLocation.id })).status, 409);
    const [first, second] = await Promise.all([
      call('POST', path(approved.id), buyer.token, body), call('POST', path(approved.id), buyer.token, body),
    ]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const result = await prisma.transfer.findFirstOrThrow({ where: { id: approved.id, companyId: fixture.companyA } });
    assert.equal(result.status, 'PENDING_PICK');
    assert.equal(result.assignedPickerId, picker.id);
    assert.equal(await prisma.auditLog.count({ where: { entityId: approved.id, action: 'PURCHASER_BRANCH_REQUEST_APPROVED' } }), 1);
    assert.equal(await prisma.userNotification.count({ where: { userId: picker.id, companyId: fixture.companyA, type: 'transfer.pick_assigned' } }), 1);
    assert.equal((await call('POST', path(approved.id), buyer.token, { ...body, priority: 'NORMAL' })).status, 409);

    const rejectDetail = await call('GET', path(rejected.id), buyer.token);
    const reject = { decision: 'REJECT', reason: 'Branch confirmed demand was entered twice.', revision: rejectDetail.body.revision, requestId: randomUUID() };
    assert.equal((await call('POST', path(rejected.id), buyer.token, reject)).status, 200);
    assert.equal((await call('POST', path(rejected.id), buyer.token, reject)).body.duplicate, true);
    const ledger = await prisma.stockLedger.findFirstOrThrow({ where: {
      companyId: fixture.companyA, itemId: fixture.itemA1, lotId: fixture.lotA1, locationId: fixture.locationA,
    } });
    assert.equal(Number(ledger.reserved), 2);
    assert.equal(Number(ledger.onHand), 10);
    assert.equal(await prisma.auditLog.count({ where: { entityId: rejected.id, action: 'PURCHASER_BRANCH_REQUEST_REJECTED' } }), 1);

    const denied = await transfer();
    const permission = await prisma.permission.upsert({
      where: { module_action: { module: 'PURCHASE', action: 'APPROVE' } }, update: {}, create: { module: 'PURCHASE', action: 'APPROVE' },
    });
    await prisma.userPermission.create({ data: { userId: buyer.id, permissionId: permission.id, scopeId: fixture.locationA2, denied: true } });
    const readOnly = await call('GET', path(denied.id), buyer.token);
    assert.equal(readOnly.body.canDecide, false);
    assert.equal((await call('POST', path(denied.id), buyer.token, { ...body, revision: readOnly.body.revision, requestId: randomUUID() })).status, 404);
  });
});

integration('Purchaser only sees assigned branches and submits their own drafts for approval', async () => {
  const company = await makeFixture();
  const foreign = await makeFixture();
  const buyerId = `buyer-${randomUUID()}`;
  const email = `${buyerId}@example.test`;
  await prisma.user.create({ data: {
    id: buyerId, name: 'Buyer', email, passwordHash: 'fixture', companyId: company.companyId,
    role: 'PURCHASER', assignedLocations: JSON.stringify([company.locationId]),
  } });
  createEnhancedUser({ id: buyerId, name: 'Buyer', email, passwordHash: 'fixture', companyId: company.companyId,
    role: 'PURCHASER', status: 'active', branchIds: [], locationIds: [company.locationId] });
  const another = await prisma.location.create({ data: {
    name: 'Unassigned branch', code: `out-${randomUUID()}`, type: 'store', companyId: company.companyId,
  } });
  const item = await prisma.item.create({ data: {
    companyId: company.companyId, code: `buyer-item-${randomUUID()}`, name: 'Draft item', unit: 'ea',
  } });
  const own = await makePo(company.companyId, company.locationId, company.supplierId, buyerId);
  const adminDraft = await makePo(company.companyId, company.locationId, company.supplierId, company.userId);
  await makePo(company.companyId, another.id, company.supplierId, buyerId);
  const visibleRequest = await prisma.transfer.create({ data: { sourceLocationId: another.id,
    destinationLocationId: company.locationId, companyId: company.companyId, requestedById: company.userId } });
  await prisma.transfer.create({ data: { sourceLocationId: company.locationId,
    destinationLocationId: another.id, companyId: company.companyId, requestedById: company.userId } });
  const jwt = generateJWT(buyerId, company.companyId);
  await withServer(async (call) => {
    const workspace = await call('GET', '/purchase-orders/workspace', jwt);
    assert.equal(workspace.status, 200, JSON.stringify(workspace.body));
    assert.deepEqual(workspace.body.locations.map(({ id }: { id: string }) => id), [company.locationId]);
    assert.deepEqual(workspace.body.branchRequests.map(({ id }: { id: string }) => id), [visibleRequest.id]);
    const register = await call('GET', '/purchase-orders', jwt);
    assert.equal(register.status, 200);
    assert.deepEqual(new Set(register.body.purchaseOrders.map(({ id }: { id: string }) => id)), new Set([own.id, adminDraft.id]));
    assert.equal((await call('GET', `/purchase-orders/plan?locationId=${company.locationId}`, jwt)).status, 200);
    assert.equal((await call('GET', `/purchase-orders/plan?locationId=${another.id}`, jwt)).status, 404);
    assert.equal((await call('GET', `/purchase-orders/deliveries?locationId=${foreign.locationId}`, jwt)).status, 404);
    assert.equal((await call('GET', '/purchase-orders/deliveries', jwt)).status, 200);
    const body = { locationId: company.locationId, groups: [{
      supplierId: company.supplierId, lines: [{ itemId: item.id, quantity: 2, unitCost: 3 }],
    }] };
    assert.equal((await call('POST', '/purchase-orders/plan/draft', jwt, { ...body, locationId: another.id })).status, 404);
    const created = await call('POST', '/purchase-orders/plan/draft', jwt, body);
    assert.equal(created.status, 201);
    assert.equal((await call('PATCH', `/purchase-orders/${adminDraft.id}/status`, jwt, { status: 'SUBMITTED' })).status, 404);
    assert.equal((await call('PATCH', `/purchase-orders/${own.id}/status`, jwt, { status: 'SUBMITTED' })).status, 200);
    assert.equal((await call('PATCH', `/purchase-orders/${own.id}/status`, jwt, { status: 'APPROVED' })).status, 403);
    assert.equal((await call('POST', `/purchase-orders/${own.id}/receive`, jwt, {})).status, 403);
    assert.equal((await call('GET', '/items', jwt)).status, 403);

    const permission = await prisma.permission.upsert({
      where: { module_action: { module: 'PURCHASE', action: 'EDIT' } },
      update: {}, create: { module: 'PURCHASE', action: 'EDIT' },
    });
    await prisma.userPermission.create({
      data: { userId: buyerId, permissionId: permission.id, scopeId: company.locationId, denied: true },
    });
    const pending = created.body.purchaseOrders[0].id;
    assert.equal((await call('PATCH', `/purchase-orders/${pending}/status`, jwt, { status: 'SUBMITTED' })).status, 404);
    assert.deepEqual((await call('GET', '/purchase-orders/workspace', jwt)).body.submitLocations, []);
    await prisma.user.update({ where: { id: buyerId }, data: { assignedLocations: '[]' } });
    assert.deepEqual((await call('GET', '/purchase-orders', jwt)).body.purchaseOrders, []);
  });
});

integration('delivery calendar scopes and bounds its open order groups', async () => {
  const a = await makeFixture();
  const b = await makeFixture();
  const auditor = await makeFixture('AUDITOR');
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000);
  const base = { companyId: a.companyId, locationId: a.locationId, supplierId: a.supplierId, createdById: a.userId };
  const orders = [
    { ...base, number: 'CAL-OVERDUE', status: 'PARTIALLY_RECEIVED', expectedAt: day(-2) },
    { ...base, number: 'CAL-UNSCHEDULED', status: 'APPROVED', expectedAt: null },
    { ...base, number: 'CAL-LATE-WINDOW', status: 'SENT', expectedAt: day(35) },
    { ...base, number: 'CAL-RECEIVED', status: 'RECEIVED', expectedAt: day(1) },
    { ...base, number: 'CAL-DRAFT', status: 'DRAFT', expectedAt: day(1) },
    { ...base, number: 'CAL-FOREIGN-SUPPLIER', supplierId: b.supplierId, status: 'SENT', expectedAt: day(1) },
    ...Array.from({ length: 26 }, (_, index) => ({ ...base, number: `CAL-NEXT-${index}`, status: 'SENT', expectedAt: day(index + 1) })),
  ];
  await prisma.purchaseOrder.createMany({ data: orders });
  await prisma.purchaseOrder.create({ data: {
    ...base, companyId: b.companyId, locationId: b.locationId, supplierId: b.supplierId,
    createdById: b.userId, number: 'CAL-FOREIGN', status: 'SENT', expectedAt: day(1),
  } });
  await withServer(async (call) => {
    const path = '/purchase-orders/deliveries';
    const result = await call('GET', path, a.token);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.overdue.orders.map(({ number }: { number: string }) => number), ['CAL-OVERDUE']);
    assert.deepEqual(result.body.unscheduled.orders.map(({ number }: { number: string }) => number), ['CAL-UNSCHEDULED']);
    assert.deepEqual(result.body.scheduled.orders.map(({ number }: { number: string }) => number), Array.from({ length: 25 }, (_, index) => `CAL-NEXT-${index}`));
    assert.equal(result.body.scheduled.more, true);
    assert.equal((await call('GET', `${path}?locationId=${a.locationId}`, a.token)).status, 200);
    assert.equal((await call('GET', `${path}?locationId=${b.locationId}`, a.token)).status, 404);
    assert.equal((await call('GET', path, auditor.token)).status, 403);
  });
});

integration('plan drafts validate every group and commit the orders with their audit entries', async () => {
  const a = await makeFixture();
  const b = await makeFixture();
  const item = await prisma.item.create({
    data: { companyId: a.companyId, code: `plan-item-${randomUUID()}`, name: 'Draft item', unit: 'ea' },
  });
  const foreignItem = await prisma.item.create({
    data: { companyId: b.companyId, code: `plan-item-${randomUUID()}`, name: 'Other item', unit: 'ea' },
  });
  const group = { supplierId: a.supplierId, lines: [{ itemId: item.id, quantity: 3, unitCost: 2.19 }] };
  const otherSupplier = await prisma.supplier.create({ data: { name: 'Second supplier', companyId: a.companyId } });
  const secondGroup = { ...group, supplierId: otherSupplier.id };
  await withServer(async (call) => {
    const draft = (groups: unknown[], locationId = a.locationId) =>
      call('POST', '/purchase-orders/plan/draft', a.token, { locationId, groups });
    assert.equal((await draft([group], b.locationId)).status, 404);
    assert.equal((await draft([group, { ...secondGroup, lines: { malformed: true } }])).status, 400);
    assert.equal((await draft([group, { ...secondGroup, lines: [{ ...group.lines[0], itemId: foreignItem.id }] }])).status, 404);
    assert.equal(await prisma.purchaseOrder.count({ where: { companyId: a.companyId } }), 0);
    assert.equal(await prisma.auditLog.count({ where: { actorId: a.userId, action: 'PURCHASE_ORDER_DRAFTED_FROM_PLAN' } }), 0);

    const valid = await draft([group, secondGroup]);
    assert.equal(valid.status, 201, JSON.stringify(valid.body));
    assert.equal(valid.body.purchaseOrders.length, 2);
    const ids: string[] = valid.body.purchaseOrders.map((order: { id: string }) => order.id);
    const [orders, auditEntries] = await Promise.all([
      prisma.purchaseOrder.findMany({ where: { companyId: a.companyId, id: { in: ids } } }),
      prisma.auditLog.findMany({ where: { actorId: a.userId, action: 'PURCHASE_ORDER_DRAFTED_FROM_PLAN' } }),
    ]);
    assert.deepEqual(orders.map(({ totalAmount }) => totalAmount.toFixed(2)), ['6.57', '6.57']);
    assert.deepEqual(new Set(auditEntries.map(({ entityId }) => entityId)), new Set(ids));
  });
});

integration('GET /purchase-orders only ever returns the caller\'s own company\'s purchase orders', async () => {
  const a = await makeFixture();
  const b = await makeFixture();
  const poA = await makePo(a.companyId, a.locationId, a.supplierId, a.userId);
  const poB = await makePo(b.companyId, b.locationId, b.supplierId, b.userId);

  await withServer(async (call) => {
    const listA = await call('GET', '/purchase-orders', a.token);
    assert.equal(listA.status, 200);
    const idsA = listA.body.purchaseOrders.map((po: { id: string }) => po.id);
    assert.ok(idsA.includes(poA.id), 'company A must see its own purchase order');
    assert.ok(!idsA.includes(poB.id), 'company A must not see company B\'s purchase order');
    const locationList = await call('GET', `/purchase-orders?locationId=${a.locationId}`, a.token);
    assert.equal(locationList.status, 200, JSON.stringify(locationList.body));
    assert.deepEqual(locationList.body.purchaseOrders.map((po: { id: string }) => po.id), [poA.id]);
    const foreignLocation = await call('GET', `/purchase-orders?locationId=${b.locationId}`, a.token);
    assert.equal(foreignLocation.status, 404, JSON.stringify(foreignLocation.body));
  });
});

integration('PATCH /purchase-orders/:id/status: another company\'s purchase order id resolves 404, not a status change', async () => {
  const a = await makeFixture();
  const b = await makeFixture();
  const poA = await makePo(a.companyId, a.locationId, a.supplierId, a.userId);

  await withServer(async (call) => {
    const cross = await call('PATCH', `/purchase-orders/${poA.id}/status`, b.token, { status: 'CANCELLED' });
    assert.equal(cross.status, 404, 'a real purchase order belonging to another company must look identical to a missing one');

    const unchanged = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: poA.id } });
    assert.equal(unchanged.status, 'DRAFT', 'the cross-tenant attempt must not have changed anything');

    const own = await call('PATCH', `/purchase-orders/${poA.id}/status`, a.token, { status: 'CANCELLED' });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: poA.id } })).status, 'CANCELLED');
  });
});

integration('GET /purchase-orders/:id/invoices: another company\'s purchase order id returns no invoices, not a leak through the join', async () => {
  const a = await makeFixture();
  const b = await makeFixture();
  const poA = await makePo(a.companyId, a.locationId, a.supplierId, a.userId);
  await prisma.supplierInvoice.create({
    data: { purchaseOrderId: poA.id, invoiceNumber: `INV-${randomUUID().slice(0, 8)}`, createdById: a.userId },
  });

  await withServer(async (call) => {
    const cross = await call('GET', `/purchase-orders/${poA.id}/invoices`, b.token);
    assert.equal(cross.status, 200);
    assert.deepEqual(cross.body.invoices, [], 'another company must not see invoices for a purchase order it does not own');

    const own = await call('GET', `/purchase-orders/${poA.id}/invoices`, a.token);
    assert.equal(own.status, 200);
    assert.equal(own.body.invoices.length, 1);
  });
});

integration('POST /purchase-orders/:id/receive: another company\'s purchase order id resolves 404', async () => {
  const a = await makeFixture();
  const b = await makeFixture();
  const poA = await makePo(a.companyId, a.locationId, a.supplierId, a.userId);

  await withServer(async (call) => {
    const cross = await call('POST', `/purchase-orders/${poA.id}/receive`, b.token, { requestId: randomUUID(), lines: [] });
    assert.equal(cross.status, 404);
  });
});

// Week 6 / guide Week 14: PO receipt posts its sellable quantity through the
// canonical posting service *inside the receipt transaction*. Before, the
// StockMovement journal row was written after commit and its failure was
// swallowed, so the journal could silently disagree with the ledger.
integration('a partial PO receipt journals sellable stock once and quarantines QC failures', async () => {
  const a = await makeFixture();
  const bin = await prisma.bin.create({ data: { locationId: a.locationId, code: 'PO-PUTAWAY' } });
  const item = await prisma.item.create({ data: { code: `CANON-${randomUUID().slice(0, 8)}`, name: 'Canonical Rice', companyId: a.companyId } });
  await prisma.qcChecklistTemplate.create({
    data: { label: 'Receiving', checks: [{ key: 'packaging', label: 'Packaging intact' }], createdById: a.userId },
  });
  const po = await prisma.purchaseOrder.create({
    data: { number: `PO-${randomUUID().slice(0, 8)}`, supplierId: a.supplierId, locationId: a.locationId, createdById: a.userId, companyId: a.companyId, status: 'APPROVED',
      lines: { create: [{ itemId: item.id, quantity: 20, unitCost: 5 }] } },
    include: { lines: true },
  });
  const requestId = randomUUID();
  await withServer(async (call) => {
    const body = { requestId, lines: [{ lineId: po.lines[0].id, receivedQty: 8, damagedQty: 2, excessQty: 0, lotNo: 'CANON-LOT' }] };
    const path = `/purchase-orders/${po.id}/receive`;
    const missingQc = await call('POST', path, a.token, body);
    assert.equal(missingQc.status, 400, JSON.stringify(missingQc.body));
    assert.equal(missingQc.body.code, 'QC_REQUIRED');
    assert.equal(await prisma.stockLedger.count({ where: { companyId: a.companyId, itemId: item.id } }), 0);
    const passed = { ...body, qcInspections: [{ itemId: item.id, lineId: po.lines[0].id, results: { packaging: 'PASS' } }] };
    const first = await call('POST', path, a.token, passed);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.duplicate, false);
    assert.equal(first.body.purchaseOrder.status, 'PARTIALLY_RECEIVED');
    const retry = await call('POST', path, a.token, passed);
    assert.equal(retry.body.duplicate, true);
    const failed = await call('POST', path, a.token, {
      requestId: randomUUID(),
      lines: [{ lineId: po.lines[0].id, receivedQty: 4, damagedQty: 0, excessQty: 0, lotNo: 'QC-FAILED' }],
      qcInspections: [{ itemId: item.id, lineId: po.lines[0].id, results: { packaging: 'FAIL' } }],
    });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));

    const tasks = await prisma.putawayTask.findMany({ where: { sourceDocument: po.id, locationId: a.locationId }, include: { lot: true } });
    assert.equal(tasks.length, 1, 'only accepted stock gets a putaway task, even after receipt replay');
    const [task] = tasks;
    assert.equal(task.lot?.lotNo, 'CANON-LOT');
    assert.equal(task.suggestedBinId, bin.id);
    assert.equal(Number(task.quantity), 8);
    const binScope = { companyId: a.companyId, itemId: item.id, locationId: a.locationId, lotId: task.lotId! };
    assert.equal(Number((await prisma.binStock.findFirstOrThrow({ where: { ...binScope, binId: STAGING_BIN_ID } })).onHand), 8);
    const confirmed = await call('POST', `/putaway-tasks/${task.id}/confirm`, a.token, { scannedBinCode: bin.code, requireScan: true });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(await prisma.auditLog.count({ where: { entityId: task.id, action: 'PUTAWAY_CONFIRMED' } }), 1);
    assert.equal(Number((await prisma.binStock.findFirstOrThrow({ where: { ...binScope, binId: bin.id } })).onHand), 8);
    assert.equal(Number((await prisma.binStock.findFirstOrThrow({ where: { ...binScope, binId: STAGING_BIN_ID } })).onHand), 0);

    const detail = await call('GET', `/items/${item.id}/stock-detail`, a.token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(detail.body.branches.map(({ locationId, onHand, available, quarantine }: {
      locationId: string; onHand: number; available: number; quarantine: number;
    }) => ({ locationId, onHand, available, quarantine })), [
      { locationId: a.locationId, onHand: 8, available: 8, quarantine: 6 },
    ]);
    assert.deepEqual(detail.body.movements.map(({ movementType, qtyDelta, sourceDocument }: {
      movementType: string; qtyDelta: number; sourceDocument: string;
    }) => ({ movementType, qtyDelta, sourceDocument })), [
      { movementType: 'PURCHASE_RECEIPT', qtyDelta: 8, sourceDocument: po.number },
    ]);
    assert.equal(detail.body.reconciliation.length, 2);
    assert.ok(detail.body.reconciliation.every(({ explained, delta }: { explained: boolean; delta: number }) => explained && delta === 0));

    const report = await call('GET', `/reports/inventory-health?locationId=${a.locationId}`, a.token);
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.equal(report.body.items.find((row: { itemId: string }) => row.itemId === item.id)?.onHand, 8);
  });
  const stockScope = { companyId: a.companyId, itemId: item.id, locationId: a.locationId };
  const ledger = await prisma.stockLedger.findMany({ where: stockScope, include: { lot: true }, orderBy: { lot: { lotNo: 'asc' } } });
  assert.deepEqual(ledger.map((row) => [row.lot.lotNo, Number(row.onHand), Number(row.quarantine)]), [
    ['CANON-LOT', 8, 2], ['QC-FAILED', 0, 4],
  ]);
  const movements = await prisma.stockMovement.findMany({ where: stockScope });
  assert.equal(movements.length, 1, 'exactly one journal row despite the retried request');
  assert.equal(Number(movements[0].qtyDelta), 8);
  assert.equal(Number(movements[0].afterBalance), 8);
  assert.equal(movements[0].companyId, a.companyId);
  assert.equal(await prisma.auditLog.count({ where: { entityId: movements[0].id, action: 'STOCK_MOVEMENT_POSTED' } }), 1);
  assert.equal(movements.reduce((sum, m) => sum + Number(m.qtyDelta), 0), Number(ledger[0].onHand), 'journal sum equals the projection');
});

integration('published Studio purchase-receipt automation runs once per committed receipt and stays in its company', async () => {
  const company = await makeFixture();
  const other = await makeFixture();
  const item = await prisma.item.create({ data: { code: randomUUID(), name: 'Receipt stock', companyId: company.companyId } });
  const order = await prisma.purchaseOrder.create({
    data: {
      number: `PO-${randomUUID().slice(0, 8)}`, supplierId: company.supplierId, locationId: company.locationId,
      createdById: company.userId, companyId: company.companyId, status: 'APPROVED',
      lines: { create: [{ itemId: item.id, quantity: 20, unitCost: 5 }] },
    },
    include: { lines: true },
  });
  const configuration = {
    companyId: company.companyId, version: 2, versionId: randomUUID(),
    payload: { automations: [{
      key: 'received', name: 'Receipt recorded', enforce: true, trigger: 'event',
      expression: 'purchase-order.received', actionKey: 'SEND_NOTIFICATION',
    }] },
  };
  await prisma.controlPlaneConfig.create({ data: { ...configuration, kind: 'draft', status: 'draft' } });
  const automationRuns = () => prisma.studioAutomationRun.findMany({ where: { companyId: company.companyId } });
  const path = `/purchase-orders/${order.id}/receive`;
  const makeBody = () => ({ requestId: randomUUID(), lines: [{ lineId: order.lines[0].id, receivedQty: 4, lotNo: 'RECEIPT-LOT' }] });
  await withServer(async (call) => {
    const first = await call('POST', path, company.token, makeBody());
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal((await automationRuns()).length, 0, 'a draft cannot schedule a run');
    await prisma.controlPlaneConfig.create({ data: { ...configuration, kind: 'published', status: 'published' } });

    const rolledBack = makeBody();
    await prisma.lot.update({
      where: { itemId_lotNo: { itemId: item.id, lotNo: 'RECEIPT-LOT' } },
      data: { expiryDate: new Date('2028-01-01') },
    });
    const failure = await call('POST', path, company.token, { ...rolledBack,
      lines: rolledBack.lines.map((line) => ({ ...line, expiryDate: '2029-01-01' })) });
    assert.equal(failure.status, 400);
    assert.equal((await automationRuns()).length, 0, 'a rejected receipt cannot schedule a run');

    for (let index = 0; index < 2; index += 1) {
      const body = makeBody();
      const received = await call('POST', path, company.token, body);
      assert.equal(received.status, 200, JSON.stringify(received.body));
      assert.equal(received.body.duplicate, false);
      const retry = await call('POST', path, company.token, body);
      assert.equal(retry.status, 200);
      assert.equal(retry.body.duplicate, true);
      const foreign = await call('POST', path, other.token, body);
      assert.equal(foreign.status, 404, 'a known request ID cannot expose another company’s receipt');
      const receipt = await prisma.purchaseReceipt.findUniqueOrThrow({ where: { requestId: body.requestId } });
      const runs = await automationRuns();
      assert.equal(runs.length, index + 1);
      assert.ok(runs.some((run) => run.occurrence === `purchase-order.received:${receipt.id}` && run.versionId === configuration.versionId));
    }
  });
  await drainStudioAutomationRuns(new Date());
  const allRuns = await automationRuns();
  assert.ok(allRuns.every((run) => run.status === 'DELIVERED'));
  assert.equal(await prisma.userNotification.count({ where: { userId: company.userId, title: 'Receipt recorded' } }), 2);
  assert.equal(await prisma.userNotification.count({ where: { userId: other.userId, title: 'Receipt recorded' } }), 0);
});

integration('a failing receipt leaves neither a journal row nor a ledger change (atomic)', async () => {
  const a = await makeFixture();
  const item = await prisma.item.create({ data: { code: `CANON-${randomUUID().slice(0, 8)}`, name: 'Atomic Rice', companyId: a.companyId } });
  const po = await prisma.purchaseOrder.create({
    data: { number: `PO-${randomUUID().slice(0, 8)}`, supplierId: a.supplierId, locationId: a.locationId, createdById: a.userId, companyId: a.companyId, status: 'APPROVED',
      lines: { create: [{ itemId: item.id, quantity: 10, unitCost: 5 }] } },
    include: { lines: true },
  });
  // Pre-existing lot with a different expiry makes the transaction throw *after* the line update.
  await prisma.lot.create({ data: { itemId: item.id, lotNo: 'CLASH', expiryDate: new Date('2027-01-01') } });
  await withServer(async (call) => {
    const res = await call('POST', `/purchase-orders/${po.id}/receive`, a.token, {
      requestId: randomUUID(), lines: [{ lineId: po.lines[0].id, receivedQty: 5, damagedQty: 0, excessQty: 0, lotNo: 'CLASH', expiryDate: '2028-02-02' }],
    });
    assert.equal(res.status, 400);
  });
  assert.equal(await prisma.stockMovement.count({ where: { itemId: item.id } }), 0);
  assert.equal(await prisma.stockLedger.count({ where: { itemId: item.id } }), 0);
  assert.equal(Number((await prisma.purchaseOrderLine.findUniqueOrThrow({ where: { id: po.lines[0].id } })).receivedQty), 0);
});
