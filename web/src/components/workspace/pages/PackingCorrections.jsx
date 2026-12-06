import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ErrorState, LoadingState, OfflineState } from '@/components/ui/feedback-states';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { apiRequest } from '@/lib/api-client';
import { buildCartonLabelDocument } from '@/lib/print-labels';

const base = '/api/v1/picker/packing-corrections';

function useCorrectionRead(path, token) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    apiRequest(path, { signal: controller.signal, headers: { Authorization: 'Bearer ' + token } }).then(
      (data) => { if (!controller.signal.aborted) setResult({ data, version }); },
      (error) => { if (!controller.signal.aborted) setResult({ error, version }); },
    );
    return () => controller.abort();
  }, [path, token, version]);
  return { result: result?.version === version ? result : null, refresh: () => setVersion((value) => value + 1) };
}

function ReadProblem({ title, result, refresh }) {
  if (!result) return <LoadingState label={'Loading ' + title + '…'} />;
  if (globalThis.navigator?.onLine === false) return <OfflineState onRetry={refresh} />;
  return <ErrorState title={'Could not load ' + title} description={result.error.message} onRetry={refresh} />;
}

function CorrectionForm({ data, path, token, transferId, onSaved, onReload }) {
  const [cartons, setCartons] = useState([{ id: 0, values: {} }]);
  const [saved, setSaved] = useState(data.submittedLabels ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [printing, setPrinting] = useState(false);
  const [printStatus, setPrintStatus] = useState('');
  const printRequest = useRef(null);
  const nextId = useRef(1);
  const previous = useRef(null);
  const labels = useRef(null);
  const commandCartons = cartons.map(({ values }) => ({ lines: data.lots.flatMap(({ itemId, lotId }, index) => {
    const quantity = Number(values[index] ?? 0);
    return quantity > 0 ? [{ itemId, lotId, quantity }] : [];
  }) }));

  async function submit(event) {
    event.preventDefault();
    if (busy || !data.canSubmit || commandCartons.some(({ lines }) => !lines.length)) return;
    const command = { holdId: data.holdId, cartons: commandCartons };
    const fingerprint = JSON.stringify(command);
    if (previous.current?.fingerprint !== fingerprint) previous.current = { fingerprint, id: crypto.randomUUID() };
    setBusy(true);
    setError(null);
    try {
      const response = await apiRequest(path, { method: 'POST', headers: { Authorization: 'Bearer ' + token },
        body: JSON.stringify({ ...command, requestId: previous.current.id }) });
      setSaved(response.labels);
      onSaved();
    } catch (problem) {
      setError(problem);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { if (saved) labels.current?.focus(); }, [saved]);

  async function openLabels() {
    if (printing || !saved?.length) return;
    const preview = window.open('', '_blank');
    if (preview) {
      preview.opener = null;
      preview.document.title = 'Preparing carton labels';
    }
    printRequest.current ??= crypto.randomUUID();
    setPrinting(true);
    setError(null);
    setPrintStatus('');
    try {
      const result = await apiRequest(path + '/labels', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token },
        body: JSON.stringify({ requestId: printRequest.current, firstPackageId: saved[0].packageId }),
      });
      const html = await buildCartonLabelDocument(transferId, result.labels);
      if (preview && !preview.closed) {
        preview.document.open();
        preview.document.write(html);
        preview.document.close();
        setPrintStatus('Labels opened in a new tab. Select Print there.');
      } else {
        const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = 'invexa-carton-labels.html';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setPrintStatus('Labels downloaded. Open the file and select Print.');
      }
      printRequest.current = null;
    } catch (problem) {
      preview?.close();
      setError(problem);
    } finally {
      setPrinting(false);
    }
  }
  if (saved) return (
    <div className="space-y-3 px-4 pb-4">
      <p ref={labels} tabIndex={-1} role="status" className="text-sm">Correction submitted for independent verification.</p>
      <p className="text-sm text-muted-foreground">Replace the old labels before handing the cartons back.</p>
      <ul className="divide-y rounded-md border">
        {saved.map(({ cartonNumber, packageId }) => <li key={packageId} className="space-y-1 p-3 text-sm">
          <p className="font-medium">Carton {cartonNumber}</p>
          <p className="break-all font-mono">{packageId}</p>
        </li>)}
      </ul>
      <Button variant="outline" disabled={printing || !saved.length} onClick={openLabels}>
        {printing ? 'Preparing labels…' : 'Open printable labels'}
      </Button>
      {printStatus && <p role="status" className="text-sm">{printStatus}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}
    </div>
  );

  return (
    <form className="space-y-4 px-4 pb-4" onSubmit={submit}>
      <p className="whitespace-pre-wrap break-words rounded-md border p-3 text-sm">{data.reason}</p>
      <p className="text-sm text-muted-foreground">Recount the confirmed lots and enter the actual quantities in every replacement carton. Submitting voids the previous labels.</p>
      {data.cartons.length > 0 && <details className="text-sm"><summary className="cursor-pointer">Previous carton labels</summary>
        <ul className="mt-2 space-y-1">{data.cartons.map(({ packageId }) => <li key={packageId} className="break-all">{packageId}</li>)}</ul>
      </details>}
      {cartons.map(({ id, values }, index) => (
        <fieldset key={id} className="min-w-0 space-y-3 rounded-lg border p-3" disabled={busy || !data.canSubmit}>
          <legend className="px-1 text-sm font-semibold">Replacement carton {index + 1}</legend>
          {data.lots.map(({ item, lot, requestedQty, allowsFraction }, lotIndex) => {
            const inputId = 'correction-' + id + '-' + lotIndex;
            return <div key={inputId} className="grid gap-1.5">
              <Label htmlFor={inputId} className="break-words">{item} · Lot {lot} · Confirmed {requestedQty}</Label>
              <Input id={inputId} type="number" min="0" max={requestedQty} step={allowsFraction === false ? '1' : '0.001'}
                value={values[lotIndex] ?? ''} onChange={(event) => setCartons((current) => current.map((carton) => carton.id === id
                  ? { ...carton, values: { ...carton.values, [lotIndex]: event.target.value } } : carton))} />
            </div>;
          })}
          {cartons.length > 1 && <Button type="button" variant="outline" size="sm"
            onClick={() => setCartons((current) => current.filter((carton) => carton.id !== id))}>Remove carton {index + 1}</Button>}
        </fieldset>
      ))}
      {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}
      {[404, 409].includes(error?.status) && <Button type="button" variant="outline" onClick={onReload}>Reload correction</Button>}
      {data.canSubmit ? <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy || cartons.length >= 100} onClick={() => {
          const id = nextId.current++;
          setCartons((current) => [...current, { id, values: {} }]);
        }}>Add carton</Button>
        <Button type="submit" disabled={busy || commandCartons.some(({ lines }) => !lines.length)}>{busy ? 'Submitting…' : 'Submit corrected cartons'}</Button>
      </div> : <p className="text-sm">You have view access to this correction.</p>}
    </form>
  );
}

