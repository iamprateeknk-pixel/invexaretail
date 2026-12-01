// Week 6: count-variance approval and transfer pick-confirm post through the
// canonical service inside their own transactions (journal + ledger + audit +
// outbox together, idempotent). Skipped unless TEST_DATABASE_URL is set.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { prisma } from './db.js';
import { authenticateUser, persistConfirmedPickAllocations, persistCount, persistCountBatch, persistCountReview, persistTransfer, upgradeUserPasswordHash } from './persistence.js';
import { createOrderWithReservation, fulfillOrder } from './orders.js';
import { drainStudioAutomationRuns, listStudioAutomationRuns } from './saas/studio-automation-worker.js';
import { queueStudioBusinessEvent } from './saas/studio-business-events.js';
import { createCountRecord, items, users, type CountRecord } from './repository.js';
import { createEnhancedUser, findUserById as findEnhancedUser } from './enterprise-repository.js';
import { mutationIdempotency } from './mutation-idempotency.js';
import { generateJWT, issueOfflineCountPermit, verifyJWT } from './otp-auth.js';
import { enforceOperationalCompanyScope, registerItemCompany, registerLocationCompany } from './saas/tenant-scope.js';
import { extractToken } from '../routes/enterprise-auth.js';
import coreRouter from '../routes/core.js';
import offlineCommandsRouter from '../routes/offline-commands.js';
import { OPERATIONAL_OFFLINE_COMMAND_VERSION } from './offline-command-contract.js';
import { countSubmissionFingerprint } from './count-submission-receipts.js';
import { countStockRevision } from './count-stock-revision.js';
import { controlPlane } from './saas/control-plane.js';
import { lockStudioConfig } from './saas/control-plane-repository.js';
import { enforceMobilePermit } from './saas/mobile-offline-permits.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? test : test.skip;

integration('database login only upgrades passwords bcrypt can verify in full', async () => {
  const company = await prisma.companyProfile.create({ data: { id: randomUUID(), name: 'Legacy login company' } });
  for (const [password, legacyHash] of [
    ['invexa-legacy-test-password', '3bbfc9fea970c558abe822f1a06d832bf76d22659121caf9f586f16ac429ea01'],
    ['é'.repeat(36) + 'full-password', '5339e74a4e1d64debeb502c593d4dbf80ad7dd6228046b76a8d95c74bc44287e'],
  ]) {
    const email = `${randomUUID()}@test.invexa.local`;
    const user = await prisma.user.create({ data: {
      name: 'Legacy login fixture', email, passwordHash: legacyHash, role: 'ADMIN', assignedLocations: '[]', companyId: company.id,
    } });
    assert.equal((await authenticateUser(email, password)).id, user.id);
    const saved = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (Buffer.byteLength(password, 'utf8') > 72) {
      assert.equal(saved.passwordHash, legacyHash);
      await assert.rejects(authenticateUser(email, 'é'.repeat(36)), /Invalid email or password/);
    } else {
      assert.match(saved.passwordHash, /^\$2[aby]\$12\$/);
      assert.equal((await authenticateUser(email, password)).id, user.id);
      assert.equal(await upgradeUserPasswordHash(user.id, legacyHash, randomUUID()), false);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash, saved.passwordHash);
    }
  }
});

async function fixture(onHand: number | null) {
  const companyId = `pcp-co-${randomUUID()}`;
  await prisma.companyProfile.create({ data: { id: companyId, name: companyId } });
  const userId = `pcp-user-${randomUUID()}`;
  await prisma.user.create({ data: { id: userId, name: 'P', email: `${userId}@test.invexa.local`, passwordHash: 'x', role: 'ADMIN', assignedLocations: '[]', companyId } });
  const loc = await prisma.location.create({ data: { id: `pcp-loc-${randomUUID()}`, code: `pcp-${randomUUID()}`, name: 'L', type: 'store', companyId } });
  const dst = await prisma.location.create({ data: { id: `pcp-dst-${randomUUID()}`, code: `pcp-${randomUUID()}`, name: 'D', type: 'store', companyId } });
  const item = await prisma.item.create({ data: { code: `PCP-${randomUUID().slice(0, 8)}`, name: 'I', companyId } });
  const lot = await prisma.lot.create({ data: { itemId: item.id, lotNo: `L-${randomUUID().slice(0, 6)}` } });
  if (onHand !== null) await prisma.stockLedger.create({ data: { itemId: item.id, lotId: lot.id, locationId: loc.id, onHand, companyId } });
  return { companyId, userId, loc, dst, item, lot };
}

async function pendingCount(f: Awaited<ReturnType<typeof fixture>>, physical: number, book: number) {
  const id = `count-${randomUUID()}`;
  await prisma.stockCount.create({ data: { id, itemId: f.item.id, lotId: f.lot.id, locationId: f.loc.id, physicalQty: physical, bookQty: book, submittedById: f.userId, companyId: f.companyId } as never });
  const record: CountRecord = {
    id, itemId: f.item.id, lotId: f.lot.id, locationId: f.loc.id, physicalQuantity: physical, bookQty: book, mode: 'manual',
    submittedBy: f.userId, role: 'ADMIN', createdAt: new Date().toISOString(), status: 'APPROVED', reviewedBy: f.userId, reviewedAt: new Date().toISOString(), reviewReason: 'ok',
  };
  return record;
}

