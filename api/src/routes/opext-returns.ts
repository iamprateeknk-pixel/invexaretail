// Returns/RMA routes for operations-extension (Phase 4): extracted
// verbatim from operations-extension.ts; the composer mounts this
// router at the cluster's original position.
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { prisma, queryRaw } from '../lib/db.js';
import { recordAudit, rememberPersistedAudit } from '../lib/audit.js';
import { DomainError, isDomainError, sendError, statusForErrorCode } from '../lib/errors.js';
import { parseBody } from '../lib/validate.js';
import { returnCreateSchema, returnDispositionSchema, returnRefundSchema } from '../lib/validation-schemas.js';
import { databaseEnabled, persistAudit } from '../lib/persistence.js';
import { ensureLotRecord, listItems } from '../lib/repository.js';
import { createExceptionCase } from '../lib/exceptions.js';
import { expireStaleReservations, retryBackorderedOrders, retryBackorderAllocation } from '../lib/orders.js';
import { listMemoryQcTemplates, listMemoryQcInspections, findTemplateForCategory } from '../lib/qc-inspection.js';
import { canCloseReturn, isPendingDisposition, nextReturnStatus, parseRefundDecision, planReturnLine, validateReturnLines, PENDING_INSPECTION, QC_FAILED, type ReturnAction } from '../lib/returns-rma.js';
import { transitionReturnStatus } from '../lib/domain-policies.js';
import { verdictForLine, type InspectionLike } from '../lib/qc-gate.js';
import { DEFAULT_COMPANY_ID } from '../lib/saas/tenant-scope.js';
import { postInventoryMovementInTransaction } from '../lib/inventory-posting-service.js';
import { tenantContextOf, canAccessLocation, requireAdmin, requirePacker } from './opext-shared.js';

const router = Router();

// Blueprint "Returns/RMA: a formal customer-return/RMA/inspection flow" -
// additive on top of Order/OrderLine, same as pack/ship above. Status
// moves through lib/returns-rma.ts's state machine; only a RECEIVE action
// on a RESTOCK-disposition line ever posts stock back onto the ledger.
router.post('/orders/:id/returns', async (req, res) => {
  if (!requirePacker(req, res)) return;
  const order = await prisma.order.findFirst({ where: { id: req.params.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID }, include: { lines: true } });
  if (!order) return sendError(res, 404, 'NOT_FOUND', 'Order not found.');
  if (!canAccessLocation(req, order.fulfillmentLocationId)) return sendError(res, 403, 'FORBIDDEN', 'Location access denied.');

  // Shape validation runs here, after the packer/404/location guards
  // above; the per-line quantity caps stay in the transaction below.
  if (parseBody(req, res, returnCreateSchema) === null) return;
  const requestedLines = Array.isArray(req.body.lines) ? req.body.lines : [];
  const orderLinesById = new Map(order.lines.map((line) => [line.id, line]));
  // Merge duplicate orderLineIds within the request itself before any cap
  // is checked: validated entry-by-entry, two lines of 3 against a
  // fulfilled quantity of 5 would each "pass" while totalling 6 - the
  // returns flow would invent stock that was never shipped.
  const requestedQtyByLine = new Map<string, number>();
  for (const line of requestedLines as Array<{ orderLineId?: string; quantity?: number }>) {
    const orderLineId = String(line?.orderLineId || '');
    if (!orderLinesById.has(orderLineId)) continue;
    requestedQtyByLine.set(orderLineId, (requestedQtyByLine.get(orderLineId) ?? 0) + Number(line?.quantity));
  }

  // Read-totals -> validate -> create runs as one transaction, serialized
  // per order: under READ COMMITTED two concurrent creates could otherwise
  // each read the same already-returned totals, both pass, and over-return
  // (the read-decide-write gap lib/reservation.ts documents). Locking the
  // parent order row FOR UPDATE makes the second create wait for the first
  // to commit, after which its totals read sees the new return lines.
  const result = await prisma.$transaction(async (tx) => {
    await queryRaw(tx, 'SELECT "id" FROM "Order" WHERE "id" = ? AND "companyId" = ? FOR UPDATE', order.id, order.companyId);
    const existingReturns = await tx.returnLine.findMany({
      where: { orderLine: { orderId: order.id } },
      select: { orderLineId: true, quantity: true },
    });
    const alreadyReturnedByLine = new Map<string, number>();
    for (const line of existingReturns) {
      alreadyReturnedByLine.set(line.orderLineId, (alreadyReturnedByLine.get(line.orderLineId) ?? 0) + Number(line.quantity));
    }
    const validationInput = [...requestedQtyByLine.entries()].map(([orderLineId, quantity]) => {
      const orderLine = orderLinesById.get(orderLineId)!;
      return {
        orderLineId,
        quantity,
        fulfilledQty: orderLine.fulfilledQty == null ? 0 : Number(orderLine.fulfilledQty),
        alreadyReturnedQty: alreadyReturnedByLine.get(orderLineId) ?? 0,
      };
    });
    const validation = validateReturnLines(validationInput);
    if (!validation.ok) return { ok: false as const, errors: validation.errors };
    const created = await tx.returnRequest.create({
      data: {
        orderId: order.id,
        reason: typeof req.body.reason === 'string' ? req.body.reason : null,
        createdById: req.user!.id,
        companyId: req.companyId ?? DEFAULT_COMPANY_ID,
        lines: {
          create: validationInput.map((line) => ({
            orderLineId: line.orderLineId,
            itemId: orderLinesById.get(line.orderLineId)!.itemId,
            quantity: line.quantity,
          })),
        },
      },
      include: { lines: true },
    });
    return { ok: true as const, returnRequest: created };
  });
  if (!result.ok) {
    // The per-line messages stay under their legacy `errors` key, not
    // duplicated into `details` — same array the route always returned.
    return sendError(res, 400, 'VALIDATION_FAILED', 'Invalid return lines.', { errors: result.errors });
  }
  const returnRequest = result.returnRequest;
  await persistAudit(recordAudit({
    actorId: req.user!.id, actorRole: req.user!.role, action: 'RETURN_REQUESTED',
    entityType: 'ReturnRequest', entityId: returnRequest.id, metadata: { orderId: order.id, lines: returnRequest.lines.length },
  }));
  return res.status(201).json({ returnRequest });
});

