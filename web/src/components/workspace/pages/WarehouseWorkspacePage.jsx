import { useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState, ErrorState, LoadingState, OfflineState, PermissionDeniedState } from '@/components/ui/feedback-states';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { apiRequest } from '@/lib/api-client';
import { formatDateTime, statusBadgeVariant } from '@/lib/workspace';
import { useWorkspace } from '../WorkspaceContext';
import { WarehouseReceiptForm } from './WarehouseReceiptForm';

const base = '/api/v1/warehouse-workspace';
const label = (status) => status.replaceAll('_', ' ');

function useWarehouseRead(path, token) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    apiRequest(path, { signal: controller.signal, headers: { Authorization: `Bearer ${token}` } }).then(
      (data) => { if (!controller.signal.aborted) setResult({ data, version }); },
      (error) => { if (!controller.signal.aborted) setResult({ error, version }); },
    );
    return () => controller.abort();
  }, [path, token, version]);
  return { result: result?.version === version ? result : null, refresh: () => setVersion((value) => value + 1) };
}

function ReadState({ result, refresh, title }) {
  if (result?.error?.status === 403) return <PermissionDeniedState />;
  if (result?.error && navigator.onLine === false) return <OfflineState onRetry={refresh} />;
  if (result?.error) return <ErrorState title={`Could not load ${title}`} description={result.error.message} onRetry={refresh} />;
  return <LoadingState label={`Loading ${title}…`} />;
}

function Queue({ title, group, onVerify, onReceive, exception = false }) {
  return (
    <Card className="min-w-0">
      <CardHeader><CardTitle role="heading" aria-level={2}>{title}</CardTitle></CardHeader>
      <CardContent>
        {group.rows.length === 0 ? <p className="text-sm text-muted-foreground">Nothing in this queue.</p> : (
          <ul className="divide-y">
            {group.rows.map((row) => (
              <li key={row.id} className="space-y-1 break-words py-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-medium">{exception ? row.title : `${row.source} → ${row.destination}`}</p>
                  <Badge variant={statusBadgeVariant(row.status)}>{label(row.status)}</Badge>
                </div>
                <p className="text-muted-foreground">{exception ? [row.location, label(row.priority)].filter(Boolean).join(' · ')
                  : `${row.id} · ${row.lines} lines · ${formatDateTime(row.createdAt)}`}</p>
                {onVerify && row.packed && <Button size="sm" variant="outline" onClick={(event) => onVerify(row, event.currentTarget)}>Review cartons</Button>}
                {onReceive && <Button size="sm" variant="outline" onClick={(event) => onReceive(row, event.currentTarget)}>Receive transfer</Button>}
              </li>
            ))}
          </ul>
        )}
        {group.more && <p className="mt-2 text-sm text-muted-foreground">Showing the oldest {group.rows.length} records.</p>}
      </CardContent>
    </Card>
  );
}

