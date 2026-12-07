import { classifyDemandPattern, computeDemandStats, crostonDailyDemand } from './demand-forecast.js';

type Day = number | null;
export type ForecastMethod = 'MOVING_AVERAGE' | 'CROSTON_SBA' | 'WEEKDAY_AVERAGE';
type Score = { mae: number; wape: number | null; bias: number | null };
type Predictor = (dayIndex: number) => number;

const HOLDOUT_DAYS = 14;
const TRAILING_DAYS = 28;
const observed = (history: Day[]) => history.filter((value): value is number => value !== null);

function fit(history: Day[]): Record<ForecastMethod, Predictor> {
  const offset = Math.max(0, history.length - TRAILING_DAYS);
  const trailing = history.slice(offset);
  const average = computeDemandStats(observed(trailing)).averageDailyDemand;
  const intermittent = crostonDailyDemand(observed(history));
  const weekdays = Array.from({ length: 7 }, (_, weekday) => {
    const values = observed(trailing.filter((_, index) => (index + offset) % 7 === weekday));
    return values.length >= 3 ? computeDemandStats(values).averageDailyDemand : average;
  });
  return { MOVING_AVERAGE: () => average, CROSTON_SBA: () => intermittent, WEEKDAY_AVERAGE: (index) => weekdays[index % 7] };
}

function score(prediction: Predictor, actual: Array<{ index: number; units: number }>): Score {
  const demand = actual.reduce((sum, { units }) => sum + units, 0);
  const errors = actual.map(({ index, units }) => prediction(index) - units);
  const absoluteError = errors.reduce((sum, error) => sum + Math.abs(error), 0);
  return {
    mae: absoluteError / actual.length,
    wape: demand ? absoluteError / demand : null,
    bias: demand ? errors.reduce((sum, error) => sum + error, 0) / demand : null,
  };
}

/** Fit once before the last 14 dates and score all models on the same observed dates.
 * Null days keep their calendar positions but contribute no observed demand or error.
 */
export function selectDemandForecast(history: Day[], leadTimeDays: number, incomplete = false) {
  const split = Math.max(0, history.length - HOLDOUT_DAYS);
  const training = history.slice(0, split);
  const trainingObserved = observed(training);
  const holdout = history.slice(split).flatMap((units, day) => units === null ? [] : [{ index: split + day, units }]);
  const current = fit(history);
  if (incomplete || trainingObserved.length < 21 || trainingObserved.filter((value) => value > 0).length < 5
    || holdout.length < 10 || !holdout.some(({ units }) => units > 0)) {
    return { method: 'MOVING_AVERAGE' as const, rate: current.MOVING_AVERAGE(history.length),
      reason: incomplete ? 'HISTORY_INCOMPLETE' as const : 'INSUFFICIENT_HISTORY' as const, holdout: null };
  }

  const fitBeforeHoldout = fit(training);
  const methods = {
    MOVING_AVERAGE: score(fitBeforeHoldout.MOVING_AVERAGE, holdout),
    CROSTON_SBA: score(fitBeforeHoldout.CROSTON_SBA, holdout),
    WEEKDAY_AVERAGE: score(fitBeforeHoldout.WEEKDAY_AVERAGE, holdout),
  };
  const bestBaseline = methods.CROSTON_SBA.mae < methods.MOVING_AVERAGE.mae ? 'CROSTON_SBA' : 'MOVING_AVERAGE';
  const { pattern } = classifyDemandPattern(trainingObserved);
  const fallback = pattern === 'INTERMITTENT' || pattern === 'LUMPY' ? bestBaseline : 'MOVING_AVERAGE';
  const improved = methods.WEEKDAY_AVERAGE.mae < methods[bestBaseline].mae
    && Math.abs(methods.WEEKDAY_AVERAGE.bias!) <= Math.abs(methods[bestBaseline].bias!);
  const method = improved ? 'WEEKDAY_AVERAGE' as const : fallback;
  const wholeDays = Math.floor(leadTimeDays);
  const rate = (Array.from({ length: wholeDays }, (_, index) => current[method](history.length + index))
    .reduce((sum, daily) => sum + daily, 0) + (leadTimeDays - wholeDays) * current[method](history.length + wholeDays)) / leadTimeDays;
  return {
    method, rate, reason: improved ? 'HOLDOUT_IMPROVED' as const : 'BASELINE_RETAINED' as const,
    holdout: { calendarDays: HOLDOUT_DAYS, observations: holdout.length, methods },
  };
}