integration('an approved PCS count posts one whole-unit variance and a second review cannot post again', async () => {
  const f = await fixture(10);
  await prisma.item.update({ where: { id: f.item.id, companyId: f.companyId }, data: { unit: 'PCS' } });
  const count = await pendingCount(f, 7, 10);
  const other = await fixture(1);
  await assert.rejects(persistCountReview(count, other.companyId));
  assert.equal((await prisma.stockCount.findUniqueOrThrow({ where: { id: count.id } })).reviewStatus, 'PENDING_REVIEW');
  await persistCountReview(count, f.companyId);
  await assert.rejects(persistCountReview(count, f.companyId), 'a second review of the same count must not post again');
  const ledger = await prisma.stockLedger.findFirstOrThrow({ where: { itemId: f.item.id, locationId: f.loc.id } });
  assert.equal(Number(ledger.onHand), 7);
  const rows = await prisma.stockMovement.findMany({ where: { itemId: f.item.id } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].movementType, 'COUNT_VARIANCE');
  assert.equal(Number(rows[0].qtyDelta), -3);
  assert.equal(rows[0].companyId, f.companyId);
  assert.equal(rows[0].idempotencyKey, `count-variance:${count.id}`);
});

integration('a count on a lot with no ledger row yet establishes stock at the physical quantity', async () => {
  const f = await fixture(null);
  await persistCountReview(await pendingCount(f, 6, 0), f.companyId);
  const ledger = await prisma.stockLedger.findFirstOrThrow({ where: { itemId: f.item.id, locationId: f.loc.id } });
  assert.equal(Number(ledger.onHand), 6);
  assert.equal((await prisma.stockMovement.count({ where: { itemId: f.item.id } })), 1);
});

integration('live business notifications are queued by committed submissions and delivered once per action', async () => {
  const f = await fixture(20);
  const other = await fixture(20);
  const events = ['count.submitted', 'transfer.created', 'order.created'];
  const policy = {
    companyId: f.companyId, versionId: randomUUID(), version: 2,
    payload: { automations: events.map((expression) => ({
      key: expression, name: expression, enforce: true, trigger: 'event', expression, actionKey: 'SEND_NOTIFICATION',
    })) },
  };
  const count = {
    id: randomUUID(), itemId: f.item.id, lotId: f.lot.id, locationId: f.loc.id, physicalQuantity: 20,
    bookQty: 20, mode: 'manual', submittedBy: f.userId, role: 'ADMIN', createdAt: new Date().toISOString(),
  } satisfies CountRecord;
  await prisma.controlPlaneConfig.create({ data: { ...policy, kind: 'draft', status: 'draft' } });
  await persistCount(count, f.companyId);
  assert.deepEqual(await listStudioAutomationRuns(f.companyId), []);
  await prisma.controlPlaneConfig.create({ data: { ...policy, kind: 'published', status: 'published' } });
  await persistCount(count, f.companyId);
  assert.deepEqual(await listStudioAutomationRuns(f.companyId), [], 'updating a pre-publication submission does not create an event');
  await assert.rejects(persistCountBatch([{ ...count, id: randomUUID(), lotId: 'missing-lot' }], f.companyId));
  await assert.rejects(prisma.$transaction(async (tx) => {
    await queueStudioBusinessEvent(tx, { event: 'count.submitted', companyId: f.companyId, entityId: 'rolled-back' });
    throw new Error('rollback after queuing');
  }), /rollback after queuing/);
  assert.deepEqual(await listStudioAutomationRuns(f.companyId), []);
  const newCount = { ...count, id: randomUUID() };
  await persistCount(newCount, f.companyId);
  await persistCount(newCount, f.companyId);
  await persistCountBatch([{ ...count, id: randomUUID() }, { ...count, id: randomUUID() }], f.companyId);
  const transfer = {
    id: randomUUID(), sourceLocationId: f.loc.id, destinationLocationId: f.dst.id, requestedBy: f.userId,
    status: 'REQUESTED', role: 'ADMIN', createdAt: new Date().toISOString(),
    lines: [{ itemId: f.item.id, lotId: f.lot.id, quantity: 2 }],
  } as const;
  await persistTransfer({ ...transfer, lines: [...transfer.lines] }, f.companyId);
  await persistTransfer({ ...transfer, lines: [...transfer.lines] }, f.companyId);
  const order = {
    companyId: f.companyId, channel: 'AMAZON', externalReference: randomUUID(), createdById: f.userId,
    fulfillmentLocationId: f.loc.id, lines: [{ itemId: f.item.id, quantity: 2 }],
  };
  await createOrderWithReservation(order);
  assert.equal((await createOrderWithReservation(order)).duplicate, true);
  const queued = await listStudioAutomationRuns(f.companyId);
  assert.deepEqual(queued.map((entry) => entry.expression).sort(), ['count.submitted', 'count.submitted', 'order.created', 'transfer.created']);
  assert.ok(queued.every((entry) => entry.status === 'PENDING' && entry.configVersion === 2));
  await Promise.all([drainStudioAutomationRuns(new Date()), drainStudioAutomationRuns(new Date())]);
  assert.ok((await listStudioAutomationRuns(f.companyId)).every((entry) => entry.status === 'DELIVERED'));
  assert.equal(await prisma.userNotification.count({ where: { companyId: f.companyId, userId: f.userId } }), 4);
  assert.equal(await prisma.userNotification.count({ where: { companyId: other.companyId } }), 0);
});