router.get('/orders/:id/returns', async (req, res) => {
  if (!requirePacker(req, res)) return;
  const order = await prisma.order.findFirst({ where: { id: req.params.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID } });
  if (!order) return sendError(res, 404, 'NOT_FOUND', 'Order not found.');
  if (!canAccessLocation(req, order.fulfillmentLocationId)) return sendError(res, 403, 'FORBIDDEN', 'Location access denied.');
  const returnRequests = await prisma.returnRequest.findMany({ where: { orderId: order.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID }, include: { lines: true }, orderBy: { createdAt: 'desc' } });
  return res.json({ returnRequests });
});

// Blueprint v4 §24: what QC says about a returned line, and whether QC applies.
async function returnQcContext(companyId: string, returnRequestId: string, itemIds: string[]) {
  const { listMemoryQcTemplates, listMemoryQcInspections } = await import('../lib/qc-inspection.js');
  const templates: Array<{ id: string; category: string | null; active: boolean }> = databaseEnabled
    ? await prisma.qcChecklistTemplate.findMany({ where: { active: true, createdBy: { companyId } } }).catch(() => listMemoryQcTemplates().filter((row) => row.active))
    : listMemoryQcTemplates().filter((row) => row.active);
  const inspections: InspectionLike[] = databaseEnabled
    ? await prisma.qcInspection.findMany({ where: { sourceDocument: returnRequestId, inspectedBy: { companyId } } }).catch(() => [])
    : listMemoryQcInspections().filter((row) => row.sourceDocument === returnRequestId);
  const categories = new Map<string, string | null>();
  if (databaseEnabled && itemIds.length) {
    for (const row of await prisma.item.findMany({ where: { id: { in: itemIds }, companyId }, select: { id: true, category: true } })) categories.set(row.id, row.category ?? null);
  } else {
    for (const item of listItems()) categories.set(item.id, item.category ?? null);
  }
  return {
    qcRequired: (itemId: string) => findTemplateForCategory(templates, categories.get(itemId) ?? null) !== null,
    verdict: (itemId: string, lineId: string) => verdictForLine(inspections, { itemId, lineId }),
  };
}

