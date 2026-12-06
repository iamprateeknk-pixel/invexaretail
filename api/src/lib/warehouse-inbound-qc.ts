import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from './errors.js';
import { DEFAULT_QC_CHECKS, evaluateInspection, findTemplateForCategory } from './qc-inspection.js';
import type { ReceiptLineInput } from './receipt-validation.js';
import { readItemLotLabels } from './repositories/item-repository.js';
import type { TenantContext } from './tenant-context.js';

const checksSchema = z.array(z.object({ key: z.string().min(1), label: z.string().min(1) }));
export const inboundInspectionsSchema = z.array(z.object({
  lineId: z.string().min(1).max(191),
  templateId: z.string().min(1).max(191),
  templateVersion: z.iso.datetime(),
  results: z.record(z.string(), z.enum(['PASS', 'FAIL', 'NA'])),
}));
type InboundInspections = z.infer<typeof inboundInspectionsSchema>;
type TransferLine = { id: string; itemId: string; lotId: string };

export async function readInboundQc(ctx: TenantContext, lines: TransferLine[], db: Prisma.TransactionClient) {
  const [items, templates] = await Promise.all([
    readItemLotLabels(ctx, [...new Set(lines.map(({ itemId }) => itemId))], [...new Set(lines.map(({ lotId }) => lotId))], db),
    db.qcChecklistTemplate.findMany({ where: { active: true, createdBy: { companyId: ctx.companyId } },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }] }),
  ]);
  const itemsById = new Map(items.map((item) => [item.id, item]));
  return new Map(lines.map((line) => {
    const item = itemsById.get(line.itemId);
    const template = findTemplateForCategory(templates, item?.category ?? null);
    const parsed = template && checksSchema.safeParse(template.checks);
    const checks = parsed?.success && parsed.data.length ? parsed.data : DEFAULT_QC_CHECKS;
    return [line.id, { item, qc: template ? { templateId: template.id, templateVersion: template.updatedAt.toISOString(), checks } : null }];
  }));
}

export async function recordInboundQc(db: Prisma.TransactionClient, ctx: TenantContext, input: {
  transferId: string;
  destinationLocationId: string;
  transferLines: TransferLine[];
  lines: ReceiptLineInput[];
  inspections: InboundInspections;
}) {
  const details = await readInboundQc(ctx, input.transferLines, db);
  const actual = new Map(input.transferLines.map((line) => [line.id, line]));
  const submitted = new Map(input.inspections.map((inspection) => [inspection.lineId, inspection]));
  if (submitted.size !== input.inspections.length) throw new DomainError('VALIDATION_FAILED', 'Record one checklist per lot line.');
  for (const line of input.lines) {
    const target = line.lineId && actual.get(line.lineId);
    if (!target || target.itemId !== line.itemId || target.lotId !== line.lotId) {
      throw new DomainError('VALIDATION_FAILED', 'Receipt item and lot must match the selected transfer line.');
    }
    const qc = details.get(target.id)?.qc;
    if (line.receivedQty === 0 || !qc) continue;
    const inspection = submitted.get(target.id);
    if (!inspection || inspection.templateId !== qc.templateId || inspection.templateVersion !== qc.templateVersion
      || Object.keys(inspection.results).length !== qc.checks.length
      || !qc.checks.every(({ key }) => Object.hasOwn(inspection.results, key))) {
      throw new DomainError('QC_REQUIRED', 'Complete the current QC checklist for each lot receiving good stock. Reload if a checklist changed.');
    }
    submitted.delete(target.id);
    await db.qcInspection.create({ data: {
      inspectedById: ctx.userId, tenantId: ctx.tenantId, templateId: qc.templateId,
      itemId: target.itemId, lotId: target.lotId, locationId: input.destinationLocationId,
      sourceDocument: input.transferId, sourceLineId: target.id,
      results: inspection.results, overallResult: evaluateInspection(inspection.results),
    } });
  }
  if (submitted.size) throw new DomainError('VALIDATION_FAILED', 'A QC checklist was submitted for a lot that does not require inspection.');
  const failures = new Set(input.inspections.filter(({ results }) => evaluateInspection(results) === 'FAIL').map(({ lineId }) => lineId));
  return input.lines.map((line) => failures.has(line.lineId!) ? {
    ...line, receivedQty: 0, damagedQty: line.damagedQty + line.receivedQty,
  } : line);
}
