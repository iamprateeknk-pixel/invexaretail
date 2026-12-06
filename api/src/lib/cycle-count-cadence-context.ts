// Per-company cycle-count cadence (audit C-4). Cadence (days between required counts, by ABC
// class) used to be the fixed ABC_CADENCE constant (7/30/90) for every tenant. Mirrors
// timezone-context.ts: a synchronous in-process cache keyed by companyId, loaded at boot
// and updated by the settings route after a save. The database-mode planner reads the
// company profile directly so changes made on another replica apply immediately.
import type { AbcClass } from './abc-cycle-count.js';

export type CadenceDays = Record<AbcClass, number>;
type CadenceFields = { cycleCountCadenceADays?: number | null; cycleCountCadenceBDays?: number | null; cycleCountCadenceCDays?: number | null };

/** Defaults when a company has no override: weekly/monthly/quarterly (ABC_CADENCE). */
export const DEFAULT_CADENCE_DAYS: CadenceDays = { A: 7, B: 30, C: 90 };

export function validCadenceDays(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 3650 ? n : null;
}

const byCompany = new Map<string, CadenceDays>();

export function normalizedCycleCountCadence(cadence?: CadenceFields | null): CadenceDays {
  return {
    A: validCadenceDays(cadence?.cycleCountCadenceADays) ?? DEFAULT_CADENCE_DAYS.A,
    B: validCadenceDays(cadence?.cycleCountCadenceBDays) ?? DEFAULT_CADENCE_DAYS.B,
    C: validCadenceDays(cadence?.cycleCountCadenceCDays) ?? DEFAULT_CADENCE_DAYS.C,
  };
}

/** Cache write (used by the loader and by the settings route after a save). An entry with no valid days is cleared. */
export function cacheCompanyCadence(companyId: string, cadence?: CadenceFields | null): void {
  const days = normalizedCycleCountCadence(cadence);
  if (days.A === DEFAULT_CADENCE_DAYS.A && days.B === DEFAULT_CADENCE_DAYS.B && days.C === DEFAULT_CADENCE_DAYS.C) {
    byCompany.delete(companyId);
  } else {
    byCompany.set(companyId, days);
  }
}

export function cadenceForCompany(companyId: string | null | undefined): CadenceDays {
  return (companyId ? byCompany.get(companyId) : undefined) ?? DEFAULT_CADENCE_DAYS;
}