async function returnLot(returnRequestId: string, itemId: string) {
  const lotNo = `RMA-${returnRequestId}`;
  const lot = await prisma.lot.upsert({
    where: { itemId_lotNo: { itemId, lotNo } },
    update: {},
    create: { itemId, lotNo, attributes: { source: 'return', returnRequestId } },
  });
  try {
    ensureLotRecord(itemId, lotNo, null, { source: 'return' }, lot.id);
  } catch {
    // Item may not be in the in-memory catalogue during isolated tests.
  }
  return lot;
}

router.patch('/returns/:id/status', async (req, res) => {
  if (!requirePacker(req, res)) return;
  const returnRequest = await prisma.returnRequest.findFirst({ where: { id: req.params.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID }, include: { lines: true, order: true } });
  if (!returnRequest) return sendError(res, 404, 'NOT_FOUND', 'Return request not found.');
  if (!canAccessLocation(req, returnRequest.order.fulfillmentLocationId)) return sendError(res, 403, 'FORBIDDEN', 'Location access denied.');

  const action = String(req.body.action || '') as ReturnAction;
  const nextStatus = nextReturnStatus(returnRequest.status as never, action);
  if (!nextStatus) return sendError(res, 409, 'INVALID_TRANSITION', `Cannot apply action ${action} to a return in status ${returnRequest.status}.`);

  const locationId = returnRequest.order.fulfillmentLocationId;
  if (action === 'CLOSE') {
    const closable = canCloseReturn(returnRequest.lines);
    if ('message' in closable) return sendError(res, 409, 'INVALID_TRANSITION', closable.message);
  }

  if (action === 'RECEIVE') {
    const dispositions = req.body.dispositions && typeof req.body.dispositions === 'object' ? req.body.dispositions as Record<string, string> : {};
    const qc = await returnQcContext(returnRequest.companyId, returnRequest.id, returnRequest.lines.map((line) => line.itemId));
    // Decide every line before touching stock, so one bad line cannot leave the return half-received.
    const plans = [];
    for (const line of returnRequest.lines) {
      const plan = planReturnLine({ requested: dispositions[line.id], qcRequired: qc.qcRequired(line.itemId), verdict: qc.verdict(line.itemId, line.id) });
      if ('message' in plan) return sendError(res, 400, 'VALIDATION_FAILED', plan.message, { lineId: line.id });
      plans.push({ line, plan });
    }
    for (const { line, plan } of plans) {
      const lot = await returnLot(returnRequest.id, line.itemId);
      // One transaction per line, claimed on the line itself: the attempt
      // that flips disposition from null performs this line's stock
      // effects, atomically with them. A retry after a mid-loop crash
      // finds the lines it already received claimed and skips their stock
      // effects entirely - the RESTOCK leg was already retry-safe via the
      // poster's idempotency key, but the HOLD leg re-incremented
      // quarantine and opened a duplicate exception case on every retry.
      const claimed = await prisma.$transaction(async (tx) => {
        const claim = await tx.returnLine.updateMany({
          where: { id: line.id, disposition: null },
          data: { disposition: plan.disposition },
        });
        if (claim.count === 0) return false;
        if (plan.action === 'RESTOCK') {
          await postInventoryMovementInTransaction(tx, {
            tenant: tenantContextOf(req), itemId: line.itemId, lotId: lot.id, locationId,
            movementType: 'SALES_RETURN', qtyDelta: line.quantity,
            idempotencyKey: `return-restock:${returnRequest.id}:${line.id}`,
            reason: 'Customer return restocked after inspection', sourceDocument: returnRequest.id, sourceLineId: line.id, correlationId: returnRequest.orderId,
          });
          // Phase 5 step 14: the canonical posting above is the stock
          // write; the snapshot mirror that followed it is retired (this
          // router is database-only - returns have no memory-mode flow).
        } else if (plan.action === 'HOLD') {
          // Physically back in the building but not sellable: quarantine until a disposition is decided.
          await tx.stockLedger.upsert({
            where: { companyId_itemId_lotId_locationId: { companyId: returnRequest.companyId, itemId: line.itemId, lotId: lot.id, locationId } },
            update: { quarantine: { increment: line.quantity }, version: { increment: 1 } },
            create: { companyId: returnRequest.companyId, itemId: line.itemId, lotId: lot.id, locationId, onHand: 0, quarantine: line.quantity, version: 1 },
          });
        }
        return true;
      });
      if (!claimed) continue;
      if (plan.action === 'HOLD') {
        void createExceptionCase({
          type: plan.disposition === 'QC_FAILED' ? 'QC_FAIL' : 'QUARANTINE',
          title: plan.disposition === 'QC_FAILED' ? 'Returned goods failed QC' : 'Returned goods awaiting inspection',
          description: plan.note ?? null,
          itemId: line.itemId, lotId: lot.id, locationId, quantity: line.quantity,
          sourceDocument: returnRequest.id, sourceLineId: line.id, reportedById: req.user!.id,
          companyId: returnRequest.companyId,
        });
      }
      await persistAudit(recordAudit({
        actorId: req.user!.id, actorRole: req.user!.role, action: 'RETURN_LINE_RECEIVED',
        entityType: 'ReturnRequest', entityId: returnRequest.id, metadata: { lineId: line.id, quantity: line.quantity, disposition: plan.disposition },
      }));
    }
  }

  const updated = await transitionReturnStatus({
    entityId: returnRequest.id,
    companyId: req.companyId ?? DEFAULT_COMPANY_ID,
    action,
    actorId: req.user!.id,
    actorRole: req.user!.role,
  });
  await persistAudit(recordAudit({
    actorId: req.user!.id, actorRole: req.user!.role, action: `RETURN_${action}`,
    entityType: 'ReturnRequest', entityId: returnRequest.id, metadata: { orderId: returnRequest.orderId, status: nextStatus },
  }));
  return res.json({ returnRequest: updated });
});

