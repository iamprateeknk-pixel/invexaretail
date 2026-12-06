import { Prisma } from '@prisma/client';
import { DEFAULT_TOLERANCE } from '../count-tolerance.js';
import { prisma } from '../db.js';
import { MAX_FINITE_DECIMAL } from '../lot-cost.js';
import { visibleStudioTaskFilter } from '../saas/studio-task-access.js';
import type { TenantContext } from '../tenant-context.js';
import { recordedLotUnitCost } from './lot-cost-sql.js';

const OPEN_CASES = ['OPEN', 'IN_PROGRESS', 'PENDING_APPROVAL'] as const;
const REVIEWED_COUNTS = ['APPROVED', 'REJECTED', 'RECOUNT'];
const COUNT_WINDOW_DAYS = 90;
const EVIDENCE_LIMIT = 10;

function countSince() {
  return new Date(Date.now() - COUNT_WINDOW_DAYS * 86_400_000);
}

export async function mayReadDirectorReport(ctx: TenantContext, locationId?: string): Promise<boolean> {
  const user = await prisma.user.findFirst({
    where: { id: ctx.userId, companyId: ctx.companyId, role: 'DIRECTOR', status: 'ACTIVE' },
    select: { id: true },
  });
  if (!user) return false;
  const deny = await prisma.userPermission.findFirst({
    where: {
      userId: user.id,
      permission: { module: 'REPORT', action: 'VIEW' },
      AND: [
        { OR: [{ denied: true }, { allowed: false }] },
        ...(locationId ? [{ OR: [{ scopeId: null }, { scopeId: locationId }] }] : []),
      ],
    },
    select: { id: true },
  });
  return !deny;
}

export async function readDirectorOverview(ctx: TenantContext) {
  const scope = { companyId: ctx.companyId };
  const since = countSince();
  const [locations, stock, countQuality, expiry, exceptions] = await Promise.all([
    prisma.location.findMany({ where: scope, select: { id: true, name: true }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }),
    prisma.$queryRaw<Array<{ locationId: string; value: Prisma.Decimal | null; unvaluedLots: bigint }>>`
      WITH lots AS (
        SELECT ledger."locationId", ledger."onHand",
          ${recordedLotUnitCost(Prisma.sql`lot."attributes"`)} * ledger."onHand" AS value
        FROM "StockLedger" AS ledger
        JOIN "Location" AS location ON location."id" = ledger."locationId" AND location."companyId" = ledger."companyId"
        JOIN "Item" AS item ON item."id" = ledger."itemId" AND item."companyId" = ledger."companyId"
        JOIN "Lot" AS lot ON lot."id" = ledger."lotId" AND lot."itemId" = item."id"
        WHERE ledger."companyId" = ${ctx.companyId} AND ledger."onHand" > 0
      )
      SELECT "locationId",
        round(sum(value) FILTER (WHERE value <= ${MAX_FINITE_DECIMAL}::numeric), 2) AS value,
        count(*) FILTER (WHERE value IS NULL OR value > ${MAX_FINITE_DECIMAL}::numeric) AS "unvaluedLots"
      FROM lots GROUP BY "locationId"
    `,
    prisma.$queryRaw<Array<{ locationId: string; reviewed: bigint; withinTolerance: bigint }>>`
      SELECT count_row."locationId", count(*) AS reviewed, count(*) FILTER (
        WHERE abs(count_row."physicalQty" - count_row."bookQty") <=
          greatest(${DEFAULT_TOLERANCE.minUnits}::numeric, abs(count_row."bookQty") * ${DEFAULT_TOLERANCE.percent}::numeric / 100)
      ) AS "withinTolerance"
      FROM "StockCount" AS count_row
      JOIN "Location" AS location ON location."id" = count_row."locationId" AND location."companyId" = count_row."companyId"
      JOIN "Item" AS item ON item."id" = count_row."itemId" AND item."companyId" = count_row."companyId"
      WHERE count_row."companyId" = ${ctx.companyId} AND count_row."countDate" >= ${since}
        AND count_row."reviewStatus" IN (${Prisma.join(REVIEWED_COUNTS)})
      GROUP BY count_row."locationId"
    `,
    prisma.expiryAlert.groupBy({ by: ['locationId'], where: { ...scope, location: scope, item: scope, status: 'ACTIVE' }, _count: { _all: true } }),
    prisma.exceptionCase.groupBy({
      by: ['locationId'],
      where: {
        ...scope, ...visibleStudioTaskFilter(ctx.role), status: { in: [...OPEN_CASES] },
        OR: [{ locationId: null }, { location: scope }],
      },
      _count: { _all: true },
    }),
  ]);

  const stockByLocation = new Map(stock.map((row) => [row.locationId, row]));
  const countsByLocation = new Map(countQuality.map((row) => [row.locationId, row]));
  const expiryByLocation = new Map(expiry.map((row) => [row.locationId, row._count._all]));
  const exceptionsByLocation = new Map(exceptions.map((row) => [row.locationId, row._count._all]));
  const branches = locations.map((location) => {
    const stockRow = stockByLocation.get(location.id);
    const counts = countsByLocation.get(location.id);
    return {
      ...location,
      stockValue: stockRow?.value?.toFixed(2) ?? null,
      unvaluedLots: Number(stockRow?.unvaluedLots ?? 0),
      reviewedCounts: Number(counts?.reviewed ?? 0),
      withinTolerance: Number(counts?.withinTolerance ?? 0),
      expiryAlerts: expiryByLocation.get(location.id) ?? 0,
      openExceptions: exceptionsByLocation.get(location.id) ?? 0,
    };
  });
  const valued = stock.flatMap((row) => row.value === null ? [] : [row.value]);
  return {
    branches,
    countWindowDays: COUNT_WINDOW_DAYS,
    totals: {
      stockValue: valued.length ? valued.reduce((sum, value) => sum.plus(value), new Prisma.Decimal(0)).toFixed(2) : null,
      unvaluedLots: branches.reduce((sum, row) => sum + row.unvaluedLots, 0),
      reviewedCounts: branches.reduce((sum, row) => sum + row.reviewedCounts, 0),
      withinTolerance: branches.reduce((sum, row) => sum + row.withinTolerance, 0),
      expiryAlerts: branches.reduce((sum, row) => sum + row.expiryAlerts, 0),
      openExceptions: exceptions.reduce((sum, row) => sum + row._count._all, 0),
    },
  };
}