integration('published count workflows require the configured reviewer before any stock is posted', async () => {
  const f = await fixture(10);
  registerLocationCompany(f.loc.id, f.companyId);
  const addReviewer = async (role: 'BRANCH_MANAGER' | 'ADMIN', id: string = randomUUID()) => {
    const email = `reviewer-${id}@test.invexa.local`;
    const user = { id, email, companyId: f.companyId, name: 'Count reviewer', passwordHash: 'x', role };
    if (id !== f.userId) await prisma.user.create({ data: { ...user, assignedLocations: JSON.stringify([f.loc.id]) } });
    createEnhancedUser({ ...user, branchIds: [], locationIds: [f.loc.id], status: 'active' });
    return generateJWT(id, f.companyId);
  };
  const [manager, admin, submitter] = await Promise.all([addReviewer('BRANCH_MANAGER'), addReviewer('ADMIN'), addReviewer('ADMIN', f.userId)]);
  const addCount = async (physical: number) => createCountRecord({ ...await pendingCount(f, physical, 10), companyId: f.companyId, status: 'PENDING_REVIEW' });
  const atLimit = await addCount(9);
  const above = await addCount(7);
  const draftOnly = await addCount(6);
  const unpriced = await addCount(9);
  const supplier = await prisma.supplier.create({ data: { name: 'Count cost supplier', companyId: f.companyId } });
  const order = await prisma.purchaseOrder.create({ data: {
    number: `cost-${randomUUID()}`, supplierId: supplier.id, companyId: f.companyId, locationId: f.loc.id, createdById: f.userId,
    lines: { create: { itemId: f.item.id, quantity: 1, unitCost: 100 } },
  } });
  const config = { versionId: randomUUID(), companyId: f.companyId, version: 2, payload: { workflows: [
    { key: 'count.approval', name: 'Count variance', enforce: true, graph: { nodes: [
      { type: 'trigger', config: { event: 'count.created' } },
      { type: 'condition', config: { field: 'value', op: 'lte', amount: 100 } },
      { type: 'approval', config: { role: 'ADMIN' } },
    ] } },
  ] } };
  await prisma.controlPlaneConfig.create({ data: { ...config, kind: 'draft', status: 'draft' } });
  const app = express();
  app.use(express.json());
  app.use('/api/v1', rateLimit({ windowMs: 60_000, limit: 1_000 }));
  app.use('/api/v1', extractToken, enforceOperationalCompanyScope, coreRouter);
  const server = app.listen(0);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const approve = async (id: string, token: string) => fetch(`http://127.0.0.1:${address.port}/api/v1/stock-counts/${id}/review`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'APPROVED', reviewReason: 'Checked the count independently.' }),
  });
  try {
    const draftReview = await approve(draftOnly.id, manager);
    assert.equal(draftReview.status, 200, await draftReview.text());
    await prisma.controlPlaneConfig.create({ data: { ...config, kind: 'published', status: 'published' } });
    const denied = await approve(above.id, manager);
    assert.equal(denied.status, 403, await denied.text());
    const self = await approve(above.id, submitter);
    assert.equal(self.status, 403);
    assert.equal((await self.json()).code, 'SELF_REVIEW');
    assert.equal(await prisma.stockMovement.count({ where: { companyId: f.companyId, sourceDocument: above.id } }), 0);
    const cleared = await approve(atLimit.id, manager);
    assert.equal(cleared.status, 200, await cleared.text());
    await prisma.purchaseOrderLine.updateMany({ where: { purchaseOrderId: order.id }, data: { unitCost: 0 } });
    const unpricedReview = await approve(unpriced.id, manager);
    assert.equal(unpricedReview.status, 403, await unpricedReview.text());
    const approved = await approve(above.id, admin);
    assert.equal(approved.status, 200, await approved.text());
    assert.equal((await approve(above.id, admin)).status, 409);
    const movements = await prisma.stockMovement.findMany({ where: { companyId: f.companyId, sourceDocument: above.id } });
    assert.equal(movements.length, 1);
    const applied = { workflowKey: 'count.approval', configVersion: 2 };
    assert.deepEqual((movements[0].metadata as { workflowPolicy?: unknown }).workflowPolicy, applied);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'STOCK_COUNT_APPROVED', entityId: above.id } });
    assert.deepEqual((audit.metadata as { workflowPolicy?: unknown }).workflowPolicy, applied);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

integration('a failed multi-lot count batch leaves no partial StockCount rows', async () => {
  const f = await fixture(10);
  const requestId = randomUUID();
  const fingerprint = countSubmissionFingerprint({ requestId, kind: 'POOLED', itemId: f.item.id,
    locationId: f.loc.id, mode: 'weight', quantity: 6 });
  const valid: CountRecord = {
    id: `count-${randomUUID()}`,
    itemId: f.item.id,
    lotId: f.lot.id,
    locationId: f.loc.id,
    physicalQuantity: 6,
    bookQty: 10,
    mode: 'weight',
    submittedBy: f.userId,
    role: 'ADMIN',
    createdAt: new Date().toISOString(),
    status: 'PENDING_REVIEW',
    requestId,
  };
  const invalid = {
    ...valid,
    id: `count-${randomUUID()}`,
    lotId: `missing-lot-${randomUUID()}`,
    status: 'PENDING_REVIEW' as const,
    reviewedBy: undefined,
    reviewedAt: undefined,
  };

  await assert.rejects(persistCountBatch([valid, invalid], f.companyId, { fingerprint }));
  assert.equal(await prisma.stockCount.count({ where: { companyId: f.companyId, itemId: f.item.id } }), 0);
  assert.equal(await prisma.countSubmissionReceipt.count({ where: { companyId: f.companyId, requestId } }), 0);
  await persistCountBatch([valid], f.companyId, { fingerprint });
  assert.equal(await prisma.countSubmissionReceipt.count({ where: { companyId: f.companyId, requestId } }), 1);
});

