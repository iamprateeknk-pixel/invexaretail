import { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../lib/api-client';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ErrorState, LoadingState, OfflineState } from '@/components/ui/feedback-states';

const forecastMethods = {
  MOVING_AVERAGE: 'Trailing average',
  CROSTON_SBA: 'Intermittent demand',
  WEEKDAY_AVERAGE: 'Weekday seasonality',
};
const reasons = {
  HOLDOUT_IMPROVED: 'Weekday seasonality reduced error without increasing bias on the holdout.',
  BASELINE_RETAINED: 'The seasonal model did not meet the accuracy and bias checks. Using the applicable baseline.',
  INSUFFICIENT_HISTORY: 'There is too little observed demand to validate the model. Using the trailing average.',
  HISTORY_INCOMPLETE: 'Sales history reached its read limit. The order suggestion is unavailable.',
};
const rate = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });

function ForecastValidation({ data }) {
  const verification = data.forecastValidation;
  if (!verification) return null;
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <p className="font-medium">{forecastMethods[data.forecastMethod] ?? 'Demand forecast'}</p>
      <p>{reasons[verification.reason]}</p>
      <p className="text-xs text-muted-foreground">Sales through {data.historyThrough} UTC · {data.stockoutDaysExcluded} stockout days excluded · SKU class {data.variabilityClass}</p>
      {verification.holdout && <details>
        <summary className="cursor-pointer font-medium">Compare holdout accuracy</summary>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <caption className="pb-2 text-left text-muted-foreground">
              {verification.holdout.observations} observed days in the final {verification.holdout.calendarDays} days. Positive bias means overforecasting.
            </caption>
            <thead><tr><th scope="col">Method</th><th scope="col">MAE</th><th scope="col">WAPE</th><th scope="col">Bias</th></tr></thead>
            <tbody>{Object.entries(verification.holdout.methods).map(([method, score]) => <tr key={method} className="border-t">
              <th scope="row" className="py-1 pr-2 font-normal">{forecastMethods[method]}</th>
              <td className="pr-2">{score.mae.toFixed(2)}</td><td className="pr-2">{score.wape == null ? '—' : rate.format(score.wape)}</td>
              <td>{score.bias == null ? '—' : rate.format(score.bias)}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </details>}
    </div>
  );
}

export default function ItemForecastPanel({ item, token, locationId, role, onClose }) {
  const [forecast, setForecast] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const canSeePolicy = ['ADMIN', 'ADMIN_USER'].includes(role);
  const [reviewPeriodDays, setReviewPeriodDays] = useState(7);
  const [policyResult, setPolicyResult] = useState(null);
  const policyAbort = useRef(null);
  const scope = JSON.stringify([item.id, locationId, token]);
  const key = JSON.stringify([scope, attempt]);
  const record = forecast?.key === key ? forecast : null;
  const shownPolicy = policyResult?.scope === scope ? policyResult : null;
  const policy = shownPolicy?.data;
  useEffect(() => () => policyAbort.current?.abort(), [scope]);
  const retry = () => setAttempt((value) => value + 1);

  const loadPolicy = () => {
    if (!locationId) return;
    policyAbort.current?.abort();
    const controller = new AbortController();
    policyAbort.current = controller;
    setPolicyResult({ scope, loading: true });
    apiRequest(`/api/v1/items/${encodeURIComponent(item.id)}/periodic-review-policy?locationId=${encodeURIComponent(locationId)}&reviewPeriodDays=${encodeURIComponent(reviewPeriodDays)}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
    })
      .then(
        (data) => { if (!controller.signal.aborted) setPolicyResult({ scope, data }); },
        (error) => { if (!controller.signal.aborted) setPolicyResult({ scope, error }); },
      );
  };

  useEffect(() => {
    if (!locationId) return;
    const controller = new AbortController();
    apiRequest(`/api/v1/items/${encodeURIComponent(item.id)}/forecast?locationId=${encodeURIComponent(locationId)}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
    })
      .then(
        (data) => { if (!controller.signal.aborted) setForecast({ key, data }); },
        (error) => { if (!controller.signal.aborted) setForecast({ key, error }); },
      );
    return () => controller.abort();
  }, [item.id, locationId, token, key]);
  const data = record?.data;

  return <Dialog open onOpenChange={(open) => !open && onClose()}>
    <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-xl">
      <DialogHeader><DialogTitle>Demand forecast</DialogTitle><DialogDescription>{item.code} · {item.name}</DialogDescription></DialogHeader>
      {!locationId ? <p className="text-sm">Select a location to view its forecast.</p>
        : !record ? <LoadingState label="Loading forecast…" />
          : record.error ? globalThis.navigator?.onLine === false ? <OfflineState onRetry={retry} />
            : <ErrorState title="Could not load forecast" description={record.error.message} onRetry={retry} />
            : data && <div className="space-y-4">
        <div className="grid grid-cols-2 gap-2 rounded-lg border bg-muted/25 p-3 text-sm sm:grid-cols-4">
          <div><p className="text-xs text-muted-foreground">On hand</p><p className="font-medium">{data.onHand}</p></div>
          <div><p className="text-xs text-muted-foreground">On order</p><p className="font-medium">{data.onOrder}</p></div>
          <div><p className="text-xs text-muted-foreground">Forecast per day</p><p className="font-medium">{data.suggestion ? data.demand?.averageDailyDemand?.toFixed?.(2) ?? '—' : '—'}</p></div>
          <div><p className="text-xs text-muted-foreground">Days cover</p><p className="font-medium">{data.suggestion?.daysCover != null ? Math.round(data.suggestion.daysCover) : '—'}</p></div>
        </div>

        <ForecastValidation data={data} />

        {data.suggestion ? <div>
          <p className="mb-2 font-medium">Replenishment suggestion</p>
          <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
            <div><p className="text-xs text-muted-foreground">Safety stock</p><p>{Math.round(data.suggestion?.safetyStock ?? 0)}</p></div>
            <div><p className="text-xs text-muted-foreground">Reorder point</p><p>{Math.round(data.suggestion?.reorderPoint ?? 0)}</p></div>
            <div><p className="text-xs text-muted-foreground">Suggested order qty</p><p className="font-semibold">{Math.round(data.suggestion?.suggestedOrderQty ?? 0)}</p></div>
          </div>
          {data.suggestion?.stockoutDate && (
            <p className="mt-2 text-xs text-muted-foreground">Projected stockout: {new Date(data.suggestion.stockoutDate).toLocaleDateString()}</p>
          )}
        </div> : <p className="text-sm text-muted-foreground">No replenishment suggestion is available from the observed demand.</p>}

        {data.expiryActions?.length > 0 && <div>
          <p className="mb-2 font-medium">Expiry risk</p>
          <ul className="grid gap-1.5">
            {data.expiryActions.map((row, index) => <li key={index} className="flex items-center justify-between rounded-md border p-2 text-sm">
              <span>{row.lotNo} · {row.onHand} units</span>
              <Badge variant={row.type === 'EXPIRY' ? 'destructive' : 'warning'}>{row.daysToExpiry < 0 ? 'Expired' : `${row.daysToExpiry}d left`}</Badge>
            </li>)}
          </ul>
        </div>}

        {data.overstock?.length > 0 && <div>
          <p className="mb-2 font-medium">Network transfer opportunity</p>
          <ul className="grid gap-1.5">
            {data.overstock.map((row, index) => <li key={index} className="rounded-md border p-2 text-sm">
              Transfer <strong>{row.suggestedTransferQty}</strong> to {row.destinationLocationName ?? row.destinationLocationId}
            </li>)}
          </ul>
        </div>}

        {!data.expiryActions?.length && !data.overstock?.length && (
          <p className="text-xs text-muted-foreground">No expiry risk or overstock signal for this item right now.</p>
        )}

        {canSeePolicy && <div className="border-t pt-4">
          <p className="mb-2 font-medium">Periodic-review (R,S) policy</p>
          <div className="flex items-end gap-2">
            <div>
              <label htmlFor="review-period-days" className="block text-xs text-muted-foreground">Review every (days)</label>
              <Input id="review-period-days" type="number" min="1" max="90" className="h-8 w-20" value={reviewPeriodDays} onChange={(e) => setReviewPeriodDays(e.target.value)} />
            </div>
            <Button size="sm" variant="outline" disabled={shownPolicy?.loading} onClick={loadPolicy}>{shownPolicy?.loading ? 'Calculating…' : 'Calculate policy'}</Button>
          </div>
          {shownPolicy?.error && <p role="alert" className="mt-2 text-xs text-destructive">{shownPolicy.error.message}</p>}
          {policy && <div className="mt-3 space-y-2">
            <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
              <div><p className="text-xs text-muted-foreground">Safety stock</p><p>{Math.round(policy.policy.safetyStock)}</p></div>
              <div><p className="text-xs text-muted-foreground">Reorder point (s)</p><p>{Math.round(policy.policy.reorderPoint)}</p></div>
              <div><p className="text-xs text-muted-foreground">Order up to (S)</p><p className="font-semibold">{Math.round(policy.policy.orderUpToLevel)}</p></div>
            </div>
            <p className="text-xs text-muted-foreground">
              Protects {policy.policy.protectionIntervalDays} days (lead time + review period) at {policy.averageDailyDemand.toFixed(2)}/day.{' '}
              90-day simulation: {policy.simulation.plannedOrders.length} order{policy.simulation.plannedOrders.length === 1 ? '' : 's'}
              {policy.simulation.firstStockoutDay != null ? `, first projected stockout on day ${policy.simulation.firstStockoutDay}` : ', no projected stockout'}.
            </p>
          </div>}
        </div>}
      </div>}
    </DialogContent>
  </Dialog>;
}
