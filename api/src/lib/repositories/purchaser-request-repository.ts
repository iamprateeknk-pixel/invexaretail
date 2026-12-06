import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { rememberPersistedAudit } from '../audit.js';
import { prisma } from '../db.js';
import { transitionTransferStatus } from '../domain-policies.js';
import { DomainError } from '../errors.js';
import { recordOutboxEventInTransaction } from '../event-bus.js';
import { parseAssignedLocations } from '../persistence.js';
import { findTransferForCompany, setTransferAssignedPicker, updateTransferStatus } from '../repository.js';
import { releaseReservedStockInTransaction } from '../reservation.js';
import type { TenantContext } from '../tenant-context.js';
import { notifyPickerAssigned } from '../transfer-assignment.js';
import { transferRowToRecord } from '../transfer-record-mapper.js';
import { readItemLotLabels } from './item-repository.js';
import { readPurchaserLocationIds } from './purchaser-repository.js';

const APPROVED = 'PURCHASER_BRANCH_REQUEST_APPROVED';
const REJECTED = 'PURCHASER_BRANCH_REQUEST_REJECTED';
const RESERVED_ACTIONS = ['TRANSFER_REQUESTED', 'REPLENISHMENT_TRANSFER_CREATED'];
type Decision = { requestId: string; revision: string } & (
  { decision: 'APPROVE'; pickerId: string; priority: 'NORMAL' | 'URGENT' } |
  { decision: 'REJECT'; reason: string }
);

async function findRequest(ctx: TenantContext, id: string, locations: string[], db: Prisma.TransactionClient) {
  const { companyId } = ctx;
  const request = await db.transfer.findFirst({
    where: { id, companyId, destinationLocationId: { in: locations }, sourceLocation: { companyId } },
    include: { lines: { orderBy: { id: 'asc' } }, sourceLocation: { select: { name: true } } },
  });
  if (!request) throw new DomainError('NOT_FOUND', 'Branch request not found.');
  return request;
}

function revisionOf(request: Awaited<ReturnType<typeof findRequest>>) {
  return createHash('sha256').update(JSON.stringify([
    request.updatedAt, request.status, request.sourceLocationId, request.destinationLocationId,
    request.assignedPickerId, request.lines.map(({ id, itemId, lotId, requestedQty }) => [id, itemId, lotId, requestedQty]),
  ])).digest('hex');
}