integration('count retries use committed PostgreSQL receipts and bind the request ID to its contents', async () => {
  const f = await fixture(10);
  const other = await fixture(10);
  for (const own of [f, other]) {
    registerLocationCompany(own.loc.id, own.companyId);
    registerItemCompany(own.item.id, own.companyId);
    items.push({ id: own.item.id, code: own.item.code, name: own.item.name, status: 'ACTIVE',
      countMethod: 'ITEM_WEIGHT', decimalQuantity: true, lots: [{ id: own.lot.id, itemId: own.item.id, lotNo: own.lot.lotNo }] });
    createEnhancedUser({ id: own.userId, companyId: own.companyId, email: `${own.userId}@test.invexa.local`,
      name: 'Counter', passwordHash: 'x', role: 'ADMIN', branchIds: [], locationIds: [own.loc.id], status: 'active' });
  }
  const historicKey = randomUUID();
  const historic = await prisma.stockCount.create({ data: {
    companyId: f.companyId, submittedById: f.userId, itemId: f.item.id, lotId: f.lot.id, locationId: f.loc.id,
    bookQty: 10, physicalQty: 8, requestId: historicKey, reviewStatus: 'APPROVED',
  } });
  const secondLot = await prisma.lot.create({ data: { itemId: f.item.id, lotNo: `L-${randomUUID()}` } });
  await prisma.stockLedger.create({ data: { companyId: f.companyId, itemId: f.item.id, lotId: secondLot.id, locationId: f.loc.id, onHand: 5 } });
  items.find(({ id }) => id === f.item.id)!.lots.push({ id: secondLot.id, itemId: f.item.id, lotNo: secondLot.lotNo });
  const app = express();
  app.use(express.json());
  app.use('/api/v1', rateLimit({ windowMs: 60_000, limit: 1_000 }));
  app.use('/api/v1', extractToken, enforceOperationalCompanyScope, mutationIdempotency(), coreRouter);
  const server = app.listen(0);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const submit = (scope: typeof f, body: Record<string, unknown>, weight = false) => fetch(
    `http://127.0.0.1:${address.port}/api/v1/stock-counts${weight ? '/weight' : ''}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${generateJWT(scope.userId, scope.companyId)}`, 'Content-Type': 'application/json',
        'X-Mutation-Id': String(body.requestId) },
      body: JSON.stringify({ itemId: scope.item.id, locationId: scope.loc.id, ...body }),
    },
  ).then(async (response) => ({ status: response.status, body: await response.json() }));
  try {
    const retried = await submit(f, { requestId: historicKey, physicalQuantity: 8 });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.count.id, historic.id);
    assert.equal((await submit(f, { requestId: historicKey, physicalQuantity: 9 })).status, 409);
    const otherCommand = { requestId: historicKey, physicalQuantity: 9 };
    const otherResults = await Promise.all(Array.from({ length: 4 }, () => submit(other, otherCommand)));
    const created = otherResults.filter((result) => result.status === 201);
    assert.equal(created.length, 1, JSON.stringify(otherResults));
    assert.ok(otherResults.every((result) => [200, 201].includes(result.status)), JSON.stringify(otherResults));
    assert.ok(otherResults.every((result) => result.body.count.id === created[0].body.count.id));
    assert.notEqual(created[0].body.count.id, historic.id);

    const requestId = randomUUID();
    const command = { requestId, totalQuantity: 6.5 };
    const results = await Promise.all(Array.from({ length: 5 }, () => submit(f, command, true)));
    assert.equal(results.filter((result) => result.status === 201).length, 1, JSON.stringify(results));
    assert.ok(results.every((result) => [200, 201].includes(result.status)), JSON.stringify(results));
    const ids = results.map((result) => result.body.counts.map((row: { id: string }) => row.id));
    for (const actual of ids) assert.deepEqual(actual, ids[0]);
    assert.equal(await prisma.stockCount.count({ where: { companyId: f.companyId, requestId } }), 2);
    assert.equal(await prisma.countSubmissionReceipt.count({ where: { companyId: f.companyId, requestId } }), 1);
    assert.equal((await submit(f, { ...command, totalQuantity: 7 }, true)).status, 409);
    assert.equal((await submit(f, { requestId, physicalQuantity: 6.5, mode: 'weight' })).status, 409);
    findEnhancedUser(f.userId)!.role = 'WAREHOUSE_PICKER';
    const blindReplay = await submit(f, command, true);
    assert.equal(blindReplay.status, 200);
    assert.deepEqual(blindReplay.body, { success: true, duplicate: true, lots: 2 });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

