import { prisma } from '../db.js';
import { databaseEnabled } from '../persistence.js';
import { listCountAssignments, listCounts, listDailyMovements, listTransfers } from '../repository.js';
import { companyOwnsLocation } from '../saas/tenant-scope.js';
import type { TenantContext } from '../tenant-context.js';

export async function loadCycleCountFacts(ctx: TenantContext, locationId: string, demandSince: Date, receiptSince: Date) {
  if (!databaseEnabled) {
    if (!companyOwnsLocation(ctx.companyId, locationId)) return { counts: [], assignments: [], importedSales: [], discrepancies: [] };
    return {
      counts: listCounts().filter((count) => count.locationId === locationId),
      assignments: listCountAssignments().filter((assignment) => assignment.locationId === locationId && assignment.status === 'ASSIGNED'),
      importedSales: listDailyMovements()
        .filter((row) => row.locationId === locationId && row.sourceType === 'SALES' && new Date(row.transactionAt) >= demandSince),
      discrepancies: listTransfers()
        .filter((transfer) => transfer.destinationLocationId === locationId && new Date(transfer.createdAt) >= receiptSince)
        .flatMap((transfer) => transfer.lines.filter((line) =>
          (line.damagedQty ?? 0) > 0 || (line.shortageQty ?? 0) > 0 || (line.excessQty ?? 0) > 0)),
    };
  }

  // A destination can receive a transfer owned by another company. The
  // planner needs the destination's own items, scoped through both the
  // verified destination and the item's company.
  const destination = { id: locationId, companyId: ctx.companyId };
  const [counts, assignments, importedSales, discrepancies] = await Promise.all([
    prisma.stockCount.groupBy({
      by: ['itemId'],
      where: { companyId: ctx.companyId, locationId },
      _max: { createdAt: true },
    }),
    prisma.countAssignment.findMany({
      where: { location: destination, status: 'ASSIGNED' },
      select: { locationId: true, itemId: true, status: true },
    }),
    prisma.inventoryMovement.findMany({
      where: { location: destination, sourceType: 'SALES', transactionAt: { gte: demandSince } },
      select: { itemId: true, movementType: true, qtyDelta: true, transactionAt: true },
    }),
    prisma.location.findFirst({ where: destination, select: { id: true } }).then((owned) => owned
      ? prisma.transferLine.findMany({
        where: {
          item: { companyId: ctx.companyId },
          transfer: { destinationLocationId: locationId, createdAt: { gte: receiptSince } },
          OR: [{ damagedQty: { gt: 0 } }, { shortageQty: { gt: 0 } }, { excessQty: { gt: 0 } }],
        },
        select: { itemId: true },
        distinct: ['itemId'],
      })
      : []),
  ]);

  return {
    counts: counts.flatMap((count) => count._max.createdAt
      ? [{ itemId: count.itemId, locationId, createdAt: count._max.createdAt.toISOString() }]
      : []),
    assignments,
    importedSales: importedSales.map((row) => ({ ...row, qtyDelta: Number(row.qtyDelta), transactionAt: row.transactionAt.toISOString() })),
    discrepancies,
  };
}