function CorrectionDetail({ transferId, token, onSaved }) {
  const path = base + '/' + encodeURIComponent(transferId);
  const { result, refresh } = useCorrectionRead(path, token);
  if (!result?.data) return <ReadProblem title="packing correction" result={result} refresh={refresh} />;
  return <CorrectionForm key={result.data.holdId} data={result.data} path={path} token={token}
    transferId={transferId} onSaved={onSaved} onReload={refresh} />;
}

export function PackingCorrections({ token }) {
  const { result, refresh } = useCorrectionRead(base, token);
  const rows = result?.data?.rows ?? [];
  const [selected, setSelected] = useState(null);
  const trigger = useRef(null);
  const refreshButton = useRef(null);
  return (
    <>
      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle role="heading" aria-level={2}>Packing corrections</CardTitle>
          <Button ref={refreshButton} variant="outline" size="sm" onClick={refresh}>Refresh corrections</Button>
        </CardHeader>
        <CardContent>
          {!result?.data ? <ReadProblem title="packing corrections" result={result} refresh={refresh} />
            : rows.length ? (
              <ul className="divide-y">
                {rows.map(({ transferId, source, destination, reason, status }) => <li key={transferId} className="space-y-2 break-words py-3 text-sm">
                  <p className="font-medium">{source} → {destination}</p>
                  <p className="break-all text-muted-foreground">{transferId}</p>
                  <p>{status === 'SUBMITTED' ? 'Awaiting independent verification' : reason}</p>
                  <Button variant="outline" size="sm" onClick={(event) => {
                    trigger.current = event.currentTarget;
                    setSelected(transferId);
                  }}>{status === 'SUBMITTED' ? 'View replacement labels' : 'Open correction'}</Button>
                </li>)}
              </ul>
            ) : <p className="text-sm text-muted-foreground">No packing corrections are assigned to you.</p>}
          {result?.data?.more && <p className="mt-2 text-sm text-muted-foreground">Showing 25 corrections, with open work first.</p>}
        </CardContent>
      </Card>
      <Sheet open={Boolean(selected)} onOpenChange={(open) => { if (!open) setSelected(null); }}>
        <SheetContent className="overflow-y-auto sm:max-w-lg" onCloseAutoFocus={(event) => {
          event.preventDefault();
          (trigger.current?.isConnected ? trigger.current : refreshButton.current)?.focus();
        }}>
          <SheetHeader><SheetTitle>Correct packing</SheetTitle><SheetDescription>{selected}</SheetDescription></SheetHeader>
          {selected && <CorrectionDetail key={selected} transferId={selected} token={token} onSaved={refresh} />}
        </SheetContent>
      </Sheet>
    </>
  );
}