integration('a revoked offline count permit cannot create either a lot or pooled count in storage', async (t) => {
  const f = await fixture(12);
  const previous = process.env.CONTROL_PLANE_PERSIST_IN_TESTS;
  process.env.CONTROL_PLANE_PERSIST_IN_TESTS = '1';
  controlPlane.companies.set(f.companyId, { ...controlPlane.requireCompany('default-company'), id: f.companyId });
  t.after(() => {
    if (previous === undefined) delete process.env.CONTROL_PLANE_PERSIST_IN_TESTS;
    else process.env.CONTROL_PLANE_PERSIST_IN_TESTS = previous;
    controlPlane.companies.delete(f.companyId);
  });
  const permit = issueOfflineCountPermit(f.userId, f.companyId, 'ADMIN', 300).token;
  const configuration = controlPlane.runtimeConfig(f.companyId, 'ADMIN');
  const versionId = randomUUID();
  const policy = { role: 'ADMIN', offlineMaxHours: 2, navigation: [], encryptedLocalStore: true };
  const active = { page: configuration.page, mobilePolicies: [{ ...policy, syncScope: ['counts'] }] };
  const revoked = { ...active, mobilePolicies: [{ ...policy, syncScope: ['stock'] }] };
  await prisma.controlPlaneConfig.create({ data: { companyId: f.companyId, versionId, version: 2,
    kind: 'published', status: 'published', payload: active } });
  const row = await prisma.stockLedger.findFirstOrThrow({ where: { companyId: f.companyId, itemId: f.item.id } });
  const count = { id: randomUUID(), itemId: f.item.id, lotId: f.lot.id, locationId: f.loc.id, physicalQuantity: 11,
    bookQty: 12, mode: 'manual', submittedBy: f.userId, role: 'ADMIN', createdAt: new Date().toISOString(),
    requestId: randomUUID() } satisfies CountRecord;
  const scope = { companyId: f.companyId, itemId: f.item.id, locationId: f.loc.id };
  const guard = { fingerprint: 'test-policy-revocation', offlineCountPermit: permit };
  const lotGuard = { ...guard, stockRevision: countStockRevision({ ...scope, lotId: f.lot.id }, [row]) };
  await enforceMobilePermit({ companyId: f.companyId, tenantId: 'tenant-invexa', userId: f.userId, role: 'ADMIN' }, permit, 'counts');
  let releasePublication!: () => void;
  let notifyStaged!: () => void;
  const release = new Promise<void>((resolve) => { releasePublication = resolve; });
  const staged = new Promise<void>((resolve) => { notifyStaged = resolve; });
  const publication = prisma.$transaction(async (tx) => {
    await lockStudioConfig(tx, f.companyId, 'exclusive');
    await tx.controlPlaneConfig.update({ where: { versionId_kind: { versionId, kind: 'published' } }, data: { payload: revoked } });
    notifyStaged();
    await release;
  });
  await Promise.race([staged, publication]);
  const lotWrite = assert.rejects(persistCount(count, f.companyId, lotGuard), { code: 'OFFLINE_COUNT_POLICY_REJECTED' });
  void lotWrite.catch(() => undefined);
  try {
    let waiting = false;
    for (let attempt = 0; attempt < 40 && !waiting; attempt += 1) {
      const [state] = await prisma.$queryRaw<Array<{ waiting: boolean }>>`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND wait_event_type = 'Lock' AND wait_event = 'advisory'
            AND query LIKE '%pg_advisory_xact_lock_shared%'
        ) AS waiting
      `;
      waiting = state.waiting;
      if (!waiting) await delay(20);
    }
    assert.equal(waiting, true, 'the count waits for the published policy transaction');
  } finally {
    releasePublication();
    await publication;
    await lotWrite;
  }
  await assert.rejects(persistCountBatch([{ ...count, mode: 'weight' }], f.companyId, {
    ...guard, stockRevision: countStockRevision(scope, [row]),
  }), { code: 'OFFLINE_COUNT_POLICY_REJECTED' });
  await prisma.controlPlaneConfig.update({ where: { versionId_kind: { versionId, kind: 'published' } }, data: { payload: active } });
  await prisma.user.update({ where: { id: f.userId, companyId: f.companyId }, data: { role: 'AUDITOR' } });
  await assert.rejects(persistCount(count, f.companyId, lotGuard), { code: 'OFFLINE_COUNT_POLICY_REJECTED' });
  assert.equal(await prisma.stockCount.count({ where: { companyId: f.companyId } }), 0);
  assert.equal(await prisma.countSubmissionReceipt.count({ where: { companyId: f.companyId } }), 0);
});

