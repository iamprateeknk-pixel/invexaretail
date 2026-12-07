import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { rememberPersistedAudit } from '../audit.js';
import { prisma } from '../db.js';
import { transitionTransferStatus } from '../domain-policies.js';
import { DomainError } from '../errors.js';
import { listUsersByCompany } from '../enterprise-repository.js';
import { recordOutboxEventInTransaction } from '../event-bus.js';
import { parseAssignedLocations } from '../persistence.js';
import type { TenantContext } from '../tenant-context.js';
import { notifyTransferDispatched } from '../transfer-assignment.js';
import { PACKING_CORRECTED, PACKING_HELD, PACKING_REVIEW_ACTIONS, PACKING_VERIFIED, type DispatchDetails } from '../transfer-packing.js';
import { logisticsOf, transferCartonRowToRecord, transferRowToRecord } from '../transfer-record-mapper.js';
import { readItemLotLabels } from './item-repository.js';
import { receiveRevision, transferReceiveChanged } from '../receive-revision.js';
import { isReceivableStatus } from '../transfer-lifecycle.js';
import { readInboundQc } from '../warehouse-inbound-qc.js';
import { correctionPickerOptions } from './packing-correction-repository.js';

const QUEUE_LIMIT = 25;
const PICKING = ['PENDING_PICK', 'REQUESTED', 'PICKING', 'PARTIAL', 'PICKED', 'READY_FOR_ADMIN'] as const;
const INBOUND = ['DISPATCHED', 'IN_TRANSIT', 'PARTIAL_RECEIVED'] as const;
type Action = 'VIEW' | 'APPROVE' | 'EDIT';
type Scan = { packageId: string; quantities: number[] };

async function allowedWarehouseIds(ctx: TenantContext, action: Action, db: Prisma.TransactionClient = prisma) {
  const { companyId, userId } = ctx;
  const [user, denies] = await Promise.all([
    db.user.findFirst({ where: { id: userId, companyId, role: 'WAREHOUSE_MANAGER', status: 'ACTIVE' },
      select: { assignedLocations: true } }),
    db.userPermission.findMany({
      where: { userId, permission: { module: 'TRANSFER', action: { in: ['VIEW', action] } },
        OR: [{ denied: true }, { allowed: false }] },
      select: { scopeId: true },
    }),
  ]);
  if (!user || denies.some(({ scopeId }) => scopeId === null)) return [];
  const denied = new Set(denies.map(({ scopeId }) => scopeId));
  const ids = parseAssignedLocations(user.assignedLocations).filter((id) => !denied.has(id));
  const locations = await db.location.findMany({ where: { id: { in: ids }, companyId }, select: { id: true } });
  return locations.map(({ id }) => id);
}