function TransferEvidence({ token, row, onChanged }) {
  const path = `${base}/transfers/${encodeURIComponent(row.id)}`;
  const { result, refresh } = useWarehouseRead(`${path}/verification`, token);
  const [labels, setLabels] = useState({});
  const [quantities, setQuantities] = useState({});
  const [challan, setChallan] = useState('');
  const [holdReason, setHoldReason] = useState(null);
  const [correctionPicker, setCorrectionPicker] = useState('');
  const [carrier, setCarrier] = useState('');
  const [vehicleNo, setVehicleNo] = useState('');
  const [awb, setAwb] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const data = result?.data;
  if (!data) return <ReadState result={result} refresh={refresh} title="carton evidence" />;
  const pickers = data.correctionPickers ?? [];
  const correctionNote = holdReason ?? data.holdReason ?? '';

  const cartons = data.cartons.map(({ cartonNumber, lines }) => ({
    packageId: labels[cartonNumber]?.trim() ?? '',
    quantities: lines.map((_, index) => Number(quantities[`${cartonNumber}-${index}`])),
  }));
  const valid = cartons.every(({ packageId, quantities: values }) => packageId && values.every((value) => Number.isFinite(value) && value > 0));
  async function submit(action, body) {
    try {
      setBusy(true);
      setFeedback('');
      await apiRequest(`${path}/${action}`, { method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}` } });
      refresh();
      onChanged();
    } catch (error) {
      setFeedback(error.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-4 px-4 pb-4">
      {feedback && <p role="alert" className="text-sm text-destructive">{feedback}</p>}
      {data.holdReason && (
        <div className="space-y-2 rounded-md border p-3 text-sm">
          <p role="status">On hold. {data.holdReason} {data.correctionPickerId
            ? `Waiting for ${pickers.find(({ id }) => id === data.correctionPickerId)?.name ?? 'the assigned picker'}.`
            : 'Assign a picker to continue.'}</p>
          <Button type="button" size="sm" variant="outline" onClick={refresh}>Check for corrected cartons</Button>
        </div>
      )}
      {data.resubmitted && <p role="status" className="rounded-md border p-3 text-sm">The picker resealed the cartons. Scan the replacement labels and verify the challan.</p>}
      {data.verification && <p role="status" className="rounded-md border p-3 text-sm">Verified challan {data.verification.challan}</p>}
      {data.canVerify && !data.verification && (
        <>
          <div className="grid gap-2">
            <Label htmlFor="warehouse-challan">Challan reference</Label>
            <Input id="warehouse-challan" value={challan} onChange={(event) => setChallan(event.target.value)} maxLength={160} />
          </div>
          {data.cartons.map(({ cartonNumber, lines }) => (
            <fieldset key={cartonNumber} className="grid min-w-0 gap-2 rounded-lg border p-3">
              <legend className="px-1 text-sm font-semibold">Carton {cartonNumber}</legend>
              <Label htmlFor={`label-${cartonNumber}`}>Scan or enter carton label</Label>
              <Input id={`label-${cartonNumber}`} value={labels[cartonNumber] ?? ''} onChange={(event) => setLabels((previous) => ({ ...previous, [cartonNumber]: event.target.value }))} />
              {lines.map((line, index) => {
                const key = `${cartonNumber}-${index}`;
                return <div key={key} className="grid min-w-0 gap-2 break-words">
                  <Label htmlFor={`qty-${key}`}>{line.item} · {line.code} · lot {line.lot} · expected {line.quantity}</Label>
                  <Input id={`qty-${key}`} type="number" min="0" step="0.001" aria-label={`Observed quantity for ${line.item}, carton ${cartonNumber} line ${index + 1}`}
                    value={quantities[key] ?? ''} onChange={(event) => setQuantities((previous) => ({ ...previous, [key]: event.target.value }))} />
                </div>;
              })}
            </fieldset>
          ))}
          <Button disabled={busy || !valid || !challan.trim()} onClick={() => submit('verification', { revision: data.revision, challan, cartons })}>Verify cartons</Button>
        </>
      )}
      {(data.canHold ?? data.canVerify) && <div className="grid gap-2">
        <Label htmlFor="warehouse-hold">Discrepancy note</Label>
        <Textarea id="warehouse-hold" value={correctionNote} onChange={(event) => setHoldReason(event.target.value)} maxLength={2000} />
        {pickers.length > 0 && <>
          <Label htmlFor="warehouse-correction-picker">Correction picker</Label>
          <select id="warehouse-correction-picker" className="h-10 rounded-md border bg-background px-2 text-sm"
            value={correctionPicker || data.correctionPickerId || ''} onChange={(event) => setCorrectionPicker(event.target.value)}>
            <option value="">Use assigned or original picker</option>
            {pickers.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </>}
        <Button variant="outline" className="justify-self-start" disabled={busy || correctionNote.trim().length < 3}
          onClick={() => submit('verification', { revision: data.revision, holdReason: correctionNote,
            pickerId: correctionPicker || data.correctionPickerId || undefined })}>
          {data.holdReason ? 'Update correction assignment' : 'Send back for correction'}
        </Button>
      </div>}
      {data.canDispatch && (
        <div className="grid gap-2">
          <Label htmlFor="warehouse-carrier">Carrier</Label>
          <Input id="warehouse-carrier" value={carrier} onChange={(event) => setCarrier(event.target.value)} maxLength={120} />
          <Label htmlFor="warehouse-awb">Air waybill or tracking number</Label>
          <Input id="warehouse-awb" value={awb} onChange={(event) => setAwb(event.target.value)} maxLength={120} />
          <Label htmlFor="warehouse-vehicle">Vehicle number</Label>
          <Input id="warehouse-vehicle" value={vehicleNo} onChange={(event) => setVehicleNo(event.target.value)} maxLength={60} />
          <Button disabled={busy || ![carrier, awb, vehicleNo].some((value) => value.trim())}
            onClick={() => submit('dispatch', { carrier, awb, vehicleNo })}>Dispatch transfer</Button>
        </div>
      )}
      {!data.canVerify && !data.canDispatch && <p className="text-sm text-muted-foreground">Transfer status {label(data.status)}</p>}
    </div>
  );
}

function InboundReceipt({ token, row, onChanged }) {
  const path = `${base}/transfers/${encodeURIComponent(row.id)}/receipt`;
  const { result, refresh } = useWarehouseRead(path, token);
  if (!result?.data) return <ReadState result={result} refresh={refresh} title="receipt details" />;
  return <WarehouseReceiptForm key={result.data.revision} data={result.data} token={token} transferId={row.id}
    onSaved={onChanged} onReload={refresh} />;
}

function WarehouseWorkspace({ token }) {
  const { result, refresh } = useWarehouseRead(base, token);
  const [selected, setSelected] = useState(null);
  const trigger = useRef(null);
  return (
    <>
      {!result?.data ? <ReadState result={result} refresh={refresh} title="warehouse queues" /> :
        result.data.locations.length === 0 ? <EmptyState title="No warehouses assigned" /> : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-muted-foreground">{result.data.locations.map(({ name }) => name).join(' · ')}</p>
              <Button id="warehouse-queue-refresh" variant="outline" onClick={refresh}>Refresh warehouse queues</Button>
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              <Queue title="Verification and dispatch" group={result.data.outbound} onVerify={(row, element) => { trigger.current = element; setSelected(row); }} />
              <Queue title="Picking progress" group={result.data.picking} />
              <Queue title="Inbound receiving" group={result.data.receiving}
                onReceive={(row, element) => { trigger.current = element; setSelected({ ...row, inbound: true }); }} />
              <Queue title="QC and inbound exceptions" group={result.data.exceptions} exception />
            </div>
          </div>
        )}
      <Sheet open={Boolean(selected)} onOpenChange={(open) => { if (!open) setSelected(null); }}>
        {selected && <SheetContent className="overflow-y-auto sm:max-w-xl" onCloseAutoFocus={(event) => {
          event.preventDefault();
          const previous = trigger.current;
          if (previous?.isConnected) previous.focus();
          else document.getElementById('warehouse-queue-refresh')?.focus();
        }}>
          <SheetHeader>
            <SheetTitle>{selected.inbound ? 'Receive warehouse transfer' : 'Warehouse transfer'}</SheetTitle>
            <SheetDescription>{selected.source} to {selected.destination} · {selected.id}</SheetDescription>
          </SheetHeader>
          {selected.inbound ? <InboundReceipt key={selected.id} token={token} row={selected} onChanged={refresh} />
            : <TransferEvidence key={selected.id} token={token} row={selected} onChanged={refresh} />}
        </SheetContent>}
      </Sheet>
    </>
  );
}

export function WarehouseWorkspacePage() {
  const { authToken } = useWorkspace();
  return <WarehouseWorkspace key={authToken} token={authToken} />;
}