// Decide a held line: restock (needs a passing QC where QC applies), scrap, or send back to the vendor.
router.post('/returns/:id/lines/:lineId/disposition', async (req, res) => {
  if (!requirePacker(req, res)) return;
  const returnRequest = await prisma.returnRequest.findFirst({ where: { id: req.params.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID }, include: { lines: true, order: true } });
  if (!returnRequest) return sendError(res, 404, 'NOT_FOUND', 'Return request not found.');
  if (!canAccessLocation(req, returnRequest.order.fulfillmentLocationId)) return sendError(res, 403, 'FORBIDDEN', 'Location access denied.');
  if (returnRequest.status !== 'RECEIVED') return sendError(res, 409, 'INVALID_TRANSITION', 'Only a received return can have its lines disposed.');
  const line = returnRequest.lines.find((row) => row.id === req.params.lineId);
  if (!line) return sendError(res, 404, 'NOT_FOUND', 'Return line was not found.');
  if (!isPendingDisposition(line.disposition)) return sendError(res, 409, 'CONFLICT', `This line was already dispositioned as ${line.disposition}.`);

  const lineQty = Number(line.quantity);
  const qc = await returnQcContext(returnRequest.companyId, returnRequest.id, [line.itemId]);
  // Shape validation runs here, after the guards above; the disposition
  // value itself stays with planReturnLine (400/409 live there).
  if (parseBody(req, res, returnDispositionSchema) === null) return;
  const plan = planReturnLine({ requested: String(req.body.disposition ?? ''), qcRequired: qc.qcRequired(line.itemId), verdict: qc.verdict(line.itemId, line.id) });
  if ('message' in plan) return sendError(res, 400, 'VALIDATION_FAILED', plan.message);
  if (plan.action === 'HOLD') return sendError(res, 409, 'CONFLICT', plan.note ?? 'This line must stay in quarantine.');

  const locationId = returnRequest.order.fulfillmentLocationId;
  const lot = await returnLot(returnRequest.id, line.itemId);
  const restock = plan.action === 'RESTOCK';
  try {
    await prisma.$transaction(async (tx) => {
      // Claim the line inside the transaction, the count-review way
      // (lib/persistence.ts's persistCountReview): the conditional update
      // only matches while the line still awaits a disposition, so two
      // concurrent disposition calls cannot both move the same
      // quarantined stock - the loser rolls back and reports a conflict.
      // Previously the pending check, the quarantine read and the stock
      // writes were separate steps around the transaction, the
      // quarantine decrement itself was unconditional, and the line's
      // disposition was only written after commit.
      const claimed = await tx.returnLine.updateMany({
        where: { id: line.id, OR: [{ disposition: null }, { disposition: { in: [PENDING_INSPECTION, QC_FAILED] } }] },
        data: { disposition: plan.disposition },
      });
      if (claimed.count !== 1) {
        throw new DomainError('CONCURRENT_UPDATE_CONFLICT', `This line was already dispositioned as ${line.disposition}.`);
      }
      const ledger = await tx.stockLedger.findUnique({ where: { companyId_itemId_lotId_locationId: { companyId: returnRequest.companyId, itemId: line.itemId, lotId: lot.id, locationId } } });
      let skipBucketMove = false;
      if (restock) {
        const posted = await postInventoryMovementInTransaction(tx, {
          tenant: tenantContextOf(req), itemId: line.itemId, lotId: lot.id, locationId,
          movementType: 'SALES_RETURN', qtyDelta: lineQty,
          idempotencyKey: `return-disposition:${returnRequest.id}:${line.id}`,
          reason: `Return disposition: ${plan.disposition}`, sourceDocument: returnRequest.id, sourceLineId: line.id, correlationId: returnRequest.orderId,
        });
        // A duplicate means an earlier attempt already posted this
        // restock - and, in that attempt's transaction, already moved
        // the quantity out of quarantine. Honour it: the claim above is
        // all that was left undone, so the buckets must not move again.
        skipBucketMove = posted.duplicate;
      }
      if (!skipBucketMove) {
        // The decrement carries its own sufficiency guard
        // (quarantine >= lineQty), evaluated atomically under the row's
        // write lock. Prisma expresses this as a conditional updateMany,
        // so no raw SQL is needed here (cf. lib/reservation.ts, where
        // the guard spans computed columns Prisma cannot express).
        const moved = await tx.stockLedger.updateMany({
          where: { id: ledger?.id ?? '', quarantine: { gte: lineQty } },
          data: {
            quarantine: { decrement: lineQty },
            ...(plan.action === 'SCRAP' ? { damaged: { increment: lineQty } } : {}),
            version: { increment: 1 },
          },
        });
        if (moved.count !== 1) {
          throw new DomainError('CONCURRENT_UPDATE_CONFLICT', 'The quarantined quantity for this line was not found.');
        }
      }
      if (!restock) {
        // Quarantine -> damaged/other is a bucket move, not an on-hand change: zero-delta journal row.
        await tx.stockMovement.create({
          data: {
            itemId: line.itemId, lotId: lot.id, locationId, movementType: plan.action === 'SCRAP' ? 'DAMAGE' : 'ADJUSTMENT',
            qtyDelta: 0, beforeBalance: ledger?.onHand ?? 0, afterBalance: ledger?.onHand ?? 0,
            sourceDocument: returnRequest.id, sourceLineId: line.id, actor: req.user!.id, timestamp: new Date(), correlationId: returnRequest.orderId,
            reason: `Return disposition: ${plan.disposition}`, metadata: { quarantineDelta: -lineQty },
            companyId: req.companyId ?? DEFAULT_COMPANY_ID,
          } as never,
        });
      }
      // The quarantine case opened at receipt is decided by this action.
      await tx.exceptionCase.updateMany({
        where: { companyId: returnRequest.companyId, sourceDocument: returnRequest.id, sourceLineId: line.id, status: { in: ['OPEN', 'IN_PROGRESS', 'PENDING_APPROVAL'] } },
        data: { status: 'RESOLVED', resolvedAt: new Date() },
      });
    });
  } catch (error) {
    if (isDomainError(error)) return res.status(statusForErrorCode(error.code)).json(error.toEnvelope());
    throw error;
  }
  await persistAudit(recordAudit({
    actorId: req.user!.id, actorRole: req.user!.role, action: 'RETURN_LINE_DISPOSED',
    entityType: 'ReturnRequest', entityId: returnRequest.id, metadata: { lineId: line.id, disposition: plan.disposition, quantity: line.quantity },
  }));
  const refreshed = await prisma.returnRequest.findFirst({ where: { id: returnRequest.id, companyId: returnRequest.companyId }, include: { lines: true } });
  return res.json({ returnRequest: refreshed });
});

