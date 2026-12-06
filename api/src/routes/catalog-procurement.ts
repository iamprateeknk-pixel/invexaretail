import { loadCustomFieldValues } from '../lib/import-custom-values.js';
import { loadSalesEvents } from '../lib/sales-demand.js';
import { decimalsToNumbers, type DecimalsAsNumbers } from '../lib/decimal-json.js';
import { newDocumentNumber } from '../lib/document-number.js';
import { suggestReorderRule } from '../lib/reorder-suggestion.js';
import { computeDemandStats } from '../lib/demand-forecast.js';
import { computePeriodicReviewPolicy, projectPeriodicReview } from '../lib/periodic-review-policy.js';
import { sellableParts } from '../lib/sellable-stock.js';
import { type Request, type Response, Router } from 'express';
import { z } from 'zod';

import { prisma } from '../lib/db.js';
import { extractToken, requireAuth } from './enterprise-auth.js';
import { enforcePermissionOverrides } from '../lib/access-control.js';
import { getActiveWorkflow, getIndustryPack, isSerialFieldName } from '../lib/industry-packs.js';
import { respondWhenMemoryUnavailable } from '../lib/memory-mode.js';
import { databaseEnabled, persistAudit } from '../lib/persistence.js';
import { listReorderRules, upsertReorderRule, validateReorderQuantities } from '../lib/reorder-store.js';
import { ensureLotRecord, listItems } from '../lib/repository.js';
import { emitWebhookEvent } from '../lib/webhook-dispatcher.js';
import { queueStudioBusinessEvent } from '../lib/saas/studio-business-events.js';
import { allocateLandedCost, type LandedCostMethod } from '../lib/landed-cost.js';
import { computeVendorScore, computePriceVariance, supplierLeadTimeStats } from '../lib/vendor-score.js';
import { canOrderFrom, parseSupplierFields, presentSupplier } from '../lib/supplier-master.js';
import { checkPoMove, isPoStatus, isReceivablePo, type PoStatus } from '../lib/po-lifecycle.js';
import { planPoReceipt, statusAfterReceipt, type ItemRules, type ReceiptLineInput } from '../lib/po-receipt.js';
import { groupBySupplier, OPEN_PO_STATUSES, planPurchases, type PlanInput } from '../lib/po-planning.js';
import { createPurchasePlanDrafts } from '../lib/purchase-plan-draft.js';
import { readPurchaseDeliveries } from '../lib/repositories/purchase-delivery-repository.js';
import { readPurchaserLocationIds, readPurchaserWorkspace } from '../lib/repositories/purchaser-repository.js';
import { decidePurchaserRequest, readPurchaserRequest } from '../lib/repositories/purchaser-request-repository.js';
import { assertReceiptQcComplete } from '../lib/qc-receive.js';
import { quarantineFailedLines, verdictForLine, type InspectionLike } from '../lib/qc-gate.js';
import { evaluateInspection, type QcCheckResult } from '../lib/qc-inspection.js';
import { checkApprovalGate } from '../lib/approval-rules.js';
import { createExceptionCase } from '../lib/exceptions.js';
import { matchThreeWay } from '../lib/three-way-match.js';
import { recordAudit } from '../lib/audit.js';
import { validatePrice } from '../lib/price-guardrails.js';
import { resolvePrice } from '../lib/price-resolution.js';
import { DEFAULT_COMPANY_ID, DEFAULT_TENANT_ID } from '../lib/saas/tenant-scope.js';
import { postInventoryMovementInTransaction } from '../lib/inventory-posting-service.js';
import { stageReceiptPutaway } from '../lib/putaway.js';
import type { TenantContext } from '../lib/tenant-context.js';
import { applySavedViewFilter, type SavedViewFilterConfig } from '../lib/saved-view-filter.js';
import { transitionPurchaseOrderStatus } from '../lib/domain-policies.js';
import { isDomainError, sendError, statusForErrorCode } from '../lib/errors.js';
import { accessContext, firstParam, tenantContext } from './core-shared.js';
import { canAccessLocation } from '../lib/inventory.js';
import { parseBody } from '../lib/validate.js';
import {
  tagCreateSchema,
  customFieldCreateSchema,
  reorderSuggestionAcceptSchema,
  reorderRuleSchema,
  purchaseOrderCreateSchema,
  poReceiveSchema,
  purchaseOrderStatusSchema,
  poPlanDraftSchema,
  poInvoiceSchema,
  priceCreateSchema,
  priceBreaksSchema,
  savedReportSchema,
  savedViewSchema,
} from '../lib/validation-schemas.js';

const router = Router();
router.use(extractToken, requireAuth, enforcePermissionOverrides, respondWhenMemoryUnavailable);

function requireAdmin(req: Request, res: Response): boolean {
  if (!['ADMIN', 'ADMIN_USER'].includes(req.user!.role)) {
    sendError(res, 403, 'FORBIDDEN', 'Admin access required.');
    return false;
  }
  return true;
}

function isPurchaser(req: Request): boolean {
  return req.user?.role === 'PURCHASER' && !req.apiKey;
}

function requireReportingRole(req: Request, res: Response): boolean {
  if (!['ADMIN', 'ADMIN_USER', 'AUDITOR'].includes(req.user!.role)) {
    sendError(res, 403, 'FORBIDDEN', 'Reporting access requires Admin or Auditor role.');
    return false;
  }
  return true;
}

// Tags, custom fields and their values are company scoped (audit T-1); an item or tag of another
// company resolves 404 exactly like a missing one.
const catalogCompany = (req: Request) => req.companyId ?? DEFAULT_COMPANY_ID;
const ownsItem = async (req: Request, itemId: string) => Boolean(await prisma.item.findFirst({ where: { id: itemId, companyId: catalogCompany(req) }, select: { id: true } }));

router.get('/catalog/tags', async (req, res) => {
  const tags = await prisma.tag.findMany({ where: { companyId: catalogCompany(req) }, orderBy: { name: 'asc' }, include: { _count: { select: { items: true } } } });
  return res.json({ tags });
});

router.post('/catalog/tags', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // Shape validation runs here, before the create — exactly where the
  // name-length check used to run.
  if (parseBody(req, res, tagCreateSchema) === null) return;
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  try {
    const tag = await prisma.tag.create({ data: { name, companyId: catalogCompany(req), color: req.body.color || 'emerald' } });
    return res.status(201).json({ tag });
  } catch {
    return sendError(res, 409, 'CONFLICT', 'A tag with this name already exists.');
  }
});

router.put('/catalog/items/:itemId/tags', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const requestedTagIds: string[] = Array.isArray(req.body.tagIds) ? req.body.tagIds.filter((id: unknown) => typeof id === 'string') : [];
  if (!(await ownsItem(req, req.params.itemId))) return sendError(res, 404, 'NOT_FOUND', 'Item not found.');
  const tagIds = (await prisma.tag.findMany({ where: { id: { in: requestedTagIds }, companyId: catalogCompany(req) }, select: { id: true } })).map((tag) => tag.id);
  if (tagIds.length !== new Set(requestedTagIds).size) return sendError(res, 404, 'NOT_FOUND', 'Tag not found.');
  await prisma.$transaction([
    prisma.itemTag.deleteMany({ where: { itemId: req.params.itemId } }),
    prisma.itemTag.createMany({ data: tagIds.map((tagId: string) => ({ itemId: req.params.itemId, tagId })), skipDuplicates: true }),
  ]);
  return res.json({ success: true });
});

router.get('/catalog/custom-fields', async (req, res) => {
  const fields = await prisma.customFieldDefinition.findMany({ where: { companyId: catalogCompany(req) }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] });
  return res.json({ fields });
});

router.post('/catalog/custom-fields', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // Shape validation runs here, before the create — exactly where the
  // name-length check used to run.
  if (parseBody(req, res, customFieldCreateSchema) === null) return;
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const type = ['text', 'number', 'date', 'boolean', 'select'].includes(req.body.type) ? req.body.type : 'text';
  if (await prisma.customFieldDefinition.findFirst({ where: { companyId: catalogCompany(req), name }, select: { id: true } })) return sendError(res, 409, 'CONFLICT', 'A custom field with this name already exists.');
  const field = await prisma.customFieldDefinition.create({
    data: { name, companyId: catalogCompany(req), type, options: Array.isArray(req.body.options) ? req.body.options : undefined, required: Boolean(req.body.required) },
  });
  return res.status(201).json({ field });
});

// Every item's custom field values for the caller's company in one call, for table columns that show
// an item field. Shape: { values: { [itemId]: { [fieldName]: value } } }.
router.get('/catalog/custom-field-values', async (req, res) => {
  return res.json({ values: await loadCustomFieldValues(catalogCompany(req)) });
});

router.get('/catalog/items/:itemId', async (req, res) => {
  if (!(await ownsItem(req, req.params.itemId))) return sendError(res, 404, 'NOT_FOUND', 'Item not found.');
  const [tags, values] = await Promise.all([
    prisma.itemTag.findMany({ where: { itemId: req.params.itemId }, include: { tag: true } }),
    prisma.customFieldValue.findMany({ where: { itemId: req.params.itemId }, include: { field: true } }),
  ]);
  return res.json({ tags: tags.map((entry) => entry.tag), customFields: values });
});

router.put('/catalog/items/:itemId/custom-fields/:fieldId', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const value = req.body.value == null ? '' : String(req.body.value);
  if (!(await ownsItem(req, req.params.itemId))) return sendError(res, 404, 'NOT_FOUND', 'Item not found.');
  const field = await prisma.customFieldDefinition.findFirst({ where: { id: req.params.fieldId, companyId: catalogCompany(req) } });
  if (!field) return sendError(res, 404, 'NOT_FOUND', 'Custom field was not found.');
  const pack = getIndustryPack(getActiveWorkflow(catalogCompany(req)).industryKey);
  if (value.trim() && isSerialFieldName(field.name, pack)) {
    const duplicate = await prisma.customFieldValue.findFirst({
      where: { fieldId: field.id, value: value.trim(), NOT: { itemId: req.params.itemId } },
    });
    if (duplicate) return sendError(res, 409, 'CONFLICT', `${field.name} must be unique across the catalogue.`);
  }
  const customField = await prisma.customFieldValue.upsert({
    where: { itemId_fieldId: { itemId: req.params.itemId, fieldId: req.params.fieldId } },
    update: { value },
    create: { itemId: req.params.itemId, fieldId: req.params.fieldId, value },
  });
  return res.json({ customField });
});

