import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { rememberPersistedAudit } from '../audit.js';
import { prisma } from '../db.js';
import { DomainError } from '../errors.js';
import { recordOutboxEventInTransaction } from '../event-bus.js';
import { parseAssignedLocations } from '../persistence.js';
import { addTransferCarton, findTransferForCompany, setTransferCartonStatus, setTransferLogistics } from '../repository.js';
import type { TenantContext } from '../tenant-context.js';
import { nextCartonNumber, PACKING_CORRECTED, PACKING_HELD, PACKING_REVIEW_ACTIONS, verifyTransferPacking,
  type CartonLine, type TransferCartonRecord } from '../transfer-packing.js';
import { logisticsOf, transferCartonRowToRecord } from '../transfer-record-mapper.js';
import { readItemLotLabels } from './item-repository.js';

type Correction = { holdId: string; requestId: string; cartons: { lines: CartonLine[]; weightKg?: number }[] };
type Label = { cartonNumber: string; packageId: string };
const LABELS_PREPARED = 'WAREHOUSE_CORRECTION_LABELS_PREPARED';

function pickerDenials(db: Prisma.TransactionClient, userIds: string[], action: 'VIEW' | 'EDIT') {
  return db.userPermission.findMany({ where: { userId: { in: userIds }, permission: { module: 'TRANSFER', action: { in: ['VIEW', action] } },
    OR: [{ denied: true }, { allowed: false }] }, select: { userId: true, scopeId: true } });
}

async function pickerLocationIds(ctx: TenantContext, action: 'VIEW' | 'EDIT', db: Prisma.TransactionClient) {
  const [user, denies] = await Promise.all([
    db.user.findFirst({ where: { id: ctx.userId, companyId: ctx.companyId, role: 'WAREHOUSE_PICKER', status: 'ACTIVE' },
      select: { assignedLocations: true } }),
    pickerDenials(db, [ctx.userId], action),
  ]);
  if (!user || denies.some(({ scopeId }) => scopeId === null)) return [];
  const denied = new Set(denies.map(({ scopeId }) => scopeId));
  return parseAssignedLocations(user.assignedLocations).filter((id) => !denied.has(id));
}

export async function correctionPickerOptions(ctx: TenantContext, source: string, db: Prisma.TransactionClient) {
  const rows = await db.user.findMany({
    where: { companyId: ctx.companyId, role: 'WAREHOUSE_PICKER', status: 'ACTIVE' },
    orderBy: [{ name: 'asc' }, { id: 'asc' }], select: { id: true, name: true, assignedLocations: true },
  });
  const candidates = rows.filter((row) => parseAssignedLocations(row.assignedLocations).includes(source));
  const overrides = await pickerDenials(db, candidates.map(({ id }) => id), 'EDIT');
  const denied = new Set(overrides.filter(({ scopeId }) => scopeId === null || scopeId === source).map(({ userId }) => userId));
  return candidates.filter(({ id }) => !denied.has(id)).map(({ id, name }) => ({ id, name }));
}

export async function listPackingCorrections(ctx: TenantContext) {
  const locations = await pickerLocationIds(ctx, 'VIEW', prisma);
  if (!locations.length) return { rows: [], more: false };
  const rows = await prisma.$queryRaw<{ transferId: string; source: string; destination: string; reason: string; heldAt: Date; status: string }[]>`
    SELECT t.id AS "transferId", src.name AS source, dst.name AS destination,
      hold.metadata->>'reason' AS reason, hold."createdAt" AS "heldAt",
      CASE WHEN hold.action = ${PACKING_HELD} THEN 'OPEN' ELSE 'SUBMITTED' END AS status
    FROM "Transfer" t
    JOIN "Location" src ON src.id = t."sourceLocationId" AND src."companyId" = t."companyId"
    JOIN "Location" dst ON dst.id = t."destinationLocationId" AND dst."companyId" = t."companyId"
    JOIN LATERAL (
      SELECT action, metadata, "createdAt" FROM "AuditLog"
      WHERE "entityType" = 'Transfer' AND "entityId" = t.id AND action IN (${Prisma.join(PACKING_REVIEW_ACTIONS)})
      ORDER BY "createdAt" DESC, id DESC LIMIT 1
    ) hold ON hold.action IN (${PACKING_HELD}, ${PACKING_CORRECTED}) AND hold.metadata->>'pickerId' = ${ctx.userId}
    WHERE t."companyId" = ${ctx.companyId} AND t.status = 'CONFIRMED' AND t."sourceLocationId" IN (${Prisma.join(locations)})
    ORDER BY (hold.action = ${PACKING_HELD}) DESC, hold."createdAt", t.id LIMIT 26`;
  return { rows: rows.slice(0, 25), more: rows.length > 25 };
}