// Blueprint v4 §24 "Refund status": a finance decision, recorded separately from the stock disposition.
router.patch('/returns/:id/refund', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // Shape validation runs here, before the lookup — exactly where the
  // parseRefundDecision check used to run.
  if (parseBody(req, res, returnRefundSchema) === null) return;
  const decision = parseRefundDecision(req.body.status);
  if (!decision) return sendError(res, 400, 'VALIDATION_FAILED', 'Refund status must be REFUNDED or DENIED.');
  const companyId = req.companyId ?? DEFAULT_COMPANY_ID;
  const where = { id: req.params.id, companyId };
  const note = typeof req.body.note === 'string' ? req.body.note.slice(0, 2000) : null;
  const actor = req.user!;
  const result = await prisma.$transaction(async (tx) => {
    const found = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "ReturnRequest" WHERE id = ${where.id} AND "companyId" = ${companyId} FOR UPDATE
    `;
    if (!found.length) return { kind: 'missing' } as const;
    const current = await tx.returnRequest.findFirstOrThrow({ where });
    if (!['RECEIVED', 'CLOSED'].includes(current.status)) return { kind: 'invalid' } as const;
    if (current.refundStatus === decision && current.refundNote === note) {
      return { kind: 'saved', returnRequest: current, audit: null } as const;
    }
    const returnRequest = await tx.returnRequest.update({
      where,
      data: { refundStatus: decision, refundNote: note, refundedAt: new Date(), refundedById: actor.id },
    });
    const audit = await tx.auditLog.create({ data: {
      id: randomUUID(), actorId: actor.id, actorRole: actor.role, action: `RETURN_REFUND_${decision}`,
      entityType: 'ReturnRequest', entityId: returnRequest.id,
    } });
    return { kind: 'saved', returnRequest, audit } as const;
  });
  if (result.kind === 'missing') return sendError(res, 404, 'NOT_FOUND', 'Return request not found.');
  if (result.kind === 'invalid') return sendError(res, 409, 'INVALID_TRANSITION', 'A refund can be decided once the goods have been received.');
  if (result.audit) rememberPersistedAudit({ ...result.audit, metadata: undefined, createdAt: result.audit.createdAt.toISOString() });
  return res.json({ returnRequest: result.returnRequest });
});

// Manual trigger for visibility/testing - GET /orders and every order
// mutation already sweep expired reservations lazily, so this is never
// required for correctness, only for an admin to force it on demand.
router.post('/orders/expire-reservations', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const expiredCount = await expireStaleReservations(req.companyId ?? DEFAULT_COMPANY_ID);
  return res.json({ expiredCount });
});

// Manual trigger for visibility/testing - GET /orders already retries
// every BACKORDERED order lazily, so this is never required for
// correctness either, only for an admin to force it on demand (e.g. right
// after receiving new stock, before the next order list happens to run).
router.post('/orders/retry-backorders', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const filledCount = await retryBackorderedOrders(req.companyId ?? DEFAULT_COMPANY_ID);
  return res.json({ filledCount });
});

router.post('/orders/:id/retry-backorder', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const order = await retryBackorderAllocation(req.companyId ?? DEFAULT_COMPANY_ID, req.params.id);
  if (!order) return sendError(res, 404, 'NOT_FOUND', 'Order was not found.');
  return res.json({ order });
});

export default router;
