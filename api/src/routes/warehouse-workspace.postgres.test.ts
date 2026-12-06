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
import transfersRouter from './transfers.js';
import evidenceRouter from './transfer-evidence.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;

integration('warehouse dispatch and receiving are independently scoped, with retry-safe QC and quarantine', async (t) => {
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
      lines: { create: { itemId: f.itemA1, lotId: f.lotA1, requestedQty: 4 } },
      cartons: { create: { cartonNumber: '1', qrCode: 'PKG-01', status: 'SEALED', quantity: 3.125,
        contents: { packedById: packer.id, lines: [{ itemId: f.itemA1, lotId: f.lotA1, quantity: 3.125 }] } } } },
  });
  const app = express();
  app.use(express.json());
  app.use('/api/v1', warehouseWorkspaceRouter);
  app.use('/api/v1', evidenceRouter, transfersRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const call = async (token: string, suffix = '', body?: unknown, prefix = '/warehouse-workspace') => {
    const response = await fetch(api + prefix + suffix, {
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

  const checklist = await prisma.qcChecklistTemplate.create({
    data: { label: 'Inbound checks', createdById: verifier.id, checks: [{ key: 'SEAL', label: 'Seal intact' }] },
  });
  await prisma.evidenceRule.create({ data: {
    label: 'Damage receipt photo', triggerType: 'TRANSFER_RECEIVE_DAMAGE', quantityThreshold: 1, createdById: verifier.id,
  } });
  const receiptDetail = `/transfers/${transfer.id}/receipt`;
  const postReceipt = `/transfers/${transfer.id}/receive`;
  assert.equal((await call(foreign.token, receiptDetail)).status, 404);
  assert.equal((await call(verifier.token, receiptDetail)).status, 404);
  const inbound = await call(destinationManager.token, receiptDetail);
  assert.equal(inbound.status, 200);
  const [line] = inbound.body.lines;
  assert.equal(line.remaining, 4);
  assert.equal(line.qc.templateId, checklist.id);
  const request = { requestId: randomUUID(), receiveRevision: inbound.body.revision,
    lines: [{ lineId: line.lineId, itemId: line.itemId, lotId: line.lotId, receivedQty: 2 }],
    qcInspections: [] };
  assert.equal((await call(verifier.token, postReceipt, request, '')).status, 404);
  assert.equal((await call(foreign.token, postReceipt, request, '')).status, 404);
  assert.equal((await call(destinationManager.token, postReceipt, request, '')).body.code, 'QC_REQUIRED');
  const failed = { ...request, qcInspections: [{ lineId: line.lineId, templateId: checklist.id,
    templateVersion: line.qc.templateVersion, results: { SEAL: 'FAIL' } }] };
  const blocked = await call(destinationManager.token, postReceipt, failed, '');
  assert.equal(blocked.status, 400);
  assert.match(blocked.body.error, /evidence photo/i);
  assert.equal(await prisma.qcInspection.count({ where: { sourceDocument: transfer.id } }), 0);

  async function upload(token: string) {
    const photo = new FormData();
    photo.append('evidence', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/5ioAAAAASUVORK5CYII=', 'base64')], { type: 'image/png' }), 'damage.png');
    return fetch(`${api}/transfers/${transfer.id}/evidence`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: photo });
  }
  assert.equal((await upload(verifier.token)).status, 404);
  assert.equal((await upload(destinationManager.token)).status, 201);
  const received = await call(destinationManager.token, postReceipt, failed, '');
  assert.equal(received.status, 200, JSON.stringify(received.body));
  assert.equal(received.body.receipt.damagedQty, 2);
  assert.equal(received.body.receipt.receivedQty, 0);
  const duplicate = await call(destinationManager.token, postReceipt, failed, '');
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(duplicate.body.receipt.receiptId, received.body.receipt.receiptId);
  assert.equal(await prisma.qcInspection.count({ where: { sourceDocument: transfer.id, overallResult: 'FAIL' } }), 1);
  assert.equal((await call(destinationManager.token, postReceipt, { ...failed, requestId: randomUUID() }, '')).body.code, 'TRANSFER_RECEIVE_CHANGED');
  const latest = await call(destinationManager.token, receiptDetail);
  const good = await call(destinationManager.token, postReceipt, { ...failed, requestId: randomUUID(), receiveRevision: latest.body.revision,
    qcInspections: [{ ...failed.qcInspections[0], results: { SEAL: 'PASS' } }] }, '');
  assert.equal(good.status, 200, JSON.stringify(good.body));
  assert.equal(good.body.receipt.receivedQty, 2);
  const ledger = await prisma.stockLedger.findFirstOrThrow({
    where: { companyId: f.companyA, itemId: f.itemA1, lotId: f.lotA1, locationId: f.locationA },
  });
  assert.equal(Number(ledger.quarantine), 3);
  assert.equal(Number(ledger.onHand), 12);
  assert.equal(await prisma.stockMovement.count({ where: { companyId: f.companyA, sourceDocument: transfer.id, movementType: 'TRANSFER_IN' } }), 1);
});

test.after(async () => { if (process.env.TEST_DATABASE_URL) await prisma.$disconnect(); });
