import type { Prisma } from '@prisma/client';
import { prisma, resolveDatabaseUrl } from '../db.js';
import { runStudioReport } from '../repositories/studio-report-repository.js';
import { BUSINESS_TIMEZONE, validTimezone } from '../timezone-context.js';
import { controlPlane, type ReportDefinition } from './control-plane.js';
import { lockStudioConfig } from './control-plane-repository.js';
import { featureForEntitlementPath } from './entitlements.js';
import { STUDIO_REPORT_SOURCES, studioReportDefinition, studioReportSchedule } from './studio-report-config.js';
import { scheduledStudioOccurrence } from './studio-schedule.js';

const PUBLISHED = { kind: 'published', status: 'published' } as const;
const VERSION_ORDER = [{ version: 'desc' }, { updatedAt: 'desc' }, { versionId: 'asc' }] as const;

function scheduledReports(payload: Prisma.JsonValue) {
  const config = payload as { publishedAt?: string; reports?: ReportDefinition[] } | null;
  if (!Array.isArray(config?.reports)) return [];
  return config.reports.flatMap((report) => {
    const source = report && STUDIO_REPORT_SOURCES.find(([, entity]) => entity === report.entity);
    const schedule = studioReportSchedule(report?.schedule);
    const definition = source && schedule && studioReportDefinition(report);
    if (!source || !schedule || !definition || typeof report.key !== 'string'
      || !/^[a-zA-Z0-9_.-]{1,100}$/.test(report.key)) return [];
    return [{ report, source, schedule, definition, publishedAt: new Date(config.publishedAt ?? '') }];
  });
}

export async function enqueueStudioReportSchedules(now: Date): Promise<boolean> {
  const versions = await prisma.controlPlaneConfig.findMany({
    where: PUBLISHED, distinct: ['companyId'], orderBy: [{ companyId: 'asc' }, ...VERSION_ORDER],
    select: { companyId: true, versionId: true, version: true, payload: true },
  });
  let complete = true;
  for (const { companyId, versionId, version, payload } of versions) {
    try {
      const reports = scheduledReports(payload);
      if (!reports.length) continue;
      const company = await prisma.companyProfile.findUnique({ where: { id: companyId }, select: { timezone: true } });
      if (!company) continue;
      const timezone = validTimezone(company.timezone) ?? BUSINESS_TIMEZONE;
      const jobs = reports.flatMap(({ report, schedule, publishedAt }) => {
        const occurrence = scheduledStudioOccurrence(schedule.cadence, now, timezone, publishedAt);
        return occurrence ? [{ companyId, versionId, configVersion: version, reportKey: report.key,
          locationId: schedule.locationId, occurrence, nextAttemptAt: now }] : [];
      });
      if (jobs.length) await prisma.studioReportRun.createMany({ data: jobs, skipDuplicates: true });
    } catch (error) {
      complete = false;
      console.error('[studio-report-schedule] enqueue failed', { companyId, versionId, error });
    }
  }
  return complete;
}

async function scheduledReportTenant(tx: Prisma.TransactionClient, companyId: string, locationId: string, source: string) {
  const feature = featureForEntitlementPath(source);
  if (!feature) return null;
  const company = await tx.controlPlaneCompany.findUnique({ where: { id: companyId },
    select: { tenantId: true, status: true, planId: true, entitlements: true } });
  if (company?.status !== 'active') return null;
  const killSwitch = await tx.controlPlaneKillSwitch.findUnique({ where: { featureKey: feature }, select: { enabled: true } });
  if (killSwitch?.enabled === false) return null;
  const override = (company.entitlements as Record<string, unknown> | null)?.[feature];
  const plan = controlPlane.plans.get(company.planId);
  const entitled = typeof override === 'boolean' ? override : Boolean(plan?.modules[feature] ?? plan?.capabilities[feature]);
  const location = entitled && await tx.location.findFirst({ where: { id: locationId, companyId }, select: { id: true } });
  return location ? company.tenantId : null;
}

class ReportHasNoAdministrator extends Error {}

export async function drainStudioReportRuns(now: Date): Promise<void> {
  const due = await prisma.studioReportRun.findMany({
    where: { status: 'PENDING', nextAttemptAt: { lte: now } },
    orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }], take: 25,
    omit: { result: true },
  });
  for (const run of due) {
    const claim = { id: run.id, companyId: run.companyId, status: 'PENDING', attempts: run.attempts, nextAttemptAt: run.nextAttemptAt };
    try {
      await prisma.$transaction(async (tx) => {
        await lockStudioConfig(tx, run.companyId, 'shared');
        const claimed = await tx.studioReportRun.updateMany({ where: claim, data: { attempts: { increment: 1 } } });
        if (!claimed.count) return;
        const active = await tx.controlPlaneConfig.findFirst({
          where: { ...PUBLISHED, companyId: run.companyId }, orderBy: [...VERSION_ORDER], select: { versionId: true, payload: true },
        });
        const planned = active?.versionId === run.versionId && scheduledReports(active.payload)
          .find(({ report, schedule }) => report.key === run.reportKey && schedule.locationId === run.locationId);
        const tenantId = planned && await scheduledReportTenant(tx, run.companyId, run.locationId, planned.source[0]);
        const where = { id: run.id, companyId: run.companyId };
        if (!planned || !tenantId) {
          await tx.studioReportRun.update({ where, data: { status: 'CANCELLED', finishedAt: now, failureCode: null } });
          return;
        }
        const admins = await tx.user.findMany({
          where: { companyId: run.companyId, role: 'ADMIN', status: 'ACTIVE' },
          select: { id: true }, orderBy: { id: 'asc' },
        });
        if (!admins.length) throw new ReportHasNoAdministrator();
        const data = await runStudioReport({
          companyId: run.companyId, tenantId, role: 'ADMIN', userId: admins[0].id,
        }, run.locationId, planned.source[1], planned.definition, [], tx);
        await tx.studioReportRun.update({
          where, data: { result: data, status: 'DONE', finishedAt: now, failureCode: null },
        });
        await tx.userNotification.createMany({ data: admins.map(({ id }) => ({
          userId: id, companyId: run.companyId, type: 'studio.report',
          title: 'A scheduled report is ready', body: 'Open Reports to view the latest scheduled result for the report location.',
        })) });
      }, { timeout: 15_000 });
    } catch (error) {
      const attempts = run.attempts + 1;
      const exhausted = attempts >= 5;
      await prisma.studioReportRun.updateMany({
        where: claim, data: {
          attempts, status: exhausted ? 'DEAD_LETTER' : 'PENDING', finishedAt: exhausted ? now : null,
          failureCode: error instanceof ReportHasNoAdministrator ? 'NO_ACTIVE_ADMINS' : 'REPORT_FAILED',
          nextAttemptAt: new Date(now.getTime() + 60_000 * 2 ** (attempts - 1)),
        },
      });
    }
  }
}

export function startStudioReportWorker(intervalMs = 60_000, onSuccess?: () => void): void {
  if (!resolveDatabaseUrl()) return;
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const now = new Date();
      const scanned = await enqueueStudioReportSchedules(now);
      await drainStudioReportRuns(now);
      if (scanned) onSuccess?.();
    } catch (error) {
      console.error('[studio-report-schedule] worker tick failed', error);
    } finally {
      running = false;
    }
  }
  void tick();
  setInterval(() => { void tick(); }, intervalMs).unref();
}
