import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { prisma } from '../lib/db.js';
import { listScheduledStudioReportRuns } from '../lib/repositories/studio-report-repository.js';
import { createEnhancedUser } from '../lib/enterprise-repository.js';
import { generateJWT } from '../lib/otp-auth.js';
import { controlPlane, type ReportDefinition } from '../lib/saas/control-plane.js';
import { enforcePlanEntitlements } from '../lib/saas/entitlements.js';
import { enforceOperationalCompanyScope, registerLocationCompany } from '../lib/saas/tenant-scope.js';
import { drainStudioReportRuns, enqueueStudioReportSchedules } from '../lib/saas/studio-report-worker.js';
import { extractToken } from './enterprise-auth.js';
import commandCenterRouter from './command-center.js';
import eventsRouter from './events.js';
import itemsRouter from './items.js';
import reportsRouter from './reports.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;

async function fixture() {
  const companyId = `reports-${randomUUID()}`;
  const standard = controlPlane.companies.get('default-company')!;
  controlPlane.companies.set(companyId, { ...standard, id: companyId, name: companyId, planId: 'pro' });
  controlPlane.entitlements.set(companyId, { OMS: true, PURCHASING: true, INVENTORY: true, WMS: true });
  await prisma.companyProfile.create({ data: { id: companyId, name: companyId } });
  const location = async () => {
    const id = randomUUID();
    return (await prisma.location.create({ data: { id, companyId, code: id, name: id, type: 'warehouse' } })).id;
  };
  const locationId = await location();
  const secondLocationId = await location();
  const user = async (role: 'ADMIN' | 'BRANCH_MANAGER' | 'STORE_USER', locationIds: string[] = []) => {
    const id = randomUUID();
    const email = `${id}@test.invexa.local`;
    await prisma.user.create({ data: { id, companyId, email, name: role, role, passwordHash: 'x', assignedLocations: '[]' } });
    createEnhancedUser({ id, companyId, email, name: role, role, passwordHash: 'x', status: 'active', branchIds: [], locationIds });
    return { id, token: generateJWT(id, companyId) };
  };
  return { companyId, locationId, secondLocationId, user, admin: await user('ADMIN') };
}

async function config(companyId: string, reports: ReportDefinition[], version: number, kind: 'draft' | 'published') {
  const versionId = randomUUID();
  const base = controlPlane.published.get('default-company')!;
  await prisma.controlPlaneConfig.create({ data: {
    companyId, version, versionId, kind, status: kind,
    payload: JSON.parse(JSON.stringify({ ...base, id: versionId, companyId, version, reports })),
  } });
}

