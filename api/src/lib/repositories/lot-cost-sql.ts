import { Prisma } from '@prisma/client';
import { LOT_COST_DECIMAL_PATTERN, LOT_COST_FIELDS, LOT_COST_TEXT_LIMIT, LOT_COST_WHITESPACE, MAX_FINITE_DECIMAL } from '../lot-cost.js';

export function recordedLotUnitCost(attributes: Prisma.Sql) {
  const costs = LOT_COST_FIELDS.map((field) => {
    const text = Prisma.sql`btrim(${attributes} ->> ${field}::text, ${LOT_COST_WHITESPACE}::text)`;
    return Prisma.sql`
      (SELECT parsed.cost FROM (
        SELECT CASE WHEN length(${text}) <= ${LOT_COST_TEXT_LIMIT} AND ${text} ~ ${LOT_COST_DECIMAL_PATTERN}
          THEN (${text})::numeric END AS cost
      ) AS parsed WHERE parsed.cost > 0 AND parsed.cost <= ${MAX_FINITE_DECIMAL}::numeric)
    `;
  });
  return Prisma.sql`coalesce(${Prisma.join(costs)})`;
}