export async function readDirectorLocationEvidence(ctx: TenantContext, locationId: string) {
  const scope = { companyId: ctx.companyId, locationId };
  const location = await prisma.location.findFirst({
    where: { companyId: ctx.companyId, id: locationId }, select: { id: true, name: true },
  });
  if (!location) return null;
  const [stock, expiry, exceptions, counts] = await Promise.all([
    prisma.$queryRaw<Array<{ id: string; itemCode: string; itemName: string; lotNo: string; onHand: Prisma.Decimal; value: string | null }>>`
      SELECT ledger."id", item."code" AS "itemCode", item."name" AS "itemName", lot."lotNo", ledger."onHand",
        CASE WHEN cost.value <= ${MAX_FINITE_DECIMAL}::numeric THEN round(cost.value, 2)::text END AS value
      FROM "StockLedger" AS ledger
      JOIN "Item" AS item ON item."id" = ledger."itemId" AND item."companyId" = ledger."companyId"
      JOIN "Lot" AS lot ON lot."id" = ledger."lotId" AND lot."itemId" = item."id"
      CROSS JOIN LATERAL (SELECT ${recordedLotUnitCost(Prisma.sql`lot."attributes"`)} * ledger."onHand" AS value) AS cost
      WHERE ledger."companyId" = ${ctx.companyId} AND ledger."locationId" = ${locationId} AND ledger."onHand" > 0
      ORDER BY CASE WHEN cost.value <= ${MAX_FINITE_DECIMAL}::numeric THEN cost.value END DESC NULLS LAST,
        item."code", lot."lotNo", ledger."id"
      LIMIT ${EVIDENCE_LIMIT}
    `,
    prisma.expiryAlert.findMany({
      where: { ...scope, item: { companyId: ctx.companyId }, status: 'ACTIVE' },
      select: { id: true, item: { select: { code: true, name: true } }, expiryDate: true, lot: { select: { lotNo: true } } },
      orderBy: [{ expiryDate: 'asc' }, { id: 'asc' }], take: EVIDENCE_LIMIT,
    }),
    prisma.exceptionCase.findMany({
      where: { ...scope, ...visibleStudioTaskFilter(ctx.role), status: { in: [...OPEN_CASES] } },
      select: { id: true, title: true, status: true, priority: true, dueAt: true },
      orderBy: [{ dueAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }], take: EVIDENCE_LIMIT,
    }),
    prisma.stockCount.findMany({
      where: { ...scope, item: { companyId: ctx.companyId }, reviewStatus: { in: REVIEWED_COUNTS }, countDate: { gte: countSince() } },
      select: { id: true, item: { select: { code: true, name: true } }, physicalQty: true, bookQty: true, countDate: true, reviewStatus: true },
      orderBy: [{ countDate: 'desc' }, { id: 'asc' }], take: EVIDENCE_LIMIT,
    }),
  ]);
  return { location, stock, expiry, exceptions, counts, limitPerSection: EVIDENCE_LIMIT };
}