router.get('/reorder-rules', async (req, res) => {
  const locationId = typeof req.query.locationId === 'string' ? req.query.locationId : '';
  if (!locationId) return sendError(res, 400, 'VALIDATION_FAILED', 'locationId is required.');
  if (!['ADMIN', 'ADMIN_USER'].includes(req.user!.role) && !(req.user!.locationIds ?? []).includes(locationId)) {
    return sendError(res, 403, 'FORBIDDEN', 'Reorder rule location access denied.');
  }
  // Stock screens only need the rule values. Avoid joining and sorting through
  // Item here: older Hostinger databases can carry a compatible ReorderRule
  // table while their Item relation metadata still differs, which made this
  // optional request return 500 and displayed "Module limited" everywhere.
  if (!databaseEnabled) {
    return res.json({ rules: listReorderRules(locationId) });
  }
  const rules = await prisma.reorderRule.findMany({ where: { locationId, companyId: req.companyId ?? DEFAULT_COMPANY_ID }, orderBy: { createdAt: 'asc' } });
  return res.json({ rules: rules.map(decimalsToNumbers) });
});

// Matches the Action Center's own dismissal TTL (operations-extension.ts) - a dismissed
// suggestion resurfaces after 24h if the underlying demand/rule gap is still real.
const REORDER_SUGGESTION_DISMISSAL_TTL_MS = 24 * 60 * 60 * 1000;

type ReorderSuggestionQuery = { windowDays: number; leadTimeDays: number; servicePercent: number };

function parseReorderSuggestionQuery(input: { windowDays?: unknown; leadTimeDays?: unknown; servicePercent?: unknown }): ReorderSuggestionQuery | null {
  const windowDays = Number(input.windowDays) > 0 ? Math.min(365, Number(input.windowDays)) : 60;
  const leadTimeDays = Number(input.leadTimeDays) > 0 ? Number(input.leadTimeDays) : 7;
  const servicePercent = Number(input.servicePercent) > 0 ? Number(input.servicePercent) : 95;
  if (servicePercent < 50 || servicePercent > 99.99) return null;
  return { windowDays, leadTimeDays, servicePercent };
}

// Shared by the list endpoint and the single-item accept endpoint, so accept always recomputes
// the suggestion server-side rather than trusting client-supplied numbers.
async function computeReorderSuggestions(companyId: string, locationId: string, query: ReorderSuggestionQuery, itemIds?: string[]) {
  const { windowDays, leadTimeDays, servicePercent } = query;
  const since = new Date(Date.now() - windowDays * 86_400_000);
  const movements = await loadSalesEvents({ since, locationId, companyId });
  const byItem = new Map<string, Map<string, number>>();
  for (const m of movements) {
    if (itemIds && !itemIds.includes(m.itemId)) continue;
    const days = byItem.get(m.itemId) ?? new Map<string, number>();
    const day = m.timestamp.toISOString().slice(0, 10);
    days.set(day, (days.get(day) ?? 0) + m.qty);
    byItem.set(m.itemId, days);
  }
  const [items, rules] = await Promise.all([
    prisma.item.findMany({ where: { companyId, id: { in: [...byItem.keys()] } }, select: { id: true, code: true, name: true, decimalQuantity: true } }),
    prisma.reorderRule.findMany({ where: { locationId, companyId } }),
  ]);
  const ruleByItem = new Map(rules.map((rule) => [rule.itemId, rule]));
  return items.flatMap((item) => {
    const days = byItem.get(item.id)!;
    const dailyDemand = Array.from({ length: windowDays }, (_, offset) => days.get(new Date(since.getTime() + offset * 86_400_000).toISOString().slice(0, 10)) ?? 0);
    const rule = ruleByItem.get(item.id);
    const suggestion = suggestReorderRule({ itemId: item.id, dailyDemand, leadTimeDays, servicePercent, decimal: item.decimalQuantity, currentMin: rule?.minQty == null ? undefined : Number(rule.minQty), currentTarget: rule?.targetQty == null ? undefined : Number(rule.targetQty) });
    return suggestion ? [{ ...suggestion, code: item.code, name: item.name, decimal: item.decimalQuantity }] : [];
  });
}

router.get('/reorder-rules/suggestions', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const locationId = typeof req.query.locationId === 'string' ? req.query.locationId : '';
  if (!locationId) return sendError(res, 400, 'VALIDATION_FAILED', 'locationId is required.');
  if (!databaseEnabled) return sendError(res, 501, 'NOT_SUPPORTED', 'Reorder suggestions require a connected database.');
  const companyId = req.companyId ?? DEFAULT_COMPANY_ID;
  const location = await prisma.location.findFirst({ where: { id: locationId, companyId }, select: { id: true } });
  if (!location) return sendError(res, 404, 'NOT_FOUND', 'Location not found.');
  const query = parseReorderSuggestionQuery(req.query);
  if (!query) return sendError(res, 400, 'VALIDATION_FAILED', 'servicePercent must be between 50 and 99.99.');
  const dismissedSince = new Date(Date.now() - REORDER_SUGGESTION_DISMISSAL_TTL_MS);
  const [computed, dismissals] = await Promise.all([
    computeReorderSuggestions(companyId, locationId, query),
    prisma.intelligenceDismissal.findMany({ where: { locationId, type: 'REORDER_SUGGESTION', createdAt: { gte: dismissedSince } }, select: { itemId: true } }),
  ]);
  const dismissed = new Set(dismissals.map((d) => d.itemId));
  const suggestions = computed
    .filter((entry) => entry.change !== 'OK' && !dismissed.has(entry.itemId))
    .sort((a, b) => a.code.localeCompare(b.code));
  return res.json({ windowDays: query.windowDays, leadTimeDays: query.leadTimeDays, servicePercent: query.servicePercent, suggestions });
});

// Accept half of the suggestion's accept/dismiss flow (audit O-1): recomputes the suggestion for
// this one item server-side (never trusts client-supplied min/target) and writes it as the item's
// reorder rule through the same upsert PUT /reorder-rules/:itemId uses. Dismiss reuses the existing
// Action Center endpoint, POST /intelligence/:locationId/dismiss with type REORDER_SUGGESTION.
router.post('/reorder-rules/suggestions/:itemId/accept', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // Shape validation runs here, before the lookup — exactly where the
  // locationId presence check used to run.
  if (parseBody(req, res, reorderSuggestionAcceptSchema) === null) return;
  const locationId = typeof req.body.locationId === 'string' ? req.body.locationId : '';
  if (!databaseEnabled) return sendError(res, 501, 'NOT_SUPPORTED', 'Reorder suggestions require a connected database.');
  const companyId = req.companyId ?? DEFAULT_COMPANY_ID;
  const location = await prisma.location.findFirst({ where: { id: locationId, companyId }, select: { id: true } });
  if (!location) return sendError(res, 404, 'NOT_FOUND', 'Location not found.');
  const query = parseReorderSuggestionQuery(req.body);
  if (!query) return sendError(res, 400, 'VALIDATION_FAILED', 'servicePercent must be between 50 and 99.99.');
  const [suggestion] = await computeReorderSuggestions(companyId, locationId, query, [req.params.itemId]);
  if (!suggestion) return sendError(res, 404, 'NOT_FOUND', 'No demand history to derive a suggestion from for this item at this location.');
  const quantityProblem = validateReorderQuantities(suggestion.suggestedMin, suggestion.suggestedTarget, suggestion.decimal);
  if (quantityProblem) return sendError(res, 400, 'VALIDATION_FAILED', quantityProblem);
  const rule = decimalsToNumbers(await prisma.reorderRule.upsert({
    where: { itemId_locationId: { itemId: req.params.itemId, locationId } },
    update: { minQty: suggestion.suggestedMin, targetQty: suggestion.suggestedTarget },
    create: { itemId: req.params.itemId, locationId, minQty: suggestion.suggestedMin, targetQty: suggestion.suggestedTarget, companyId },
    include: { item: true },
  }));
  await persistAudit(recordAudit({
    actorId: req.user!.id, actorRole: req.user!.role, action: 'REORDER_RULE_ACCEPTED_FROM_SUGGESTION',
    entityType: 'ReorderRule', entityId: rule.id,
    metadata: { itemId: req.params.itemId, locationId, suggestedMin: suggestion.suggestedMin, suggestedTarget: suggestion.suggestedTarget, demandPattern: suggestion.demandPattern, change: suggestion.change },
  }));
  return res.json({ rule });
});

