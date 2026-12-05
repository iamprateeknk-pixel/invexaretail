import { useState } from 'react';
import { useWorkspace } from '../WorkspaceContext';
import { TableToolbar } from '@/components/ui/table-toolbar';
import { DEFAULT_TABLE_STATE } from '../../../lib/table-state';
import { useTableView } from '../../../hooks/useTableView';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/feedback-states';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ItemSearchSelect } from '../../ItemSearchSelect';

const EXPORT_COLUMNS = [
  { label: 'Item', value: (r) => r.itemId }, { label: 'Assigned to', value: (r) => r.assigneeName }, { label: 'Quantity', value: (r) => r.quantity },
  { label: 'Due', value: (r) => r.dueAt }, { label: 'Status', value: (r) => r.status },
];

function AssetReturnDialog({ entry, itemName, onReturn }) {
  const [open, setOpen] = useState(false);
  const [condition, setCondition] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  function changeOpen(nextOpen) {
    if (pending) return;
    if (nextOpen) {
      setCondition('');
      setError('');
    }
    setOpen(nextOpen);
  }

  async function confirmReturn(event) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await onReturn(entry.id, condition.trim());
      setOpen(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to record return.');
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild><Button className="min-h-11 sm:min-h-9" size="sm" variant="outline">Record return</Button></DialogTrigger>
      <DialogContent showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>Record asset return</DialogTitle>
          <DialogDescription>{itemName} assigned to {entry.assigneeName}</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={confirmReturn}>
          <div className="space-y-2">
            <Label htmlFor={`condition-${entry.id}`}>Return condition <span className="text-muted-foreground">(optional)</span></Label>
            <Input id={`condition-${entry.id}`} value={condition} onChange={(event) => setCondition(event.target.value)} disabled={pending} />
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => changeOpen(false)}>Cancel</Button>
            <Button type="submit" disabled={pending}>{pending ? 'Recording…' : 'Confirm return'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function AssetsPage() {
  const {
    role, session, assetForm, setAssetForm, items, createAssetCheckout, submitLoading,
    assetCheckouts, assetsStatus, retryAssets, returnAssetCheckout,
  } = useWorkspace();
  const view = useTableView(assetCheckouts, (entry) => [entry.assigneeName, entry.status, entry.itemId, items.find((item) => item.id === entry.itemId)?.name]);

  return (
    <div className="space-y-6">
      {role === 'ADMIN' && (
        <Card>
          <CardHeader><CardTitle className="text-base">Check out controlled inventory</CardTitle></CardHeader>
          <CardContent>
            <form className="grid items-end gap-3 md:grid-cols-2 xl:grid-cols-5" onSubmit={(event) => { event.preventDefault(); void createAssetCheckout(); }}>
              <div className="space-y-2">
                <span className="block text-sm font-medium">Item</span>
                <ItemSearchSelect items={items} value={assetForm.itemId} onChange={(itemId) => setAssetForm({ ...assetForm, itemId })} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="asset-assignee">Person or department</Label>
                <Input id="asset-assignee" required value={assetForm.assigneeName} onChange={(event) => setAssetForm({ ...assetForm, assigneeName: event.target.value })} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="asset-quantity">Quantity</Label>
                <Input id="asset-quantity" type="number" min="1" required value={assetForm.quantity} onChange={(event) => setAssetForm({ ...assetForm, quantity: Number(event.target.value) })} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="asset-due">Due date</Label>
                <Input id="asset-due" type="date" value={assetForm.dueAt} onChange={(event) => setAssetForm({ ...assetForm, dueAt: event.target.value })} />
              </div>
              <Button type="submit" disabled={submitLoading || assetsStatus !== 'ready' || !assetForm.itemId || !assetForm.assigneeName.trim()}>Check out</Button>
              <div className="space-y-2 md:col-span-2 xl:col-span-5">
                <Label htmlFor="asset-handover">Condition or handover notes</Label>
                <Input id="asset-handover" value={assetForm.conditionOut} onChange={(event) => setAssetForm({ ...assetForm, conditionOut: event.target.value })} />
              </div>
            </form>
          </CardContent>
        </Card>
      )}
      {assetsStatus === 'loading' && <LoadingState label="Loading asset assignments…" />}
      {assetsStatus === 'error' && <ErrorState title="Could not load asset assignments" retryLabel="Retry loading assignments" onRetry={retryAssets} />}
      {assetsStatus === 'ready' && (
        <>
          <TableToolbar tableId="asset-checkouts" userId={session?.user?.id} state={view.state} onChange={view.setState} defaults={DEFAULT_TABLE_STATE} searchLabel="Search assignments" exportCsv={{ filename: 'asset-checkouts', columns: EXPORT_COLUMNS, rows: view.visible }} />
          {view.visible.length ? (
            <Card>
              <CardHeader><CardTitle className="text-base">Assignment register</CardTitle></CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableCaption className="sr-only">Asset assignments</TableCaption>
                  <TableHeader><TableRow><TableHead>Item</TableHead><TableHead>Assigned to</TableHead><TableHead>Quantity</TableHead><TableHead>Due</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Action</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {view.visible.map((entry) => {
                      const itemName = items.find((item) => item.id === entry.itemId)?.name ?? entry.itemId;
                      const returned = entry.status === 'RETURNED';
                      return (
                        <TableRow key={entry.id} className={view.compact ? '[&_td]:py-1' : ''}>
                          <TableCell className="font-medium">{itemName}</TableCell>
                          <TableCell>{entry.assigneeName}</TableCell>
                          <TableCell>{entry.quantity}</TableCell>
                          <TableCell>{entry.dueAt ? new Date(entry.dueAt).toLocaleDateString('en-IN') : 'Open'}</TableCell>
                          <TableCell><Badge variant={returned ? 'success' : 'warning'}>{returned ? 'Returned' : 'Checked out'}</Badge></TableCell>
                          <TableCell className="text-right">
                            {!returned && role !== 'AUDITOR' && <AssetReturnDialog entry={entry} itemName={itemName} onReturn={returnAssetCheckout} />}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          ) : (
            <EmptyState title={view.filtered ? 'No assignments match your search' : 'No asset assignments at this location'}
              action={view.filtered && <Button variant="outline" onClick={() => view.setState({ ...view.state, q: '' })}>Clear assignment search</Button>} />
          )}
        </>
      )}
    </div>
  );
}
