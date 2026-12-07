import assert from 'node:assert/strict';
import test from 'node:test';
import { selectDemandForecast } from './forecast-holdout.js';

const weeks = (values: number[], count: number) => Array.from({ length: count }, () => values).flat();

test('weekly demand improves over both baselines on a chronological holdout', () => {
  const result = selectDemandForecast(weeks([2, 3, 4, 6, 7, 14, 20], 8), 7);
  assert.equal(result.method, 'WEEKDAY_AVERAGE');
  assert.equal(result.reason, 'HOLDOUT_IMPROVED');
  assert.equal(result.holdout?.observations, 14);
  assert.equal(result.holdout?.methods.WEEKDAY_AVERAGE.wape, 0);
  assert.equal(result.holdout?.methods.WEEKDAY_AVERAGE.bias, 0);
  assert.ok(result.holdout!.methods.MOVING_AVERAGE.mae > 0);
  assert.ok(result.holdout!.methods.CROSTON_SBA.mae > 0);
  assert.equal(result.rate, 8);
});

test('new sales in the held-out period cannot alter the earlier fitted predictions', () => {
  const training = weeks([2, 3, 4, 6, 7, 14, 20], 6);
  const changed = selectDemandForecast([...training, ...Array(14).fill(100)], 7);
  assert.equal(changed.holdout?.methods.WEEKDAY_AVERAGE.bias, -0.92);
  assert.equal(changed.holdout?.methods.WEEKDAY_AVERAGE.mae, 92);
  assert.equal(changed.reason, 'BASELINE_RETAINED');
  assert.equal(changed.method, 'MOVING_AVERAGE');
});

test('stockout days remain on their calendar dates and are excluded from scoring', () => {
  const series: (number | null)[] = weeks([2, 3, 4, 6, 7, 14, 20], 8);
  series[46] = null;
  const result = selectDemandForecast(series, 7);
  assert.equal(result.holdout?.observations, 13);
  assert.equal(result.holdout?.methods.WEEKDAY_AVERAGE.mae, 0);
});

test('short, sparse and unobserved histories fall back without claiming holdout evidence', () => {
  for (const history of [[4, 0, 0], weeks([0, 0, 0, 0, 0, 0, 0], 8), Array(56).fill(null)]) {
    const result = selectDemandForecast(history, 7);
    assert.equal(result.reason, 'INSUFFICIENT_HISTORY');
    assert.equal(result.method, 'MOVING_AVERAGE');
    assert.equal(result.holdout, null);
    assert.ok(Number.isFinite(result.rate));
  }
});

test('partial sales history cannot select a seasonal model even when observed values look seasonal', () => {
  const result = selectDemandForecast(weeks([2, 3, 4, 6, 7, 14, 20], 8), 7, true);
  assert.equal(result.method, 'MOVING_AVERAGE');
  assert.equal(result.reason, 'HISTORY_INCOMPLETE');
  assert.equal(result.holdout, null);
});
