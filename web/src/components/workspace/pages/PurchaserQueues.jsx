import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ErrorState, LoadingState, OfflineState } from '@/components/ui/feedback-states';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { apiRequest } from '@/lib/api-client';
import { formatDateTime } from '@/lib/workspace';

function BranchRequestReview({ id, token, onDecided }) {
  const path = `/api/v1/purchase-orders/branch-requests/${encodeURIComponent(id)}/review`;
  const [read, setRead] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [choice, setChoice] = useState('APPROVE');
  const [picker, setPicker] = useState('');
  const [priority, setPriority] = useState('NORMAL');
  const [reason, setReason] = useState('');
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const previous = useRef(null);
  useEffect(() => {
    const controller = new AbortController();
    apiRequest(path, { signal: controller.signal, headers: { Authorization: `Bearer ${token}` } }).then(
      (data) => { if (!controller.signal.aborted) { setPicker(data.assignedPickerId ?? ''); setRead({ data, attempt }); } },
      (problem) => { if (!controller.signal.aborted) setRead({ problem, attempt }); },
    );
    return () => controller.abort();
  }, [path, token, attempt]);

  function reload() {
    setError(null);
    setAttempt((current) => current + 1);
  }
  if (status) return <p className="px-4 text-sm" role="status">{status === 'PENDING_PICK' ? 'Approved and assigned to the picker.' : 'Request rejected and its reservation released.'}</p>;
  if (read?.attempt !== attempt) return <LoadingState label="Loading branch request…" />;
  if (read.problem) return globalThis.navigator?.onLine === false ? <OfflineState onRetry={reload} />
    : <ErrorState title="Could not open branch request" description={read.problem.message} onRetry={reload} />;
  const { data } = read;
  const approve = choice === 'APPROVE';
  const selectedPicker = data.pickers.some(({ id: value }) => value === picker);
  const valid = approve ? selectedPicker : data.canReject && reason.trim().length >= 5;

  async function submit(event) {
    event.preventDefault();
    if (busy || !data.canDecide || !valid) return;
    const command = approve ? { decision: choice, pickerId: picker, priority, revision: data.revision }
      : { decision: choice, reason: reason.trim(), revision: data.revision };
    const signature = JSON.stringify(command);
    if (previous.current?.signature !== signature) previous.current = { signature, id: crypto.randomUUID() };
    setBusy(true);
    setError(null);
    try {
      const result = await apiRequest(path, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ ...command, requestId: previous.current.id }),
      });
      setStatus(result.status);
      onDecided(id);
    } catch (problem) {
      setError(problem);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="space-y-4 px-4 pb-4" onSubmit={submit}>
      <p className="text-sm">{data.source} → {data.destination}</p>
      {data.notes && <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{data.notes}</p>}
      <ul className="divide-y rounded-md border" aria-label="Requested lots">
        {data.lines.map((line) => <li key={line.id} className="break-words p-2 text-sm">
          <span className="font-medium">{line.item}</span> · {line.code} · Lot {line.lot} · Qty {line.quantity}
        </li>)}
      </ul>
      {!data.canDecide ? <p className="text-sm text-muted-foreground">An independent Purchaser with branch approval access can decide this request.</p> : (
        <fieldset disabled={busy} className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="branch-decision">Decision</Label>
            <select id="branch-decision" value={choice} onChange={(event) => setChoice(event.target.value)} className="h-10 rounded-md border bg-background px-2 text-sm">
              <option value="APPROVE">Approve and assign</option>
              <option value="REJECT" disabled={!data.canReject}>Reject request</option>
            </select>
          </div>
          {!data.canReject && <p className="text-sm text-muted-foreground">Inventory control must verify the reservation before rejection.</p>}
          {approve ? <>
            <div className="grid gap-1.5">
              <Label htmlFor="branch-picker">Source picker</Label>
              <select id="branch-picker" className="h-10 rounded-md border bg-background px-2 text-sm" value={picker} onChange={(event) => setPicker(event.target.value)}>
                <option value="">{data.pickers.length ? 'Select a picker' : 'No active pickers at this source'}</option>
                {data.pickers.map(({ id: pickerId, name }) => <option key={pickerId} value={pickerId}>{name}</option>)}
              </select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="branch-priority">Packing priority</Label>
              <select id="branch-priority" className="h-10 rounded-md border bg-background px-2 text-sm" value={priority} onChange={(event) => setPriority(event.target.value)}>
                <option value="NORMAL">Normal</option><option value="URGENT">Urgent</option>
              </select>
            </div>
          </> : <div className="grid gap-1.5">
            <Label htmlFor="branch-reason">Reason for rejection</Label>
            <Textarea id="branch-reason" value={reason} maxLength={1000} required minLength={5} onChange={(event) => setReason(event.target.value)} />
            <p className="text-sm text-muted-foreground">Rejecting this request releases its reserved stock.</p>
          </div>}
          <Button type="submit" variant={approve ? 'default' : 'destructive'} disabled={!valid}>
            {busy ? 'Saving decision…' : approve ? 'Approve and assign packing list' : 'Confirm rejection'}
          </Button>
        </fieldset>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}
      {error?.status === 409 && <Button type="button" variant="outline" onClick={reload}>Reload branch request</Button>}
    </form>
  );
}