// Periodic-review (R,S) policy (audit R-3, second increment): the reorder system everywhere else in
// this file is continuous-review. This derives R/S from the item's own demand history - same
// computeDemandStats + servicePercent inputs as the reorder-suggestion route above - and returns a
// 90-day simulation of that policy (lib/periodic-review-policy.ts) so the caller can see it work
// before adopting it, not just the two numbers. Read-only: nothing here writes a rule.
router.get('/items/:itemId/periodic-review-policy', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const locationId = typeof req.query.locationId === 'string' ? req.query.locationId : '';
  if (!locationId) return sendError(res, 400, 'VALIDATION_FAILED', 'locationId is required.');
  if (!databaseEnabled) return sendError(res, 501, 'NOT_SUPPORTED', 'Periodic-review policy requires a connected database.');
  const companyId = req.companyId ?? DEFAULT_COMPANY_ID;
  const [location, item] = await Promise.all([
    prisma.location.findFirst({ where: { id: locationId, companyId }, select: { id: true } }),
    prisma.item.findFirst({ where: { id: req.params.itemId, companyId }, select: { id: true, code: true, name: true } }),
  ]);
  if (!location || !item) return sendError(res, 404, 'NOT_FOUND', 'Item or location not found.');
  const query = parseReorderSuggestionQuery(req.query); // reuses windowDays/leadTimeDays/servicePercent parsing+defaults
  if (!query) return sendError(res, 400, 'VALIDATION_FAILED', 'servicePercent must be between 50 and 99.99.');
  const reviewPeriodDays = Number(req.query.reviewPeriodDays) > 0 ? Math.min(90, Number(req.query.reviewPeriodDays)) : 7;
  const leadTimeStdDevDays = Number(req.query.leadTimeStdDevDays) >= 0 ? Number(req.query.leadTimeStdDevDays) : 0;

  const since = new Date(Date.now() - query.windowDays * 86_400_000);
  const movements = await loadSalesEvents({ since, locationId, companyId, itemIds: [req.params.itemId] });
  const byDay = new Map<string, number>();
  for (const m of movements) {
    const day = m.timestamp.toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? 0) + m.qty);
  }
  const dailyDemand = Array.from({ length: query.windowDays }, (_, offset) => byDay.get(new Date(since.getTime() + offset * 86_400_000).toISOString().slice(0, 10)) ?? 0);
  const stats = computeDemandStats(dailyDemand.map((value) => Math.max(0, value)));

  const policy = computePeriodicReviewPolicy({
    avgDailyDemand: stats.averageDailyDemand, stdDevDailyDemand: stats.stdDevDailyDemand,
    leadTimeDays: query.leadTimeDays, leadTimeStdDevDays, reviewPeriodDays, servicePercent: query.servicePercent,
  });
  const stock = await prisma.stockLedger.aggregate({ where: { itemId: req.params.itemId, locationId }, _sum: { onHand: true, reserved: true } });
  const onHand = Math.max(0, Number(stock._sum.onHand ?? 0) - Number(stock._sum.reserved ?? 0));
  const simulation = projectPeriodicReview({
    onHand, avgDailyDemand: stats.averageDailyDemand, leadTimeDays: policy.leadTimeDays,
    reviewPeriodDays: policy.reviewPeriodDays, reorderPoint: policy.reorderPoint, orderUpToLevel: policy.orderUpToLevel,
    horizonDays: 90,
  });
  return res.json({
    itemId: item.id, code: item.code, name: item.name, locationId, onHand,
    windowDays: query.windowDays, sampleDays: stats.sampleDays, averageDailyDemand: stats.averageDailyDemand,
    policy, simulation,
  });
});

router.put('/reorder-rules/:itemId', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // Shape validation runs here, before the item lookup — exactly where
  // the locationId/orderMultiple checks used to run. The min/target
  // quantities stay with validateReorderQuantities (decimal flag).
  if (parseBody(req, res, reorderRuleSchema) === null) return;
  const locationId = typeof req.body.locationId === 'string' ? req.body.locationId : '';
  const minQty = Number(req.body.minQty);
  const targetQty = Number(req.body.targetQty);
  const ruleItem = databaseEnabled
    ? await prisma.item.findFirst({ where: { id: req.params.itemId, companyId: req.companyId ?? DEFAULT_COMPANY_ID }, select: { decimalQuantity: true } })
    : listItems().find((entry) => entry.id === req.params.itemId);
  const decimal = Boolean(ruleItem?.decimalQuantity);
  // Optional case pack: positive, or null to clear it.
  const orderMultiple = req.body.orderMultiple === undefined ? undefined : req.body.orderMultiple === null ? null : Number(req.body.orderMultiple);
  const quantityProblem = validateReorderQuantities(minQty, targetQty, decimal);
  if (quantityProblem) return sendError(res, 400, 'VALIDATION_FAILED', quantityProblem);
  if (!databaseEnabled) {
    try {
      const rule = upsertReorderRule({ itemId: req.params.itemId, locationId, minQty, targetQty, decimal });
      return res.json({ rule });
    } catch (error) {
      return sendError(res, 400, 'VALIDATION_FAILED', error instanceof Error ? error.message : 'Unable to save reorder rule.');
    }
  }
  const location = await prisma.location.findFirst({ where: { id: locationId, companyId: req.companyId ?? DEFAULT_COMPANY_ID } });
  if (!location) return sendError(res, 404, 'NOT_FOUND', 'Location not found.');
  const rule = decimalsToNumbers(await prisma.reorderRule.upsert({
    where: { itemId_locationId: { itemId: req.params.itemId, locationId } },
    update: { minQty, targetQty, ...(orderMultiple !== undefined ? { orderMultiple } : {}) },
    create: { itemId: req.params.itemId, locationId, minQty, targetQty, orderMultiple: orderMultiple ?? null, companyId: req.companyId ?? DEFAULT_COMPANY_ID },
    include: { item: true },
  }));
  return res.json({ rule });
});

router.get('/suppliers', async (req, res) => {
  if (isPurchaser(req) && !(await readPurchaserLocationIds(tenantContext(req), 'VIEW')).length) {
    return res.json({ suppliers: [] });
  }
  const suppliers = await prisma.supplier.findMany({ where: { companyId: req.companyId ?? DEFAULT_COMPANY_ID }, orderBy: { name: 'asc' } });
  return res.json({ suppliers: suppliers.map(presentSupplier) });
});

router.post('/suppliers', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const fields = parseSupplierFields(req.body ?? {}, true);
    const supplier = await prisma.supplier.create({ data: { ...fields, companyId: req.companyId ?? DEFAULT_COMPANY_ID } as never });
    return res.status(201).json({ supplier: presentSupplier(supplier) });
  } catch (error) {
    return sendError(res, 400, 'VALIDATION_FAILED', error instanceof Error ? error.message : 'Invalid supplier.');
  }
});

router.put('/suppliers/:id', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const fields = parseSupplierFields(req.body ?? {}, false);
    if (!Object.keys(fields).length) return sendError(res, 400, 'VALIDATION_FAILED', 'Nothing to update.');
    const existing = await prisma.supplier.findFirst({ where: { id: req.params.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID } });
    if (!existing) return sendError(res, 404, 'NOT_FOUND', 'Supplier not found.');
    const supplier = await prisma.supplier.update({ where: { id: existing.id, companyId: existing.companyId }, data: fields as never });
    await persistAudit(recordAudit({ actorId: req.user!.id, actorRole: req.user!.role, action: 'SUPPLIER_UPDATED', entityType: 'Supplier', entityId: supplier.id, metadata: { fields: Object.keys(fields) } }));
    return res.json({ supplier: presentSupplier(supplier) });
  } catch (error) {
    return sendError(res, 400, 'VALIDATION_FAILED', error instanceof Error ? error.message : 'Invalid supplier.');
  }
});

router.get('/suppliers/:id/price-breaks', async (req, res) => {
  if (!requireReportingRole(req, res)) return;
  const companyId = req.companyId ?? DEFAULT_COMPANY_ID;
  const supplier = await prisma.supplier.findFirst({ where: { id: req.params.id, companyId }, select: { id: true } });
  if (!supplier) return sendError(res, 404, 'NOT_FOUND', 'Supplier not found.');
  const breaks = await prisma.supplierPriceBreak.findMany({ where: { supplierId: supplier.id, companyId }, orderBy: [{ itemId: 'asc' }, { minQty: 'asc' }] });
  return res.json({ priceBreaks: breaks.map((row) => ({ ...row, minQty: Number(row.minQty), unitCost: Number(row.unitCost) })) });
});

// Replaces the whole ladder for one supplier + item: [{ minQty, unitCost }], quantities ascending with costs falling.
router.put('/suppliers/:id/price-breaks/:itemId', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // Shape validation runs here, before the lookup — exactly where the
  // tiers checks used to run (a non-array `breaks` still means "clear
  // the ladder", and the distinct/falling-cost rules are the schema's
  // refines, in the same order).
  if (parseBody(req, res, priceBreaksSchema) === null) return;
  const companyId = req.companyId ?? DEFAULT_COMPANY_ID;
  const tiers: Array<{ minQty: number; unitCost: number }> = Array.isArray(req.body.breaks) ? req.body.breaks.map((tier: any) => ({ minQty: Number(tier.minQty), unitCost: Number(tier.unitCost) })) : [];
  const ordered = [...tiers].sort((a, b) => a.minQty - b.minQty);
  const [supplier, item] = await Promise.all([
    prisma.supplier.findFirst({ where: { id: req.params.id, companyId }, select: { id: true } }),
    prisma.item.findFirst({ where: { id: req.params.itemId, companyId }, select: { id: true } }),
  ]);
  if (!supplier || !item) return sendError(res, 404, 'NOT_FOUND', 'Supplier or item not found.');
  await prisma.$transaction([
    prisma.supplierPriceBreak.deleteMany({ where: { supplierId: supplier.id, itemId: item.id } }),
    prisma.supplierPriceBreak.createMany({ data: ordered.map((tier) => ({ supplierId: supplier.id, itemId: item.id, minQty: tier.minQty, unitCost: tier.unitCost, companyId })) }),
  ]);
  return res.json({ priceBreaks: ordered });
});

router.get('/suppliers/:id/score', async (req, res) => {
  if (!requireReportingRole(req, res)) return;
  const supplier = await prisma.supplier.findFirst({ where: { id: req.params.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID } });
  if (!supplier) return sendError(res, 404, 'NOT_FOUND', 'Supplier not found.');

  const orders = decimalsToNumbers(await prisma.purchaseOrder.findMany({
    where: { supplierId: supplier.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID, status: { notIn: ['DRAFT', 'CANCELLED'] } },
    include: { lines: true },
  }));
  // Completion is when the last goods arrived, not when finance later closed the order.
  const lastReceiptAt = new Map<string, Date>();
  for (const receipt of await prisma.purchaseReceipt.findMany({ where: { purchaseOrderId: { in: orders.map((order) => order.id) } }, select: { purchaseOrderId: true, createdAt: true } }).catch(() => [])) {
    const seen = lastReceiptAt.get(receipt.purchaseOrderId);
    if (!seen || receipt.createdAt > seen) lastReceiptAt.set(receipt.purchaseOrderId, receipt.createdAt);
  }
  const scoreInput = orders.map((order) => ({
    quantity: order.lines.reduce((sum, line) => sum + line.quantity, 0),
    receivedQty: order.lines.reduce((sum, line) => sum + line.receivedQty, 0),
    expectedAt: order.expectedAt ? order.expectedAt.toISOString() : null,
    completedAt: ['RECEIVED', 'CLOSED'].includes(order.status) ? (lastReceiptAt.get(order.id) ?? order.updatedAt).toISOString() : null,
    createdAt: order.createdAt.toISOString(),
    orderedAt: (order.sentAt ?? order.approvedAt ?? order.createdAt).toISOString(),
  }));

  const inspections = await prisma.qcInspection.findMany({
    where: { sourceDocument: { in: orders.map((order) => order.number) }, inspectedBy: { companyId: req.companyId ?? DEFAULT_COMPANY_ID } },
    select: { overallResult: true },
  }).catch(() => []);
  const quality = inspections.length
    ? { totalInspections: inspections.length, failedInspections: inspections.filter((row) => row.overallResult !== 'PASS').length }
    : undefined;

  const itemPricesByItem = new Map<string, Array<{ unitCost: number; at: string }>>();
  for (const order of orders) {
    for (const line of order.lines) {
      const list = itemPricesByItem.get(line.itemId) ?? [];
      list.push({ unitCost: line.unitCost, at: order.createdAt.toISOString() });
      itemPricesByItem.set(line.itemId, list);
    }
  }
  const priceVarianceByItem = Object.fromEntries(
    [...itemPricesByItem.entries()]
      .map(([itemId, prices]) => [itemId, computePriceVariance(prices)])
      .filter(([, variance]) => variance !== null),
  );

  return res.json({
    supplier,
    score: computeVendorScore(scoreInput, quality),
    priceVarianceByItem,
  });
});

