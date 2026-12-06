import { estimateLotValue } from './expiry-board.js';
import type { CountAssignmentRecord, ItemRecord, StockLedgerRecord } from './repository.js';
import type { CountPriority } from './count-lifecycle.js';

export const ABC_CLASSES = ['A', 'B', 'C'] as const;
export type AbcClass = (typeof ABC_CLASSES)[number];
export type AbcValueSource = 'purchase' | 'qty_proxy' | 'mixed';

export const ABC_THRESHOLDS = { A: 0.8, B: 0.95 } as const;

export const ABC_CADENCE: Record<AbcClass, { abcClass: AbcClass; dueInDays: number; priority: CountPriority; label: string }> = {
  A: { abcClass: 'A', dueInDays: 7, priority: 'HIGH', label: 'Weekly' },
  B: { abcClass: 'B', dueInDays: 30, priority: 'NORMAL', label: 'Monthly' },
  C: { abcClass: 'C', dueInDays: 90, priority: 'LOW', label: 'Quarterly' },
};

export type CycleCountStockInput = {
  itemId: string;
  code: string;
  name: string;
  onHand: number;
  extendedValue: number;
  valueSource: AbcValueSource;
};

export type CycleCountPlanItem = CycleCountStockInput & {
  abcClass: AbcClass;
  share: number;
  cumulativeShare: number;
  dueInDays: number;
  priority: CountPriority;
  dueDate: string;
  assigned: boolean;
  /** When this item was last counted at this location (ISO), or null if never. */
  lastCountedAt: string | null;
  /** Whole days since the last count; null if never counted. */
  daysSinceCounted: number | null;
  /** Never counted, or last counted at least one cadence ago. */
  due: boolean;
  eligible: boolean;
};

export type CountTrigger = {
  itemId: string;
  code: string;
  lotId: string;
  reason: 'NEGATIVE_BALANCE' | 'OVER_RESERVED' | 'ZERO_BALANCE' | 'RECEIPT_DISCREPANCY';
  priority: CountPriority;
  onHand: number;
  reserved: number;
  message: string;
};

export type CycleCountPlan = {
  /** Event-driven counts the cadence would never pick: negative balances and stock promised beyond what is on hand. */
  triggers: CountTrigger[];
  locationId: string;
  generatedAt: string;
  totalValue: number;
  summary: Record<AbcClass, { count: number; eligible: number; assigned: number; onHand: number; value: number; dueInDays: number; priority: CountPriority }>;
  items: CycleCountPlanItem[];
};

function isAbcClass(value: string): value is AbcClass {
  return (ABC_CLASSES as readonly string[]).includes(value);
}

export function parseAbcClasses(value: unknown): AbcClass[] {
  if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) {
    return ['A'];
  }
  if (!Array.isArray(value)) {
    throw new Error('classes must be an array of A, B, or C.');
  }
  const selected = new Set(
    value
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim().toUpperCase())
      .filter(isAbcClass),
  );
  const classes = ABC_CLASSES.filter((abcClass) => selected.has(abcClass));
  if (classes.length === 0) {
    throw new Error('classes must include A, B, or C.');
  }
  return classes;
}

export function addDaysIso(now: Date, days: number): string {
  return new Date(now.getTime() + days * 86_400_000).toISOString();
}

export function classifyAbcClass(cumulativeBefore: number): AbcClass {
  if (cumulativeBefore < ABC_THRESHOLDS.A) return 'A';
  if (cumulativeBefore < ABC_THRESHOLDS.B) return 'B';
  return 'C';
}