integration('an offline KG count survives intervening sales, then a fractional blind recount posts once', async () => {
  const f = await fixture(10);
  const previousPersistenceFlag = process.env.CONTROL_PLANE_PERSIST_IN_TESTS;
  process.env.CONTROL_PLANE_PERSIST_IN_TESTS = '1';
  controlPlane.companies.set(f.companyId, { ...controlPlane.requireCompany('default-company'), id: f.companyId });
  const config = controlPlane.runtimeConfig(f.companyId, 'BRANCH_MANAGER');
  const versionId = randomUUID();
  const policy = { role: 'BRANCH_MANAGER', offlineMaxHours: 2, syncScope: ['counts'], navigation: [], encryptedLocalStore: true };
  const configuration = { page: config.page, mobilePolicies: [policy] };
  await prisma.controlPlaneConfig.create({ data: {
    companyId: f.companyId, kind: 'published', status: 'published', version: 2, versionId, payload: configuration,
  } });
  registerLocationCompany(f.loc.id, f.companyId);
  registerItemCompany(f.item.id, f.companyId);
  const item = { id: f.item.id, code: f.item.code, name: f.item.name, status: 'ACTIVE' as const,
    countMethod: 'ITEM_WEIGHT' as const, decimalQuantity: true, lots: [{ id: f.lot.id, itemId: f.item.id, lotNo: f.lot.lotNo }] };
  items.push(item);
  await prisma.item.update({ where: { id: f.item.id, companyId: f.companyId },
    data: { unit: 'KG', countMethod: 'ITEM_WEIGHT', decimalQuantity: true } });
  await prisma.user.update({ where: { id: f.userId, companyId: f.companyId }, data: { role: 'BRANCH_MANAGER' } });
  createEnhancedUser({ id: f.userId, companyId: f.companyId, email: `${f.userId}@test.invexa.local`,
    name: 'Counter', passwordHash: 'x', role: 'BRANCH_MANAGER', branchIds: [], locationIds: [f.loc.id], status: 'active' });
  await prisma.countAssignment.create({ data: { itemId: f.item.id, locationId: f.loc.id, assignedToId: f.userId, assignedById: f.userId } });
  const app = express();
  app.use(express.json());
  app.use('/api/v1', rateLimit({ windowMs: 60_000, limit: 1_000 }));
  app.use('/api/v1', offlineCommandsRouter);
  app.use('/api/v1', extractToken, enforceOperationalCompanyScope, mutationIdempotency(), coreRouter);
  const server = app.listen(0);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = (path: string, body?: Record<string, unknown>) => fetch(`http://127.0.0.1:${address.port}/api/v1/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${generateJWT(f.userId, f.companyId)}`,
      ...(body ? { 'Content-Type': 'application/json', 'X-Mutation-Id': String(body.requestId) } : {}) },
    body: body && JSON.stringify({ itemId: f.item.id, locationId: f.loc.id, ...body }),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
  const syncCount = (command: object) => fetch(`http://127.0.0.1:${address.port}/api/v1/sync/commands`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${generateJWT(f.userId, f.companyId)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
  const task = async () => (await call('mobile/work')).body.countTasks[0];
  const ledgerKey = { companyId_itemId_lotId_locationId: { companyId: f.companyId, itemId: f.item.id, lotId: f.lot.id, locationId: f.loc.id } };
  const sellOne = async () => {
    const sale = await createOrderWithReservation({
      companyId: f.companyId, channel: 'web', externalReference: randomUUID(), createdById: f.userId,
      fulfillmentLocationId: f.loc.id, lines: [{ itemId: f.item.id, quantity: 1 }],
    });
    await fulfillOrder(f.companyId, sale.id, f.userId);
  };
  try {
    const original = await task();
    assert.match(original.stockRevision, /^[a-f0-9]{64}$/);
    assert.match(original.lots[0].stockRevision, /^[a-f0-9]{64}$/);
    assert.notEqual(original.stockRevision, original.lots[0].stockRevision);
    await sellOne();
    assert.equal(Number((await prisma.stockLedger.findUniqueOrThrow({ where: ledgerKey })).onHand), 9);
    const staleLot = { requestId: randomUUID(), physicalQuantity: 6, lotNo: f.lot.lotNo, stockRevision: original.lots[0].stockRevision };
    const stale = await call('stock-counts', staleLot);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'COUNT_STOCK_CHANGED');
    assert.equal(await prisma.countSubmissionReceipt.count({ where: { companyId: f.companyId, requestId: staleLot.requestId } }), 0);

    const beforeNewLot = await task();
    const lot = await prisma.lot.create({ data: { itemId: f.item.id, lotNo: `L-${randomUUID()}` } });
    item.lots.push({ id: lot.id, itemId: f.item.id, lotNo: lot.lotNo });
    await prisma.stockLedger.create({ data: { companyId: f.companyId, itemId: f.item.id, locationId: f.loc.id, lotId: lot.id, onHand: 2 } });
    const requestId = randomUUID();
    const pooled = { requestId, totalQuantity: 8.375, stockRevision: beforeNewLot.stockRevision };
    assert.equal((await call('stock-counts/weight', pooled)).status, 409);
    assert.equal(await prisma.stockCount.count({ where: { companyId: f.companyId, requestId } }), 0);
    const runtime = await call('runtime/config');
    assert.equal(runtime.status, 200);
    const offlineCountPermit = runtime.body.runtime.offlineCountPermit?.token;
    assert.equal(typeof offlineCountPermit, 'string');
    assert.equal(verifyJWT(offlineCountPermit), null);
    const command = { ...pooled, requestId: randomUUID(), stockRevision: (await task()).stockRevision, offlineCountPermit };
    for (const token of [
      generateJWT(f.userId, f.companyId),
      issueOfflineCountPermit(f.userId, 'default-company', 'BRANCH_MANAGER', 300).token,
      issueOfflineCountPermit('other-user', f.companyId, 'BRANCH_MANAGER', 300).token,
      issueOfflineCountPermit(f.userId, f.companyId, 'ADMIN', 300).token,
      issueOfflineCountPermit(f.userId, f.companyId, 'BRANCH_MANAGER', -1).token,
    ]) {
      const invalid = await call('stock-counts/weight', { ...command, offlineCountPermit: token });
      assert.equal(invalid.status, 403);
      assert.equal(invalid.body.code, 'OFFLINE_COUNT_POLICY_REJECTED');
    }
    const invalidLot = await call('stock-counts', { ...staleLot, offlineCountPermit: generateJWT(f.userId, f.companyId) });
    assert.equal(invalidLot.status, 403);
    assert.equal(invalidLot.body.code, 'OFFLINE_COUNT_POLICY_REJECTED');
    const missingRevision = await call('stock-counts/weight', { ...command, stockRevision: undefined });
    assert.equal(missingRevision.status, 400);
    const offline = {
      type: 'COUNT_SUBMIT', contractVersion: OPERATIONAL_OFFLINE_COMMAND_VERSION,
      commandId: command.requestId, entityId: f.item.id, revision: command.stockRevision, permit: offlineCountPermit,
      payload: { mode: 'weight', locationId: f.loc.id, totalQuantity: command.totalQuantity },
    };
    assert.equal((await syncCount({ ...offline, permit: undefined })).status, 400);
    assert.equal((await syncCount({ ...offline, revision: undefined })).status, 400);
    assert.equal(await prisma.countSubmissionReceipt.count({ where: { companyId: f.companyId } }), 0);
    const accepted = await syncCount(offline);
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    const allocation = await prisma.stockCount.aggregate({
      where: { companyId: f.companyId, requestId: command.requestId },
      _sum: { physicalQty: true },
      _count: true,
    });
    assert.equal(allocation._count, 2);
    assert.equal(Number(allocation._sum.physicalQty), 8.375);
    await sellOne();
    await prisma.controlPlaneConfig.update({ where: { versionId_kind: { versionId, kind: 'published' } },
      data: { payload: { ...configuration, mobilePolicies: [{ ...policy, syncScope: ['stock'] }] } } });
    const revoked = await syncCount({ ...offline, commandId: randomUUID() });
    assert.equal(revoked.status, 403);
    assert.equal(revoked.body.code, 'OFFLINE_COUNT_POLICY_REJECTED');
    assert.equal(await prisma.countSubmissionReceipt.count({ where: { companyId: f.companyId } }), 1);
    const replay = await syncCount(offline);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body.counts.map((row: { id: string }) => row.id), accepted.body.counts.map((row: { id: string }) => row.id));

    const count = await prisma.stockCount.findFirstOrThrow({ where: { companyId: f.companyId, requestId: command.requestId, lotId: f.lot.id } });
    const beforeApproval = Number((await prisma.stockLedger.findUniqueOrThrow({ where: ledgerKey })).onHand);
    const reviewerId = randomUUID();
    const reviewer = { id: reviewerId, companyId: f.companyId, email: `${reviewerId}@test.invexa.local`, name: 'Independent count reviewer', passwordHash: 'x', role: 'ADMIN' as const };
    await prisma.user.create({ data: { ...reviewer, assignedLocations: JSON.stringify([f.loc.id]) } });
    createEnhancedUser({ ...reviewer, branchIds: [], locationIds: [f.loc.id], status: 'active' });
    const commandAs = (id: string, path: string, method: string, data: Record<string, unknown>) => fetch(`http://127.0.0.1:${address.port}/api/v1/${path}`, {
      method,
      headers: { Authorization: `Bearer ${generateJWT(id, f.companyId)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const review = (id: string, countId: string, status: 'RECOUNT' | 'APPROVED') => commandAs(id, `stock-counts/${countId}/review`, 'PATCH', {
      status, reviewReason: 'Validated after sale and offline replay.',
    });
    const selfReview = await review(f.userId, count.id, 'APPROVED');
    assert.equal(selfReview.status, 403);
    assert.equal((await selfReview.json()).code, 'SELF_REVIEW');

    const recount = await review(reviewerId, count.id, 'RECOUNT');
    assert.equal(recount.status, 200, await recount.clone().text());
    const assignmentId = (await recount.json()).recountAssignment.id;
    assert.equal(await prisma.stockMovement.count({ where: { companyId: f.companyId, sourceDocument: count.id } }), 0);

    const secondId = randomUUID();
    const second = { id: secondId, companyId: f.companyId, email: `${secondId}@test.invexa.local`, name: 'Blind recount worker', passwordHash: 'x', role: 'STORE_USER' as const };
    await prisma.user.create({ data: { ...second, assignedLocations: JSON.stringify([f.loc.id]) } });
    createEnhancedUser({ ...second, branchIds: [], locationIds: [f.loc.id], status: 'active' });
    users.push({ ...second, assignedLocationIds: [f.loc.id] });
    const assigned = await commandAs(reviewerId, `count-assignments/${assignmentId}`, 'PATCH', { assignedToId: secondId });
    assert.equal(assigned.status, 200, await assigned.text());

    const recountQuantity = beforeApproval - 1.125;
    const submitted = await commandAs(secondId, 'stock-counts', 'POST', {
      itemId: f.item.id, locationId: f.loc.id, lotNo: f.lot.lotNo, physicalQuantity: recountQuantity, requestId: randomUUID(),
    });
    assert.equal(submitted.status, 201, await submitted.clone().text());
    const { count: blind } = await submitted.json();
    assert.equal(blind.bookQty, undefined);
    assert.equal(blind.variance, undefined);
    const savedRecount = await prisma.stockCount.findUniqueOrThrow({ where: { id: blind.id, companyId: f.companyId } });
    assert.equal(savedRecount.parentCountId, count.id);
    assert.equal(savedRecount.submittedById, secondId);

    const approved = await review(reviewerId, blind.id, 'APPROVED');
    assert.equal(approved.status, 200, await approved.text());
    assert.equal((await review(reviewerId, blind.id, 'APPROVED')).status, 409);
    const adjustments = await prisma.stockMovement.findMany({ where: { companyId: f.companyId, sourceDocument: { in: [count.id, blind.id] } } });
    assert.deepEqual(adjustments.map((movement) => [movement.sourceDocument, Number(movement.qtyDelta)]), [[blind.id, -1.125]]);
    assert.equal(Number((await prisma.stockLedger.findUniqueOrThrow({ where: ledgerKey })).onHand), recountQuantity);
  } finally {
    if (previousPersistenceFlag === undefined) delete process.env.CONTROL_PLANE_PERSIST_IN_TESTS;
    else process.env.CONTROL_PLANE_PERSIST_IN_TESTS = previousPersistenceFlag;
    controlPlane.companies.delete(f.companyId);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

integration('transfer pick-confirm posts TRANSFER_OUT, blocks insufficient stock atomically, and cannot deduct twice', async () => {
  const f = await fixture(10);
  const transfer = await prisma.transfer.create({
    data: { sourceLocationId: f.loc.id, destinationLocationId: f.dst.id, status: 'REQUESTED', requestedById: f.userId, companyId: f.companyId },
  });
  const tenant = { companyId: f.companyId, tenantId: 'tenant-invexa', userId: f.userId, role: 'ADMIN' as const };
  const other = await fixture(1);
  const otherTenant = { companyId: other.companyId, tenantId: 'tenant-invexa', userId: other.userId, role: 'ADMIN' as const };
  const alloc = (quantity: number) => [{ itemId: f.item.id, lotId: f.lot.id, locationId: f.loc.id, quantity }];

  await assert.rejects(persistConfirmedPickAllocations(transfer.id, alloc(1), otherTenant), /not found/i);
  assert.equal(Number((await prisma.stockLedger.findFirstOrThrow({ where: { itemId: f.item.id, locationId: f.loc.id } })).onHand), 10);
  await assert.rejects(persistConfirmedPickAllocations(transfer.id, alloc(99), tenant), /Insufficient/);
  assert.equal((await prisma.stockMovement.count({ where: { itemId: f.item.id } })), 0, 'nothing posted on a rejected confirm');

  await persistConfirmedPickAllocations(transfer.id, alloc(4), tenant);
  const ledger = await prisma.stockLedger.findFirstOrThrow({ where: { itemId: f.item.id, locationId: f.loc.id } });
  assert.equal(Number(ledger.onHand), 6);
  const rows = await prisma.stockMovement.findMany({ where: { itemId: f.item.id } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].movementType, 'TRANSFER_OUT');
  assert.equal(Number(rows[0].qtyDelta), -4);

  await assert.rejects(persistConfirmedPickAllocations(transfer.id, alloc(4), tenant), /already confirmed/);
  assert.equal(Number((await prisma.stockLedger.findFirstOrThrow({ where: { itemId: f.item.id, locationId: f.loc.id } })).onHand), 6);
});

integration('transfer confirmation refuses stock posting if the reviewed pick slips have changed', async () => {
  const f = await fixture(10);
  const row = await prisma.transfer.create({ data: {
    companyId: f.companyId, requestedById: f.userId, sourceLocationId: f.loc.id,
    destinationLocationId: f.dst.id, status: 'PARTIAL',
  } });
  const tenant = { companyId: f.companyId, tenantId: 'tenant-invexa', userId: f.userId, role: 'ADMIN' as const };
  const allocations = [{ itemId: f.item.id, lotId: f.lot.id, locationId: f.loc.id, quantity: 2 }];
  const reviewed = { status: row.status, sourceLocationId: f.loc.id, destinationLocationId: f.dst.id, slipIds: [`${row.id}-reviewed-slip`] };
  for (const id of ['reviewed-slip', 'later-slip']) {
    await prisma.auditLog.create({ data: {
      id: `${row.id}-${id}`, actorId: f.userId, actorRole: tenant.role,
      action: 'PICK_SLIP_SAVED', entityType: 'Transfer', entityId: row.id,
    } });
  }
  await assert.rejects(persistConfirmedPickAllocations(row.id, allocations, tenant, reviewed), { code: 'TRANSFER_PICK_CHANGED' });
  assert.equal((await prisma.stockMovement.count({ where: { itemId: f.item.id } })), 0);
  assert.equal((await prisma.transfer.findUniqueOrThrow({ where: { id: row.id } })).status, 'PARTIAL');
  await persistConfirmedPickAllocations(row.id, allocations, tenant, { ...reviewed, slipIds: [...reviewed.slipIds, `${row.id}-later-slip`] });
  assert.equal((await prisma.stockMovement.count({ where: { itemId: f.item.id } })), 1);
  assert.equal((await prisma.transfer.findUniqueOrThrow({ where: { id: row.id } })).status, 'CONFIRMED');
});

integration('the review stores the root-cause reason code with the variance (audit C-3)', async () => {
  const f = await fixture(10);
  const count = { ...(await pendingCount(f, 8, 10)), reasonCode: 'DAMAGE' };
  await persistCountReview(count, f.companyId);
  const row = await prisma.stockCount.findUniqueOrThrow({ where: { id: count.id } });
  assert.equal((row as { reasonCode?: string | null }).reasonCode, 'DAMAGE');
});