// Bounded (audit O-8): newest first, at most `limit` (default 200, max 500) with a cursor for the next page,
// instead of loading every purchase order the company has ever raised on each request.
router.get('/purchase-orders', async (req, res) => {
  const companyId = req.companyId ?? DEFAULT_COMPANY_ID;
  const allowed = isPurchaser(req) ? await readPurchaserLocationIds(tenantContext(req), 'VIEW') : undefined;
  const locationId = typeof req.query.locationId === 'string' && req.query.locationId ? req.query.locationId : undefined;
  if (locationId) {
    if (allowed && !allowed.includes(locationId)) return sendError(res, 404, 'NOT_FOUND', 'Location not found.');
    const location = await prisma.location.findFirst({ where: { id: locationId, companyId }, select: { id: true } });
    if (!location) return sendError(res, 404, 'NOT_FOUND', 'Location not found.');
    // Ownership was resolved from Postgres above. Apply role/location restrictions to that result.
    const { role, assignedLocationIds } = accessContext(req.user!);
    if (!allowed && !canAccessLocation({ role, assignedLocationIds }, locationId)) return sendError(res, 403, 'FORBIDDEN', 'Location access denied.');
  }
  const requested = Number(req.query.limit);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 500) : 200;
  const cursor = typeof req.query.cursor === 'string' && req.query.cursor ? req.query.cursor : null;
  const buyerScope = allowed ? { locationId: { in: allowed }, supplier: { companyId }, lines: { every: { item: { companyId } } } } : {};
  const where = { ...buyerScope, ...(locationId ? { locationId } : {}) };
  if (allowed && cursor && !await prisma.purchaseOrder.findFirst({ where: { ...where, companyId, id: cursor }, select: { id: true } })) {
    return sendError(res, 404, 'NOT_FOUND', 'Page not found.');
  }
  const rows = decimalsToNumbers(await prisma.purchaseOrder.findMany({
    where: { ...where, companyId },
    include: { supplier: true, lines: { include: { item: true } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  }));
  const purchaseOrders = rows.slice(0, limit);
  return res.json({ purchaseOrders, nextCursor: rows.length > limit ? purchaseOrders[purchaseOrders.length - 1].id : null });
});

router.get('/purchase-orders/workspace', async (req, res) => {
  if (!isPurchaser(req)) return sendError(res, 403, 'FORBIDDEN', 'Purchaser access is required.');
  const ctx = tenantContext(req);
  const [allowed, draftLocations, submitLocations] = await Promise.all([
    readPurchaserLocationIds(ctx, 'VIEW'), readPurchaserLocationIds(ctx, 'CREATE'), readPurchaserLocationIds(ctx, 'EDIT'),
  ]);
  res.set('Cache-Control', 'no-store');
  return res.json({ ...await readPurchaserWorkspace(ctx, allowed), draftLocations, submitLocations });
});

const reviewFields = { revision: z.string().regex(/^[a-f0-9]{64}$/), requestId: z.uuid() };
const purchaserRequestDecision = z.discriminatedUnion('decision', [
  z.object({ ...reviewFields, decision: z.literal('APPROVE'), pickerId: z.string().trim().min(1).max(191), priority: z.enum(['NORMAL', 'URGENT']) }),
  z.object({ ...reviewFields, decision: z.literal('REJECT'), reason: z.string().trim().min(5).max(1000) }),
]);

router.get('/purchase-orders/branch-requests/:transferId/review', async (req, res) => {
  if (!isPurchaser(req)) return sendError(res, 403, 'FORBIDDEN', 'Purchaser access is required.');
  try {
    res.set('Cache-Control', 'no-store');
    return res.json(await readPurchaserRequest(tenantContext(req), firstParam(req.params.transferId)));
  } catch (error) {
    if (!isDomainError(error)) throw error;
    return sendError(res, statusForErrorCode(error.code), error.code, error.message);
  }
});

router.post('/purchase-orders/branch-requests/:transferId/review', async (req, res) => {
  if (!isPurchaser(req)) return sendError(res, 403, 'FORBIDDEN', 'Purchaser access is required.');
  const input = parseBody(req, res, purchaserRequestDecision);
  if (!input) return;
  try {
    return res.json(await decidePurchaserRequest(tenantContext(req), firstParam(req.params.transferId), input));
  } catch (error) {
    if (!isDomainError(error)) throw error;
    return sendError(res, statusForErrorCode(error.code), error.code, error.message);
  }
});

router.get('/purchase-orders/deliveries', async (req, res) => {
  if (!isPurchaser(req) && !requireAdmin(req, res)) return;
  const { locationId } = req.query;
  if (locationId !== undefined && (typeof locationId !== 'string' || !locationId || locationId.length > 191)) {
    return sendError(res, 400, 'VALIDATION_FAILED', 'Choose a valid destination.');
  }
  const ctx = tenantContext(req);
  const allowed = isPurchaser(req) ? await readPurchaserLocationIds(ctx, 'VIEW') : undefined;
  const delivery = await readPurchaseDeliveries(ctx, typeof locationId === 'string' ? locationId : undefined, allowed);
  if (!delivery) return sendError(res, 404, 'NOT_FOUND', 'Location not found.');
  res.set('Cache-Control', 'no-store');
  return res.json(delivery);
});

router.post('/purchase-orders', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // Shape validation runs here, before the lookup — exactly where the
  // supplier/location/lines presence and line-shape checks used to run.
  if (parseBody(req, res, purchaseOrderCreateSchema) === null) return;
  const lines = Array.isArray(req.body.lines) ? req.body.lines : [];
  const normalized = lines.map((line: { itemId?: string; quantity?: number; unitCost?: number }) => ({
    itemId: String(line.itemId || ''), quantity: Number(line.quantity), unitCost: Number(line.unitCost || 0),
  }));
  const supplier = await prisma.supplier.findFirst({ where: { id: String(req.body.supplierId), companyId: req.companyId ?? DEFAULT_COMPANY_ID } });
  if (!supplier) return sendError(res, 404, 'NOT_FOUND', 'Supplier not found.');
  if (!canOrderFrom((supplier as { status?: string }).status)) return sendError(res, 409, 'CONFLICT', `${supplier.name} is ${String((supplier as { status?: string }).status).toLowerCase()} and cannot receive new purchase orders.`);
  const leadTimeDays = (supplier as { leadTimeDays?: number | null }).leadTimeDays;
  const lineItems = await prisma.item.findMany({ where: { id: { in: normalized.map((line) => line.itemId) }, companyId: req.companyId ?? DEFAULT_COMPANY_ID }, select: { id: true, code: true, status: true } });
  const missing = normalized.map((line) => line.itemId).filter((itemId) => !lineItems.some((row) => row.id === itemId));
  if (missing.length) return sendError(res, 400, 'VALIDATION_FAILED', `Item ${missing[0]} was not found.`);
  const inactive = lineItems.find((row) => (row as { status?: string }).status && (row as { status?: string }).status !== 'ACTIVE');
  if (inactive) return sendError(res, 400, 'VALIDATION_FAILED', `Item ${inactive.code} is ${String((inactive as { status?: string }).status).toLowerCase()} and cannot be ordered.`);
  const landedCostMethod = ['VALUE', 'WEIGHT', 'QUANTITY'].includes(req.body.landedCostMethod) ? req.body.landedCostMethod : 'VALUE';
  const purchaseOrder = decimalsToNumbers(await prisma.purchaseOrder.create({
    data: {
      number: newDocumentNumber('PO'),
      supplierId: req.body.supplierId,
      locationId: req.body.locationId,
      createdById: req.user!.id,
      companyId: req.companyId ?? DEFAULT_COMPANY_ID,
      // Promise date: what the buyer said, else today plus the supplier's lead time.
      expectedAt: req.body.expectedAt ? new Date(req.body.expectedAt) : leadTimeDays ? new Date(Date.now() + leadTimeDays * 86_400_000) : null,
      notes: req.body.notes || null,
      totalAmount: normalized.reduce((sum, line) => sum + line.quantity * line.unitCost, 0),
      freightCost: Number(req.body.freightCost) || 0,
      customsCost: Number(req.body.customsCost) || 0,
      insuranceCost: Number(req.body.insuranceCost) || 0,
      handlingCost: Number(req.body.handlingCost) || 0,
      landedCostMethod,
      lines: { create: normalized },
    },
    include: { supplier: true, lines: { include: { item: true } } },
  }));
  return res.status(201).json({ purchaseOrder });
});