export function classifyAbcItems(rows: Array<{ itemId: string; extendedValue: number; valueSource?: AbcValueSource }>): Map<string, { abcClass: AbcClass; share: number; cumulativeShare: number }> {
  const anyCosted = rows.some((row) => row.valueSource === 'purchase' || row.valueSource === 'mixed');
  // With costs available, an item that has none cannot be ranked by value: it is held in B.
  const unvalued = anyCosted ? rows.filter((row) => row.valueSource === 'qty_proxy') : [];
  const unvaluedIds = new Set(unvalued.map((row) => row.itemId));
  const ranked = rows.filter((row) => !unvaluedIds.has(row.itemId)).sort((left, right) => {
    if (right.extendedValue !== left.extendedValue) return right.extendedValue - left.extendedValue;
    return left.itemId.localeCompare(right.itemId);
  });
  const totalValue = ranked.reduce((sum, row) => sum + row.extendedValue, 0);
  const classified = new Map<string, { abcClass: AbcClass; share: number; cumulativeShare: number }>();
  let cumulative = 0;
  for (const row of ranked) {
    const abcClass = totalValue <= 0 ? 'C' : classifyAbcClass(cumulative / totalValue);
    cumulative += row.extendedValue;
    classified.set(row.itemId, {
      abcClass,
      share: totalValue <= 0 ? 0 : row.extendedValue / totalValue,
      cumulativeShare: totalValue <= 0 ? 0 : cumulative / totalValue,
    });
  }
  for (const row of unvalued) classified.set(row.itemId, { abcClass: 'B', share: 0, cumulativeShare: 0 });
  return classified;
}

/**
 * Value of each item's stock at this location, for ABC ranking.
 *
 * Audit P1-5: a lot with no recorded cost used to contribute its UNIT COUNT as if it
 * were rupees, so 10,000 cheap units without a cost outranked a costed item worth
 * far more, and the ranking mixed two incompatible units. Now, whenever ANY stock
 * here has a cost, value is currency only: uncosted stock contributes 0 to the
 * ranking (flagged `qty_proxy`) and `classifyAbcItems` places such items in class B
 * - unknown value is neither top priority nor ignorable. Only when nothing has a cost
 * is quantity used, uniformly, as the ranking unit.
 */
export function aggregateLocationStock(items: ItemRecord[], stock: StockLedgerRecord[]): CycleCountStockInput[] {
  const itemMap = new Map(items.map((item) => [item.id, item]));
  type Row = { itemId: string; lotId: string; onHand: number; costed: number | null };
  const rows: Row[] = [];
  for (const row of stock) {
    if (row.onHand <= 0) continue;
    const item = itemMap.get(row.itemId);
    if (!item) continue;
    const lot = item.lots.find((candidate) => candidate.id === row.lotId);
    rows.push({ itemId: row.itemId, lotId: row.lotId, onHand: row.onHand, costed: estimateLotValue(lot?.attributes, row.onHand) });
  }
  const anyCosted = rows.some((row) => row.costed !== null);

  const byItem = new Map<string, { onHand: number; extendedValue: number; sources: Set<Exclude<AbcValueSource, 'mixed'>> }>();
  for (const row of rows) {
    const source: Exclude<AbcValueSource, 'mixed'> = row.costed === null ? 'qty_proxy' : 'purchase';
    const value = row.costed ?? (anyCosted ? 0 : row.onHand);
    const current = byItem.get(row.itemId) ?? { onHand: 0, extendedValue: 0, sources: new Set() };
    current.onHand += row.onHand;
    current.extendedValue += value;
    current.sources.add(source);
    byItem.set(row.itemId, current);
  }

  return [...byItem.entries()]
    .map(([itemId, totals]) => {
      const item = itemMap.get(itemId)!;
      const valueSource: AbcValueSource = totals.sources.size > 1 ? 'mixed' : [...totals.sources][0] ?? 'qty_proxy';
      return {
        itemId,
        code: item.code,
        name: item.name,
        onHand: totals.onHand,
        extendedValue: totals.extendedValue,
        valueSource,
      };
    })
    .sort((left, right) => left.itemId.localeCompare(right.itemId));
}

