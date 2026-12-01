import { useWorkspace } from '../WorkspaceContext';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';

export function PickerDetailDialog() {
  const {
    modalOpen, pickDrafts, pickerDetail, role,
    savePickSlip, setModalOpen, setPickDrafts, setPickerDetail,
    submitLoading,
  } = useWorkspace();
  return (
    <Dialog open={modalOpen === 'pickerDetail'} onOpenChange={(open) => { if (!open) { setModalOpen(null); setPickerDetail(null); } }}>
        <DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl">
          <DialogHeader className="shrink-0 border-b p-4 pr-12 text-left">
            <DialogTitle>Picker session</DialogTitle>
            <p className="break-all text-xs text-muted-foreground">{pickerDetail?.transfer?.id}</p>
            <DialogDescription>Scan the item or lot for PCS. Enter KG to three decimal places. Save a partial slip to continue later.</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 space-y-3 overflow-y-auto p-4">
            {pickerDetail?.transfer?.lines?.map((line, index) => {
              const draft = pickDrafts[line.lineId] ?? {};
              const setDraft = (patch) => setPickDrafts((current) => ({ ...current, [line.lineId]: { ...current[line.lineId], ...patch } }));
              const fieldId = (field) => `picker-${index}-${field}`;
              return <fieldset key={line.lineId} className="grid min-w-0 gap-3 rounded-lg border p-3">
              <legend className="max-w-full break-words px-1 text-sm font-semibold">{line.itemCode} · {line.itemName} · Lot {line.lotNo}</legend>
              <div className="flex flex-wrap items-start justify-between gap-2"><p className="text-xs text-muted-foreground">Expiry {line.expiryDate ? new Date(line.expiryDate).toLocaleDateString('en-IN') : 'N/A'} · Available {line.lotAvailable}</p><div className="flex gap-2"><Badge variant="outline">{line.unit}</Badge><Badge variant={line.remainingQty ? 'warning' : 'success'}>{line.pickedQty}/{line.requestedQty} picked</Badge></div></div>
              {line.remainingQty > 0 ? <div className="grid gap-3 md:grid-cols-[1.2fr_140px_1fr_120px]">
                {line.unit?.toUpperCase() === 'PCS' ? <div className="grid gap-1.5"><Label htmlFor={fieldId('scan')}>Scan item or lot code</Label><Input id={fieldId('scan')} value={draft.scanCode ?? ''} onChange={(event) => setDraft({ scanCode: event.target.value.trim().toUpperCase() })} placeholder={`${line.itemCode} or ${line.lotNo}`} disabled={role !== 'WAREHOUSE_PICKER'} /></div> : <p className="self-end py-2 text-sm text-muted-foreground">Manual weighing</p>}
                <div className="grid gap-1.5"><Label htmlFor={fieldId('quantity')}>Pick quantity</Label><Input id={fieldId('quantity')} type="number" min="0" max={line.remainingQty} step={line.unit?.toUpperCase() === 'PCS' ? '1' : '0.001'} value={draft.quantity ?? ''} onChange={(event) => setDraft({ quantity: event.target.value })} disabled={role !== 'WAREHOUSE_PICKER'} /></div>
                <div className="grid gap-1.5"><Label htmlFor={fieldId('exception')}>Exception</Label><Select value={draft.exceptionReason || 'none'} onValueChange={(value) => setDraft({ exceptionReason: value === 'none' ? '' : value })} disabled={role !== 'WAREHOUSE_PICKER'}><SelectTrigger id={fieldId('exception')}><SelectValue /></SelectTrigger><SelectContent><SelectItem value="none">No exception</SelectItem><SelectItem value="NO_STOCK">No stock</SelectItem><SelectItem value="WRONG_ITEM">Wrong item</SelectItem><SelectItem value="DAMAGED_ITEM">Damaged item</SelectItem></SelectContent></Select></div>
                <div className="grid gap-1.5"><Label htmlFor={fieldId('exception-quantity')}>Exception qty</Label><Input id={fieldId('exception-quantity')} type="number" min="0" step={line.unit?.toUpperCase() === 'PCS' ? '1' : '0.001'} value={draft.exceptionQty ?? ''} onChange={(event) => setDraft({ exceptionQty: event.target.value })} disabled={role !== 'WAREHOUSE_PICKER'} /></div>
              </div> : <Alert><AlertDescription>This lot allocation is fully picked.</AlertDescription></Alert>}
              {draft.exceptionReason && <div className="grid gap-1.5"><Label htmlFor={fieldId('note')}>Exception note</Label><Textarea id={fieldId('note')} value={draft.note ?? ''} onChange={(event) => setDraft({ note: event.target.value })} disabled={role !== 'WAREHOUSE_PICKER'} /></div>}
            </fieldset>; })}
            {pickerDetail?.pickSlips?.length > 0 && <p className="text-xs text-muted-foreground">Saved pick slips: {pickerDetail.pickSlips.length}</p>}
          </div>
          <DialogFooter className="shrink-0 border-t p-4"><Button variant="outline" onClick={() => setModalOpen(null)}>Close</Button>{role === 'WAREHOUSE_PICKER' && <><Button variant="outline" onClick={() => savePickSlip(false)} disabled={submitLoading}>{submitLoading ? 'Saving…' : 'Save partial slip'}</Button><Button onClick={() => savePickSlip(true)} disabled={submitLoading}>{submitLoading ? 'Saving…' : 'Finish for admin'}</Button></>}</DialogFooter>
        </DialogContent>
      </Dialog>
  );
}