// Blueprint v4 §22/§18: receiving is lot/expiry aware, QC-gated, records damage and
// excess instead of hiding them, and is exactly-once per requestId.
router.post('/purchase-orders/:id/receive', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const requestId = typeof req.body.requestId === 'string' ? req.body.requestId.trim() : '';
  if (!requestId || requestId.length > 191) return sendError(res, 400, 'VALIDATION_FAILED', 'A valid requestId is required for retry-safe receiving.');

  const order = decimalsToNumbers(await prisma.purchaseOrder.findFirst({ where: { id: req.params.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID }, include: { lines: true } }));
  if (!order) return sendError(res, 404, 'NOT_FOUND', 'Purchase order not found.');

  const priorReceipt = await prisma.purchaseReceipt.findUnique({ where: { requestId } });
  if (priorReceipt) {
    if (priorReceipt.purchaseOrderId !== order.id) return sendError(res, 409, 'DUPLICATE_REQUEST', 'This requestId was already used for a different purchase order.');
    return res.json({ ...(priorReceipt.result as Record<string, unknown>), duplicate: true });
  }

  if (!isReceivablePo(order.status)) return sendError(res, 409, 'INVALID_TRANSITION', `A purchase order in ${order.status} cannot be received. It must be approved and still open.`);

  // Shape validation for the receipt lines runs here, after the
  // requestId/404/receivable guards above (the requestId check itself
  // stays where it was, ahead of the retry lookup).
  if (parseBody(req, res, poReceiveSchema) === null) return;
  const receipt: ReceiptLineInput[] = (Array.isArray(req.body.lines) ? req.body.lines : []).map((line: Record<string, unknown>) => ({
    lineId: String(line.lineId ?? ''),
    receivedQty: Number(line.receivedQty ?? 0),
    damagedQty: Number(line.damagedQty ?? 0),
    excessQty: Number(line.excessQty ?? 0),
    lotNo: typeof line.lotNo === 'string' ? line.lotNo : null,
    expiryDate: typeof line.expiryDate === 'string' && line.expiryDate ? line.expiryDate : null,
  }));
  const itemRows = await prisma.item.findMany({
    where: { id: { in: order.lines.map((line) => line.itemId) }, companyId: req.companyId ?? DEFAULT_COMPANY_ID },
    select: { id: true, code: true, category: true, lotRequired: true, expiryRequired: true },
  });
  const rules = new Map<string, ItemRules>(itemRows.map((row) => [row.id, { code: row.code, lotRequired: row.lotRequired ?? false, expiryRequired: row.expiryRequired ?? false }]));
  const plan = planPoReceipt({ orderNumber: order.number, lines: order.lines, receipt, items: rules });
  if (plan.ok === false) return sendError(res, 400, 'VALIDATION_FAILED', plan.message, { lineId: plan.lineId });

  // QC gate (blueprint §25): a checklist must exist for every good-stock line, and a failed one
  // sends that line's goods to quarantine instead of sellable stock.
  const { listMemoryQcTemplates, listMemoryQcInspections } = await import('../lib/qc-inspection.js');
  const templates = await prisma.qcChecklistTemplate.findMany({ where: { active: true, createdBy: { companyId: req.companyId ?? DEFAULT_COMPANY_ID } } }).catch(() => listMemoryQcTemplates().filter((row) => row.active));
  const inspections = (await prisma.qcInspection.findMany({ where: { sourceDocument: order.number, inspectedBy: { companyId: req.companyId ?? DEFAULT_COMPANY_ID } } }).catch(() => listMemoryQcInspections().filter((row) => row.sourceDocument === order.number))) as unknown as InspectionLike[];
  const bodyInspections: InspectionLike[] = (Array.isArray(req.body.qcInspections) ? req.body.qcInspections : []).map((entry: { itemId?: string; lineId?: string; results?: Record<string, QcCheckResult> }) => ({
    itemId: entry.itemId ?? null, sourceLineId: entry.lineId ?? null, results: entry.results ?? null,
  }));
  const recorded = [...inspections, ...bodyInspections];
  const categoryOf = new Map(itemRows.map((row) => [row.id, row.category ?? null]));
  const qcCheck = assertReceiptQcComplete(
    plan.postings.map((posting) => ({
      lineId: posting.lineId, itemId: posting.itemId, itemCategory: categoryOf.get(posting.itemId) ?? null,
      receivedQty: posting.goodQty, hasInspection: verdictForLine(recorded, { itemId: posting.itemId, lineId: posting.lineId }) !== null,
    })),
    templates,
  );
  if (qcCheck.ok === false) return sendError(res, 400, 'QC_REQUIRED', qcCheck.message, { itemId: qcCheck.itemId, lineId: qcCheck.lineId });
  const gated = quarantineFailedLines(
    plan.postings.map((posting) => ({ ...posting, lotId: posting.lotNo, receivedQty: posting.goodQty })),
    (line) => verdictForLine(recorded, { itemId: line.itemId, lineId: line.lineId }),
  );
  const postings = gated.lines.map((line) => ({ ...line, goodQty: line.receivedQty, arrivedQty: Math.round((line.receivedQty + line.damagedQty) * 1000) / 1000 }));

  let outcome: { purchaseOrder: DecimalsAsNumbers<Awaited<ReturnType<typeof prisma.purchaseOrder.findUniqueOrThrow>>>; postedStock: Array<{ itemId: string; lotId: string; lotNo: string; quantity: number; quarantined: number; beforeBalance: number; afterBalance: number }> };
  try {
    outcome = await prisma.$transaction(async (tx) => {
      const usesBins = await tx.bin.count({ where: { locationId: order.locationId, status: 'ACTIVE', location: { companyId: order.companyId } } }) > 0;
      const postedStock: Array<{ itemId: string; lotId: string; lotNo: string; quantity: number; quarantined: number; beforeBalance: number; afterBalance: number }> = [];
      for (const posting of postings) {
        await tx.purchaseOrderLine.update({ where: { id: posting.lineId }, data: { receivedQty: { increment: posting.arrivedQty } } });
        const existingLot = await tx.lot.findUnique({ where: { itemId_lotNo: { itemId: posting.itemId, lotNo: posting.lotNo } } });
        const expiry = posting.expiryDate ? new Date(posting.expiryDate) : null;
        if (existingLot?.expiryDate && expiry && existingLot.expiryDate.toISOString().slice(0, 10) !== posting.expiryDate) {
          throw new Error(`Lot ${posting.lotNo} already exists with expiry ${existingLot.expiryDate.toISOString().slice(0, 10)}; a lot number belongs to one batch.`);
        }
        const lot = existingLot ?? await tx.lot.create({
          data: { itemId: posting.itemId, lotNo: posting.lotNo, expiryDate: expiry, attributes: { source: 'purchase-order', purchaseOrderId: order.id } },
        });
        if (existingLot && !existingLot.expiryDate && expiry) await tx.lot.update({ where: { id: lot.id }, data: { expiryDate: expiry } });
        const quarantined = Math.round((posting.damagedQty + posting.excessQty) * 1000) / 1000;
        // Quarantined (damaged/excess) quantity is a different ledger bucket, not an
        // on-hand delta, so it stays a direct write; the sellable quantity goes
        // through the canonical posting service *inside this same transaction*, so
        // the journal row, ledger, audit and outbox commit with the receipt or not at all.
        if (quarantined > 0) {
          await tx.stockLedger.upsert({
            where: { companyId_itemId_lotId_locationId: { companyId: order.companyId, itemId: posting.itemId, lotId: lot.id, locationId: order.locationId } },
            update: { quarantine: { increment: quarantined }, version: { increment: 1 } },
            create: { itemId: posting.itemId, lotId: lot.id, locationId: order.locationId, onHand: 0, quarantine: quarantined, version: 1, companyId: order.companyId },
          });
        }
        let afterBalance: number;
        if (posting.goodQty > 0) {
          const posted = await postInventoryMovementInTransaction(tx, {
            tenant: { companyId: order.companyId, tenantId: DEFAULT_TENANT_ID, userId: req.user!.id, role: req.user!.role as TenantContext['role'] },
            itemId: posting.itemId, lotId: lot.id, locationId: order.locationId,
            movementType: 'PURCHASE_RECEIPT', qtyDelta: posting.goodQty,
            idempotencyKey: `po-receive:${requestId}:${posting.lineId}`,
            reason: 'Purchase order receive', sourceDocument: order.number, sourceLineId: posting.lineId, correlationId: order.id,
          });
          afterBalance = posted.balance.onHand;
          if (usesBins) await stageReceiptPutaway(tx, {
            companyId: order.companyId, itemId: posting.itemId, lotId: lot.id, locationId: order.locationId,
            quantity: posting.goodQty, sourceDocument: order.id, sourceLineId: posting.lineId,
          });
        } else {
          afterBalance = Number((await tx.stockLedger.findUnique({ where: { companyId_itemId_lotId_locationId: { companyId: order.companyId, itemId: posting.itemId, lotId: lot.id, locationId: order.locationId } } }))?.onHand ?? 0);
        }
        const ledger = { onHand: afterBalance };
        postedStock.push({
          itemId: posting.itemId, lotId: lot.id, lotNo: posting.lotNo, quantity: posting.goodQty, quarantined,
          beforeBalance: ledger.onHand - posting.goodQty, afterBalance: ledger.onHand,
        });
      }
      const lines = await tx.purchaseOrderLine.findMany({ where: { purchaseOrderId: order.id } });
      const status = statusAfterReceipt(order.lines, postings);
      void lines;
      const purchaseOrder = decimalsToNumbers(await tx.purchaseOrder.update({
        where: { id: order.id },
        data: { status },
        include: { supplier: true, lines: { include: { item: true } } },
      }));
      const savedReceipt = await tx.purchaseReceipt.create({
        data: { requestId, purchaseOrderId: order.id, receivedById: req.user!.id, result: JSON.parse(JSON.stringify({ purchaseOrder, stockPosted: postedStock })) },
        select: { id: true },
      });
      await queueStudioBusinessEvent(tx, { event: 'purchase-order.received', companyId: order.companyId, entityId: savedReceipt.id });
      return { purchaseOrder, postedStock };
    });
  } catch (error) {
    // Two identical requests at once: the loser hits the unique requestId and gets the winner's result.
    if ((error as { code?: string })?.code === 'P2002') {
      const winner = await prisma.purchaseReceipt.findUnique({ where: { requestId } });
      if (winner?.purchaseOrderId === order.id) return res.json({ ...(winner.result as Record<string, unknown>), duplicate: true });
      if (winner) return sendError(res, 409, 'DUPLICATE_REQUEST', 'This requestId was already used for a different purchase order.');
    }
    return sendError(res, 400, 'VALIDATION_FAILED', error instanceof Error ? error.message : 'Unable to receive this purchase order.');
  }
  const { purchaseOrder, postedStock } = outcome;
  for (const receipt of postedStock) {
    try {
      ensureLotRecord(receipt.itemId, receipt.lotNo, null, { source: 'purchase-order' }, receipt.lotId);
    } catch {
      // Item may not be in the in-memory catalogue during isolated tests.
    }
  }
  // Damage and excess are cases to resolve, not silent balance changes (blueprint §26).
  for (const posting of postings) {
    const line = order.lines.find((row) => row.id === posting.lineId);
    const lotId = postedStock.find((row) => row.itemId === posting.itemId && row.lotNo === posting.lotNo)?.lotId ?? null;
    const base = { itemId: posting.itemId, lotId, locationId: order.locationId, sourceDocument: order.number, sourceLineId: posting.lineId, reportedById: req.user!.id, companyId: order.companyId };
    if (posting.damagedQty > 0) {
      void createExceptionCase({ ...base, type: 'DAMAGE', title: `Damaged receipt on ${order.number}`, description: `${posting.damagedQty} unit(s) arrived damaged or failed QC.`, quantity: posting.damagedQty });
    }
    if (posting.excessQty > 0) {
      void createExceptionCase({ ...base, type: 'EXCESS_RECEIPT', title: `Excess receipt on ${order.number}`, description: `${posting.excessQty} unit(s) beyond the ordered ${line?.quantity ?? ''}. Accept or refuse.`, quantity: posting.excessQty });
    }
  }

  // Blueprint P7 "Landed cost": if this PO carries freight/customs/
  // insurance/handling charges, allocate them across this receipt's lines
  // and stamp the true landed unit cost onto each received lot - never
  // touches the ledger, purely a cost attribute for margin truth.
  const totalLandedCharges = (order.freightCost ?? 0) + (order.customsCost ?? 0) + (order.insuranceCost ?? 0) + (order.handlingCost ?? 0);
  if (totalLandedCharges > 0 && postedStock.length) {
    const unitCostByItem = new Map(order.lines.map((line) => [line.itemId, line.unitCost]));
    const lineWeights = req.body.lineWeights && typeof req.body.lineWeights === 'object' ? req.body.lineWeights as Record<string, unknown> : {};
    const method = (order.landedCostMethod as LandedCostMethod) ?? 'VALUE';
    const allocations = allocateLandedCost(
      postedStock.map((receipt) => ({
        itemId: receipt.itemId,
        quantity: receipt.quantity,
        unitCost: unitCostByItem.get(receipt.itemId) ?? 0,
        weightKg: typeof lineWeights[receipt.itemId] === 'number' ? (lineWeights[receipt.itemId] as number) : null,
      })),
      { freight: order.freightCost ?? 0, customs: order.customsCost ?? 0, insurance: order.insuranceCost ?? 0, handling: order.handlingCost ?? 0 },
      method,
    );
    for (let index = 0; index < postedStock.length; index += 1) {
      const receipt = postedStock[index];
      const allocation = allocations[index];
      const lot = await prisma.lot.findUnique({ where: { id: receipt.lotId } });
      const attributes = (lot?.attributes && typeof lot.attributes === 'object' ? lot.attributes : {}) as Record<string, unknown>;
      await prisma.lot.update({
        where: { id: receipt.lotId },
        data: { attributes: { ...attributes, landedUnitCost: allocation.landedUnitCost, landedCostAllocatedCharge: allocation.allocatedCharge, landedCostMethod: method } },
      }).catch(() => undefined);
    }
  }

  void emitWebhookEvent({
    type: 'purchase-order.received',
    entityId: purchaseOrder.id,
    data: {
      purchaseOrderId: purchaseOrder.id,
      status: purchaseOrder.status,
      locationId: order.locationId,
      stockPosted: postedStock,
    },
  });
  return res.json({ purchaseOrder, stockPosted: postedStock, duplicate: false });
});

