import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { RECEIVABLE_PO_STATUSES } from '../po-lifecycle.js';
import { localDateString } from '../stock-take-campaign.js';
import type { TenantContext } from '../tenant-context.js';
import { companyTimezone } from '../timezone-context.js';

const WINDOW_DAYS = 30;
const PER_GROUP_LIMIT = 25;
const DELIVERY_FIELDS = {
  id: true, number: true, expectedAt: true, status: true, locationId: true,
  supplier: { select: { name: true } },
} satisfies Prisma.PurchaseOrderSelect;

export async function readPurchaseDeliveries(ctx: TenantContext, locationId?: string, allowedLocations?: string[], now = new Date()) {
  const { companyId } = ctx;
  const locations = await prisma.location.findMany({
    where: { companyId, ...(allowedLocations ? { id: { in: allowedLocations } } : {}), ...(locationId ? { AND: { id: locationId } } : {}) },
    select: { id: true, name: true },
  });
  if (locationId && locations.length === 0) return null;
  const locationNames = new Map(locations.map(({ id, name }) => [id, name]));
  const scope: Prisma.PurchaseOrderWhereInput = {
    companyId, locationId: { in: [...locationNames.keys()] },
    supplier: { companyId }, status: { in: [...RECEIVABLE_PO_STATUSES] },
  };
  const today = localDateString(now, companyTimezone(companyId));
  // Purchase dates entered as YYYY-MM-DD are stored at midnight UTC. Compare
  // those date keys with the company's calendar day, regardless of viewer zone.
  const start = new Date(`${today}T00:00:00.000Z`);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + WINDOW_DAYS);
  const read = (expectedAt: Prisma.PurchaseOrderWhereInput['expectedAt'], orderBy: Prisma.PurchaseOrderOrderByWithRelationInput[]) =>
    prisma.purchaseOrder.findMany({
      where: { ...scope, expectedAt, companyId }, select: DELIVERY_FIELDS,
      orderBy, take: PER_GROUP_LIMIT + 1,
    });
  const [overdue, scheduled, unscheduled] = await prisma.$transaction([
    read({ lt: start }, [{ expectedAt: 'asc' }, { id: 'asc' }]),
    read({ gte: start, lt: end }, [{ expectedAt: 'asc' }, { id: 'asc' }]),
    read(null, [{ createdAt: 'desc' }, { id: 'asc' }]),
  ], { isolationLevel: 'RepeatableRead' });
  function group(rows: typeof scheduled) {
    return {
      more: rows.length > PER_GROUP_LIMIT,
      orders: rows.slice(0, PER_GROUP_LIMIT).map(({ id, number, locationId, status, expectedAt, supplier }) => ({
        id, number, location: locationNames.get(locationId) ?? locationId, supplier: supplier.name, status,
        expectedDate: expectedAt?.toISOString().slice(0, 10) ?? null,
      })),
    };
  }
  return {
    today, through: new Date(end.getTime() - 86_400_000).toISOString().slice(0, 10),
    limitPerGroup: PER_GROUP_LIMIT,
    overdue: group(overdue), scheduled: group(scheduled), unscheduled: group(unscheduled),
  };
}
