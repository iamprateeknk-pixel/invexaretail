import { useWorkspace } from '../WorkspaceContext';
import { receiptQuantityError } from '../../../lib/transfer-lifecycle';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

export function ReceiveTransferDialog() {
  const {
    items, modalOpen, receiveForm, receivingTransfer,
    setModalOpen, setReceiveForm, submitLoading, submitTransferReceipt,
    updateReceiptLine, qcTemplates,
  } = useWorkspace();
  const activeTemplates = (qcTemplates ?? []).filter((template) => template.active !== false);
  const hasQuantityError = receiveForm.lines.some(receiptQuantityError);
  const defaultChecks = [
    { key: 'SEAL_INTACT', label: 'Seal intact' },
    { key: 'PACKAGING_INTACT', label: 'Packaging intact' },
    { key: 'WEIGHT_MATCH', label: 'Weight matches expected' },
    { key: 'NO_MOISTURE_DAMAGE', label: 'No moisture damage' },
    { key: 'WITHIN_EXPIRY_WINDOW', label: 'Within expiry window' },
  ];

  function checksForLine(line) {
    const item = items.find((entry) => entry.id === line.itemId);
    const match = activeTemplates.find((template) => template.category && template.category === item?.category)
      || activeTemplates.find((template) => !template.category)
      || null;
    return match ? { template: match, checks: match.checks?.length ? match.checks : defaultChecks } : null;
  }

  function setQcResult(index, key, value) {
    setReceiveForm((current) => ({
      ...current,
      lines: current.lines.map((line, lineIndex) => lineIndex === index
        ? { ...line, qcResults: { ...(line.qcResults || {}), [key]: value } }
        : line),
    }));
  }
  return (
    <Dialog open={modalOpen === 'receiveTransfer'} onOpenChange={(open) => !open && setModalOpen(null)}>
        <DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
          <DialogHeader className="border-b px-4 py-4 pr-12 text-left sm:px-6 sm:pr-12">
            <DialogTitle>Receive Transfer by Lot</DialogTitle>
            <DialogDescription>Check each lot and record damaged, missing or excess stock before posting.</DialogDescription>
          </DialogHeader>
          {receivingTransfer && (
            <div className="min-h-0 overflow-y-auto p-4 sm:p-6">
             <div className="grid gap-4">
              <div className="grid gap-1 rounded-lg border p-3 text-sm">
                <div><span className="text-muted-foreground">Transfer:</span> <strong>{receivingTransfer.id}</strong></div>
                <div><span className="text-muted-foreground">From:</span> <strong>{receivingTransfer.fromName}</strong></div>
                <div><span className="text-muted-foreground">To:</span> <strong>{receivingTransfer.toName}</strong></div>
              </div>
              <div className="grid gap-3">
                {receiveForm.lines.map((line, index) => {
                  const item = items.find((entry) => entry.id === line.itemId);
                  const lot = item?.lots?.find((entry) => entry.id === line.lotId);
                  const entered = line.receivedQty + line.damagedQty + line.shortageQty;
                  const excess = Number(line.excessQty || 0);
                  const quantityError = receiptQuantityError(line);
                  const errorId = `receipt-quantity-error-${index}`;
                  const inspection = line.receivedQty > 0 ? checksForLine(line) : null;
                  return (
                    <div key={line.lineId || `${line.itemId}-${line.lotId}`} className="grid gap-3 rounded-lg border p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div><p className="font-medium">{item?.name || line.itemId}</p><p className="text-xs text-muted-foreground">Lot {lot?.lotNo || line.lotId}</p></div>
                        <Badge variant={quantityError ? 'destructive' : 'outline'}>Remaining {line.remainingQty}</Badge>
                      </div>
                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                        {Object.entries({ receivedQty: 'Good stock', damagedQty: 'Damaged', shortageQty: 'Shortage', excessQty: 'Excess' }).map(([field, label]) => (
                          <div key={field} className="grid min-w-0 gap-1">
                            <Label htmlFor={`receipt-${index}-${field}`}>{label}</Label>
                            <Input id={`receipt-${index}-${field}`} className="h-10" type="number" inputMode="decimal" min="0" step="any" value={line[field]} aria-describedby={quantityError ? errorId : undefined} onChange={(event) => updateReceiptLine(index, field, event.target.value)} />
                          </div>
                        ))}
                      </div>
                      <p className="text-xs text-muted-foreground">Entered {entered} of {line.remainingQty} remaining{excess > 0 ? ` · ${excess} excess held for review` : ''}.</p>
                      {quantityError && <p id={errorId} role="status" className="text-sm text-destructive">{quantityError}</p>}
                      {inspection && (
                        <div className="grid gap-2 rounded-md bg-muted/40 p-3">
                          <p className="text-xs font-medium">QC required · {inspection.template.label}</p>
                          <div className="flex flex-wrap gap-2">
                            {inspection.checks.map((check) => (
                              <fieldset className="w-full rounded-md border bg-card p-2" key={check.key}>
                                <legend className="px-1 text-sm">{check.label}</legend>
                                <div className="flex gap-2">
                                  {['PASS', 'FAIL'].map((result) => (
                                    <label key={result} className="flex min-h-10 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm">
                                      <input type="radio" name={`receipt-qc-${index}-${check.key}`} checked={line.qcResults?.[check.key] === result} onChange={() => setQcResult(index, check.key, result)} />
                                      {result === 'PASS' ? 'Pass' : 'Fail'}
                                    </label>
                                  ))}
                                </div>
                              </fieldset>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="grid gap-2"><Label htmlFor="receipt-notes">Notes / discrepancy details</Label><Textarea id="receipt-notes" value={receiveForm.notes} onChange={(event) => setReceiveForm({ ...receiveForm, notes: event.target.value })} /></div>
              <div className="grid gap-2">
                <Label htmlFor="receipt-evidence">Evidence photos</Label>
                <Input id="receipt-evidence" type="file" multiple accept="image/jpeg,image/png,image/webp" onChange={(event) => setReceiveForm({ ...receiveForm, photos: Array.from(event.target.files || []) })} />
                <p className="text-xs text-muted-foreground">{receiveForm.photos.length ? `${receiveForm.photos.length} photo(s) selected` : 'JPG, PNG or WEBP · maximum 5 MB each'}</p>
              </div>
             </div>
            </div>
          )}
          <DialogFooter className="shrink-0 border-t bg-background p-4 sm:px-6">
            <Button type="button" variant="outline" onClick={() => setModalOpen(null)}>Cancel</Button>
            <Button type="button" onClick={submitTransferReceipt} disabled={submitLoading || !receiveForm.lines.length || hasQuantityError}>
              {submitLoading ? 'Saving receipt...' : 'Post Lot Receipt'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
  );
}