export async function findWarehouseInboundTransfer(ctx: TenantContext, id: string, action: 'VIEW' | 'EDIT', db: Prisma.TransactionClient = prisma) {
  const { companyId } = ctx;
  const locations = await allowedWarehouseIds(ctx, action, db);
  return db.transfer.findFirst({
    where: { id, companyId, destinationLocationId: { in: locations }, sourceLocation: { companyId } },
    include: { lines: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
  });
}

export async function readWarehouseInbound(ctx: TenantContext, id: string) {
  const row = await findWarehouseInboundTransfer(ctx, id, 'VIEW');
  if (!row) throw new DomainError('NOT_FOUND', 'Transfer not found.');
  if (!isReceivableStatus(row.status)) throw transferReceiveChanged();
  const [details, editable] = await Promise.all([
    readInboundQc(ctx, row.lines, prisma), allowedWarehouseIds(ctx, 'EDIT'),
  ]);
  return {
    revision: receiveRevision(row, row.lines),
    canReceive: editable.includes(row.destinationLocationId),
    lines: row.lines.map(({ id: lineId, itemId, lotId, requestedQty, receivedQty, damagedQty, shortageQty }) => {
      const entry = details.get(lineId)!;
      return { lineId, itemId, lotId, item: entry.item?.name ?? itemId, code: entry.item?.code ?? itemId,
        lot: entry.item?.lots.find(({ id: lot }) => lot === lotId)?.lotNo ?? lotId,
        remaining: Math.max(0, Number((Number(requestedQty) - Number(receivedQty) - Number(damagedQty) - Number(shortageQty)).toFixed(8))),
        qc: entry.qc,
      };
    }),
  };
}

export async function readWarehouseWorkspace(ctx: TenantContext) {
  const { companyId } = ctx;
  const ids = await allowedWarehouseIds(ctx, 'VIEW');
  const locations = await prisma.location.findMany({ where: { companyId }, select: { id: true, name: true } });
  const names = new Map(locations.map(({ id, name }) => [id, name]));
  const read = (scope: Prisma.TransferWhereInput) => prisma.transfer.findMany({
    where: { ...scope, companyId, sourceLocation: { companyId }, destinationLocationId: { in: [...names.keys()] } },
    select: { id: true, status: true, sourceLocationId: true, destinationLocationId: true, createdAt: true,
      cartonCount: true, logistics: true, _count: { select: { lines: true } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: QUEUE_LIMIT + 1,
  });
  const [picking, outbound, receiving, exceptions] = await Promise.all([
    read({ sourceLocationId: { in: ids }, status: { in: [...PICKING] } }),
    read({ sourceLocationId: { in: ids }, status: 'CONFIRMED' }),
    read({ AND: { destinationLocationId: { in: ids } }, status: { in: [...INBOUND] } }),
    prisma.exceptionCase.findMany({
      where: { companyId, locationId: { in: ids }, status: { in: ['OPEN', 'IN_PROGRESS', 'PENDING_APPROVAL'] },
        type: { in: ['TRANSFER_DISCREPANCY', 'QC_FAIL', 'DAMAGE', 'SHORT_RECEIPT', 'EXCESS_RECEIPT', 'WRONG_ITEM'] } },
      select: { id: true, title: true, type: true, status: true, priority: true, locationId: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: QUEUE_LIMIT + 1,
    }),
  ]);
  const transfers = (rows: typeof picking) => ({
    more: rows.length > QUEUE_LIMIT,
    rows: rows.slice(0, QUEUE_LIMIT).map((row) => ({
      id: row.id, status: row.status, source: names.get(row.sourceLocationId) ?? row.sourceLocationId,
      destination: names.get(row.destinationLocationId) ?? row.destinationLocationId, createdAt: row.createdAt.toISOString(),
      lines: row._count.lines, cartonCount: row.cartonCount, packed: Boolean(logisticsOf(row).packing),
    })),
  });
  return {
    locations: locations.filter(({ id }) => ids.includes(id)), picking: transfers(picking), outbound: transfers(outbound),
    receiving: transfers(receiving), exceptions: { more: exceptions.length > QUEUE_LIMIT,
      rows: exceptions.slice(0, QUEUE_LIMIT).map(({ locationId, ...row }) => ({ ...row, location: locationId ? names.get(locationId) : undefined })) },
  };
}

async function readWarehouseTransfer(ctx: TenantContext, id: string, action: Action, db: Prisma.TransactionClient) {
  const { companyId } = ctx;
  const assigned = await allowedWarehouseIds(ctx, action, db);
  const row = await db.transfer.findFirst({
    where: { id, companyId, sourceLocationId: { in: assigned }, sourceLocation: { companyId } },
    include: { cartons: { where: { status: 'SEALED' }, orderBy: { id: 'asc' } },
      sourceLocation: { select: { name: true } } },
  });
  if (!row || !await db.location.findFirst({ where: { id: row.destinationLocationId, companyId }, select: { id: true } })) {
    throw new DomainError('NOT_FOUND', 'Transfer not found.');
  }
  const { packing, dispatch } = logisticsOf(row);
  const cartons = row.cartons.map(transferCartonRowToRecord);
  const events = await db.auditLog.findMany({
    where: { entityType: 'Transfer', entityId: id, action: { in: ['PICK_SLIP_SAVED', ...PACKING_REVIEW_ACTIONS] } },
    select: { id: true, actorId: true, action: true, metadata: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  const pickSlips = events.filter(({ action: name }) => name === 'PICK_SLIP_SAVED');
  const latest = events.find(({ action: name }) => PACKING_REVIEW_ACTIONS.includes(name));
  const evidence = latest?.metadata as { revision?: string; challan?: string; reason?: string; pickerId?: string } | undefined;
  const revision = createHash('sha256').update(JSON.stringify([
    packing, row.cartons.map(({ id: cartonId, updatedAt, contents }) => [cartonId, updatedAt, contents]), pickSlips.map((event) => event.id),
  ])).digest('hex');
  const independent = row.assignedPickerId !== ctx.userId && packing?.completedById !== ctx.userId
    && !cartons.some(({ packedById }) => packedById === ctx.userId) && !pickSlips.some(({ actorId }) => actorId === ctx.userId);
  const ready = row.status === 'CONFIRMED' && Boolean(packing) && cartons.length > 0
    && cartons.length === packing?.cartonCount
    && new Set(cartons.map(({ packageId }) => packageId)).size === cartons.length
    && cartons.every(({ lines, packedById, packageId }) => packedById && packageId && lines.length > 0);
  return { row, cartons, independent, ready, dispatch, revision,
    verification: latest?.action === PACKING_VERIFIED && evidence?.revision === revision ? evidence : null,
    holdReason: latest?.action === PACKING_HELD ? evidence?.reason ?? null : null,
    correctionPickerId: latest?.action === PACKING_HELD ? evidence?.pickerId ?? null : null,
    resubmitted: latest?.action === PACKING_CORRECTED };
}

export async function readWarehouseVerification(ctx: TenantContext, id: string) {
  const transfer = await readWarehouseTransfer(ctx, id, 'VIEW', prisma);
  const lines = transfer.cartons.flatMap((carton) => carton.lines);
  const items = await readItemLotLabels(ctx, [...new Set(lines.map(({ itemId }) => itemId))],
    [...new Set(lines.map(({ lotId }) => lotId))]);
  const byId = new Map(items.map((item) => [item.id, item]));
  const [approveLocations, dispatchLocations] = await Promise.all([
    allowedWarehouseIds(ctx, 'APPROVE'), allowedWarehouseIds(ctx, 'EDIT'),
  ]);
  const canHold = transfer.ready && transfer.independent && approveLocations.includes(transfer.row.sourceLocationId);
  const correctionPickers = canHold ? await correctionPickerOptions(ctx, transfer.row.sourceLocationId, prisma) : [];
  return {
    status: transfer.row.status, revision: transfer.revision, verification: transfer.verification,
    holdReason: transfer.holdReason,
    correctionPickerId: transfer.correctionPickerId,
    correctionPickers, canHold, resubmitted: transfer.resubmitted,
    canVerify: canHold && !transfer.holdReason,
    canDispatch: transfer.ready && Boolean(transfer.verification) && dispatchLocations.includes(transfer.row.sourceLocationId),
    cartons: transfer.cartons.map(({ cartonNumber, lines }) => ({
      cartonNumber,
      lines: lines.map(({ itemId, lotId, quantity }) => {
        const item = byId.get(itemId);
        return { item: item?.name ?? itemId, code: item?.code ?? itemId,
          lot: item?.lots.find(({ id: candidate }) => candidate === lotId)?.lotNo ?? lotId, quantity };
      }),
    })),
  };
}

async function lockTransfer(db: Prisma.TransactionClient, ctx: TenantContext, id: string) {
  await db.$queryRaw`SELECT id FROM "Transfer" WHERE id = ${id} AND "companyId" = ${ctx.companyId} FOR UPDATE`;
}

export async function recordWarehouseVerification(ctx: TenantContext, id: string,
  input: { revision: string; challan: string; cartons: Scan[] } | { revision: string; holdReason: string; pickerId?: string }) {
  const saved = await prisma.$transaction(async (db) => {
    await lockTransfer(db, ctx, id);
    const transfer = await readWarehouseTransfer(ctx, id, 'APPROVE', db);
    if (!transfer.ready || transfer.revision !== input.revision) throw new DomainError('CONFLICT', 'Packing changed. Reload the transfer before verifying it.');
    if (!transfer.independent) throw new DomainError('FORBIDDEN', 'Another operator must verify the cartons.');
    const hold = 'holdReason' in input;
    if (!hold) {
      if (transfer.holdReason) throw new DomainError('CONFLICT', 'Wait for the picker to resubmit corrected cartons before verifying.');
      if (input.cartons.length !== transfer.cartons.length || transfer.cartons.some((carton, cartonIndex) => {
        const { packageId, quantities } = input.cartons[cartonIndex];
        return packageId !== carton.packageId || quantities.length !== carton.lines.length
          || carton.lines.some(({ quantity }, index) => quantities[index] !== quantity);
      })) throw new DomainError('CONFLICT', 'Carton labels or observed quantities do not match the sealed shipment.');
      if (transfer.verification?.challan === input.challan) return null;
    }
    const candidates = hold ? await correctionPickerOptions(ctx, transfer.row.sourceLocationId, db) : [];
    const defaultPicker = candidates.find(({ id: pickerId }) => pickerId === transfer.row.assignedPickerId)
      ?? candidates.find(({ id: pickerId }) => pickerId === logisticsOf(transfer.row).packing?.completedById);
    const pickerId = hold ? input.pickerId ?? defaultPicker?.id ?? (candidates.length === 1 ? candidates[0].id : null) : null;
    if (pickerId && !candidates.some(({ id: candidate }) => candidate === pickerId)) {
      throw new DomainError('CONFLICT', 'Choose an active picker assigned to the source location.');
    }
    if (hold && transfer.holdReason === input.holdReason && transfer.correctionPickerId === pickerId) return null;
    const metadata = hold ? { revision: input.revision, reason: input.holdReason, pickerId }
      : { revision: input.revision, challan: input.challan, cartons: input.cartons.map(({ packageId }) => packageId) };
    const event = await db.auditLog.create({ data: { actorId: ctx.userId, actorRole: ctx.role, entityType: 'Transfer',
      entityId: id, action: hold ? PACKING_HELD : PACKING_VERIFIED, metadata } });
    if (hold && pickerId) {
      await db.userNotification.create({ data: { companyId: ctx.companyId, userId: pickerId, title: 'Packing correction assigned',
        body: 'Transfer ' + id + ' needs corrected cartons. Open Picking to review the hold.', type: 'transfer.packing_correction' } });
      await recordOutboxEventInTransaction(db, { topic: 'pick.changed', companyId: ctx.companyId,
        actorId: ctx.userId, locationIds: [transfer.row.sourceLocationId] });
    }
    return { ...event, metadata, createdAt: event.createdAt.toISOString() };
  });
  if (saved) rememberPersistedAudit(saved);
}

export async function dispatchWarehouseTransfer(ctx: TenantContext, id: string, details: DispatchDetails) {
  const { companyId } = ctx;
  const result = await prisma.$transaction(async (db) => {
    await lockTransfer(db, ctx, id);
    const transfer = await readWarehouseTransfer(ctx, id, 'EDIT', db);
    if (transfer.dispatch && ['DISPATCHED', 'IN_TRANSIT', 'PARTIAL_RECEIVED', 'RECEIVED', 'CLOSED'].includes(transfer.row.status)) {
      return { duplicate: true, status: transfer.row.status };
    }
    if (!transfer.ready || !transfer.verification?.challan) {
      throw new DomainError('CONFLICT', 'Verify the current sealed cartons and challan before dispatching.');
    }
    await transitionTransferStatus({ companyId, entityId: id, to: 'DISPATCHED', role: ctx.role, actorId: ctx.userId }, db);
    const dispatch = { ...details, dispatchedAt: new Date().toISOString(), dispatchedById: ctx.userId };
    const metadata = { ...dispatch, challan: transfer.verification.challan };
    await db.transfer.update({ where: { id, companyId }, data: { logistics: { ...logisticsOf(transfer.row), dispatch } } });
    const event = await db.auditLog.create({ data: { actorId: ctx.userId, actorRole: ctx.role, entityType: 'Transfer',
      entityId: id, action: 'TRANSFER_DISPATCHED', metadata } });
    await recordOutboxEventInTransaction(db, { topic: 'transfer.changed', companyId,
      locationIds: [transfer.row.sourceLocationId, transfer.row.destinationLocationId], actorId: ctx.userId });
    return { duplicate: false, status: 'DISPATCHED', audit: { ...event, metadata, createdAt: event.createdAt.toISOString() },
      dispatched: { ...transferRowToRecord(transfer.row), status: 'DISPATCHED' as const, dispatch },
      sourceName: transfer.row.sourceLocation.name };
  });
  if (result.audit) rememberPersistedAudit(result.audit);
  if (result.dispatched) await notifyTransferDispatched(result.dispatched, companyId, listUsersByCompany(companyId), result.sourceName);
  return { duplicate: result.duplicate, status: result.status };
}