async function reportApi(t: TestContext) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', rateLimit({ windowMs: 60_000, limit: 1_000 }));
  app.use('/api/v1', extractToken, enforceOperationalCompanyScope, enforcePlanEntitlements);
  app.use('/api/v1', itemsRouter, reportsRouter, eventsRouter, commandCenterRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const fetchApi = (token: string, path: string, options: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${address.port}/api/v1${path}`, {
      ...options, headers: { Authorization: `Bearer ${token}`, ...options.headers },
    });
  const request = async (token: string, path: string, body?: Record<string, unknown>) => {
    const response = await fetchApi(token, path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  const run = (token: string, key: string, locationId: string, source: string, scheduled = false) => {
    const params = new URLSearchParams({ reportKey: key, locationId });
    if (scheduled) params.set('scheduled', 'true');
    return request(token, `/reports/studio/${source}?${params}`);
  };
  return { run, request, fetchApi };
}

integration('company-timezone report schedules run once, preserve the snapshot, and stay inside the owning company', async (t) => {
  process.env.CONTROL_PLANE_PERSIST_IN_TESTS = '1';
  const owner = await fixture();
  const foreign = await fixture();
  t.after(async () => {
    await prisma.studioReportRun.deleteMany({ where: { companyId: owner.companyId } });
    await prisma.controlPlaneConfig.deleteMany({ where: { companyId: owner.companyId } });
    await prisma.controlPlaneCompany.deleteMany({ where: { id: owner.companyId } });
  });
  await prisma.companyProfile.update({ where: { id: owner.companyId }, data: { timezone: 'Asia/Kolkata' } });
  await prisma.controlPlaneCompany.create({ data: {
    id: owner.companyId, name: owner.companyId, tenantId: 'tenant-invexa', status: 'active', planId: 'pro',
    createdAt: '2026-01-01T00:00:00Z', entitlements: { OMS: true }, limitOverrides: {}, billing: {},
  } });
  const report = { key: 'picked', name: 'Picked orders', entity: 'orders', columns: ['order_no'], filters: {},
    schedule: { cadence: 'daily@09:00', locationId: owner.locationId } };
  const unrelated = { ...report, key: 'foreign-location', schedule: { ...report.schedule, locationId: foreign.locationId } };
  await config(owner.companyId, [report, unrelated], 2, 'draft');
  const now = new Date('2030-01-07T03:30:00Z');
  await enqueueStudioReportSchedules(now);
  assert.equal(await prisma.studioReportRun.count({ where: { companyId: owner.companyId } }), 0);
  await config(owner.companyId, [report, unrelated], 2, 'published');
  const { run: request } = await reportApi(t);
  const branchManager = await owner.user('BRANCH_MANAGER', [owner.locationId]);
  assert.equal((await request(owner.admin.token, report.key, owner.locationId, 'orders', true)).status, 404);
  assert.equal((await request(branchManager.token, report.key, owner.locationId, 'orders', true)).status, 403);
  assert.equal((await request(foreign.admin.token, report.key, owner.locationId, 'orders', true)).status, 404);
  await enqueueStudioReportSchedules(new Date(now.getTime() - 1_000));
  assert.equal(await prisma.studioReportRun.count({ where: { companyId: owner.companyId } }), 0);
  const orderAt = (f: typeof owner, locationId: string, externalReference: string) => ({
    companyId: f.companyId, fulfillmentLocationId: locationId, createdById: f.admin.id, externalReference,
    channel: 'POS', status: 'PACKED',
  });
  await prisma.order.createMany({ data: [
    orderAt(owner, owner.locationId, 'VISIBLE'), orderAt(owner, owner.secondLocationId, 'OTHER-BRANCH'),
    orderAt(foreign, foreign.locationId, 'OTHER-TENANT'),
  ] });
  await Promise.all([enqueueStudioReportSchedules(now), enqueueStudioReportSchedules(now)]);
  await Promise.all([drainStudioReportRuns(now), drainStudioReportRuns(now)]);
  const runs = await prisma.studioReportRun.findMany({ where: { companyId: owner.companyId }, orderBy: { reportKey: 'asc' } });
  assert.deepEqual(runs.map(({ status, attempts }) => ({ status, attempts })), [
    { status: 'CANCELLED', attempts: 1 }, { status: 'DONE', attempts: 1 },
  ]);
  await prisma.order.create({ data: orderAt(owner, owner.locationId, 'AFTER-SCHEDULE') });
  const snapshot = await request(owner.admin.token, report.key, owner.locationId, 'orders', true);
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
  assert.equal(snapshot.body.version, 2);
  assert.equal(snapshot.body.scheduledRun.occurrence, '2030-01-07');
  assert.deepEqual(snapshot.body.rows, [{ 'Order no.': 'VISIBLE' }]);
  const history = (f: typeof owner) => listScheduledStudioReportRuns({
    companyId: f.companyId, userId: f.admin.id, role: 'ADMIN', tenantId: 'tenant-invexa',
  });
  const ownerHistory = await history(owner);
  assert.equal(ownerHistory.length, 2);
  assert.ok(ownerHistory.every((run) => !('result' in run)));
  assert.deepEqual(await history(foreign), []);
  assert.equal((await request(foreign.admin.token, report.key, foreign.locationId, 'orders', true)).status, 404);
  assert.equal((await request(owner.admin.token, report.key, owner.secondLocationId, 'orders', true)).status, 404);
  const notifications = await prisma.userNotification.findMany({ where: { type: 'studio.report', companyId: owner.companyId } });
  assert.deepEqual(notifications.map(({ userId }) => userId), [owner.admin.id]);
  assert.equal(await prisma.userNotification.count({ where: { type: 'studio.report', companyId: foreign.companyId } }), 0);
  await prisma.controlPlaneCompany.update({ where: { id: owner.companyId }, data: { status: 'suspended' } });
  assert.equal((await request(owner.admin.token, report.key, owner.locationId, 'orders', true)).status, 404);
  await prisma.controlPlaneCompany.update({ where: { id: owner.companyId }, data: { status: 'active' } });
  const nextDay = new Date('2030-01-08T03:30:00Z');
  await enqueueStudioReportSchedules(nextDay);
  await config(owner.companyId, [{ ...report, schedule: undefined }], 3, 'published');
  await drainStudioReportRuns(nextDay);
  assert.ok((await prisma.studioReportRun.findMany({ where: { companyId: owner.companyId, occurrence: '2030-01-08' } }))
    .every(({ status, result }) => status === 'CANCELLED' && result === null));
  assert.equal((await request(owner.admin.token, report.key, owner.locationId, 'orders', true)).status, 404);
  await config(owner.companyId, [report], 4, 'published');
  const retryDay = new Date('2030-01-09T03:30:00Z');
  await prisma.user.update({ where: { id: owner.admin.id, companyId: owner.companyId }, data: { status: 'INACTIVE' } });
  await enqueueStudioReportSchedules(retryDay);
  await drainStudioReportRuns(retryDay);
  const findRetry = () => prisma.studioReportRun.findFirstOrThrow({ where: { companyId: owner.companyId, configVersion: 4 } });
  const failed = await findRetry();
  assert.equal(failed.failureCode, 'NO_ACTIVE_ADMINS');
  assert.equal(failed.result, null);
  await prisma.user.update({ where: { id: owner.admin.id, companyId: owner.companyId }, data: { status: 'ACTIVE' } });
  await drainStudioReportRuns(new Date(failed.nextAttemptAt.getTime() - 1));
  assert.equal((await findRetry()).attempts, 1);
  await drainStudioReportRuns(failed.nextAttemptAt);
  assert.equal((await findRetry()).status, 'DONE');
  assert.equal((await findRetry()).attempts, 2);
});

integration('published order reports apply company and branch scope, typed filters, grouping and output limits in PostgreSQL', async (t) => {
  process.env.CONTROL_PLANE_PERSIST_IN_TESTS = '1';
  const owner = await fixture();
  const foreign = await fixture();
  // These test-only configuration rows have no company rows in the control repository.
  t.after(async () => { await prisma.controlPlaneConfig.deleteMany({ where: { companyId: owner.companyId } }); });
  const assigned = await owner.user('BRANCH_MANAGER', [owner.locationId]);
  const unassigned = await owner.user('BRANCH_MANAGER', [owner.secondLocationId]);
  const store = await owner.user('STORE_USER', [owner.locationId]);
  const oldest = new Date('2026-01-01T00:00:00Z');
  const newest = new Date('2026-02-01T00:00:00Z');
  const draft: ReportDefinition = { key: 'grouped', name: 'Order statuses', entity: 'orders', columns: [],
    filters: { channel: 'POS' }, groupBy: 'status', view: 'bar' };
  const detail: ReportDefinition = { key: 'detail', name: 'Order detail', entity: 'orders', columns: ['order_no', 'created_at'], filters: { status: 'PACKED', lines: 0 } };
  const purchase: ReportDefinition = { key: 'purchase', name: 'Purchase rollup', entity: 'purchase_orders', columns: ['po_no', 'supplier', 'value'], filters: { value: 17.35 } };
  await config(owner.companyId, [draft, detail, purchase], 2, 'draft');
  const orderOf = (f: typeof owner, locationId: string, fields: { externalReference: string; status: string; channel: string; createdAt: Date }) =>
    ({ ...fields, companyId: f.companyId, fulfillmentLocationId: locationId, createdById: f.admin.id, customerName: 'Private customer detail' });
  await prisma.order.createMany({ data: [
    ...Array.from({ length: 2100 }, (_, index) => orderOf(owner, owner.locationId, {
      externalReference: `RECENT-${index}`, status: index < 600 ? 'PACKED' : 'PENDING', channel: 'WEB', createdAt: newest,
    })),
    orderOf(owner, owner.locationId, { externalReference: 'OLD-POS', channel: 'POS', status: 'PACKED', createdAt: oldest }),
    orderOf(owner, owner.secondLocationId, { externalReference: 'OTHER-LOC', channel: 'POS', status: 'PACKED', createdAt: newest }),
    orderOf(foreign, foreign.locationId, { externalReference: 'OTHER-COMPANY', channel: 'POS', status: 'PACKED', createdAt: newest }),
  ] });
  const lineItem = await prisma.item.create({ data: { companyId: owner.companyId, code: randomUUID(), name: 'Order line item' } });
  await prisma.order.create({ data: {
    ...orderOf(owner, owner.locationId, { externalReference: 'WITH-LINE', channel: 'WEB', status: 'PACKED', createdAt: newest }),
    lines: { create: [{ itemId: lineItem.id, requestedQty: 1 }] },
  } });
  const supplier = await prisma.supplier.create({ data: { companyId: owner.companyId, name: 'Local supplier', email: 'private@test.invexa.local' } });
  await prisma.purchaseOrder.create({ data: {
    companyId: owner.companyId, supplierId: supplier.id, locationId: owner.locationId, createdById: owner.admin.id,
    number: 'PO-REPORT', totalAmount: 17.35,
  } });
  await prisma.purchaseOrder.create({ data: {
    companyId: owner.companyId, supplierId: supplier.id, locationId: owner.locationId, createdById: owner.admin.id,
    number: 'PO-OTHER-AMOUNT', totalAmount: 17.36,
  } });

  const { run } = await reportApi(t);
  const report = (token: string, key: string, locationId = owner.locationId, source = 'orders') => run(token, key, locationId, source);

  assert.equal((await report(owner.admin.token, 'grouped')).status, 404);
  await config(owner.companyId, [draft, detail, purchase], 2, 'published');
  const group = await report(assigned.token, 'grouped');
  assert.equal(group.status, 200, JSON.stringify(group.body));
  assert.equal(group.body.version, 2);
  assert.deepEqual(group.body.rows, [{ Status: 'PACKED', Records: 1 }], 'finds the supported channel after over 2,000 newer orders');
  assert.equal(group.body.chart, true);
  assert.equal((await report(unassigned.token, 'grouped')).status, 403);
  assert.equal((await report(store.token, 'grouped')).status, 403);
  assert.equal((await report(foreign.admin.token, 'grouped')).status, 404);
  assert.equal((await report(foreign.admin.token, 'grouped', foreign.locationId)).status, 404);

  const limited = await report(owner.admin.token, 'detail');
  assert.equal(limited.status, 200, JSON.stringify(limited.body));
  assert.equal(limited.body.total, 601);
  assert.equal(limited.body.rows.length, 500);
  assert.equal(limited.body.truncated, true);
  assert.deepEqual(Object.keys(limited.body.rows[0]), ['Order no.', 'Created']);
  assert.equal(limited.body.rows[0].Created, newest.toISOString());
  assert.deepEqual((await report(owner.admin.token, 'detail')).body.rows, limited.body.rows);

  const purchases = await report(owner.admin.token, 'purchase', owner.locationId, 'purchase-orders');
  assert.equal(purchases.status, 200, JSON.stringify(purchases.body));
  assert.deepEqual(purchases.body.rows, [{ 'PO no.': 'PO-REPORT', Supplier: 'Local supplier', Value: 17.35 }]);
  const buyerReport = () => report(assigned.token, 'purchase', owner.locationId, 'purchase-orders');
  assert.equal((await buyerReport()).status, 200);
  const permission = await prisma.permission.upsert({
    where: { module_action: { module: 'PURCHASE', action: 'VIEW' } },
    update: {},
    create: { module: 'PURCHASE', action: 'VIEW' },
  });
  await prisma.userPermission.create({
    data: { userId: assigned.id, permissionId: permission.id, allowed: false, denied: true, scopeId: owner.locationId },
  });
  const denied = await buyerReport();
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'PERMISSION_DENIED');
  assert.equal((await report(owner.admin.token, 'purchase')).status, 404, 'a report cannot be run through a different dataset route');
  controlPlane.entitlements.set(owner.companyId, { OMS: false, PURCHASING: true });
  assert.equal((await report(owner.admin.token, 'grouped')).status, 403);
  controlPlane.entitlements.set(owner.companyId, { OMS: true, PURCHASING: true });
  await config(owner.companyId, [], 3, 'published');
  assert.equal((await report(owner.admin.token, 'grouped')).status, 404, 'the current release no longer allows the report');
});

integration('inventory, count and transfer reports use scoped database rows and preserve report values', async (t) => {
  process.env.CONTROL_PLANE_PERSIST_IN_TESTS = '1';
  const owner = await fixture();
  const foreign = await fixture();
  t.after(async () => { await prisma.controlPlaneConfig.deleteMany({ where: { companyId: { in: [owner.companyId, foreign.companyId] } } }); });
  const assigned = await owner.user('BRANCH_MANAGER', [owner.locationId]);
  const store = await owner.user('STORE_USER', [owner.locationId]);
  const stockReport: ReportDefinition = {
    key: 'stock', name: 'Staple stock', entity: 'inventory',
    columns: ['item_code', 'physical', 'available', 'quarantine'], filters: { category: 'Staples' },
  };
  await config(owner.companyId, [
    stockReport,
    { key: 'counts', name: 'Approved counts', entity: 'counts', columns: ['item_code', 'variance', 'status'], filters: { status: 'Approved' } },
    { key: 'transfers', name: 'Open transfers', entity: 'transfers', columns: ['transfer_no', 'from', 'to', 'items'], filters: { status: 'REQUESTED' } },
  ], 2, 'published');
  await config(foreign.companyId, [{ ...stockReport, name: 'Foreign stock', columns: ['item_code', 'physical'] }], 2, 'published');
  const item = await prisma.item.create({ data: { companyId: owner.companyId, code: 'RICE', name: 'Rice', category: 'Staples' } });
  const foreignItem = await prisma.item.create({ data: { companyId: foreign.companyId, code: 'RICE', name: 'Foreign rice', category: 'Staples' } });
  const archive = await prisma.item.create({ data: { companyId: owner.companyId, code: 'OLD', name: 'Old rice', category: 'Staples', status: 'ARCHIVED' } });
  const lot = await prisma.lot.create({ data: { itemId: item.id, lotNo: 'A' } });
  const foreignLot = await prisma.lot.create({ data: { itemId: foreignItem.id, lotNo: 'A' } });
  const lotB = await prisma.lot.create({ data: { itemId: item.id, lotNo: 'B' } });
  const archivedLot = await prisma.lot.create({ data: { itemId: archive.id, lotNo: 'OLD' } });
  await prisma.stockLedger.createMany({ data: [
    { companyId: owner.companyId, itemId: item.id, lotId: lot.id, locationId: owner.locationId, onHand: 10, reserved: 2, quarantine: 3 },
    { companyId: owner.companyId, itemId: archive.id, lotId: archivedLot.id, locationId: owner.locationId, onHand: 5 },
    { companyId: owner.companyId, itemId: item.id, lotId: lot.id, locationId: owner.secondLocationId, onHand: 99 },
    { companyId: foreign.companyId, itemId: foreignItem.id, lotId: foreignLot.id, locationId: foreign.locationId, onHand: 77 },
  ] });
  await prisma.stockCount.createMany({ data: [
    { companyId: owner.companyId, itemId: item.id, lotId: lot.id, locationId: owner.locationId,
      submittedById: owner.admin.id, reviewStatus: 'APPROVED', physicalQty: 7.25, bookQty: 8.3 },
    { companyId: owner.companyId, itemId: item.id, lotId: lotB.id, locationId: owner.locationId,
      submittedById: owner.admin.id, reviewStatus: 'REJECTED', physicalQty: 1, bookQty: 2 },
    { companyId: owner.companyId, itemId: item.id, lotId: lot.id, locationId: owner.secondLocationId,
      submittedById: owner.admin.id, reviewStatus: 'APPROVED', physicalQty: 100, bookQty: 0 },
  ] });
  const transfer = await prisma.transfer.create({ data: {
    companyId: owner.companyId, sourceLocationId: owner.locationId, destinationLocationId: owner.secondLocationId,
    requestedById: owner.admin.id, lines: { create: [lot, lotB].map((entry) => ({ itemId: item.id, lotId: entry.id, requestedQty: 1 })) },
  } });
  const incoming = await prisma.transfer.create({ data: {
    companyId: foreign.companyId, sourceLocationId: foreign.locationId, destinationLocationId: owner.locationId,
    requestedById: foreign.admin.id,
  } });
  await prisma.transfer.create({ data: {
    companyId: foreign.companyId, sourceLocationId: foreign.locationId, destinationLocationId: foreign.secondLocationId,
    requestedById: foreign.admin.id,
  } });

  const { run, request, fetchApi } = await reportApi(t);
  const stock = await run(assigned.token, 'stock', owner.locationId, 'stock');
  assert.equal(stock.status, 200, JSON.stringify(stock.body));
  assert.deepEqual(stock.body.rows, [{ 'Item code & name': 'RICE · Rice', 'Total physical': 10, Available: 8, Quarantine: 3 }]);
  assert.equal((await run(owner.admin.token, 'stock', owner.locationId, 'stock')).body.total, 2, 'admins can still see archived stock');
  assert.equal((await run(assigned.token, 'stock', owner.secondLocationId, 'stock')).status, 403);
  assert.equal((await run(foreign.admin.token, 'stock', owner.locationId, 'stock')).status, 404);
  assert.equal((await run(owner.admin.token, 'stock', foreign.locationId, 'stock')).status, 404);
  const foreignStock = await run(foreign.admin.token, 'stock', foreign.locationId, 'stock');
  assert.equal(foreignStock.status, 200, JSON.stringify(foreignStock.body));
  assert.deepEqual(foreignStock.body.rows, [{ 'Item code & name': 'RICE · Foreign rice', 'Total physical': 77 }]);
  const cursor = (await prisma.domainEventOutbox.findFirst({ orderBy: { id: 'desc' }, select: { id: true } }))?.id ?? 0n;
  const movementByCompany = new Map<string, string>();
  for (const [tenant, ownItem, ownLot, otherItem] of [
    [owner, item, lot, foreignItem],
    [foreign, foreignItem, foreignLot, item],
  ] as const) {
    const { token } = tenant.admin;
    const found = await request(token, '/items/search?q=RICE');
    assert.equal(found.status, 200);
    assert.deepEqual(found.body.items.filter(({ code }: { code: string }) => code === 'RICE')
      .map(({ id }: { id: string }) => id), [ownItem.id]);
    const detail = await request(token, `/items/${ownItem.id}/stock-detail`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.itemId, ownItem.id);
    assert.equal((await request(token, `/items/${otherItem.id}/stock-detail`)).status, 404);
    registerLocationCompany(tenant.locationId, tenant.companyId);
    const adjustment = { locationId: tenant.locationId, lotId: ownLot.id, qtyDelta: 1,
      reason: 'Scope fixture', idempotencyKey: randomUUID() };
    assert.equal((await request(token, `/items/${otherItem.id}/adjust`, adjustment)).status, 404);
    const posted = await request(token, `/items/${ownItem.id}/adjust`, adjustment);
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    movementByCompany.set(tenant.companyId, posted.body.movement.id);
    const movements = await prisma.stockMovement.findMany({
      where: { companyId: tenant.companyId, locationId: tenant.locationId },
      select: { itemId: true, lotId: true, qtyDelta: true },
    });
    assert.deepEqual(movements.map(({ itemId, lotId, qtyDelta }) => [itemId, lotId, Number(qtyDelta)]),
      [[ownItem.id, ownLot.id, 1]]);
  }
  const systemAction = `SCOPE_FIXTURE_${randomUUID()}`;
  await prisma.auditLog.createMany({
    data: [owner, foreign].flatMap(({ companyId }) => [
      { entityId: `${companyId}-before`, createdAt: new Date('2026-11-28T18:29:59.999Z') },
      { entityId: companyId, createdAt: new Date('2026-11-28T18:30:00.000Z') },
      { entityId: `${companyId}-last`, createdAt: new Date('2026-11-29T18:29:59.999Z') },
      { entityId: `${companyId}-after`, createdAt: new Date('2026-11-29T18:30:00.000Z') },
    ].map((event) => ({
      actorId: 'SYSTEM', actorRole: 'SYSTEM', action: systemAction,
      entityType: 'Fixture', metadata: { companyId }, ...event,
    }))),
  });
  for (const [tenant, other] of [[owner, foreign], [foreign, owner]] as const) {
    const csv = await fetchApi(tenant.admin.token, '/reports/audit-export?action=STOCK_MOVEMENT_POSTED');
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type') ?? '', /^text\/csv/);
    const rows = (await csv.text()).trim().split(/\r?\n/);
    assert.equal(rows.length, 2);
    assert.ok(rows[1].includes(movementByCompany.get(tenant.companyId)!));
    assert.ok(!rows[1].includes(movementByCompany.get(other.companyId)!));
    const exportPath = `/reports/audit-export?action=${systemAction}&from=2026-11-29&to=2026-11-29&timezone=Asia%2FKolkata`;
    const system = await request(tenant.admin.token, `${exportPath}&format=json`);
    assert.equal(system.status, 200);
    const systemIds = [`${tenant.companyId}-last`, tenant.companyId];
    assert.deepEqual(system.body.events.map(({ entityId }: { entityId: string }) => entityId), systemIds);
    const systemCsv = await fetchApi(tenant.admin.token, exportPath);
    assert.equal(systemCsv.status, 200);
    assert.equal(systemCsv.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await systemCsv.text()).trim().split(/\r?\n/).slice(1)
      .map((row) => row.split(',')[6]), systemIds.map((id) => `"${id}"`));

    const marker = randomUUID();
    await prisma.domainEventOutbox.create({
      data: { companyId: tenant.companyId, topic: 'permission.changed', requestId: marker },
    });
    const controller = new AbortController();
    try {
      const response = await fetchApi(tenant.admin.token, '/events', {
        headers: { 'Last-Event-ID': String(cursor) },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
      });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let stream = '';
      while (!stream.includes(marker)) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        stream += decoder.decode(value, { stream: true });
      }
      assert.ok(stream.includes('event: stock.changed'));
      assert.ok(stream.includes(tenant.locationId));
      assert.ok(!stream.includes(other.companyId));
      assert.ok(!stream.includes(other.locationId));
    } finally {
      controller.abort();
    }
  }
  assert.equal((await run(store.token, 'counts', owner.locationId, 'counts')).status, 403, 'blind counts stay blind');

  const counts = await run(assigned.token, 'counts', owner.locationId, 'counts');
  assert.equal(counts.status, 200, JSON.stringify(counts.body));
  assert.deepEqual(counts.body.rows, [{ Item: 'RICE · Rice', Difference: -1.05, Status: 'Approved' }]);
  const transfers = await run(assigned.token, 'transfers', owner.locationId, 'transfers');
  assert.equal(transfers.status, 200, JSON.stringify(transfers.body));
  assert.deepEqual(transfers.body.rows.find((row: Record<string, unknown>) => row['Transfer no.'] === transfer.id),
    { 'Transfer no.': transfer.id, From: owner.locationId, To: '', Items: 1 });
  assert.deepEqual(transfers.body.rows.find((row: Record<string, unknown>) => row['Transfer no.'] === incoming.id),
    { 'Transfer no.': incoming.id, From: '', To: owner.locationId, Items: 0 });
  assert.equal(transfers.body.total, 2);
  const adminTransfers = await run(owner.admin.token, 'transfers', owner.locationId, 'transfers');
  assert.equal(adminTransfers.body.rows.find((row: Record<string, unknown>) => row['Transfer no.'] === transfer.id).To, owner.secondLocationId);
});

integration('stock reports value each lot at its recorded cost and leave unpriced lots blank', async (t) => {
  process.env.CONTROL_PLANE_PERSIST_IN_TESTS = '1';
  const owner = await fixture();
  t.after(async () => { await prisma.controlPlaneConfig.deleteMany({ where: { companyId: owner.companyId } }); });
  const item = await prisma.item.create({ data: { companyId: owner.companyId, code: 'RICE', name: 'Rice' } });
  const lotInputs = [
    { lotNo: 'LANDED', onHand: 10, attributes: { landedUnitCost: '12.345', purchaseRate: 1 } },
    { lotNo: 'PURCHASE', onHand: 3.3, attributes: { landedUnitCost: '1e9999', purchaseRate: ' 2.5e0 ' } },
    { lotNo: 'UNPRICED', onHand: 9, attributes: { landedUnitCost: true, purchaseValue: 50 } },
    { lotNo: 'ZERO', onHand: 0, attributes: { purchaseRate: 4 } },
    { lotNo: 'ROUND', onHand: 0.5, attributes: { purchaseRate: 0.01 } },
  ];
  for (const { lotNo, onHand, attributes } of lotInputs) {
    const lot = await prisma.lot.create({ data: { itemId: item.id, lotNo, attributes } });
    await prisma.stockLedger.create({ data: {
      companyId: owner.companyId, locationId: owner.locationId, itemId: item.id, lotId: lot.id,
      onHand, reserved: Math.min(onHand, 2), quarantine: 3,
    } });
  }
  const reports: ReportDefinition[] = [
    { key: 'values', name: 'Stock value by lot', entity: 'inventory', columns: ['lot_no', 'value'], filters: {} },
    { key: 'unit-cost', name: 'Calculated unit cost', entity: 'inventory', columns: ['lot_no'], filters: {},
      expressions: [{ label: 'Unit cost', formula: 'ROUND(value / physical, 2)' }] },
    { key: 'matching', name: 'Stock value of 8.25', entity: 'inventory', columns: ['lot_no', 'value'], filters: { value: 8.25 } },
    { key: 'zeros', name: 'Zero value records', entity: 'inventory', columns: ['lot_no', 'value'], filters: { value: 0 } },
  ];
  await config(owner.companyId, reports, 2, 'published');
  const { run } = await reportApi(t);
  const request = (key: string) => run(owner.admin.token, key, owner.locationId, 'stock');
  const list = await request('values');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.deepEqual(Object.fromEntries(list.body.rows.map((row: Record<string, unknown>) => [row.Lot, row.Value])), {
    LANDED: 123.45, PURCHASE: 8.25, UNPRICED: '', ZERO: 0, ROUND: 0.01,
  });
  assert.deepEqual((await request('matching')).body.rows, [{ Lot: 'PURCHASE', Value: 8.25 }]);
  assert.deepEqual((await request('zeros')).body.rows, [{ Lot: 'ZERO', Value: 0 }]);
  const calculated = await request('unit-cost');
  assert.equal(calculated.status, 200, JSON.stringify(calculated.body));
  assert.deepEqual(calculated.body.columns.map(({ label }: { label: string }) => label), ['Lot', 'Unit cost']);
  assert.deepEqual(Object.fromEntries(calculated.body.rows.map((row: Record<string, unknown>) => [row.Lot, row['Unit cost']])), {
    LANDED: 12.35, PURCHASE: 2.5, UNPRICED: '', ZERO: '', ROUND: 0.02,
  });
  assert.deepEqual(Object.keys(calculated.body.rows[0]), ['Lot', 'Unit cost']);
  const blind = await owner.user('STORE_USER', [owner.locationId]);
  assert.equal((await run(blind.token, 'values', owner.locationId, 'stock')).status, 403);
  assert.equal((await run(blind.token, 'unit-cost', owner.locationId, 'stock')).status, 403);
});
