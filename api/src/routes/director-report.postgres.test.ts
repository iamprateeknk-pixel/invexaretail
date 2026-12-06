import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { prisma } from '../lib/db.js';
import { createEnhancedUser } from '../lib/enterprise-repository.js';
import { generateJWT } from '../lib/otp-auth.js';
import { seedStockParityFixture } from '../lib/repositories/stock-parity-harness.js';
import { enforceOperationalCompanyScope, registerLocationCompany } from '../lib/saas/tenant-scope.js';
import coreRouter from './core.js';
import { extractToken } from './enterprise-auth.js';
import reportsRouter from './reports.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;

integration('Director compares company locations and can only read scoped reports', async (t) => {
  const f = await seedStockParityFixture();
  const user = async (companyId: string, role: 'DIRECTOR' | 'AUDITOR') => {
    const email = `${role}-${companyId}@example.test`;
    const record = await prisma.user.create({
      data: { name: role, email, companyId, role, passwordHash: 'fixture', assignedLocations: '[]' },
    });
    createEnhancedUser({ id: record.id, companyId, name: role, email, role, passwordHash: 'fixture', status: 'active', branchIds: [], locationIds: [] });
    return { id: record.id, jwt: generateJWT(record.id, companyId) };
  };
  const north = await user(f.companyA, 'DIRECTOR');
  const south = await user(f.companyB, 'DIRECTOR');
  const auditor = await user(f.companyA, 'AUDITOR');
  registerLocationCompany(f.locationA, f.companyA);
  registerLocationCompany(f.locationB, f.companyB);
  await prisma.lot.update({ where: { id: f.lotA1 }, data: { attributes: { landedUnitCost: 2.5, purchaseRate: 400 } } });
  await prisma.lot.update({ where: { id: f.lotB1 }, data: { attributes: { landedUnitCost: 50 } } });
  await prisma.expiryAlert.create({
    data: {
      companyId: f.companyA, locationId: f.locationA, itemId: f.itemA1, lotId: f.lotA1,
      quantity: 10, expiryDate: new Date(), daysUntilExpiry: 0,
    },
  });
  await prisma.stockCount.createMany({ data: [
    { companyId: f.companyA, locationId: f.locationA, itemId: f.itemA1, lotId: f.lotA1, submittedById: auditor.id, physicalQty: 9, bookQty: 10, reviewStatus: 'APPROVED' },
    { companyId: f.companyA, locationId: f.locationA, itemId: f.itemA1, lotId: f.lotA1, submittedById: auditor.id, physicalQty: 1, bookQty: 10, reviewStatus: 'REJECTED' },
  ] });
  await prisma.exceptionCase.createMany({ data: [
    { companyId: f.companyA, locationId: f.locationA, reportedById: auditor.id, type: 'DAMAGE', title: 'Damaged stock' },
    { companyId: f.companyA, reportedById: auditor.id, type: 'DAMAGE', title: 'Unassigned case' },
    { companyId: f.companyA, locationId: f.locationA, reportedById: auditor.id, type: 'AUTOMATION_TASK', title: 'Private Studio task' },
  ] });

  const app = express();
  app.use('/api/v1', extractToken, enforceOperationalCompanyScope, reportsRouter, coreRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const call = (path: string, jwt?: string, method = 'GET') =>
    fetch(base + path, { method, headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} });

  const response = await call('/director/overview', north.jwt);
  assert.equal(response.status, 200);
  const { totals, branches } = await response.json() as Awaited<ReturnType<typeof import('../lib/repositories/director-repository.js').readDirectorOverview>>;
  assert.equal(totals.stockValue, '40.00', 'landed cost and both own locations contribute');
  assert.equal(totals.reviewedCounts, 2);
  assert.equal(totals.withinTolerance, 1);
  assert.equal(totals.expiryAlerts, 1);
  assert.equal(totals.openExceptions, 2);
  assert.deepEqual(new Set(branches.map(({ id }) => id)), new Set([f.locationA, f.locationA2]));
  const own = await call(`/director/locations/${f.locationA}/evidence`, north.jwt);
  assert.equal(own.status, 200);
  const evidence = await own.json() as { expiry: unknown[]; exceptions: { title: string }[]; stock: { value: string | null }[] };
  assert.equal(evidence.expiry.length, 1);
  assert.deepEqual(evidence.exceptions.map(({ title }) => title), ['Damaged stock']);
  assert.ok(evidence.stock.some(({ value }) => value === '25.00'));
  const foreign = await call(`/director/locations/${f.locationA}/evidence`, south.jwt);
  const missing = await call('/director/locations/missing-location/evidence', south.jwt);
  assert.equal(foreign.status, 404);
  assert.equal(missing.status, foreign.status);
  assert.equal((await call(`/director/locations/${f.locationB}/evidence`, south.jwt)).status, 200);
  assert.equal((await call('/director/overview')).status, 401);
  assert.equal((await call('/director/overview', auditor.jwt)).status, 403);
  assert.equal((await call('/reports/dashboard', north.jwt)).status, 403);
  assert.equal((await call('/users', north.jwt, 'POST')).status, 403);
  assert.equal((await call('/workspace/profile', north.jwt)).status, 200);
  const permission = await prisma.permission.upsert({
    where: { module_action: { module: 'REPORT', action: 'VIEW' } },
    update: {},
    create: { module: 'REPORT', action: 'VIEW' },
  });
  await prisma.userPermission.create({
    data: { userId: north.id, permissionId: permission.id, scopeId: f.locationA, denied: true },
  });
  assert.equal((await call('/director/overview', north.jwt)).status, 403);
  assert.equal((await call(`/director/locations/${f.locationA}/evidence`, north.jwt)).status, 404);
  assert.equal((await call(`/director/locations/${f.locationA2}/evidence`, north.jwt)).status, 200);
});

test.after(async () => { if (process.env.TEST_DATABASE_URL) await prisma.$disconnect(); });
