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

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;

integration('blind count workspace returns assigned items with stocked lots and the caller’s blind history at an allowed branch', async (t) => {
  const f = await seedStockParityFixture();
  registerLocationCompany(f.locationA, f.companyA);
  registerLocationCompany(f.locationA2, f.companyA);
  registerLocationCompany(f.locationB, f.companyB);
  async function worker(companyId: string, name: string, locationIds: string[]) {
    const email = `${name}-${companyId}@example.test`;
    const row = await prisma.user.create({ data: {
      name, email, companyId, role: 'STORE_USER', passwordHash: 'fixture', assignedLocations: JSON.stringify(locationIds),
    } });
    createEnhancedUser({ id: row.id, companyId, name, email, role: 'STORE_USER', passwordHash: 'fixture',
      status: 'active', branchIds: [], locationIds });
    return { id: row.id, token: generateJWT(row.id, companyId) };
  }
  const actor = await worker(f.companyA, 'actor', [f.locationA]);
  const coworker = await worker(f.companyA, 'coworker', [f.locationA]);
  const foreign = await worker(f.companyB, 'foreign', [f.locationB]);
  await prisma.countAssignment.createMany({ data: [
    { locationId: f.locationA, itemId: f.itemA1, assignedById: coworker.id, assignedToId: actor.id },
    { locationId: f.locationA, itemId: f.itemA2, assignedById: coworker.id, assignedToId: coworker.id },
    { locationId: f.locationA2, itemId: f.itemA1, assignedById: coworker.id, assignedToId: actor.id },
    { locationId: f.locationB, itemId: f.itemB1, assignedById: foreign.id, assignedToId: foreign.id },
    { locationId: f.locationA, itemId: f.itemB1, assignedById: coworker.id, assignedToId: actor.id },
  ] });
  await prisma.lot.create({ data: { itemId: f.itemA1, lotNo: 'ZERO-STOCK-PRIVATE' } });
  await prisma.stockCount.createMany({ data: [
    { locationId: f.locationA, companyId: f.companyA, itemId: f.itemA2, lotId: f.lotA2, submittedById: actor.id, physicalQty: 1, bookQty: 99 },
    { locationId: f.locationA, companyId: f.companyA, itemId: f.itemA1, lotId: f.lotA1, submittedById: coworker.id, physicalQty: 55, bookQty: 77 },
  ] });
  const app = express();
  app.use('/api/v1', extractToken, enforceOperationalCompanyScope, coreRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/count-workspace`;
  const get = (location: string, token?: string) => fetch(`${base}/${location}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  assert.equal((await get(f.locationA)).status, 401);
  const reply = await get(f.locationA, actor.token);
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  const body = await reply.json() as { assignments: { itemId: string }[]; items: { id: string; lots: { id: string; lotNo: string }[] }[];
    counts: { itemId: string; itemName: string; lotNo: string; physicalQuantity: number }[] };
  assert.deepEqual(body.assignments.map(({ itemId }) => itemId), [f.itemA1]);
  assert.deepEqual(body.items.map(({ id }) => id), [f.itemA1]);
  assert.ok(body.items[0].lots.some(({ id }) => id === f.lotA1));
  assert.ok(body.items[0].lots.every(({ lotNo }) => lotNo !== 'ZERO-STOCK-PRIVATE'));
  assert.deepEqual(body.counts.map(({ itemId, physicalQuantity }) => ({ itemId, physicalQuantity })), [{ itemId: f.itemA2, physicalQuantity: 1 }]);
  assert.ok(body.counts[0].itemName);
  assert.ok(body.counts[0].lotNo);
  assert.doesNotMatch(JSON.stringify(body), /bookQty|bookQuantity|onHand|variance/);
  const denied = await get(f.locationA, foreign.token);
  const missing = await get('unknown-location', foreign.token);
  assert.equal(denied.status, 404);
  assert.equal(missing.status, 404);
  assert.equal((await get(f.locationA2, actor.token)).status, 403);
  const other = await (await get(f.locationB, foreign.token)).json() as typeof body;
  assert.deepEqual(other.items.map(({ id }) => id), [f.itemB1]);
});

test.after(async () => { if (process.env.TEST_DATABASE_URL) await prisma.$disconnect(); });