router.patch('/purchase-orders/:id/status', async (req, res) => {
  const buyer = isPurchaser(req);
  if (!buyer && !requireAdmin(req, res)) return;
  // Shape validation runs here, before the lookup — exactly where the
  // isPoStatus check used to run.
  if (parseBody(req, res, purchaseOrderStatusSchema) === null) return;
  const to = req.body.status;
  if (buyer && to !== 'SUBMITTED') return sendError(res, 403, 'FORBIDDEN', 'Purchasers may submit their drafts for approval.');
  const ctx = tenantContext(req);
  const allowed = buyer ? await readPurchaserLocationIds(ctx, 'EDIT') : undefined;
  const order = decimalsToNumbers(await prisma.purchaseOrder.findFirst({
    where: { id: req.params.id, companyId: ctx.companyId,
      ...(allowed ? { locationId: { in: allowed }, createdById: ctx.userId, supplier: { companyId: ctx.companyId },
        lines: { every: { item: { companyId: ctx.companyId } } } } : {}) },
    include: { lines: true, supplierInvoices: { select: { status: true } } },
  }));
  if (!order) return sendError(res, 404, 'NOT_FOUND', 'Purchase order not found.');
  const note = typeof req.body.note === 'string' ? req.body.note.trim().slice(0, 2000) : '';
  const check = checkPoMove({
    from: (isPoStatus(order.status) ? order.status : 'DRAFT') as PoStatus, to,
    anyReceived: order.lines.some((line) => line.receivedQty > 0),
    invoiceStatuses: order.supplierInvoices.map((invoice) => invoice.status), note,
  });
  if (check.ok === false) return sendError(res, 409, 'CONFLICT', check.message);

  // Blueprint §27: approval is a policy gate (value / branch thresholds), not just a status flip.
  if (to === 'APPROVED') {
    const lineRevisions = order.lines.map((line) => `${line.id}:${line.updatedAt.toISOString()}`).sort();
    const gate = await checkApprovalGate({
      triggerType: 'PO_APPROVE', entityType: 'PurchaseOrder', entityId: order.id,
      locationId: order.locationId, value: order.totalAmount, requestedById: req.user!.id,
      intent: [order.supplierId, order.updatedAt.toISOString(), lineRevisions],
      companyId: req.companyId ?? DEFAULT_COMPANY_ID,
    });
    if (gate.blocked) return sendError(res, 409, 'CONFLICT', gate.reason, { approvalRequestId: gate.requestId, requiredApproverRole: gate.requiredApproverRole });
  }
  const now = new Date();
  const purchaseOrder = await transitionPurchaseOrderStatus({
    entityId: order.id,
    companyId: req.companyId ?? DEFAULT_COMPANY_ID,
    to,
    actorId: req.user!.id,
    actorRole: req.user!.role,
    data: {
      ...(to === 'APPROVED' ? { approvedAt: now, approvedById: req.user!.id } : {}),
      ...(to === 'SENT' ? { sentAt: now } : {}),
      ...(to === 'CLOSED' ? { closedAt: now, closeNote: note || null } : {}),
    },
  });
  await persistAudit(recordAudit({
    actorId: req.user!.id, actorRole: req.user!.role, action: `PURCHASE_ORDER_${to}`,
    entityType: 'PurchaseOrder', entityId: order.id, metadata: { from: order.status, ...(note ? { note } : {}) },
  }));
  return res.json({ purchaseOrder });
});