/**
 * Value of each item for ABC ranking, by *usage* (annualised units sold x unit cost) instead of
 * stock value on hand (audit C-4). Stock-value ranking put an overstocked slow mover in class A
 * just because a lot of it happened to be sitting on the shelf, while a fast-turning item with
 * lean stock ranked lower - backwards for prioritising which items are worth counting most often.
 * Unit cost is the weighted average across the item's on-hand costed lots (same lot-cost source as
 * aggregateLocationStock). Same uncosted handling: whenever ANY item here has a cost, an uncosted
 * item contributes 0 (`qty_proxy`, held in class B by classifyAbcItems); with nothing costed at
 * all, units sold (annualised) is used uniformly as the ranking unit instead of on-hand quantity,
 * since this ranking is about usage, not what is sitting in stock.
 */
export function aggregateUsageValue(
  items: ItemRecord[],
  stock: StockLedgerRecord[],
  unitsSoldByItem: ReadonlyMap<string, number>,
  windowDays: number,
): CycleCountStockInput[] {
  const itemMap = new Map(items.map((item) => [item.id, item]));
  type Row = { itemId: string; lotId: string; onHand: number; costed: number | null };
  const rows: Row[] = [];
  for (const row of stock) {
    if (row.onHand <= 0) continue;
    const item = itemMap.get(row.itemId);
    if (!item) continue;
    const lot = item.lots.find((candidate) => candidate.id === row.lotId);
    rows.push({ itemId: row.itemId, lotId: row.lotId, onHand: row.onHand, costed: estimateLotValue(lot?.attributes, row.onHand) });
  }
  const anyCosted = rows.some((row) => row.costed !== null);

  const onHandByItem = new Map<string, number>();
  const costByItem = new Map<string, { onHand: number; value: number; anyCosted: boolean }>();
  for (const row of rows) {
    onHandByItem.set(row.itemId, (onHandByItem.get(row.itemId) ?? 0) + row.onHand);
    const entry = costByItem.get(row.itemId) ?? { onHand: 0, value: 0, anyCosted: false };
    entry.onHand += row.onHand;
    if (row.costed !== null) { entry.value += row.costed; entry.anyCosted = true; }
    costByItem.set(row.itemId, entry);
  }

  const annualize = 365 / Math.max(1, windowDays);
  const itemIds = new Set([...onHandByItem.keys(), ...unitsSoldByItem.keys()]);
  const out: CycleCountStockInput[] = [];
  for (const itemId of itemIds) {
    const onHand = onHandByItem.get(itemId) ?? 0;
    if (onHand <= 0) continue; // nothing physically here to count, regardless of past sales
    const item = itemMap.get(itemId);
    if (!item) continue;
    const sold = Math.max(0, unitsSoldByItem.get(itemId) ?? 0);
    const cost = costByItem.get(itemId);
    const unitCost = cost?.anyCosted && cost.onHand > 0 ? cost.value / cost.onHand : null;
    const valueSource: AbcValueSource = unitCost !== null ? 'purchase' : 'qty_proxy';
    const extendedValue = unitCost !== null ? sold * annualize * unitCost : anyCosted ? 0 : sold * annualize;
    out.push({ itemId, code: item.code, name: item.name, onHand, extendedValue, valueSource });
  }
  return out.sort((left, right) => left.itemId.localeCompare(right.itemId));
}

/**
 * Audit C-2: the ABC plan skips every on-hand <= 0 row, so the items MOST in need of a
 * count - a negative balance means the book is provably wrong - were invisible to it.
 * Process-triggered counts (cycle-counting framework): count on a negative balance
 * immediately, and when more is reserved than exists.
 */