export function PurchaserQueues({ workspace, suppliers, token, onDecided }) {
  const names = new Map(workspace.locations.map(({ id, name }) => [id, name]));
  const [selected, setSelected] = useState(null);
  const trigger = useRef(null);
  const heading = useRef(null);
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Card>
        <CardHeader><CardTitle ref={heading} role="heading" aria-level={2} tabIndex={-1}>Branch requests</CardTitle></CardHeader>
        <CardContent className="grid gap-3">
          {workspace.branchRequests.length === 0 ? <p className="text-sm text-muted-foreground">No open requests for your branches.</p> : (
            <ul className="grid gap-2">
              {workspace.branchRequests.map((request) => (
                <li key={request.id} className="break-words rounded-md border p-3 text-sm">
                  <p className="font-medium">{names.get(request.destinationLocationId)}</p>
                  <p className="text-muted-foreground">Source {request.sourceName} · {request.lines} lines · {formatDateTime(request.createdAt)}</p>
                  <Button size="sm" variant="outline" className="mt-2" aria-label={`Review request ${request.id} for ${names.get(request.destinationLocationId)}`}
                    onClick={(event) => { trigger.current = event.currentTarget; setSelected(request); }}>Review request</Button>
                </li>
              ))}
            </ul>
          )}
          {workspace.moreBranchRequests && <p className="text-sm text-muted-foreground">Showing the oldest {workspace.branchRequests.length} requests.</p>}
        </CardContent>
      </Card>
      {suppliers && (
        <Card className="gap-0 py-0">
          <details>
            <summary className="cursor-pointer rounded-md px-4 py-3 font-semibold">Supplier terms</summary>
            <CardContent className="pb-4">
              {suppliers.length === 0 ? <p className="text-sm text-muted-foreground">No suppliers available.</p> : (
                <ul className="divide-y text-sm">
                  {suppliers.map((supplier) => (
                    <li key={supplier.id} className="break-words py-3">
                      <p className="font-medium">{supplier.name}</p>
                      <p className="text-muted-foreground">{supplier.status ?? 'ACTIVE'} · Lead time {supplier.leadTimeDays == null ? 'unspecified' : `${supplier.leadTimeDays} days`} · Minimum order {supplier.moq ?? 'unspecified'}</p>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </details>
        </Card>
      )}
      <Sheet open={Boolean(selected)} onOpenChange={(open) => { if (!open) setSelected(null); }}>
        <SheetContent className="overflow-y-auto sm:max-w-lg" onCloseAutoFocus={(event) => {
          event.preventDefault();
          (trigger.current?.isConnected ? trigger.current : heading.current)?.focus();
        }}>
          <SheetHeader>
            <SheetTitle>Review branch request</SheetTitle>
            <SheetDescription>{selected?.id}</SheetDescription>
          </SheetHeader>
          {selected && <BranchRequestReview key={selected.id} id={selected.id} token={token} onDecided={onDecided} />}
        </SheetContent>
      </Sheet>
    </div>
  );
}
