import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { CycleCountPlan } from '../lib/abc-cycle-count.js';
import { prisma } from '../lib/db.js';
import type { EnhancedUserRecord } from '../lib/enterprise-repository.js';
import { loadCycleCountFacts } from '../lib/repositories/cycle-count-repository.js';
import { listStockedItemsAtLocation } from '../lib/repositories/item-repository.js';
import { seedStockParityFixture, stockParityCtx } from '../lib/repositories/stock-parity-harness.js';
import { enforceOperationalCompanyScope, registerLocationCompany } from '../lib/saas/tenant-scope.js';
import coreCounts from './core-counts.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;

integration('cycle-count routes see new Postgres facts before snapshot hydration and isolate locations by company', async () => {
  const fixture = await seedStockParityFixture();
  const { companyA, companyB, locationA, locationA2, locationB, itemA1, itemA2, lotA1 } = fixture;
  const now = new Date();
  const admin = await prisma.user.create({
    data: { name: 'Planner Admin', email: `${companyA}@example.test`, role: 'ADMIN', passwordHash: 'fixture', assignedLocations: '[]', companyId: companyA },
  });
  const worker = await prisma.user.create({
    data: {
      name: 'Planner Worker', email: `worker-${companyA}@example.test`, role: 'STORE_USER', passwordHash: 'fixture',
      assignedLocations: JSON.stringify([locationA2]), companyId: companyA,
    },
  });
  await prisma.companyProfile.update({ where: { id: companyA }, data: { cycleCountCadenceADays: 13 } });
  await prisma.stockCount.create({
    data: { companyId: companyA, itemId: itemA1, lotId: lotA1, locationId: locationA, submittedById: admin.id, physicalQty: 10, createdAt: now },
  });
  await prisma.countAssignment.create({
    data: { itemId: itemA1, locationId: locationA, assignedById: admin.id, assignedToId: admin.id },
  });
  await prisma.inventoryMovement.create({
    data: {
      id: `planner-sale-${itemA2}`, dedupeKey: `planner-sale-${itemA2}`, itemId: itemA2, locationId: locationA,
      movementType: 'SALE_OUT', qtyDelta: -4, transactionAt: now, sourceType: 'SALES', sourceReference: 'Planner fixture', createdById: admin.id,
    },
  });
  await prisma.transfer.create({
    data: {
      companyId: companyA, sourceLocationId: locationA2, destinationLocationId: locationA, requestedById: admin.id, createdAt: now,
      lines: { create: { itemId: itemA1, lotId: lotA1, requestedQty: 1, excessQty: 1 } },
    },
  });
  assert.deepEqual((await listStockedItemsAtLocation(stockParityCtx(companyA), locationA)).map((row) => row.id), [itemA1, itemA2]);
  assert.deepEqual(await listStockedItemsAtLocation(stockParityCtx(companyB), locationA), []);
  const yesterday = new Date(now.getTime() - 86_400_000);
  const foreignFacts = await loadCycleCountFacts(stockParityCtx(companyB), locationA, yesterday, yesterday);
  assert.deepEqual(foreignFacts, { counts: [], assignments: [], importedSales: [], discrepancies: [] });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.companyId = req.get('fixture-company') === 'south' ? companyB : companyA;
    req.user = { id: admin.id, role: 'ADMIN', companyId: req.companyId, locationIds: [] } as EnhancedUserRecord;
    next();
  });
  app.use(enforceOperationalCompanyScope, coreCounts);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const planFor = (locationId: string, company = 'north') => fetch(`http://127.0.0.1:${port}/cycle-counts/${locationId}`, {
    headers: { 'fixture-company': company },
  });
  const assignAt = (locationId: string) => fetch(`http://127.0.0.1:${port}/cycle-counts/${locationId}/assign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ storeUserId: worker.id, classes: ['A', 'B', 'C'], itemIds: [itemA1] }),
  });

  try {
    const own = await planFor(locationA);
    assert.equal(own.status, 200);
    const { plan } = await own.json() as { plan: CycleCountPlan };
    const counted = plan.items.find((item) => item.itemId === itemA1);
    assert.equal(counted?.assigned, true);
    assert.equal(counted.lastCountedAt, now.toISOString());
    assert.equal(plan.summary.A.dueInDays, 13);
    assert.ok(plan.triggers.some((item) => item.itemId === itemA1 && item.reason === 'RECEIPT_DISCREPANCY'));
    assert.ok(plan.triggers.some((item) => item.itemId === itemA2 && item.reason === 'ZERO_BALANCE'));

    // Populate the ownership cache after exercising the cold reader. The
    // mounted scope middleware must produce the same foreign response either way.
    registerLocationCompany(locationA, companyA);
    registerLocationCompany(locationB, companyB);
    const foreign = await planFor(locationA, 'south');
    const missing = await planFor('missing-cycle-count-location', 'south');
    assert.equal(foreign.status, 404);
    assert.equal(missing.status, foreign.status);
    assert.equal((await foreign.json() as { code: string }).code, (await missing.json() as { code: string }).code);
    assert.equal((await planFor(locationB, 'south')).status, 200);

    const assigned = await assignAt(locationA2);
    assert.equal(assigned.status, 201);
    const afterAssignment = await assigned.json() as { plan: CycleCountPlan };
    assert.equal(afterAssignment.plan.items.find((item) => item.itemId === itemA1)?.assigned, true);
    assert.equal((await assignAt(locationA2)).status, 400);
    assert.equal(await prisma.countAssignment.count({ where: { locationId: locationA2, itemId: itemA1 } }), 1);
    assert.equal((await assignAt(locationB)).status, 404);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test.after(async () => {
  if (process.env.TEST_DATABASE_URL) await prisma.$disconnect();
});
