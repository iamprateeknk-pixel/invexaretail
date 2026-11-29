import { Prisma } from '@prisma/client';
import { replaceContents } from './array-utils.js';
import { prisma, resolveDatabaseUrl } from './db.js';
import type { AuditFilter } from './report-builders.js';
import { canManageStudioTasks } from './saas/studio-task-access.js';
import type { TenantContext } from './tenant-context.js';

// Mirrors persistence.ts's databaseEnabled: the API serves either from
// Postgres or (demo mode) from memory alone.
const databaseEnabled = Boolean(resolveDatabaseUrl());
export type AuditEvent = {
  id: string;
  actorId: string;
  actorRole: string;
  action: string;
  entityType: string;
  entityId: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
};

const events: AuditEvent[] = [];

export function replaceAuditEvents(input: AuditEvent[]): void {
  replaceContents(events, input.map((event) => ({ ...event })));
}

function persistAuditEvent(event: AuditEvent): void {
  try {
    prisma.auditLog
      .upsert({
        where: { id: event.id },
        update: { action: event.action, metadata: event.metadata as Prisma.InputJsonValue },
        create: {
          id: event.id,
          actorId: event.actorId,
          actorRole: event.actorRole,
          action: event.action,
          entityType: event.entityType,
          entityId: event.entityId,
          metadata: event.metadata as Prisma.InputJsonValue,
          createdAt: new Date(event.createdAt),
        },
      })
      .catch((error) => {
        console.error('audit persist failed:', error instanceof Error ? error.message : error);
      });
  } catch (error) {
    console.error('audit persist failed:', error instanceof Error ? error.message : error);
  }
}

export function recordAudit(input: Omit<AuditEvent, 'id' | 'createdAt'>): AuditEvent {
  const event: AuditEvent = {
    ...input,
    id: `audit-${Math.random().toString(36).slice(2, 10)}`,
    createdAt: new Date().toISOString(),
  };
  events.unshift(event);
  // The AuditLog table is the audit record; the in-memory array is only a
  // read cache for this process. recordAudit stays synchronous for its many
  // callers, so the write is fire-and-forget, but in database mode it is
  // ALWAYS attempted (previously only callers that separately remembered
  // persistAudit() ever reached the database, so audit trails silently
  // depended on which route recorded them). Upsert by id makes this converge
  // with persistAudit() on the same single row when both run.
  if (databaseEnabled) persistAuditEvent(event);
  return { ...event };
}

export function listAuditEvents(): AuditEvent[] {
  return events.map((event) => ({ ...event, metadata: event.metadata ? { ...event.metadata } : undefined }));
}

export async function readAuditExport(ctx: TenantContext, filter: AuditFilter): Promise<AuditEvent[]> {
  const rows = await prisma.$queryRaw<Array<Omit<AuditEvent, 'createdAt'> & { createdAt: Date }>>`
    SELECT audit.id, audit."actorId", audit."actorRole", audit.action, audit."entityType",
           audit."entityId", audit.metadata, audit."createdAt"
    FROM "AuditLog" audit
    WHERE (
      EXISTS (SELECT 1 FROM "User" actor WHERE actor.id = audit."actorId" AND actor."companyId" = ${ctx.companyId})
      OR (audit."actorId" IN ('system', 'connector', 'SYSTEM')
          AND (audit.metadata->>'companyId' = ${ctx.companyId}
               OR audit.metadata->>'studioTaskCompanyId' = ${ctx.companyId}))
    )
    AND (
      NOT COALESCE(audit.metadata ? 'studioTaskCompanyId', false)
      OR (${canManageStudioTasks(ctx.role)} AND audit.metadata->>'studioTaskCompanyId' = ${ctx.companyId})
    )
    ${filter.actorId ? Prisma.sql`AND audit."actorId" = ${filter.actorId}` : Prisma.empty}
    ${filter.action ? Prisma.sql`AND starts_with(audit.action, ${filter.action})` : Prisma.empty}
    ${filter.entityType ? Prisma.sql`AND audit."entityType" = ${filter.entityType}` : Prisma.empty}
    ${filter.entityId ? Prisma.sql`AND audit."entityId" = ${filter.entityId}` : Prisma.empty}
    ${filter.from ? Prisma.sql`AND audit."createdAt" >= ${new Date(filter.from)}` : Prisma.empty}
    ${filter.to ? Prisma.sql`AND audit."createdAt" <= ${new Date(filter.to)}` : Prisma.empty}
    ORDER BY audit."createdAt" DESC, audit.id DESC
    LIMIT 50000
  `;
  return rows.map((row) => ({ ...row, metadata: row.metadata ?? undefined, createdAt: row.createdAt.toISOString() }));
}

/** Refreshes the read cache after the caller's transaction commits the audit row. */
export function rememberPersistedAudit(event: AuditEvent): void {
  events.unshift(event);
}
