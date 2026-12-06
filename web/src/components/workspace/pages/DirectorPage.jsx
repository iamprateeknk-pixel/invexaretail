import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState, ErrorState, LoadingState, OfflineState, PermissionDeniedState } from '@/components/ui/feedback-states';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { apiRequest } from '@/lib/api-client';
import { formatDateTime } from '@/lib/workspace';
import { useWorkspace } from '../WorkspaceContext';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const percentage = new Intl.NumberFormat('en-IN', { style: 'percent', maximumFractionDigits: 1 });
const money = (value) => value === null ? '—' : inr.format(value);
const accuracy = (row) => row.reviewedCounts ? percentage.format(row.withinTolerance / row.reviewedCounts) : '—';

function useDirectorRead(path, token) {
  const [result, setResult] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    apiRequest(path, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setResult({ data, attempt }); })
      .catch((error) => { if (!controller.signal.aborted) setResult({ error, attempt }); });
    return () => controller.abort();
  }, [path, token, attempt]);
  return { ...(result?.attempt === attempt ? result : {}), retry: () => setAttempt((value) => value + 1) };
}

function ReadState({ result, label }) {
  if (result.error?.status === 403) return <PermissionDeniedState />;
  if (result.error && globalThis.navigator?.onLine === false) return <OfflineState onRetry={result.retry} />;
  if (result.error) return <ErrorState title={`Could not load ${label}`} description={result.error.message} onRetry={result.retry} />;
  return <LoadingState label={`Loading ${label}…`} />;
}

function EvidenceSection({ title, rows, describe }) {
  return (
    <section className="grid gap-2">
      <h3 className="font-semibold">{title}</h3>
      {rows.length ? (
        <ul className="grid gap-2 text-sm">
          {rows.map((row) => <li key={row.id} className="break-words rounded-md border p-3">{describe(row)}</li>)}
        </ul>
      ) : <p className="text-sm text-muted-foreground">No records in this section.</p>}
    </section>
  );
}

function LocationEvidence({ locationId, token }) {
  const result = useDirectorRead(`/api/v1/director/locations/${encodeURIComponent(locationId)}/evidence`, token);
  if (!result.data) return <ReadState result={result} label="location evidence" />;
  const { stock, expiry, exceptions, counts, limitPerSection } = result.data;
  return (
    <div className="grid gap-5 px-4 pb-4">
      <p className="text-sm text-muted-foreground">Up to {limitPerSection} records per section.</p>
      <EvidenceSection title="Stock value by lot" rows={stock} describe={(row) => (
        <><p>{row.itemName} · {row.itemCode}</p><p className="text-muted-foreground">Lot {row.lotNo} · {row.onHand} on hand · {row.value === null ? 'Cost unavailable' : money(row.value)}</p></>
      )} />
      <EvidenceSection title="Active expiry alerts" rows={expiry} describe={(row) => (
        <><p>{row.item.name} · {row.item.code}</p><p className="text-muted-foreground">Lot {row.lot.lotNo} · {formatDateTime(row.expiryDate)}</p></>
      )} />
      <EvidenceSection title="Open exceptions" rows={exceptions} describe={(row) => (
        <><p>{row.title}</p><p className="text-muted-foreground">{row.priority} · {row.status}</p></>
      )} />
      <EvidenceSection title="Reviewed counts" rows={counts} describe={(row) => (
        <><p>{row.item.name} · {row.item.code}</p><p className="text-muted-foreground">Book {row.bookQty} · Counted {row.physicalQty} · {row.reviewStatus}</p></>
      )} />
    </div>
  );
}

function DirectorOverview({ token }) {
  const result = useDirectorRead('/api/v1/director/overview', token);
  const [location, setLocation] = useState(null);
  const opener = useRef(null);
  if (!result.data) return <ReadState result={result} label="company overview" />;
  const { branches, totals, countWindowDays } = result.data;
  const metrics = [
    ['Recorded stock value', money(totals.stockValue), totals.unvaluedLots ? `${totals.unvaluedLots} location-lot balances lack a usable cost` : 'Positive on-hand stock at recorded cost'],
    ['Count accuracy', accuracy(totals), `${totals.reviewedCounts} reviewed counts in the last ${countWindowDays} days`],
    ['Active expiry alerts', totals.expiryAlerts, 'Across company locations'],
    ['Open exceptions', totals.openExceptions, 'Includes cases without a location'],
  ];

  return (
    <div className="grid min-w-0 gap-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {metrics.map(([title, value, detail]) => (
          <Card key={title}>
            <CardHeader><CardTitle className="text-sm">{title}</CardTitle></CardHeader>
            <CardContent>
              <p className="break-words text-2xl font-semibold tabular-nums">{value}</p>
              <p className="mt-1 text-sm text-muted-foreground">{detail}</p>
            </CardContent>
          </Card>
        ))}
      </div>
      <Card className="min-w-0">
        <CardHeader className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle role="heading" aria-level={2}>Location comparison</CardTitle>
          <Button variant="outline" onClick={result.retry}>Refresh overview</Button>
        </CardHeader>
        <CardContent className="min-w-0">
          {branches.length ? (
            <Table aria-label="Company location comparison">
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">Location and evidence</TableHead>
                  <TableHead scope="col" className="text-right">Stock value</TableHead>
                  <TableHead scope="col" className="text-right">Count accuracy</TableHead>
                  <TableHead scope="col" className="text-right">Expiry alerts</TableHead>
                  <TableHead scope="col" className="text-right">Open exceptions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {branches.map((branch) => (
                  <TableRow key={branch.id}>
                    <TableCell>
                      <Button size="sm" variant="link" className="h-auto min-h-10 whitespace-normal px-0 text-left"
                        aria-label={`${branch.name}: view evidence`}
                        onClick={(event) => { opener.current = event.currentTarget; setLocation(branch); }}>{branch.name}</Button>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{money(branch.stockValue)}</TableCell>
                    <TableCell className="text-right tabular-nums">{accuracy(branch)}</TableCell>
                    <TableCell className="text-right tabular-nums">{branch.expiryAlerts}</TableCell>
                    <TableCell className="text-right tabular-nums">{branch.openExceptions}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : <EmptyState title="No company locations yet" />}
        </CardContent>
      </Card>
      <Sheet open={Boolean(location)} onOpenChange={(open) => { if (!open) setLocation(null); }}>
        {location && (
          <SheetContent className="overflow-y-auto sm:max-w-xl" onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.current?.focus();
          }}>
            <SheetHeader>
              <SheetTitle>{location.name} evidence</SheetTitle>
              <SheetDescription>Stock valuation, expiry alerts, open exceptions and counts reviewed in the last {countWindowDays} days.</SheetDescription>
            </SheetHeader>
            <LocationEvidence key={location.id} locationId={location.id} token={token} />
          </SheetContent>
        )}
      </Sheet>
    </div>
  );
}

export function DirectorPage() {
  const { authToken } = useWorkspace();
  return <DirectorOverview key={authToken} token={authToken} />;
}