// Blueprint v4 §22 planning: recommend, with the working shown. Creating draft POs is a separate call.
router.get('/purchase-orders/plan', async (req, res) => {
  const buyer = isPurchaser(req);
  if (!buyer && !requireAdmin(req, res)) return;
  const locationId = typeof req.query.locationId === 'string' ? req.query.locationId : '';
  if (!locationId) return sendError(res, 400, 'VALIDATION_FAILED', 'locationId is required.');
  const ctx = tenantContext(req);
  const { companyId } = ctx;
  const assigned = buyer ? await readPurchaserLocationIds(ctx, 'VIEW') : undefined;
  if (assigned && !assigned.includes(locationId)) return sendError(res, 404, 'NOT_FOUND', 'Location not found.');
  const location = await prisma.location.findFirst({ where: { id: locationId, companyId: req.companyId ?? DEFAULT_COMPANY_ID } });
  if (!location) return sendError(res, 404, 'NOT_FOUND', 'Location not found.');
  const windowDays = Number(req.query.windowDays) > 0 ? Math.min(Number(req.query.windowDays), 180) : 30;
  const since = new Date(Date.now() - windowDays * 86_400_000);

  const rules = await prisma.reorderRule.findMany({ where: { locationId, companyId, item: { companyId } } });
  const itemIds = rules.map((rule) => rule.itemId);
  if (!itemIds.length) return res.json({ locationId, windowDays, suggestions: [], groups: [], skipped: [], note: 'No reorder rules are set for this location.' });

  const [items, ledger, openLines, transfers, sales, lastLines, suppliers] = await Promise.all([
    prisma.item.findMany({ where: { id: { in: itemIds }, companyId }, select: { id: true, code: true, name: true, decimalQuantity: true } }),
    prisma.stockLedger.findMany({ where: { locationId, companyId, itemId: { in: itemIds } }, select: { itemId: true, onHand: true, reserved: true, lot: { select: { status: true, expiryDate: true } } } }),
    prisma.purchaseOrderLine.findMany({
      where: { itemId: { in: itemIds }, purchaseOrder: { locationId, companyId, status: { in: [...OPEN_PO_STATUSES] } } },
      select: { itemId: true, quantity: true, receivedQty: true },
    }),
    prisma.transfer.findMany({
      where: { destinationLocationId: locationId, status: { in: ['DISPATCHED', 'IN_TRANSIT', 'PARTIAL_RECEIVED'] }, companyId: req.companyId ?? DEFAULT_COMPANY_ID },
      include: { lines: true },
    }),
    loadSalesEvents({ since, locationId, itemIds, companyId }),
    prisma.purchaseOrderLine.findMany({
      where: { itemId: { in: itemIds }, purchaseOrder: { companyId, supplier: { companyId },
        ...(assigned ? { locationId: { in: assigned } } : {}), status: { not: 'CANCELLED' } } },
      select: { itemId: true, unitCost: true, purchaseOrder: { select: { supplierId: true, createdAt: true } } },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.supplier.findMany({ where: { companyId: req.companyId ?? DEFAULT_COMPANY_ID } }),
  ]);
  const sum = <T,>(rows: T[], pick: (row: T) => [string, number]) => {
    const totals = new Map<string, number>();
    for (const row of rows) { const [key, value] = pick(row); totals.set(key, (totals.get(key) ?? 0) + value); }
    return totals;
  };
  // Cover = stock that can actually be sold: blocked, quarantined and expired lots are not cover (audit O-6).
  const sellable = (rows: typeof ledger) => rows.map((row) => ({ ...sellableParts([{ ...row, onHand: Number(row.onHand), reserved: Number(row.reserved) }]), itemId: row.itemId }));
  const onHand = sum(sellable(ledger), (row) => [row.itemId, row.onHand]);
  const reserved = sum(sellable(ledger), (row) => [row.itemId, row.reserved]);
  const open = sum(openLines, (row) => [row.itemId, Math.max(0, row.quantity - row.receivedQty)]);
  const inTransit = sum(transfers.flatMap((transfer) => transfer.lines), (row) => [row.itemId, Math.max(0, Number(row.requestedQty) - Number(row.receivedQty) - Number(row.damagedQty) - Number(row.shortageQty))]);
  const sold = sum(sales, (row) => [row.itemId, row.qty]);
  // The supplier an item was last bought from is the default; the buyer can change it in the draft.
  const lastSupplier = new Map<string, { supplierId: string; unitCost: number }>();
  for (const line of lastLines) if (!lastSupplier.has(line.itemId)) lastSupplier.set(line.itemId, { supplierId: line.purchaseOrder.supplierId, unitCost: Number(line.unitCost) });
  const catalog = new Map(items.map((item) => [item.id, item]));

  // Lead time measured from each supplier's own completed orders (placed -> last receipt), so the plan
  // can use real delivery times and their variability instead of a default (audit O-3).
  const history = await prisma.purchaseOrder.findMany({
    where: { companyId, supplier: { companyId }, ...(assigned ? { locationId: { in: assigned } } : {}),
      status: { in: ['RECEIVED', 'CLOSED'] }, createdAt: { gte: new Date(Date.now() - 365 * 86_400_000) } },
    select: { id: true, supplierId: true, createdAt: true, approvedAt: true, sentAt: true, updatedAt: true },
  });
  const receipts = history.length
    ? await prisma.purchaseReceipt.findMany({ where: { purchaseOrderId: { in: history.map((order) => order.id) } }, select: { purchaseOrderId: true, createdAt: true } }).catch(() => [])
    : [];
  const lastReceipt = new Map<string, Date>();
  for (const receipt of receipts) {
    const seen = lastReceipt.get(receipt.purchaseOrderId);
    if (!seen || receipt.createdAt > seen) lastReceipt.set(receipt.purchaseOrderId, receipt.createdAt);
  }
  const bySupplier = new Map<string, Array<{ completedAt: string; createdAt: string; orderedAt: string }>>();
  for (const order of history) {
    const list = bySupplier.get(order.supplierId) ?? [];
    list.push({ completedAt: (lastReceipt.get(order.id) ?? order.updatedAt).toISOString(), createdAt: order.createdAt.toISOString(), orderedAt: (order.sentAt ?? order.approvedAt ?? order.createdAt).toISOString() });
    bySupplier.set(order.supplierId, list);
  }

  const breakRows = await prisma.supplierPriceBreak.findMany({ where: { companyId: req.companyId ?? DEFAULT_COMPANY_ID, itemId: { in: itemIds } }, select: { supplierId: true, itemId: true, minQty: true, unitCost: true } });
  const breaksFor = (itemId: string, supplierId: string | undefined) => breakRows.filter((row) => row.itemId === itemId && row.supplierId === supplierId).map((row) => ({ minQty: Number(row.minQty), unitCost: Number(row.unitCost) }));
  const planInputs: PlanInput[] = rules.map((rule) => ({
    priceBreaks: breaksFor(rule.itemId, lastSupplier.get(rule.itemId)?.supplierId),
    itemId: rule.itemId, code: catalog.get(rule.itemId)?.code, name: catalog.get(rule.itemId)?.name,
    onHand: onHand.get(rule.itemId) ?? 0, reserved: reserved.get(rule.itemId) ?? 0, minQty: Number(rule.minQty), targetQty: Number(rule.targetQty),
    openPoQty: open.get(rule.itemId) ?? 0, inTransitQty: inTransit.get(rule.itemId) ?? 0,
    avgDailyDemand: (sold.get(rule.itemId) ?? 0) / windowDays, demandDays: (sold.get(rule.itemId) ?? 0) > 0 ? windowDays : 0,
    orderMultiple: rule.orderMultiple == null ? null : Number(rule.orderMultiple),
    decimal: Boolean(catalog.get(rule.itemId)?.decimalQuantity), unitCost: lastSupplier.get(rule.itemId)?.unitCost, supplierId: lastSupplier.get(rule.itemId)?.supplierId ?? null,
  }));
  // EOQ is opt-in: it needs the buyer's own cost of placing an order and yearly holding rate, which the system cannot know.
  const orderingCost = Number(req.query.orderingCost) > 0 ? Number(req.query.orderingCost) : undefined;
  const holdingRate = Number(req.query.holdingRatePercent) > 0 ? Number(req.query.holdingRatePercent) / 100 : undefined;
  const result = planPurchases({
    orderingCost, holdingRate, budget: Number(req.query.budget) >= 0 && req.query.budget !== undefined && req.query.budget !== '' ? Number(req.query.budget) : undefined,
    items: planInputs,
    suppliers: suppliers.map((supplier) => ({ id: supplier.id, name: supplier.name, measured: supplierLeadTimeStats(bySupplier.get(supplier.id) ?? []), leadTimeDays: (supplier as { leadTimeDays?: number | null }).leadTimeDays, moq: supplier.moq == null ? null : Number(supplier.moq), status: (supplier as { status?: string | null }).status })),
  });
  return res.json({ locationId, windowDays, ...result, groups: groupBySupplier(result.suggestions) });
});

// The human action: turn chosen suggestions into DRAFT purchase orders, one per supplier.
router.post('/purchase-orders/plan/draft', async (req, res) => {
  const buyer = isPurchaser(req);
  if (!buyer && !requireAdmin(req, res)) return;
  const input = parseBody(req, res, poPlanDraftSchema);
  if (!input) return;
  const ctx = tenantContext(req);
  if (buyer && !(await readPurchaserLocationIds(ctx, 'CREATE')).includes(input.locationId)) {
    return sendError(res, 404, 'NOT_FOUND', 'Location not found.');
  }
  try {
    const purchaseOrders = await createPurchasePlanDrafts(ctx, input.locationId, input.groups);
    return res.status(201).json({ purchaseOrders });
  } catch (error) {
    if (isDomainError(error)) return sendError(res, statusForErrorCode(error.code), error.code, error.message);
    throw error;
  }
});

router.get('/purchase-orders/:id/invoices', async (req, res) => {
  if (!requireReportingRole(req, res)) return;
  const invoices = decimalsToNumbers(await prisma.supplierInvoice.findMany({
    where: { purchaseOrderId: req.params.id, purchaseOrder: { companyId: req.companyId ?? DEFAULT_COMPANY_ID } },
    include: { lines: true },
    orderBy: { createdAt: 'desc' },
  }));
  return res.json({ invoices });
});

router.post('/purchase-orders/:id/invoices', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // Shape validation runs here, before the lookup — exactly where the
  // invoice-number/lines presence and line-filter checks used to run.
  if (parseBody(req, res, poInvoiceSchema) === null) return;
  const invoiceNumber = typeof req.body.invoiceNumber === 'string' ? req.body.invoiceNumber.trim() : '';
  const lines = Array.isArray(req.body.lines) ? req.body.lines : [];
  const normalizedLines = lines
    .map((line: { itemId?: string; invoicedQty?: number; unitCost?: number }) => ({
      itemId: String(line.itemId || ''), invoicedQty: Number(line.invoicedQty), unitCost: Number(line.unitCost),
    }))
    .filter((line: { itemId: string; invoicedQty: number; unitCost: number }) => line.itemId && Number.isFinite(line.invoicedQty) && line.invoicedQty > 0);

  const order = decimalsToNumbers(await prisma.purchaseOrder.findFirst({ where: { id: req.params.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID }, include: { lines: true } }));
  if (!order) return sendError(res, 404, 'NOT_FOUND', 'Purchase order not found.');

  const poLines = order.lines.map((line) => ({ itemId: line.itemId, orderedQty: line.quantity, receivedQty: line.receivedQty, unitCost: line.unitCost }));
  const tolerancePercent = Number.isFinite(Number(req.body.tolerancePercent)) ? Number(req.body.tolerancePercent) : undefined;
  const matchResult = matchThreeWay(poLines, normalizedLines, tolerancePercent);

  const invoice = decimalsToNumbers(await prisma.supplierInvoice.create({
    data: {
      purchaseOrderId: order.id,
      invoiceNumber,
      invoiceDate: req.body.invoiceDate ? new Date(req.body.invoiceDate) : null,
      totalAmount: normalizedLines.reduce((sum, line) => sum + line.invoicedQty * line.unitCost, 0),
      status: matchResult.matched ? 'MATCHED' : 'EXCEPTION',
      matchResult: matchResult as unknown as object,
      createdById: req.user!.id,
      lines: { create: normalizedLines },
    },
    include: { lines: true },
  }));
  await persistAudit(recordAudit({
    actorId: req.user!.id, actorRole: req.user!.role, action: 'SUPPLIER_INVOICE_MATCHED',
    entityType: 'SupplierInvoice', entityId: invoice.id,
    metadata: { purchaseOrderId: order.id, status: invoice.status, exceptionLines: matchResult.lines.filter((line) => line.exceptions.length).length },
  }));
  return res.status(201).json({ invoice, matchResult });
});

// Blueprint P9 "Retail pricing: MRP, retail, wholesale, institutional, web,
// marketplace, branch, customer group, promotional price" with guardrails
// (lib/price-guardrails.ts). branchId null means company-wide; the most
// branch-specific, currently-effective row wins when resolving a price.
router.get('/items/:itemId/prices', async (req, res) => {
  if (!requireReportingRole(req, res)) return;
  const priceType = typeof req.query.priceType === 'string' ? req.query.priceType : undefined;
  const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : undefined;
  const priceLists = await prisma.priceList.findMany({
    where: {
      companyId: req.companyId ?? DEFAULT_COMPANY_ID,
      itemId: req.params.itemId,
      ...(priceType ? { priceType } : {}),
      ...(branchId ? { branchId } : {}),
    },
    orderBy: [{ priceType: 'asc' }, { branchId: 'asc' }, { effectiveFrom: 'desc' }],
  });
  // price is Decimal(14,2) in the database; the API keeps returning a JSON number.
  return res.json({ priceLists: priceLists.map((row) => ({ ...row, price: Number(row.price) })) });
});

// Blueprint P9 price resolution: the one price that actually applies to
// this item, right now, for the given branch/customer-group - resolved
// deterministically via lib/price-resolution.ts's "most specific,
// currently effective" rule, never an average across the price list.
router.get('/items/:itemId/price', async (req, res) => {
  if (!requireReportingRole(req, res)) return;
  const priceType = typeof req.query.priceType === 'string' ? req.query.priceType : 'RETAIL';
  const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : null;
  const customerGroup = typeof req.query.customerGroup === 'string' ? req.query.customerGroup : null;
  const at = typeof req.query.at === 'string' ? req.query.at : undefined;
  const candidates = await prisma.priceList.findMany({ where: { companyId: req.companyId ?? DEFAULT_COMPANY_ID, itemId: req.params.itemId, priceType } });
  const resolved = resolvePrice(
    candidates.map((row) => ({
      id: row.id, price: Number(row.price), branchId: row.branchId, customerGroup: row.customerGroup,
      effectiveFrom: row.effectiveFrom.toISOString(), effectiveTo: row.effectiveTo?.toISOString() ?? null, status: row.status,
    })),
    { branchId, customerGroup, at },
  );
  if (!resolved) return sendError(res, 404, 'NOT_FOUND', `No effective ${priceType} price found for this item.`);
  return res.json({ price: resolved });
});

router.post('/items/:itemId/prices', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // Shape validation runs here, before the item lookup — exactly where
  // the price-type/price presence check used to run.
  if (parseBody(req, res, priceCreateSchema) === null) return;
  const priceType = typeof req.body.priceType === 'string' ? req.body.priceType.trim() : '';
  const proposedPrice = Number(req.body.price);

  const item = await prisma.item.findFirst({ where: { id: req.params.itemId, companyId: req.companyId ?? DEFAULT_COMPANY_ID } });
  if (!item) return sendError(res, 404, 'NOT_FOUND', 'Item not found.');

  const effectiveFrom = req.body.effectiveFrom ? String(req.body.effectiveFrom) : null;
  const effectiveTo = req.body.effectiveTo ? String(req.body.effectiveTo) : null;
  const minMarginPercent = Number.isFinite(Number(req.body.minMarginPercent)) ? Number(req.body.minMarginPercent) : null;
  const mrp = Number.isFinite(Number(req.body.mrp)) ? Number(req.body.mrp) : null;
  const landedCost = Number.isFinite(Number(req.body.landedCost)) ? Number(req.body.landedCost) : null;

  const guardrail = validatePrice({ proposedPrice, mrp, landedCost, minMarginPercent, effectiveFrom, effectiveTo });
  if (!guardrail.ok) {
    return sendError(res, 422, 'VALIDATION_FAILED', 'Price violates a guardrail.', { guardrail });
  }

  const priceList = await prisma.priceList.create({
    data: {
      itemId: item.id,
      priceType,
      branchId: typeof req.body.branchId === 'string' ? req.body.branchId : null,
      customerGroup: typeof req.body.customerGroup === 'string' ? req.body.customerGroup : null,
      price: proposedPrice,
      effectiveFrom: effectiveFrom ? new Date(effectiveFrom) : undefined,
      effectiveTo: effectiveTo ? new Date(effectiveTo) : null,
      createdById: req.user!.id,
      companyId: req.companyId ?? DEFAULT_COMPANY_ID,
    },
  });
  await persistAudit(recordAudit({
    actorId: req.user!.id, actorRole: req.user!.role, action: 'PRICE_LIST_CREATED',
    entityType: 'PriceList', entityId: priceList.id,
    metadata: { itemId: item.id, priceType, price: proposedPrice, warnings: guardrail.violations.map((v) => v.code) },
  }));
  return res.status(201).json({ priceList: { ...priceList, price: Number(priceList.price) }, guardrail });
});

