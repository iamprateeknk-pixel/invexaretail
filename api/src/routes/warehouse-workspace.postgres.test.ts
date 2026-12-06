import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { prisma } from '../lib/db.js';
import { createEnhancedUser } from '../lib/enterprise-repository.js';
import { generateJWT } from '../lib/otp-auth.js';
import { seedStockParityFixture } from '../lib/repositories/stock-parity-harness.js';
import warehouseWorkspaceRouter from './warehouse-workspace.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;

integration('warehouse verification is independent, branch-scoped and required for atomic dispatch', async (t) => {
  const f = await seedStockParityFixture();
  async function user(companyId: string, locationId: string, role: 'WAREHOUSE_MANAGER' | 'STORE_USER' = 'WAREHOUSE_MANAGER') {
    const id = randomUUID();
    const email = `${id}@test.invexa.local`;
    await prisma.user.create({ data: { id, email, name: 'Warehouse user', companyId, role,
      passwordHash: 'fixture', assignedLocations: JSON.stringify([locationId]) } });
    createEnhancedUser({ id, email, name: 'Warehouse user', companyId, role,
      passwordHash: 'fixture', status: 'active', branchIds: [], locationIds: [locationId] });
    return { id, token: generateJWT(id, companyId) };
  }
  const verifier = await user(f.companyA, f.locationA2);
  const packer = await user(f.companyA, f.locationA2);
  const destinationManager = await user(f.companyA, f.locationA);
  const foreign = await user(f.companyB, f.locationB);
  const receiver = await user(f.companyA, f.locationA, 'STORE_USER');
  const transfer = await prisma.transfer.create({
    data: { companyId: f.companyA, sourceLocationId: f.locationA2, destinationLocationId: f.locationA,
      requestedById: packer.id, status: 'CONFIRMED', cartonCount: 1,
      logistics: { packing: { completedAt: '2026-12-01T00:00:00Z', completedById: packer.id, cartonCount: 1 } },
      cartons: { create: { cartonNumber: '1', qrCode: 'PKG-01', status: 'SEALED', quantity: 3.125,
        contents: { packedById: packer.id, lines: [{ itemId: f.itemA1, lotId: f.lotA1, quantity: 3.125 }] } } } },
  });
  const app = express();
  app.use(express.json());
  app.use('/api/v1', warehouseWorkspaceRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const path = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/warehouse-workspace`;
  const call = async (token: string, suffix = '', body?: unknown) => {
    const response = await fetch(path + suffix, {
      method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const evidence = `/transfers/${transfer.id}/verification`;
  const dispatch = `/transfers/${transfer.id}/dispatch`;
  assert.equal((await call(foreign.token, evidence)).status, 404);
  assert.equal((await call(destinationManager.token, evidence)).status, 404);
  assert.equal((await call(verifier.token)).body.outbound.rows[0].id, transfer.id);
  const detail = await call(verifier.token, evidence);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.cartons[0].lines[0].quantity, 3.125);
  const verifyBody = { revision: detail.body.revision, challan: 'CH-001', cartons: [{ packageId: 'PKG-01', quantities: [3.125] }] };
  assert.equal((await call(verifier.token, dispatch, { vehicleNo: 'TRUCK-01' })).status, 409);
  assert.equal((await call(packer.token, evidence, verifyBody)).status, 403);
  assert.equal((await call(verifier.token, evidence, { ...verifyBody, cartons: [{ packageId: 'PKG-01', quantities: [3] }] })).status, 409);
  assert.equal((await call(verifier.token, evidence, { revision: detail.body.revision, holdReason: 'Challan mismatch' })).status, 200);
  assert.equal((await call(verifier.token, evidence)).body.holdReason, 'Challan mismatch');
  assert.equal((await call(verifier.token, dispatch, { vehicleNo: 'TRUCK-01' })).status, 409);
  assert.equal((await call(verifier.token, evidence, verifyBody)).status, 200);
  assert.equal((await call(verifier.token, evidence, verifyBody)).status, 200);
  assert.equal(await prisma.auditLog.count({ where: { entityId: transfer.id, action: 'WAREHOUSE_CARTONS_VERIFIED' } }), 1);
  await prisma.transferCarton.update({
    where: { transferId_cartonNumber: { transferId: transfer.id, cartonNumber: '1' } },
    data: { quantity: 4, contents: { packedById: packer.id, lines: [{ itemId: f.itemA1, lotId: f.lotA1, quantity: 4 }] } },
  });
  assert.equal((await call(verifier.token, dispatch, { vehicleNo: 'TRUCK-01' })).status, 409);
  const current = await call(verifier.token, evidence);
  assert.notEqual(current.body.revision, detail.body.revision);
  assert.equal((await call(verifier.token, evidence, { ...verifyBody, revision: current.body.revision,
    cartons: [{ packageId: 'PKG-01', quantities: [4] }] })).status, 200);
  const results = await Promise.all([
    call(verifier.token, dispatch, { vehicleNo: 'TRUCK-01' }),
    call(verifier.token, dispatch, { vehicleNo: 'TRUCK-01' }),
  ]);
  assert.deepEqual(results.map(({ status }) => status), [200, 200]);
  assert.deepEqual(results.map(({ body }) => body.duplicate).sort(), [false, true]);
  assert.equal(await prisma.auditLog.count({ where: { entityId: transfer.id, action: 'TRANSFER_DISPATCHED' } }), 1);
  assert.equal(await prisma.domainEventOutbox.count({ where: { companyId: f.companyA, actorId: verifier.id, topic: 'transfer.changed' } }), 1);
  assert.equal(await prisma.userNotification.count({ where: { companyId: f.companyA, userId: receiver.id, type: 'transfer.dispatched' } }), 1);
  const persisted = await prisma.transfer.findUnique({ where: { id: transfer.id, companyId: f.companyA } });
  assert.equal(persisted?.status, 'DISPATCHED');
  assert.equal((await call(destinationManager.token)).body.receiving.rows[0].id, transfer.id);
});

test.after(async () => { if (process.env.TEST_DATABASE_URL) await prisma.$disconnect(); });