export function buildCountTriggers(items: ItemRecord[], stock: StockLedgerRecord[], recentlySoldItemIds: ReadonlySet<string> = new Set(), recentDiscrepancyItemIds: ReadonlySet<string> = new Set()): CountTrigger[] {
  const itemMap = new Map(items.map((item) => [item.id, item]));
  const triggers: CountTrigger[] = [];
  for (const row of stock) {
    const item = itemMap.get(row.itemId);
    if (!item) continue;
    const reserved = Number((row as { reserved?: number }).reserved ?? 0);
    const base = { itemId: row.itemId, code: item.code, lotId: row.lotId, onHand: row.onHand, reserved };
    if (row.onHand < 0) {
      triggers.push({ ...base, reason: 'NEGATIVE_BALANCE', priority: 'HIGH', message: `${item.code} shows a negative balance (${row.onHand}) - the book is wrong; count it now.` });
    } else if (reserved > row.onHand + 1e-8) {
      triggers.push({ ...base, reason: 'OVER_RESERVED', priority: 'HIGH', message: `${item.code} has ${reserved} reserved but only ${row.onHand} on hand - verify the physical stock.` });
    }
  }
  // A receipt that came in damaged, short or in excess leaves the book and the shelf in doubt: count the item.
  for (const itemId of recentDiscrepancyItemIds) {
    const item = itemMap.get(itemId);
    const row = stock.find((entry) => entry.itemId === itemId);
    if (!item || !row || triggers.some((t) => t.itemId === itemId)) continue;
    const onHand = stock.filter((entry) => entry.itemId === itemId).reduce((sum, entry) => sum + entry.onHand, 0);
    triggers.push({ itemId, code: item.code, lotId: row.lotId, onHand, reserved: 0, reason: 'RECEIPT_DISCREPANCY', priority: 'HIGH', message: `${item.code} was received with damage, shortage or excess recently - count it to confirm the book.` });
  }
  // A zero balance on an item that is still selling is the classic phantom-inventory signal (the book says
  // empty, so nothing gets replenished or counted, while the shelf may hold stock). One trigger per item.
  const totals = new Map<string, number>();
  for (const row of stock) totals.set(row.itemId, (totals.get(row.itemId) ?? 0) + row.onHand);
  for (const [itemId, total] of totals) {
    const item = itemMap.get(itemId);
    if (!item || total !== 0 || !recentlySoldItemIds.has(itemId) || triggers.some((t) => t.itemId === itemId)) continue;
    triggers.push({ itemId, code: item.code, lotId: stock.find((row) => row.itemId === itemId)!.lotId, onHand: 0, reserved: 0, reason: 'ZERO_BALANCE', priority: 'NORMAL', message: `${item.code} shows zero stock but has sold recently - verify the shelf.` });
  }
  return triggers.sort((a, b) => a.onHand - b.onHand || a.code.localeCompare(b.code));
}