async function readCorrection(ctx: TenantContext, id: string, action: 'VIEW' | 'EDIT', db: Prisma.TransactionClient) {
  const { companyId } = ctx;
  const locations = await pickerLocationIds(ctx, action, db);
  const row = await db.transfer.findFirst({
    where: { id, companyId, sourceLocationId: { in: locations }, sourceLocation: { companyId } },
    include: { cartons: true },
  });
  if (!row || !await db.location.count({ where: { id: row.destinationLocationId, companyId } })) {
    throw new DomainError('NOT_FOUND', 'Packing correction not found.');
  }
  const latest = await db.auditLog.findFirst({
    where: { entityType: 'Transfer', entityId: id, action: { in: PACKING_REVIEW_ACTIONS } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return { row, latest };
}

async function lockCorrection(ctx: TenantContext, id: string, db: Prisma.TransactionClient) {
  const scoped = await readCorrection(ctx, id, 'EDIT', db);
  const locked = await db.$queryRaw<{ id: string }[]>`SELECT id FROM "Transfer" WHERE id = ${id} AND "companyId" = ${ctx.companyId}
    AND "sourceLocationId" = ${scoped.row.sourceLocationId} FOR UPDATE`;
  if (!locked.length) throw new DomainError('NOT_FOUND', 'Packing correction not found.');
  return readCorrection(ctx, id, 'EDIT', db);
}

function requireAssignedHold(ctx: TenantContext, current: Awaited<ReturnType<typeof readCorrection>>) {
  const { row, latest } = current;
  const metadata = latest?.metadata as { pickerId?: string; reason?: string } | null;
  if (row.status !== 'CONFIRMED' || latest?.action !== PACKING_HELD || metadata?.pickerId !== ctx.userId || !metadata.reason) {
    throw new DomainError('NOT_FOUND', 'Packing correction not found.');
  }
  return { holdId: latest.id, reason: metadata.reason };
}

async function expectedLots(ctx: TenantContext, row: Awaited<ReturnType<typeof readCorrection>>['row'], db: Prisma.TransactionClient) {
  const movements = await db.stockMovement.groupBy({
    by: ['itemId', 'lotId'],
    where: { companyId: ctx.companyId, sourceDocument: row.id, locationId: row.sourceLocationId, movementType: 'TRANSFER_OUT', posted: true },
    _sum: { qtyDelta: true },
  });
  const confirmation = movements.length ? null : await db.auditLog.findFirst({
    where: { entityType: 'Transfer', entityId: row.id, action: 'TRANSFER_CONFIRMED' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { metadata: true },
  });
  const legacy = confirmation?.metadata as { allocations?: (CartonLine & { locationId: string })[] } | undefined;
  const actual = movements.length ? movements.map(({ itemId, lotId, _sum }) => ({ itemId, lotId, quantity: -Number(_sum.qtyDelta) }))
    : (legacy?.allocations ?? []).filter(({ locationId }) => locationId === row.sourceLocationId);
  if (!actual.length) throw new DomainError('CONFLICT', 'The confirmed lot allocations are missing. Ask inventory control to reconcile the transfer.');
  const expected = new Map<string, { itemId: string; lotId: string; requestedQty: number }>();
  for (const { itemId, lotId, quantity } of actual) {
    if (!lotId || !Number.isFinite(quantity) || quantity <= 0) {
      throw new DomainError('CONFLICT', 'The confirmed lots need inventory reconciliation before packing can be corrected.');
    }
    const key = JSON.stringify([itemId, lotId]);
    const previous = expected.get(key)?.requestedQty ?? 0;
    expected.set(key, { itemId, lotId, requestedQty: Math.round((previous + quantity) * 1000) / 1000 });
  }
  return [...expected.values()].sort((a, b) => a.itemId.localeCompare(b.itemId) || a.lotId.localeCompare(b.lotId));
}

export async function getPackingCorrection(ctx: TenantContext, id: string) {
  const current = await readCorrection(ctx, id, 'VIEW', prisma);
  if (current.row.status === 'CONFIRMED' && current.latest?.action === PACKING_CORRECTED && current.latest.actorId === ctx.userId) {
    const { labels, reason } = current.latest.metadata as { labels: Label[]; reason: string };
    return { holdId: current.latest.id, reason, canSubmit: false, lots: [], cartons: [], submittedLabels: labels };
  }
  const hold = requireAssignedHold(ctx, current);
  const expected = await expectedLots(ctx, current.row, prisma);
  const labels = await readItemLotLabels(ctx, expected.map(({ itemId }) => itemId), expected.map(({ lotId }) => lotId));
  const items = new Map(labels.map((item) => [item.id, item]));
  return {
    ...hold,
    canSubmit: (await pickerLocationIds(ctx, 'EDIT', prisma)).includes(current.row.sourceLocationId),
    lots: expected.map((line) => ({ ...line, item: items.get(line.itemId)?.name ?? line.itemId,
      allowsFraction: allowsFraction(items.get(line.itemId)),
      lot: items.get(line.itemId)?.lots.find(({ id: lotId }) => lotId === line.lotId)?.lotNo ?? line.lotId })),
    cartons: current.row.cartons.filter(({ status }) => status === 'SEALED').map(transferCartonRowToRecord)
      .map(({ cartonNumber, packageId }) => ({ cartonNumber, packageId })),
  };
}

function allowsFraction(item?: { decimalQuantity: boolean; countMethod: string }) {
  return item?.decimalQuantity === true || item?.countMethod === 'ITEM_WEIGHT';
}

export async function submitPackingCorrection(ctx: TenantContext, id: string, input: Correction) {
  const { companyId, userId, role } = ctx;
  const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const result = await prisma.$transaction(async (db) => {
    const current = await lockCorrection(ctx, id, db);
    const { row } = current;
    const saved = await db.auditLog.findFirst({ where: { entityType: 'Transfer', entityId: id, actorId: userId, action: PACKING_CORRECTED,
      metadata: { path: ['requestId'], equals: input.requestId } } });
    if (saved) {
      const metadata = saved.metadata as { fingerprint: string; labels: Label[] };
      if (metadata.fingerprint !== fingerprint) throw new DomainError('CONFLICT', 'This correction request ID belongs to different carton quantities.');
      return { duplicate: true, labels: metadata.labels };
    }
    const hold = requireAssignedHold(ctx, current);
    if (hold.holdId !== input.holdId) throw new DomainError('CONFLICT', 'The warehouse hold changed. Reload the correction.');
    const before = row.cartons.map(transferCartonRowToRecord);
    const number = nextCartonNumber(before);
    const sealedAt = new Date().toISOString();
    const cartons: TransferCartonRecord[] = input.cartons.map(({ lines, weightKg }, index) => ({
      id: randomUUID(), transferId: id, cartonNumber: String(number + index),
      packageId: 'PKG-' + randomUUID().replaceAll('-', '').toUpperCase(),
      quantity: lines.reduce((sum, line) => sum + Math.round(line.quantity * 1000), 0) / 1000,
      weightKg, status: 'SEALED', packedById: userId, sealedAt, lines,
    }));
    const expected = await expectedLots(ctx, row, db);
    if (!verifyTransferPacking(expected, cartons).readyToSeal) {
      throw new DomainError('CONFLICT', 'Replacement cartons must match every confirmed item, lot and quantity.');
    }
    const items = await readItemLotLabels(ctx, expected.map(({ itemId }) => itemId), [], db);
    const fractional = new Set(items.filter(allowsFraction).map(({ id: itemId }) => itemId));
    if (cartons.some(({ lines }) => lines.some(({ itemId, quantity }) => !Number.isInteger(quantity) && !fractional.has(itemId)))) {
      throw new DomainError('CONFLICT', 'Piece-counted items must be packed in whole units.');
    }
    const voided = before.filter(({ status }) => status === 'SEALED');
    await db.transferCarton.updateMany({ where: { transferId: id, status: 'SEALED' }, data: { status: 'VOID' } });
    await db.transferCarton.createMany({ data: cartons.map(({ id: cartonId, cartonNumber, packageId, quantity, weightKg, lines }) => ({
      id: cartonId, transferId: id, cartonNumber, qrCode: packageId, quantity, weight: weightKg,
      status: 'SEALED', contents: { lines, packedById: userId, sealedAt, requestId: input.requestId },
    })) });
    const packing = { completedAt: sealedAt, completedById: userId, cartonCount: cartons.length };
    await db.transfer.update({ where: { id, companyId }, data: { cartonCount: cartons.length, logistics: { ...logisticsOf(row), packing } } });
    const labels = cartons.map(({ cartonNumber, packageId }) => ({ cartonNumber, packageId }));
    const metadata = { holdId: hold.holdId, reason: hold.reason, pickerId: userId, requestId: input.requestId, fingerprint, labels,
      voided: voided.map(({ packageId }) => packageId) };
    const audit = await db.auditLog.create({ data: {
      actorId: userId, actorRole: role, action: PACKING_CORRECTED, entityType: 'Transfer', entityId: id, metadata,
    } });
    await recordOutboxEventInTransaction(db, { topic: 'transfer.changed', companyId, actorId: userId,
      locationIds: [row.sourceLocationId, row.destinationLocationId] });
    return { duplicate: false, labels, cartons, voided, packing, audit: { ...audit, metadata, createdAt: audit.createdAt.toISOString() } };
  });
  if (result.audit) {
    rememberPersistedAudit(result.audit);
    if (findTransferForCompany(id, companyId)?.status === 'CONFIRMED') {
      result.voided.forEach((carton) => setTransferCartonStatus(carton.id, 'VOID'));
      result.cartons.forEach(addTransferCarton);
      setTransferLogistics(id, { cartonCount: result.cartons.length, packing: result.packing });
    }
  }
  return { duplicate: result.duplicate, labels: result.labels };
}

export async function prepareCorrectionLabels(ctx: TenantContext, id: string, input: { requestId: string; firstPackageId: string }) {
  const result = await prisma.$transaction(async (db) => {
    const { row, latest } = await lockCorrection(ctx, id, db);
    if (row.status !== 'CONFIRMED' || latest?.action !== PACKING_CORRECTED || latest.actorId !== ctx.userId) {
      throw new DomainError('NOT_FOUND', 'Replacement labels are unavailable for this correction.');
    }
    const { labels } = latest.metadata as { labels: Label[] };
    const sealed = row.cartons.filter(({ status }) => status === 'SEALED');
    if (labels[0]?.packageId !== input.firstPackageId || labels.length !== sealed.length ||
      labels.some(({ cartonNumber, packageId }) => !sealed.some((carton) => carton.cartonNumber === cartonNumber && carton.qrCode === packageId))) {
      throw new DomainError('CONFLICT', 'The carton labels changed. Reopen the correction for the current labels.');
    }
    const auditScope = { entityType: 'Transfer', entityId: id, action: LABELS_PREPARED, actorId: ctx.userId };
    const duplicate = await db.auditLog.findFirst({
      where: { ...auditScope, metadata: { path: ['requestId'], equals: input.requestId } },
      select: { metadata: true },
    });
    if (duplicate) {
      const prior = duplicate.metadata as { correctionId: string; reprint: boolean };
      if (prior.correctionId !== latest.id) throw new DomainError('CONFLICT', 'This print request belongs to a previous correction.');
      return { labels, duplicate: true, reprint: prior.reprint };
    }
    const previous = await db.auditLog.findFirst({
      where: { ...auditScope, metadata: { path: ['correctionId'], equals: latest.id } },
      select: { id: true },
    });
    const reprint = Boolean(previous);
    const metadata = { correctionId: latest.id, requestId: input.requestId, labels, reprint };
    const audit = await db.auditLog.create({ data: { ...auditScope, actorRole: ctx.role, metadata } });
    return { labels, duplicate: false, reprint, audit: { ...audit, metadata, createdAt: audit.createdAt.toISOString() } };
  });
  if (result.audit) rememberPersistedAudit(result.audit);
  return { labels: result.labels, duplicate: result.duplicate, reprint: result.reprint };
}