async function sourcePickers(ctx: TenantContext, source: string, db: Prisma.TransactionClient, pickerId?: string) {
  const pickers = await db.user.findMany({
    where: { companyId: ctx.companyId, role: 'WAREHOUSE_PICKER', status: 'ACTIVE', ...(pickerId ? { id: pickerId } : {}) },
    select: { id: true, name: true, assignedLocations: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  return pickers.filter((picker) => parseAssignedLocations(picker.assignedLocations).includes(source))
    .map(({ id, name }) => ({ id, name }));
}

function recordedReservation(db: Prisma.TransactionClient, id: string) {
  return db.auditLog.findFirst({ where: { entityType: 'Transfer', entityId: id, action: { in: RESERVED_ACTIONS } }, select: { id: true } });
}

export async function readPurchaserRequest(ctx: TenantContext, id: string) {
  const locations = await readPurchaserLocationIds(ctx, 'VIEW');
  const request = await findRequest(ctx, id, locations, prisma);
  if (request.status !== 'REQUESTED') throw new DomainError('CONFLICT', 'This request has left the review queue.');
  const [reviewable, items, destination, reservation] = await Promise.all([
    readPurchaserLocationIds(ctx, 'APPROVE'),
    readItemLotLabels(ctx, request.lines.map(({ itemId }) => itemId), request.lines.map(({ lotId }) => lotId)),
    prisma.location.findFirstOrThrow({ where: { id: request.destinationLocationId, companyId: ctx.companyId }, select: { name: true } }),
    recordedReservation(prisma, id),
  ]);
  const canDecide = request.requestedById !== ctx.userId && reviewable.includes(request.destinationLocationId) && request.lines.length > 0;
  const pickers = canDecide ? await sourcePickers(ctx, request.sourceLocationId, prisma) : [];
  const labels = new Map(items.map((item) => [item.id, item]));
  return {
    revision: revisionOf(request), source: request.sourceLocation.name, destination: destination.name,
    notes: request.notes, canDecide, canReject: canDecide && Boolean(reservation), pickers, assignedPickerId: request.assignedPickerId,
    lines: request.lines.map(({ id: lineId, itemId, lotId, requestedQty }) => {
      const item = labels.get(itemId);
      return { id: lineId, item: item?.name ?? itemId, code: item?.code ?? itemId,
        lot: item?.lots.find((lot) => lot.id === lotId)?.lotNo ?? lotId, quantity: Number(requestedQty) };
    }),
  };
}

export async function decidePurchaserRequest(ctx: TenantContext, id: string, input: Decision) {
  const { companyId, userId, role } = ctx;
  const status = input.decision === 'APPROVE' ? 'PENDING_PICK' : 'REJECTED';
  const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const result = await prisma.$transaction(async (db) => {
    const allowed = await readPurchaserLocationIds(ctx, 'APPROVE', db);
    const scoped = await findRequest(ctx, id, allowed, db);
    const locked = await db.$queryRaw<{ id: string }[]>`SELECT id FROM "Transfer" WHERE id = ${id} AND "companyId" = ${companyId}
      AND "destinationLocationId" = ${scoped.destinationLocationId} FOR UPDATE`;
    if (!locked.length) throw new DomainError('CONFLICT', 'This branch request changed. Reload it before making a decision.');
    const row = await findRequest(ctx, id, allowed, db);
    const prior = await db.auditLog.findFirst({
      where: { entityType: 'Transfer', entityId: id, action: { in: [APPROVED, REJECTED] } },
      select: { actorId: true, metadata: true },
    });
    const recorded = prior?.metadata as { fingerprint?: string; requestId?: string } | undefined;
    if (prior?.actorId === userId && recorded?.requestId === input.requestId && recorded.fingerprint === fingerprint) {
      return { duplicate: true, status };
    }
    if (prior || row.status !== 'REQUESTED' || revisionOf(row) !== input.revision) {
      throw new DomainError('CONFLICT', 'This branch request changed. Reload it before making a decision.');
    }
    if (row.requestedById === userId) throw new DomainError('SELF_REVIEW', 'Another Purchaser must review this request.');
    if (!row.lines.length) throw new DomainError('CONFLICT', 'The request has no packing lines.');

    if (input.decision === 'APPROVE') {
      if (!(await sourcePickers(ctx, row.sourceLocationId, db, input.pickerId)).length) {
        throw new DomainError('CONFLICT', 'Choose an active picker assigned to the source warehouse.');
      }
      await db.transfer.update({ where: { id, companyId }, data: { assignedPickerId: input.pickerId } });
    } else {
      if (!await recordedReservation(db, id)) {
        throw new DomainError('CONFLICT', 'This request has no recorded reservation. Ask inventory control to verify it before rejection.');
      }
      await releaseReservedStockInTransaction(db, companyId, row.lines.map(({ itemId, lotId, requestedQty }) => ({
        itemId, lotId, locationId: row.sourceLocationId, quantity: Number(requestedQty),
      })));
      await recordOutboxEventInTransaction(db, { companyId, actorId: userId, topic: 'stock.changed', locationIds: [row.sourceLocationId] });
    }
    await transitionTransferStatus({ entityId: id, companyId, to: status, actorId: userId, role }, db);
    const metadata = { ...input, fingerprint, sourceLocationId: row.sourceLocationId, destinationLocationId: row.destinationLocationId };
    const audit = await db.auditLog.create({ data: {
      entityType: 'Transfer', entityId: id, action: input.decision === 'APPROVE' ? APPROVED : REJECTED, actorId: userId, actorRole: role, metadata,
    } });
    await recordOutboxEventInTransaction(db, { companyId, actorId: userId, topic: 'transfer.changed',
      locationIds: [row.sourceLocationId, row.destinationLocationId] });
    await recordOutboxEventInTransaction(db, { companyId, actorId: userId, topic: 'pick.changed', locationIds: [row.sourceLocationId] });
    return { duplicate: false, status, audit: { ...audit, metadata, createdAt: audit.createdAt.toISOString() }, row };
  });

  if (result.audit) {
    rememberPersistedAudit(result.audit);
    if (findTransferForCompany(id, companyId)?.status === 'REQUESTED') {
      updateTransferStatus(id, status);
      if (input.decision === 'APPROVE') setTransferAssignedPicker(id, input.pickerId);
    }
    if (input.decision === 'APPROVE') {
      const destination = await prisma.location.findFirst({ where: { id: result.row.destinationLocationId, companyId }, select: { name: true } });
      await notifyPickerAssigned({ ...transferRowToRecord(result.row), assignedPickerId: input.pickerId },
        companyId, result.row.sourceLocation.name, destination?.name ?? result.row.destinationLocationId, input.priority === 'URGENT');
    }
  }
  return { status: result.status, duplicate: result.duplicate };
}
