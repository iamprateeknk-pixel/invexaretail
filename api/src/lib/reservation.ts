import { prisma, executeRaw, queryRaw } from './db.js';
import { databaseEnabled } from './persistence.js';
import { DomainError, newTraceId } from './errors.js';
import { recordOutboxEventInTransaction, publishEvent } from './event-bus.js';
import type { Prisma } from '@prisma/client';

// Blueprint section 7.2 (inventory state model) + §9 (Store Replenishment &
// Transfers): "Available = On Hand - Reserved". Today `StockLedger.reserved`
// exists in the schema but nothing ever writes to it, so two concurrent
// transfer requests against the same low-stock lot can both be created -
// only the pick step later discovers the shortfall, one transfer at a time.
// This closes that gap at the point it actually happens: reserve on
// request, release on the transfer reaching any terminal state.
//
// Week 7 correction: the previous version of this file did a Prisma
// `findUnique` read, checked availability in application code, then a
// separate `update({ increment })` - all inside one `$transaction`, which
// sounds safe but is not: under Postgres's default READ COMMITTED
// isolation, two concurrent transactions can each read the same `reserved`
// value before either commits, so both can pass the availability check and
// both increment - the exact oversubscription bug this module exists to
// prevent. `version` was bumped on write but never compared on read, so it
// was decorative.
//
// Fixed by making the check and the write the same atomic statement: a
// single conditional `UPDATE ... WHERE (onHand - reserved) >= quantity`.
// Postgres evaluates and applies this under the row's own write lock, so a
// second concurrent statement for the same row physically cannot see the
// first's pre-update value - it either serializes after (and re-evaluates
// the condition against the now-larger `reserved`) or is the one that fails
// the WHERE clause. No `SELECT ... FOR UPDATE` is needed because there is
// no read-decide-write gap left to lock across.

export class InsufficientStockError extends DomainError {
  constructor(message: string, traceId?: string) {
    super('INSUFFICIENT_STOCK', message, traceId);
    this.name = 'InsufficientStockError';
  }
}

export type ReserveLine = { itemId: string; lotId: string; locationId: string; quantity: number };

function orderReserveLines(lines: ReserveLine[]) {
  return [...lines].sort((a, b) =>
    [a.itemId, a.lotId, a.locationId].join('\u0000').localeCompare([b.itemId, b.lotId, b.locationId].join('\u0000')));
}

export type ReserveOptions = {
  // Required since Phase 3 (R3): the reservation UPDATE/SELECT are
  // company-scoped, so a caller that cannot name its company cannot
  // reserve - before this, the field existed but was never used in SQL.
  companyId: string;
  tenantId?: string;
  actorId?: string;
  requestId?: string;
  traceId?: string;
};

/**
 * Atomically reserves every line or none of them. Lines are processed in a
 * stable sort order (itemId, lotId, locationId) so that two requests
 * reserving an overlapping set of lines always take their row-level locks
 * in the same order and cannot deadlock each other. Each line's check and
 * increment is one conditional `UPDATE`, so no two concurrent callers can
 * ever both succeed against the same over-committed row - the failing side
 * throws and the whole transaction (including any lines already updated in
 * this same call) rolls back, so a partial reservation is never left
 * behind. DB-backed only: memory-mode deployments are single-process
 * demo/dev use and have no real concurrent requests to race.
 */
export async function reserveStockForTransfer(lines: ReserveLine[], options: ReserveOptions): Promise<void> {
  if (!databaseEnabled || !lines.length) return;
  const traceId = options.traceId ?? newTraceId();
  const ordered = orderReserveLines(lines);

  await prisma.$transaction(async (tx) => {
    for (const line of ordered) {
      const affected = await executeRaw(
        tx,
        `UPDATE "StockLedger"
         SET reserved = reserved + ?, version = version + 1
         WHERE "itemId" = ? AND "lotId" = ? AND "locationId" = ?
           AND "companyId" = ?
           AND ("onHand" - reserved) >= ?`,
        line.quantity,
        line.itemId,
        line.lotId,
        line.locationId,
        options.companyId,
        line.quantity,
      );
      if (affected === 0) {
        const [existing] = await queryRaw<Array<{ onHand: number; reserved: number }>>(
          tx,
          `SELECT "onHand"::float8 AS "onHand", reserved::float8 AS reserved FROM "StockLedger" WHERE "itemId" = ? AND "lotId" = ? AND "locationId" = ? AND "companyId" = ?`,
          line.itemId,
          line.lotId,
          line.locationId,
          options.companyId,
        );
        const available = existing ? existing.onHand - existing.reserved : 0;
        throw new InsufficientStockError(
          `Only ${Math.max(0, available)} units are available for lot ${line.lotId} at this location - ${line.quantity} were requested.`,
          traceId,
        );
      }
    }

    if (options.companyId) {
      await recordOutboxEventInTransaction(tx, {
        topic: 'stock.changed',
        companyId: options.companyId,
        locationIds: [...new Set(ordered.map((l) => l.locationId))],
        actorId: options.actorId,
        requestId: options.requestId,
      });
    }
  });

  if (options.companyId) {
    publishEvent({
      topic: 'stock.changed',
      companyId: options.companyId,
      locationIds: [...new Set(ordered.map((l) => l.locationId))],
      actorId: options.actorId,
      requestId: options.requestId,
    });
  }
}

/**
 * Releases previously reserved quantity when a transfer reaches a terminal
 * state (confirmed, cancelled, rejected, closed). Never throws and clamps
 * at zero via the same single conditional-`UPDATE` shape as the reserve
 * path (no read-decide-write gap): a reservation-bookkeeping failure or
 * drift must not block the status change it is cleaning up after, and the
 * physical stock movement (if any) has already been posted elsewhere by
 * the time this runs.
 */
export async function releaseReservedStock(lines: ReserveLine[], options: { companyId: string }): Promise<void> {
  if (!databaseEnabled || !lines.length) return;
  for (const line of lines) {
    try {
      await executeRaw(
        prisma,
        `UPDATE "StockLedger"
         SET reserved = GREATEST(0, reserved - ?), version = version + 1
         WHERE "itemId" = ? AND "lotId" = ? AND "locationId" = ? AND "companyId" = ?`,
        line.quantity,
        line.itemId,
        line.lotId,
        line.locationId,
        options.companyId,
      );
    } catch (error) {
      console.error('releaseReservedStock failed (non-blocking):', error instanceof Error ? error.message : error);
    }
  }
}

/** Caller holds the request lock and has verified that the lines were reserved. */
export async function releaseReservedStockInTransaction(tx: Prisma.TransactionClient, companyId: string, lines: ReserveLine[]) {
  for (const line of orderReserveLines(lines)) {
    const affected = await executeRaw(tx,
      `UPDATE "StockLedger" SET reserved = reserved - ?, version = version + 1
       WHERE "itemId" = ? AND "lotId" = ? AND "locationId" = ? AND "companyId" = ? AND reserved >= ?`,
      line.quantity, line.itemId, line.lotId, line.locationId, companyId, line.quantity);
    if (affected !== 1) throw new DomainError('CONFLICT', 'The source reservation changed. Ask inventory control to reconcile it before rejecting this request.');
  }
}

export const TERMINAL_TRANSFER_STATUSES = ['CONFIRMED', 'REJECTED', 'CANCELLED', 'CLOSED'] as const;
