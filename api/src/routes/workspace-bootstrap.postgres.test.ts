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
import { controlPlane } from '../lib/saas/control-plane.js';
import coreRouter from './core.js';
import { extractToken } from './enterprise-auth.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;

integration('bootstrap uses authenticated scope, returns only the actor’s permitted count summary, and has no catalogue', async (t) => {
  const fixture = await seedStockParityFixture();
  const plan = controlPlane.requireCompany('default-company');
  for (const id of [fixture.companyA, fixture.companyB]) {
    controlPlane.companies.set(id, { ...plan, id, name: id });
    t.after(() => { controlPlane.companies.delete(id); });
  }
  registerLocationCompany(fixture.locationA, fixture.companyA);
  registerLocationCompany(fixture.locationA2, fixture.companyA);
  registerLocationCompany(fixture.locationB, fixture.companyB);

  const user = async (companyId: string, name: string, locationIds: string[]) => {
    const email = `${name}-${companyId}@example.test`;
    const row = await prisma.user.create({ data: {
      name, email, companyId, role: 'STORE_USER', passwordHash: 'fixture', assignedLocations: JSON.stringify(locationIds),
    } });
    createEnhancedUser({ id: row.id, companyId, name, email, role: 'STORE_USER', passwordHash: 'fixture',
      status: 'active', branchIds: [], locationIds });
    return { id: row.id, token: generateJWT(row.id, companyId) };
  };
  const actor = await user(fixture.companyA, 'Worker', [fixture.locationA]);
  const coworker = await user(fixture.companyA, 'Coworker', [fixture.locationA]);
  const foreign = await user(fixture.companyB, 'Foreign', [fixture.locationB]);
  await prisma.countAssignment.createMany({ data: [
    { locationId: fixture.locationA, itemId: fixture.itemA1, assignedById: coworker.id, assignedToId: actor.id },
    { locationId: fixture.locationA2, itemId: fixture.itemA2, assignedById: coworker.id, assignedToId: actor.id },
    { locationId: fixture.locationA, itemId: fixture.itemA2, assignedById: coworker.id, assignedToId: coworker.id },
    { locationId: fixture.locationA, itemId: fixture.itemA1, assignedById: coworker.id, assignedToId: actor.id, status: 'SUBMITTED' },
    { locationId: fixture.locationB, itemId: fixture.itemB1, assignedById: foreign.id, assignedToId: actor.id },
  ] });

  const app = express();
  app.use('/api/v1', extractToken, enforceOperationalCompanyScope, coreRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const get = (path: string, token?: string) => fetch(origin + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  assert.equal((await get('/workspace/bootstrap')).status, 401);
  const response = await get('/workspace/bootstrap', actor.token);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json() as Record<string, any>;
  assert.deepEqual(Object.keys(body).sort(), ['activeLocationId', 'featureFlags', 'locations', 'policyVersion', 'profile', 'role', 'taskSummary']);
  assert.equal(body.role, 'STORE_USER');
  assert.equal(body.activeLocationId, fixture.locationA);
  assert.deepEqual(body.locations.map((location: { id: string }) => location.id), [fixture.locationA]);
  assert.deepEqual(body.taskSummary, { assignedStockCounts: 1 });
  const runtimeResponse = await get('/runtime/config', actor.token);
  assert.equal(runtimeResponse.status, 200);
  const { runtime } = await runtimeResponse.json() as { runtime: { version: number; modules: Record<string, boolean> } };
  assert.equal(body.policyVersion, runtime.version);
  assert.deepEqual(body.featureFlags, runtime.modules);
  const oldProfile = await (await get('/workspace/profile', actor.token)).json();
  assert.deepEqual(body.profile, oldProfile);

  const foreignResponse = await get('/workspace/bootstrap', foreign.token);
  assert.equal(foreignResponse.status, 200);
  const foreignBody = await foreignResponse.json() as Record<string, any>;
  assert.deepEqual(foreignBody.locations.map((location: { id: string }) => location.id), [fixture.locationB]);
  assert.deepEqual(foreignBody.taskSummary, { assignedStockCounts: 0 });

  const countView = await prisma.permission.upsert({
    where: { module_action: { module: 'COUNT', action: 'VIEW' } },
    create: { module: 'COUNT', action: 'VIEW' }, update: {},
  });
  await prisma.userPermission.create({
    data: { userId: actor.id, permissionId: countView.id, scopeId: fixture.locationA, denied: true },
  });
  const restrictedCount = await (await get('/workspace/bootstrap', actor.token)).json() as Record<string, any>;
  assert.deepEqual(restrictedCount.locations.map((location: { id: string }) => location.id), [fixture.locationA]);
  assert.deepEqual(restrictedCount.taskSummary, { assignedStockCounts: 0 });

  const locationView = await prisma.permission.upsert({
    where: { module_action: { module: 'ADMIN', action: 'VIEW' } },
    create: { module: 'ADMIN', action: 'VIEW' }, update: {},
  });
  await prisma.userPermission.create({ data: { userId: actor.id, permissionId: locationView.id, denied: true } });
  const restrictedLocation = await (await get('/workspace/bootstrap', actor.token)).json() as Record<string, any>;
  assert.deepEqual(restrictedLocation.locations, []);
  assert.equal(restrictedLocation.activeLocationId, null);
  assert.deepEqual(restrictedLocation.taskSummary, { assignedStockCounts: 0 });
});

test.after(async () => { if (process.env.TEST_DATABASE_URL) await prisma.$disconnect(); });
