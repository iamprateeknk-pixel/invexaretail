import { buildCycleCountPlan } from './abc-cycle-count.js';
import { readCycleCountCadence } from './cycle-count-cadence.js';
import { loadCycleCountFacts } from './repositories/cycle-count-repository.js';
import { listStockedItemsAtLocation } from './repositories/item-repository.js';
import { listRecentMovements, listStockForLocation } from './repositories/stock-repository.js';
import { signedSalesQty } from './sales-demand.js';
import type { TenantContext } from './tenant-context.js';

const DEMAND_WINDOW_DAYS = 90;
const DAY_MS = 86_400_000;

export async function cycleCountPlanForLocation(ctx: TenantContext, locationId: string, now = new Date()) {
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const since = daysAgo(DEMAND_WINDOW_DAYS);
  const recent = daysAgo(30).toISOString();
  const [items, stock, journal, facts, cadenceDays] = await Promise.all([
    listStockedItemsAtLocation(ctx, locationId),
    listStockForLocation(ctx, locationId),
    listRecentMovements(ctx, { locationId, movementTypes: ['SALES_DEDUCTION', 'SALES_RETURN'], since }),
    loadCycleCountFacts(ctx, locationId, since, daysAgo(14)),
    readCycleCountCadence(ctx),
  ]);
  const unitsSoldByItem = new Map<string, number>();
  const recentlySoldItemIds = new Set<string>();
  const addDemand = (itemId: string, type: string, qty: number) =>
    unitsSoldByItem.set(itemId, (unitsSoldByItem.get(itemId) ?? 0) + signedSalesQty(type, qty));
  for (const movement of journal) {
    addDemand(movement.itemId, movement.movementType, movement.qtyDelta);
    if (movement.movementType === 'SALES_DEDUCTION' && movement.timestamp >= recent) recentlySoldItemIds.add(movement.itemId);
  }
  for (const movement of facts.importedSales) {
    if (['SALE_OUT', 'SALES_RETURN'].includes(movement.movementType)) {
      addDemand(movement.itemId, movement.movementType, movement.qtyDelta);
    }
    if (movement.qtyDelta < 0 && movement.transactionAt >= recent) recentlySoldItemIds.add(movement.itemId);
  }

  return buildCycleCountPlan({
    locationId,
    items,
    stock,
    assignments: facts.assignments,
    counts: facts.counts,
    cadenceDays,
    // Locations with no recent sales fall back to ranking by stock value.
    ...(unitsSoldByItem.size > 0 ? { unitsSoldByItem, demandWindowDays: DEMAND_WINDOW_DAYS } : {}),
    recentlySoldItemIds,
    recentDiscrepancyItemIds: new Set(facts.discrepancies.map((line) => line.itemId)),
    now,
  });
}
