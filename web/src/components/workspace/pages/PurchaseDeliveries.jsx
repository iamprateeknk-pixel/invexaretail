import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState, ErrorState, LoadingState, OfflineState, PermissionDeniedState } from '@/components/ui/feedback-states';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { apiRequest } from '@/lib/api-client';
import { statusBadgeVariant } from '@/lib/workspace';

const dateLabel = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'UTC' });
const formatDate = (value) => dateLabel.format(new Date(`${value}T00:00:00Z`));

function DeliveryGroup({ title, group, limit }) {
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      {group.orders.length === 0 ? <p className="text-sm text-muted-foreground">No orders in this group.</p> : (
        <ul className="grid gap-2">
          {group.orders.map((order) => (
            <li key={order.id} className="break-words rounded-md border p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <p className="text-sm font-medium">{order.number}</p>
                <Badge variant={statusBadgeVariant(order.status)}>{order.status.replaceAll('_', ' ')}</Badge>
              </div>
              <p className="mt-2 text-sm">{order.supplier} · {order.location}</p>
              {order.expectedDate && <time className="text-sm text-muted-foreground" dateTime={order.expectedDate}>{formatDate(order.expectedDate)}</time>}
            </li>
          ))}
        </ul>
      )}
      {group.more && <p className="text-sm text-muted-foreground">Showing the first {limit} orders.</p>}
    </section>
  );
}

function Deliveries({ authToken, locations }) {
  const [destination, setDestination] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState(null);
  const retry = () => setAttempt((value) => value + 1);
  useEffect(() => {
    const controller = new AbortController();
    const query = destination ? `?locationId=${encodeURIComponent(destination)}` : '';
    apiRequest(`/api/v1/purchase-orders/deliveries${query}`, {
      headers: { Authorization: `Bearer ${authToken}` },
      signal: controller.signal,
    }).then(
      (data) => { if (!controller.signal.aborted) setResult({ data, destination, attempt }); },
      (error) => { if (!controller.signal.aborted) setResult({ error, destination, attempt }); },
    );
    return () => controller.abort();
  }, [authToken, destination, attempt]);

  const current = result?.destination === destination && result.attempt === attempt ? result : null;
  const { data, error } = current ?? {};
  return (
    <div className="space-y-4 px-4 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Select value={destination || 'all'} onValueChange={(value) => setDestination(value === 'all' ? '' : value)}>
          <SelectTrigger aria-label="Delivery destination" className="w-52"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All destinations</SelectItem>
            {locations.map(({ id, name }) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
          </SelectContent>
        </Select>
        {data && <Button variant="outline" onClick={retry}>Refresh deliveries</Button>}
      </div>
      {!current && <LoadingState label="Loading expected deliveries…" />}
      {error?.status === 403 && <PermissionDeniedState />}
      {error && error.status !== 403 && (navigator.onLine
        ? <ErrorState title="Could not load deliveries" description={error.message} onRetry={retry} />
        : <OfflineState onRetry={retry} />)}
      {data && (
        <>
          <p className="text-sm text-muted-foreground">Approved, sent and partly received orders through {formatDate(data.through)}.</p>
          {data.overdue.orders.length + data.scheduled.orders.length + data.unscheduled.orders.length === 0
            ? <EmptyState title="No open deliveries in this period" />
            : <div className="grid gap-4 lg:grid-cols-3">
              <DeliveryGroup title="Overdue" group={data.overdue} limit={data.limitPerGroup} />
              <DeliveryGroup title="Scheduled" group={data.scheduled} limit={data.limitPerGroup} />
              <DeliveryGroup title="No delivery date" group={data.unscheduled} limit={data.limitPerGroup} />
            </div>}
        </>
      )}
    </div>
  );
}

export function PurchaseDeliveries({ authToken, locations }) {
  const [open, setOpen] = useState(false);
  return (
    <Card className="gap-0 py-0">
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer rounded-md px-4 py-3 font-semibold">Replenishment calendar</summary>
        {open && <Deliveries key={authToken} authToken={authToken} locations={locations} />}
      </details>
    </Card>
  );
}