router.get('/saved-reports', async (req, res) => {
  if (!requireReportingRole(req, res)) return;
  const savedReports = await prisma.savedReport.findMany({
    where: { companyId: req.companyId ?? DEFAULT_COMPANY_ID, OR: [{ ownerId: req.user!.id }, { isShared: true }] },
    orderBy: [{ updatedAt: 'desc' }, { name: 'asc' }],
  });
  return res.json({ savedReports });
});

router.post('/saved-reports', async (req, res) => {
  if (!requireReportingRole(req, res)) return;
  // Shape validation runs here, before the create — exactly where the
  // name/type check used to run.
  if (parseBody(req, res, savedReportSchema) === null) return;
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const reportType = typeof req.body.reportType === 'string' ? req.body.reportType : '';
  const locationId = typeof req.body.locationId === 'string' ? req.body.locationId : null;
  if (locationId && !['ADMIN', 'ADMIN_USER'].includes(req.user!.role) && !(req.user!.locationIds ?? []).includes(locationId)) {
    return sendError(res, 403, 'FORBIDDEN', 'Saved report location access denied.');
  }
  const savedReport = await prisma.savedReport.create({
    data: {
      ownerId: req.user!.id,
      companyId: req.companyId ?? DEFAULT_COMPANY_ID,
      name,
      reportType,
      locationId,
      config: req.body.config && typeof req.body.config === 'object' ? req.body.config : undefined,
      isShared: ['ADMIN', 'ADMIN_USER'].includes(req.user!.role) && Boolean(req.body.isShared),
    },
  });
  return res.status(201).json({ savedReport });
});

router.delete('/saved-reports/:id', async (req, res) => {
  if (!requireReportingRole(req, res)) return;
  const savedReport = await prisma.savedReport.findFirst({ where: { id: req.params.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID } });
  if (!savedReport) return sendError(res, 404, 'NOT_FOUND', 'Saved report not found.');
  if (!['ADMIN', 'ADMIN_USER'].includes(req.user!.role) && savedReport.ownerId !== req.user!.id) {
    return sendError(res, 403, 'FORBIDDEN', 'Only the report owner or an Admin can delete this report.');
  }
  await prisma.savedReport.delete({ where: { id: savedReport.id } });
  return res.status(204).send();
});

// Blueprint "Folders/tags/views: saved smart folders/views" - a saved
// filter (lib/saved-view-filter.ts), re-run against the live item list on
// every GET .../items call rather than holding a static, staleness-prone
// snapshot of item ids.
router.get('/saved-views', async (req, res) => {
  const savedViews = await prisma.savedView.findMany({
    where: {
      companyId: req.companyId ?? DEFAULT_COMPANY_ID,
      OR: [{ ownerId: req.user!.id }, { isShared: true }],
      // Table views (web list pages) are stored as entityType `TABLE:<tableId>`; `?entityType=` narrows to one.
      ...(typeof req.query.entityType === 'string' && req.query.entityType ? { entityType: req.query.entityType } : {}),
    },
    orderBy: [{ updatedAt: 'desc' }, { name: 'asc' }],
  });
  return res.json({ savedViews });
});

router.post('/saved-views', async (req, res) => {
  // Shape validation runs here, before the create — exactly where the
  // name-length check used to run.
  if (parseBody(req, res, savedViewSchema) === null) return;
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const filter = req.body.filter && typeof req.body.filter === 'object' ? req.body.filter : {};
  const savedView = await prisma.savedView.create({
    data: {
      ownerId: req.user!.id,
      name,
      entityType: typeof req.body.entityType === 'string' ? req.body.entityType : 'ITEM',
      filter,
      isShared: ['ADMIN', 'ADMIN_USER'].includes(req.user!.role) && Boolean(req.body.isShared),
      companyId: req.companyId ?? DEFAULT_COMPANY_ID,
    },
  });
  return res.status(201).json({ savedView });
});

router.delete('/saved-views/:id', async (req, res) => {
  const savedView = await prisma.savedView.findFirst({ where: { id: req.params.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID } });
  if (!savedView) return sendError(res, 404, 'NOT_FOUND', 'Saved view not found.');
  if (!['ADMIN', 'ADMIN_USER'].includes(req.user!.role) && savedView.ownerId !== req.user!.id) {
    return sendError(res, 403, 'FORBIDDEN', 'Only the view owner or an Admin can delete this view.');
  }
  await prisma.savedView.delete({ where: { id: savedView.id } });
  return res.status(204).send();
});

router.get('/saved-views/:id/items', async (req, res) => {
  const savedView = await prisma.savedView.findFirst({ where: { id: req.params.id, companyId: req.companyId ?? DEFAULT_COMPANY_ID } });
  if (!savedView) return sendError(res, 404, 'NOT_FOUND', 'Saved view not found.');
  if (!savedView.isShared && savedView.ownerId !== req.user!.id && !['ADMIN', 'ADMIN_USER'].includes(req.user!.role)) {
    return sendError(res, 403, 'FORBIDDEN', 'This saved view is private to its owner.');
  }
  const items = await prisma.item.findMany({ where: { companyId: req.companyId ?? DEFAULT_COMPANY_ID }, include: { tags: true } });
  const filterableItems = items.map((item) => ({
    id: item.id, name: item.name, code: item.code, category: item.category, subcategory: item.subcategory,
    tagIds: item.tags.map((t) => t.tagId),
  }));
  const matched = applySavedViewFilter(filterableItems, savedView.filter as SavedViewFilterConfig);
  return res.json({ savedView, items: matched });
});

export default router;
