import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { API_BASE, apiRequest } from '@/lib/api-client';
import { receiptQuantityError } from '@/lib/transfer-lifecycle';

const fields = [
  ['receivedQty', 'Good stock'], ['damagedQty', 'Damaged'], ['shortageQty', 'Short'], ['excessQty', 'Excess'],
];
const photoTypes = ['image/jpeg', 'image/png', 'image/webp'];

export function WarehouseReceiptForm({ data, token, transferId, onSaved, onReload }) {
  const [quantities, setQuantities] = useState({});
  const [checks, setChecks] = useState({});
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [photoName, setPhotoName] = useState('');
  const [error, setError] = useState(null);
  const [receipt, setReceipt] = useState(null);
  const previous = useRef(null);
  const path = `/api/v1/transfers/${encodeURIComponent(transferId)}`;
  const headers = { Authorization: `Bearer ${token}` };
  const rows = data.lines.map((line) => {
    const raw = quantities[line.lineId] ?? {};
    const amounts = Object.fromEntries(fields.map(([key]) => [key, Number(raw[key] ?? 0)]));
    const active = fields.some(([key]) => raw[key] !== undefined && raw[key] !== '');
    return { ...line, amounts, active, problem: active ? receiptQuantityError({ ...amounts, remainingQty: line.remaining }) : '' };
  });
  const entered = rows.filter(({ active }) => active);
  const inspections = entered.filter(({ amounts, qc }) => amounts.receivedQty > 0 && qc);
  const qcComplete = inspections.every(({ lineId, qc }) => qc.checks.every(({ key }) => checks[lineId]?.[key]));

  async function submit(event) {
    event.preventDefault();
    if (busy || uploading || !entered.length || entered.some(({ problem }) => problem) || !qcComplete) return;
    const command = {
      receiveRevision: data.revision, notes,
      lines: entered.map(({ lineId, itemId, lotId, amounts }) => ({ lineId, itemId, lotId, ...amounts })),
      qcInspections: inspections.map(({ lineId, qc }) => ({
        lineId, templateId: qc.templateId, templateVersion: qc.templateVersion, results: checks[lineId],
      })),
    };
    const signature = JSON.stringify(command);
    if (previous.current?.signature !== signature) previous.current = { signature, id: crypto.randomUUID() };
    setBusy(true);
    setError(null);
    try {
      const result = await apiRequest(`${path}/receive`, {
        method: 'POST', headers, body: JSON.stringify({ ...command, requestId: previous.current.id }),
      });
      setReceipt(result.receipt);
      onSaved();
    } catch (problem) {
      setError(problem);
    } finally {
      setBusy(false);
    }
  }

  async function upload(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!photoTypes.includes(file.type) || file.size > 15 * 1024 * 1024) {
      setError(new Error('Choose a JPEG, PNG or WebP photo up to 15 MB.'));
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const body = new FormData();
      body.append('evidence', file);
      const response = await fetch(`${API_BASE}${path}/evidence`, { method: 'POST', headers, body });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.message || result.error || 'Photo upload failed. Try again.');
      setPhotoName(file.name);
    } catch (problem) {
      setError(problem);
    } finally {
      setUploading(false);
    }
  }

  if (!data.canReceive) return <p className="px-4 text-sm">You have view access. An assigned receiver with edit access can post this transfer.</p>;
  if (receipt) return (
    <div className="space-y-3 px-4 pb-4">
      <p role="status" className="rounded-md border p-3 text-sm">
        Receipt saved. Good {receipt.receivedQty} · Damaged {receipt.damagedQty} · Short {receipt.shortageQty} · Excess {receipt.excessQty}
      </p>
      {receipt.status === 'PARTIAL_RECEIVED' && <Button variant="outline" onClick={onReload}>Check remaining quantities</Button>}
    </div>
  );

  return (
    <form className="space-y-4 px-4 pb-4" onSubmit={submit}>
      <p className="text-sm text-muted-foreground">Enter quantities for the lots you counted. Leave the other lots blank.</p>
      {rows.map(({ lineId, item, code, lot, remaining, amounts, problem, qc }, index) => (
        <fieldset key={lineId} className="min-w-0 space-y-3 rounded-lg border p-3" disabled={busy || uploading}>
          <legend className="max-w-full break-words px-1 text-sm font-semibold">{item} · {code} · Lot {lot}</legend>
          <p className="text-sm text-muted-foreground">Remaining {remaining}</p>
          <div className="grid grid-cols-2 gap-3">
            {fields.map(([key, title]) => (
              <div key={key} className="grid min-w-0 gap-1.5">
                <Label htmlFor={`receipt-${index}-${key}`}>{title}</Label>
                <Input id={`receipt-${index}-${key}`} type="number" min="0" step="0.001"
                  value={quantities[lineId]?.[key] ?? ''}
                  onChange={(event) => setQuantities((old) => ({ ...old, [lineId]: { ...old[lineId], [key]: event.target.value } }))} />
              </div>
            ))}
          </div>
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
          {qc && amounts.receivedQty > 0 && (
            <div className="grid gap-2">
              <p className="text-sm font-medium">Quality checks</p>
              {qc.checks.map(({ key, label }, checkIndex) => (
                <div key={key} className="grid gap-1.5">
                  <Label htmlFor={`receipt-qc-${index}-${checkIndex}`}>{label}</Label>
                  <select id={`receipt-qc-${index}-${checkIndex}`} className="h-10 rounded-md border bg-background px-2 text-sm"
                    value={checks[lineId]?.[key] ?? ''} required
                    onChange={(event) => setChecks((old) => ({ ...old, [lineId]: { ...old[lineId], [key]: event.target.value } }))}>
                    <option value="">Select result</option>
                    <option value="PASS">Pass</option>
                    <option value="FAIL">Fail</option>
                    <option value="NA">Not applicable</option>
                  </select>
                </div>
              ))}
              {qc.checks.some(({ key }) => checks[lineId]?.[key] === 'FAIL') &&
                <p role="status" className="text-sm">Failed QC sends this lot’s entered good stock to quarantine.</p>}
            </div>
          )}
        </fieldset>
      ))}
      <div className="grid gap-2">
        <Label htmlFor="warehouse-receipt-photo">Damage photo</Label>
        <Input id="warehouse-receipt-photo" type="file" accept={photoTypes.join(',')} disabled={busy || uploading} onChange={upload} />
        {(uploading || photoName) && <p role="status" className="break-words text-sm">{uploading ? 'Uploading photo…' : `Uploaded ${photoName}`}</p>}
        <Label htmlFor="warehouse-receipt-notes">Receipt notes (optional)</Label>
        <Textarea id="warehouse-receipt-notes" maxLength={4000} value={notes} disabled={busy || uploading} onChange={(event) => setNotes(event.target.value)} />
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}
      {['TRANSFER_RECEIVE_CHANGED', 'QC_REQUIRED'].includes(error?.code) &&
        <Button type="button" variant="outline" onClick={onReload}>Reload receipt details</Button>}
      <Button type="submit" disabled={busy || uploading || !entered.length || entered.some(({ problem }) => problem) || !qcComplete}>
        {busy ? 'Saving receipt…' : 'Post receipt'}
      </Button>
    </form>
  );
}
