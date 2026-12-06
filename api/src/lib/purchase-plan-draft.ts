import { Prisma } from '@prisma/client';
import { rememberPersistedAudit } from './audit.js';
import { prisma } from './db.js';
import { decimalsToNumbers } from './decimal-json.js';
import { newDocumentNumber } from './document-number.js';
import { DomainError } from './errors.js';
import { findOrderableItemDetails } from './repositories/item-repository.js';
import { canOrderFrom } from './supplier-master.js';
import type { TenantContext } from './tenant-context.js';

type DraftGroup = {
  supplierId: string;
  lines: { itemId: string; quantity: number; unitCost: number }[];
};

export async function createPurchasePlanDrafts(ctx: TenantContext, locationId: string, groups: DraftGroup[]) {
  const { companyId } = ctx;
  const supplierIds = [...new Set(groups.map(({ supplierId }) => supplierId))];
  const itemIds = [...new Set(groups.flatMap(({ lines }) => lines.map(({ itemId }) => itemId)))];
  const result = await prisma.$transaction(async (db) => {
    const [location, suppliers, items] = await Promise.all([
      db.location.findFirst({ where: { id: locationId, companyId }, select: { id: true } }),
      db.supplier.findMany({
        where: { companyId, id: { in: supplierIds } },
        select: { id: true, name: true, status: true, leadTimeDays: true },
      }),
      findOrderableItemDetails(ctx, itemIds, db),
    ]);
    if (!location) throw new DomainError('NOT_FOUND', 'Location not found.');
    if (suppliers.length !== supplierIds.length) throw new DomainError('NOT_FOUND', 'Supplier not found.');
    if (items.length !== itemIds.length) throw new DomainError('NOT_FOUND', 'A purchase item was not found.');
    const blockedSupplier = suppliers.find(({ status }) => !canOrderFrom(status));
    if (blockedSupplier) throw new DomainError('CONFLICT', `${blockedSupplier.name} cannot receive new purchase orders.`);
    const inactiveItem = items.find(({ status }) => status !== 'ACTIVE');
    if (inactiveItem) throw new DomainError('CONFLICT', `Item ${inactiveItem.code} is inactive and cannot be ordered.`);

    const suppliersById = new Map(suppliers.map((supplier) => [supplier.id, supplier]));
    const purchaseOrders = [];
    const audits = [];
    for (const { supplierId, lines } of groups) {
      const leadTimeDays = suppliersById.get(supplierId)?.leadTimeDays;
      const purchaseOrder = await db.purchaseOrder.create({
        data: {
          number: newDocumentNumber('PO'), supplierId, locationId, createdById: ctx.userId, companyId,
          expectedAt: leadTimeDays ? new Date(Date.now() + leadTimeDays * 86_400_000) : null,
          notes: 'Drafted from the purchase plan.',
          totalAmount: lines.reduce((total, line) => total.plus(new Prisma.Decimal(line.quantity).times(line.unitCost)), new Prisma.Decimal(0)),
          lines: { create: lines },
        },
        include: { supplier: true, lines: { include: { item: true } } },
      });
      const metadata = { lines: lines.length };
      const audit = await db.auditLog.create({ data: {
        actorId: ctx.userId, actorRole: ctx.role, action: 'PURCHASE_ORDER_DRAFTED_FROM_PLAN',
        entityType: 'PurchaseOrder', entityId: purchaseOrder.id, metadata,
      } });
      purchaseOrders.push(purchaseOrder);
      audits.push({ ...audit, metadata, createdAt: audit.createdAt.toISOString() });
    }
    return { purchaseOrders, audits };
  });
  result.audits.forEach(rememberPersistedAudit);
  return decimalsToNumbers(result.purchaseOrders);
}
