import { prisma } from '../db.js';
import type { Prisma } from '@prisma/client';
import { parseAssignedLocations } from '../persistence.js';
import type { TenantContext } from '../tenant-context.js';

export async function readPurchaserLocationIds(ctx: TenantContext, action: 'VIEW' | 'CREATE' | 'EDIT' | 'APPROVE', db: Prisma.TransactionClient = prisma): Promise<string[]> {
  const [user, overrides] = await Promise.all([
    db.user.findFirst({
      where: { id: ctx.userId, companyId: ctx.companyId, role: 'PURCHASER', status: 'ACTIVE' },
      select: { assignedLocations: true },
    }),
    db.userPermission.findMany({
      where: { userId: ctx.userId, permission: { module: 'PURCHASE', action: { in: ['VIEW', action] } },
        OR: [{ denied: true }, { allowed: false }] },
      select: { scopeId: true },
    }),
  ]);
  if (!user || overrides.some(({ scopeId }) => scopeId === null)) return [];
  const denied = new Set(overrides.map(({ scopeId }) => scopeId));
  const locations = await db.location.findMany({
    where: { companyId: ctx.companyId, id: { in: parseAssignedLocations(user.assignedLocations).filter((id) => !denied.has(id)) } },
    select: { id: true },
  });
  return locations.map(({ id }) => id);
}

const REQUEST_LIMIT = 25;

export async function readPurchaserWorkspace(ctx: TenantContext, locationIds: string[]) {
  const { companyId } = ctx;
  const [locations, requests] = await Promise.all([
    prisma.location.findMany({
      where: { companyId, id: { in: locationIds } },
      select: { id: true, name: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }),
    prisma.transfer.findMany({
      where: { companyId, destinationLocationId: { in: locationIds }, sourceLocation: { companyId }, status: 'REQUESTED' },
      select: { id: true, destinationLocationId: true, sourceLocation: { select: { name: true } },
        createdAt: true, _count: { select: { lines: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: REQUEST_LIMIT + 1,
    }),
  ]);
  return {
    locations,
    branchRequests: requests.slice(0, REQUEST_LIMIT).map((request) => ({
      id: request.id, destinationLocationId: request.destinationLocationId, sourceName: request.sourceLocation.name,
      createdAt: request.createdAt.toISOString(), lines: request._count.lines,
    })),
    moreBranchRequests: requests.length > REQUEST_LIMIT,
  };
}