export function buildCycleCountPlan(input: {
  locationId: string;
  items: ItemRecord[];
  stock: StockLedgerRecord[];
  assignments: Array<Pick<CountAssignmentRecord, 'locationId' | 'itemId' | 'status'>>;
  /** Past counts, used to honour the cadence (an A item counted yesterday is not due again). */
  counts?: Array<{ itemId: string; locationId: string; createdAt: string }>;
  /** Items with sales at this location recently; enables the zero-balance trigger. */
  recentlySoldItemIds?: ReadonlySet<string>;
  /** Items received here with damaged/short/excess quantities recently; enables the receipt-discrepancy trigger. */
  recentDiscrepancyItemIds?: ReadonlySet<string>;
  /** Per-company override of ABC_CADENCE's days-between-counts (audit C-4); missing classes fall back to the default. */
  cadenceDays?: Partial<Record<AbcClass, number>>;
  /**
   * Units sold per item over `demandWindowDays` (audit C-4): when given, ABC ranks by annualised
   * usage value (aggregateUsageValue) instead of stock value on hand. Omit when no demand data is
   * available (e.g. no database) - the plan falls back to stock-value ranking rather than reporting
   * nothing.
   */
  unitsSoldByItem?: ReadonlyMap<string, number>;
  demandWindowDays?: number;
  now?: Date;
}): CycleCountPlan {
  const now = input.now ?? new Date();
  const dueInDaysFor = (abcClass: AbcClass) => input.cadenceDays?.[abcClass] ?? ABC_CADENCE[abcClass].dueInDays;
  const locationStock = input.stock.filter((row) => row.locationId === input.locationId);
  const aggregated = input.unitsSoldByItem
    ? aggregateUsageValue(input.items, locationStock, input.unitsSoldByItem, input.demandWindowDays ?? 90)
    : aggregateLocationStock(input.items, locationStock);
  const classified = classifyAbcItems(aggregated);
  const assignedItemIds = new Set(
    input.assignments
      .filter((assignment) => assignment.locationId === input.locationId && assignment.status === 'ASSIGNED')
      .map((assignment) => assignment.itemId),
  );

  const lastCounted = new Map<string, string>();
  for (const count of input.counts ?? []) {
    if (count.locationId !== input.locationId) continue;
    const previous = lastCounted.get(count.itemId);
    if (!previous || count.createdAt > previous) lastCounted.set(count.itemId, count.createdAt);
  }

  const planItems: CycleCountPlanItem[] = aggregated
    .map((row) => {
      const abc = classified.get(row.itemId)!;
      const cadence = ABC_CADENCE[abc.abcClass];
      const dueInDays = dueInDaysFor(abc.abcClass);
      const assigned = assignedItemIds.has(row.itemId);
      // Audit P1-6: eligibility used to be just "not currently assigned", so every A item
      // was eligible every day regardless of when it was last counted - the weekly/monthly/
      // quarterly cadence only set a due date on the assignment, it never gated one.
      const last = lastCounted.get(row.itemId) ?? null;
      const daysSince = last ? Math.floor((now.getTime() - Date.parse(last)) / 86_400_000) : null;
      const due = daysSince === null || daysSince >= dueInDays;
      return {
        ...row,
        abcClass: abc.abcClass,
        share: abc.share,
        cumulativeShare: abc.cumulativeShare,
        dueInDays,
        priority: cadence.priority,
        dueDate: addDaysIso(now, dueInDays),
        assigned,
        lastCountedAt: last,
        daysSinceCounted: daysSince,
        due,
        eligible: !assigned && due,
      };
    })
    .sort((left, right) => {
      if (right.extendedValue !== left.extendedValue) return right.extendedValue - left.extendedValue;
      return left.itemId.localeCompare(right.itemId);
    });

  const emptyClass = (abcClass: AbcClass) => ({
    count: 0,
    eligible: 0,
    assigned: 0,
    onHand: 0,
    value: 0,
    dueInDays: dueInDaysFor(abcClass),
    priority: ABC_CADENCE[abcClass].priority,
  });

  const summary: CycleCountPlan['summary'] = {
    A: emptyClass('A'),
    B: emptyClass('B'),
    C: emptyClass('C'),
  };

  for (const item of planItems) {
    const bucket = summary[item.abcClass];
    bucket.count += 1;
    bucket.onHand += item.onHand;
    bucket.value += item.extendedValue;
    if (item.assigned) bucket.assigned += 1;
    if (item.eligible) bucket.eligible += 1;
  }

  return {
    triggers: buildCountTriggers(input.items, locationStock, input.recentlySoldItemIds, input.recentDiscrepancyItemIds),
    locationId: input.locationId,
    generatedAt: now.toISOString(),
    totalValue: planItems.reduce((sum, item) => sum + item.extendedValue, 0),
    summary,
    items: planItems,
  };
}

export function selectEligibleCycleCountItems(
  items: CycleCountPlanItem[],
  options: { classes?: AbcClass[]; itemIds?: string[] },
): CycleCountPlanItem[] {
  const classSet = new Set(options.classes ?? ['A']);
  const idSet = options.itemIds && options.itemIds.length > 0 ? new Set(options.itemIds) : null;
  return items.filter((item) => item.eligible && classSet.has(item.abcClass) && (!idSet || idSet.has(item.itemId)));
}

export function cycleCountInstructions(abcClass: AbcClass): string {
  const cadence = ABC_CADENCE[abcClass];
  return `ABC cycle count · class ${abcClass} · ${cadence.label.toLowerCase()}`;
}
