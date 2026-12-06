import { useMemo, useRef, useState } from 'react';
import { countReviewNoteIsValid, countsBlind, isCountWorker, parsePhysicalCount } from '@/lib/count-review';
import { CycleCountPlanner } from '../../counts/CycleCountPlanner';
import { ItemSearchSelect } from '../../ItemSearchSelect';
import { StockTakeCampaigns } from '../../counts/StockTakeCampaigns';
import { formatDateTime, statusBadgeVariant } from '../../../lib/workspace';
import { useWorkspace } from '../WorkspaceContext';
import { TableToolbar } from '@/components/ui/table-toolbar';
import { DEFAULT_TABLE_STATE } from '../../../lib/table-state';
import { useTableView } from '../../../hooks/useTableView';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { AlertTriangle, CheckCircle2, Clock3, ListChecks, Trash2, TriangleAlert } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { OpsMetricCard, OpsPageHeader, OpsSyncStatus, OpsWorkflowStepper } from '../../ops/OpsKit';

const EXPORT_COLUMNS = [
  { label: 'Task', value: (r) => r.id }, { label: 'Item', value: (r) => r.item ?? r.itemId }, { label: 'Lot', value: (r) => r.lot },
  { label: 'Location', value: (r) => r.locationName }, { label: 'Assigned to', value: (r) => r.assignedToName }, { label: 'Created', value: (r) => r.createdAt },
  { label: 'Due', value: (r) => r.dueAt }, { label: 'Priority', value: (r) => r.priority }, { label: 'Status', value: (r) => r.status },
];

export function CountsPage() {
  const {
    activeSection, countStatusFilter, setCountStatusFilter, countTaskRows, canManageCounts,
    setModalOpen, setBulkCountForm, locationId, storeUsers, cycleCountPlan, currentLocationName,
    cycleCountStoreUserId, setCycleCountStoreUserId, cycleCountClasses, setCycleCountClasses,
    submitCycleCountAssign, submitLoading, role, countForm, setCountForm, submitBlindCount,
    authToken, loading, setSelectedCountTask, assignments, items, locations, campaignRevision,
    toleranceRules, toleranceRuleForm, setToleranceRuleForm, createToleranceRule, toggleToleranceRule,
    approvalRequests, approvalRules, approvalRuleForm, setApprovalRuleForm, decideApprovalRequest, createApprovalRule, toggleApprovalRule,
    evidenceRules, evidenceRuleForm, setEvidenceRuleForm, createEvidenceRule, toggleEvidenceRule, deleteCountAssignments, approveSelectedCounts,
  } = useWorkspace();
  const [selectedTaskIds, setSelectedTaskIds] = useState([]);
  const { session } = useWorkspace();
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [approvalTargets, setApprovalTargets] = useState([]);
  const [batchNote, setBatchNote] = useState('');
  const [batchResult, setBatchResult] = useState(null);
  const [approving, setApproving] = useState(false);
  const approveTrigger = useRef(null);
  const approvalSummary = useRef(null);
  // A store user may only submit a blind count against an item that was
  // actually assigned to them at this location - a free-text item field let
  // them type any item ID, so the field is locked to their assigned items.
  const assignedItemIds = useMemo(
    () => new Set(
      (assignments ?? [])
        // A branch manager's list holds everyone's tasks at the branch; count entry offers only their own.
        .filter((assignment) => assignment.locationId === locationId && assignment.status === 'ASSIGNED'
          && (!assignment.assignedToId || assignment.assignedToId === session?.user?.id))
        .map((assignment) => assignment.itemId),
    ),
    [assignments, locationId, session?.user?.id],
  );
  const assignedItems = useMemo(
    () => (items ?? []).filter((item) => assignedItemIds.has(item.id)),
    [items, assignedItemIds],
  );
  const canSubmitCount = authToken && !loading && !submitLoading && assignedItemIds.has(countForm?.itemId)
    && countForm.lotNo.trim() && parsePhysicalCount(countForm.physicalQuantity) !== null;
  const queue = activeSection === 'approvals' && countStatusFilter === 'all'
    ? countTaskRows.filter((task) => String(task.status).toLowerCase().includes('pending'))
    : countTaskRows;
  const view = useTableView(queue, (task) => [task.item, task.itemId, task.id, task.lot, task.locationName, task.assignedToName, task.status, task.priority]);
  const isReviewable = (task) => canManageCounts && activeSection === 'approvals'
    && String(task.status).toLowerCase().replaceAll('_', ' ') === 'pending review'
    && session?.user?.id && task.submittedBy !== session.user.id;
  const isDeletable = (task) => Boolean(task.assignmentId) && ['ADMIN', 'ADMIN_USER'].includes(role);
  const selectable = view.visible.filter((task) => isReviewable(task) || isDeletable(task));
  const selectedRows = selectable.filter((task) => selectedTaskIds.includes(task.id));
  const selectedForApproval = selectedRows.filter(isReviewable);
  const selectedForDeletion = selectedRows.filter(isDeletable);
  const allVisibleSelected = selectable.length > 0 && selectable.length === selectedRows.length;
  const someVisibleSelected = selectedRows.length > 0;

  function toggleTaskSelection(taskId, checked) {
    setSelectedTaskIds((current) => checked ? [...new Set([...current, taskId])] : current.filter((id) => id !== taskId));
  }
  function toggleAllVisible(checked) {
    const visibleIds = selectable.map((task) => task.id);
    setSelectedTaskIds((current) => checked ? [...new Set([...current, ...visibleIds])] : current.filter((id) => !visibleIds.includes(id)));
  }
  async function confirmDeleteSelected() {
    const ids = new Set(selectedForDeletion.map((task) => task.id));
    setDeleteDialogOpen(false);
    try {
      await deleteCountAssignments(selectedForDeletion.map((task) => task.assignmentId));
      setSelectedTaskIds((current) => current.filter((id) => !ids.has(id)));
    } catch {
      // The existing delete handler reports this error and leaves the selection available.
    }
  }

  async function confirmApproval(event) {
    event.preventDefault();
    if (approving || !countReviewNoteIsValid(batchNote)) return;
    const targets = new Map(approvalTargets.map((task) => [task.id, task]));
    setApproving(true);
    try {
      const result = await approveSelectedCounts([...targets.keys()], batchNote);
      const approved = new Set(result.approved);
      setSelectedTaskIds((current) => current.filter((id) => !approved.has(id)));
      setBatchResult({ ...result, failed: result.failed.map((failure) => ({ ...failure, task: targets.get(failure.id) })) });
      setApprovalTargets([]);
    } catch (error) {
      setBatchResult({ approved: [], failed: [], refreshError: error.message });
      setApprovalTargets([]);
    } finally {
      setApproving(false);
    }
  }
  const countMetrics = useMemo(() => {
    const rows = countTaskRows ?? [];
    const pending = rows.filter((task) => String(task.status).toLowerCase().includes('pending')).length;
    const approved = rows.filter((task) => String(task.status).toLowerCase().includes('approved')).length;
    const overdue = rows.filter((task) => task.overdue).length;
    const averageProgress = rows.length
      ? Math.round(rows.reduce((sum, task) => sum + (Number(task.progress) || 0), 0) / rows.length)
      : 0;
    return { total: rows.length, pending, approved, overdue, averageProgress };
  }, [countTaskRows]);
  return (
    <div className="space-y-4">
      {activeSection === 'counts' && (
        <>
          <OpsPageHeader
            eyebrow="Inventory control"
            title="Stock Taking Command Center"
            description={"Run branch counts, monitor workload, review exceptions and keep physical stock aligned with ERP movements at " + currentLocationName + "."}
            status={<OpsSyncStatus status={loading ? 'syncing' : 'synced'} label={loading ? 'Refreshing' : 'Live'} />}
            actions={canManageCounts ? <>
              <Button variant="outline" onClick={() => setModalOpen('assignCount')}>Assign one</Button>
              <Button onClick={() => { setBulkCountForm((current) => ({ ...current, locationId, storeUserId: current.storeUserId || storeUsers[0]?.id || '' })); setModalOpen('bulkCount'); }}>Start stock work</Button>
            </> : null}
          />

          {canManageCounts && <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
            <OpsMetricCard label="Count tasks" value={countMetrics.total} helper={currentLocationName} icon={ListChecks} tone="blue" />
            <OpsMetricCard label="Pending review" value={countMetrics.pending} helper="Needs action" icon={Clock3} tone="amber" onClick={() => setCountStatusFilter('pending')} />
            <OpsMetricCard label="Overdue" value={countMetrics.overdue} helper="Past due time" icon={TriangleAlert} tone={countMetrics.overdue ? 'rose' : 'neutral'} onClick={() => setCountStatusFilter('overdue')} />
            <OpsMetricCard label="Approved" value={countMetrics.approved} helper="Verified counts" icon={CheckCircle2} tone="emerald" onClick={() => setCountStatusFilter('approved')} />
            <OpsMetricCard label="Average progress" value={String(countMetrics.averageProgress) + '%'} helper="Across visible tasks" icon={ListChecks} tone="violet" />
          </div>}

          {canManageCounts && <OpsWorkflowStepper steps={[
            { label: 'Plan', caption: 'Scope & users', state: countMetrics.total ? 'done' : 'active' },
            { label: 'Count', caption: 'Physical work', state: countMetrics.total ? 'active' : 'waiting' },
            { label: 'Review', caption: String(countMetrics.pending) + ' pending', state: countMetrics.pending ? 'active' : (countMetrics.approved ? 'done' : 'waiting') },
            { label: 'Verify', caption: String(countMetrics.approved) + ' approved', state: countMetrics.total > 0 && countMetrics.approved === countMetrics.total ? 'done' : 'waiting' },
          ]} />}
        </>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-2 shadow-sm">
        <Tabs value={countStatusFilter} onValueChange={setCountStatusFilter}>
          <TabsList><TabsTrigger aria-controls={undefined} value="all">All</TabsTrigger><TabsTrigger aria-controls={undefined} value="pending">Pending</TabsTrigger><TabsTrigger aria-controls={undefined} value="overdue">Overdue</TabsTrigger><TabsTrigger aria-controls={undefined} value="approved">Approved</TabsTrigger></TabsList>
        </Tabs>
        <div className="flex flex-wrap items-center gap-2">
          {someVisibleSelected && <span className="px-2 text-sm font-medium" aria-live="polite">{selectedRows.length} selected</span>}
          {selectedForApproval.length > 0 && <Button size="sm" disabled={submitLoading || approving}
            onClick={(event) => {
              approveTrigger.current = event.currentTarget;
              setBatchNote('');
              setBatchResult(null);
              setApprovalTargets(selectedForApproval);
            }}>
            <CheckCircle2 />Approve selected ({selectedForApproval.length})
          </Button>}
          {selectedForDeletion.length > 0 && <Button variant="destructive" size="sm" onClick={() => setDeleteDialogOpen(true)}><Trash2 />Delete selected</Button>}
        </div>
      </div>
      {batchResult && (
        <div className="space-y-2 rounded-lg border p-3 text-sm">
          <p ref={approvalSummary} tabIndex={-1} role="status">{batchResult.approved.length} approved. {batchResult.failed.length} could not be approved.</p>
          {batchResult.failed.length > 0 && <ul className="list-disc space-y-1 pl-5">
            {batchResult.failed.map(({ id, task, message }) => <li key={id}>{task?.item ?? id} {task?.lot && `· Lot ${task.lot}`} — {message}</li>)}
          </ul>}
          {batchResult.refreshError && <p role="alert">{batchResult.refreshError}</p>}
        </div>
      )}

      {canManageCounts && activeSection === 'counts' && (
        <CycleCountPlanner
          plan={cycleCountPlan}
          locationName={currentLocationName}
          storeUsers={storeUsers}
          storeUserId={cycleCountStoreUserId || storeUsers[0]?.id || ''}
          setStoreUserId={setCycleCountStoreUserId}
          selectedClasses={cycleCountClasses}
          setSelectedClasses={setCycleCountClasses}
          submitLoading={submitLoading}
          onAssign={submitCycleCountAssign}
          formatDateTime={formatDateTime}
        />
      )}

      {canManageCounts && activeSection === 'counts' && (
        <StockTakeCampaigns
          token={authToken}
          locations={locations}
          storeUsers={storeUsers}
          locationId={locationId}
          refreshKey={campaignRevision}
        />
      )}

      {isCountWorker(role) && activeSection === 'counts' && (countsBlind(role) || assignedItems.length > 0) && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{countsBlind(role) ? 'Blind count entry' : 'My assigned counts'}</CardTitle>
            <p className="text-xs text-muted-foreground">{countsBlind(role) ? 'System quantity stays hidden until submission.' : 'Items assigned to you for counting. Another manager or admin reviews what you submit.'}</p>
          </CardHeader>
          <CardContent>
            <form className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] md:items-end" onSubmit={(event) => { event.preventDefault(); if (canSubmitCount) submitBlindCount(); }}>
            <div className="grid gap-2">
              <Label>Item</Label>
              <ItemSearchSelect
                items={assignedItems}
                value={countForm.itemId}
                onChange={(itemId) => {
                  const lots = assignedItems.find((item) => item.id === itemId)?.lots ?? [];
                  setCountForm({ itemId, lotNo: lots.length === 1 ? lots[0].lotNo : '', physicalQuantity: '' });
                }}
                placeholder={assignedItems.length ? 'Select assigned item…' : 'No items assigned to you here'}
              />
            </div>
            <div className="grid gap-2"><Label htmlFor="count-lot">Lot number</Label><Input id="count-lot" autoComplete="off" required value={countForm.lotNo} onChange={(event) => setCountForm({ ...countForm, lotNo: event.target.value })} /></div>
            <div className="grid gap-2"><Label htmlFor="count-quantity">Physical quantity</Label><Input id="count-quantity" type="number" inputMode="decimal" min="0" step="any" required value={countForm.physicalQuantity} onChange={(event) => setCountForm({ ...countForm, physicalQuantity: event.target.value })} /></div>
            <Button type="submit" disabled={!canSubmitCount}>{submitLoading ? 'Submitting…' : 'Submit count'}</Button>
            </form>
          </CardContent>
        </Card>
      )}

      <TableToolbar tableId="count-tasks" userId={session?.user?.id} state={view.state} onChange={view.setState} defaults={DEFAULT_TABLE_STATE} searchLabel="Search count tasks" exportCsv={{ filename: 'count-tasks', columns: EXPORT_COLUMNS, rows: view.visible }} />

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader><TableRow>{canManageCounts && <TableHead className="w-12"><Checkbox checked={allVisibleSelected || (someVisibleSelected && 'indeterminate')} disabled={!selectable.length} onCheckedChange={(checked) => toggleAllVisible(checked === true)} aria-label="Select all eligible visible tasks" /></TableHead>}<TableHead>Task</TableHead><TableHead>Location</TableHead><TableHead>Assigned to</TableHead><TableHead>Created</TableHead><TableHead>Due</TableHead><TableHead>Priority</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Progress</TableHead></TableRow></TableHeader>
            <TableBody>
              {view.visible.length ? view.visible.map((task) => (
                <TableRow key={task.id} className={view.compact ? '[&_td]:py-1' : undefined}>
                  {canManageCounts && <TableCell>{(isReviewable(task) || isDeletable(task)) && <Checkbox checked={selectedTaskIds.includes(task.id)} onCheckedChange={(checked) => toggleTaskSelection(task.id, checked === true)} aria-label={`Select ${task.item ?? task.itemId}${task.lot ? `, lot ${task.lot}` : ''}`} />}</TableCell>}
                  <TableCell><Button type="button" variant="link" className="h-auto whitespace-normal p-0 text-left" onClick={() => setSelectedCountTask(task)}>{task.item ?? task.itemId}</Button>{task.lot && <p className="text-xs text-muted-foreground">{task.lot}</p>}</TableCell>
                  <TableCell>{task.locationName}</TableCell><TableCell>{task.assignedToName}</TableCell>
                  <TableCell>{formatDateTime(task.createdAt)}</TableCell><TableCell className={task.overdue ? 'font-medium text-destructive' : ''}>{formatDateTime(task.dueAt)}</TableCell>
                  <TableCell><Badge variant={task.priority === 'Urgent' ? 'destructive' : 'outline'}>{task.priority}</Badge></TableCell>
                  <TableCell>
                    <Badge variant={task.overdue ? 'destructive' : statusBadgeVariant(task.status)}>{task.overdue ? `${task.status} · Overdue` : task.status}</Badge>
                    {task.reconciliationRequired && (
                      <Badge variant="warning" className="ml-1.5" title={task.reconciliationNote}><AlertTriangle className="size-3" />Late movement</Badge>
                    )}
                    {task.toleranceRecommendation?.recommendRecount && (
                      <Badge variant="warning" className="ml-1.5" title={task.toleranceRecommendation.reason}><AlertTriangle className="size-3" />Recount</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right font-medium">{task.progress}%</TableCell>
                </TableRow>
              )) : <TableRow><TableCell colSpan={canManageCounts ? 9 : 8} className="h-40 text-center text-muted-foreground">No tasks match this view.</TableCell></TableRow>}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete selected count tasks?</DialogTitle>
            <DialogDescription>{selectedForDeletion.length} assignment{selectedForDeletion.length === 1 ? '' : 's'} will be removed. Submitted count history remains available for review and reporting. This cannot be undone.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteDialogOpen(false)}>Cancel</Button>
            <Button variant="destructive" disabled={submitLoading || !selectedForDeletion.length} onClick={confirmDeleteSelected}>Delete {selectedForDeletion.length} selected</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={approvalTargets.length > 0} onOpenChange={(open) => { if (!open && !approving) setApprovalTargets([]); }}>
        <DialogContent onCloseAutoFocus={(event) => {
          event.preventDefault();
          (approvalSummary.current ?? approveTrigger.current)?.focus();
        }}>
          <DialogHeader>
            <DialogTitle>Approve {approvalTargets.length} stock counts</DialogTitle>
            <DialogDescription>Review the variances before posting. The same review note will be recorded for each approval.</DialogDescription>
          </DialogHeader>
          <form className="grid min-w-0 gap-4" onSubmit={confirmApproval}>
            <ul className="max-h-48 divide-y overflow-y-auto rounded-md border text-sm">
              {approvalTargets.map((task) => <li key={task.id} className="break-words p-2">
                <p className="font-medium">{task.item ?? task.itemId} · {task.locationName} · Lot {task.lot}</p>
                <p>Book {task.bookQuantity ?? '—'} · Counted {task.qty ?? task.physicalQuantity ?? '—'} · Variance {task.variance ?? '—'}</p>
                {task.reconciliationRequired && <p>Late movement on this count</p>}
                {task.toleranceRecommendation?.recommendRecount && <p>Recount recommended</p>}
              </li>)}
            </ul>
            <div className="grid gap-2">
              <Label htmlFor="batch-count-note">Review note</Label>
              <Textarea id="batch-count-note" value={batchNote} required minLength={5} disabled={approving}
                onChange={(event) => setBatchNote(event.target.value)} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={approving} onClick={() => setApprovalTargets([])}>Cancel</Button>
              <Button type="submit" disabled={approving || submitLoading || !countReviewNoteIsValid(batchNote)}>{approving ? 'Approving…' : 'Confirm approvals'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {canManageCounts && activeSection === 'approvals' && (
        <Card>
          <CardHeader><CardTitle className="text-base">Value approval requests</CardTitle><p className="text-xs text-muted-foreground">Blocked by a configured approval rule - the underlying action (e.g. transfer confirm) waits here until decided.</p></CardHeader>
          <CardContent className="space-y-2">
            {approvalRequests.length ? approvalRequests.map((request) => (
              <div key={request.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
                <div>
                  <p className="text-sm font-medium">{request.entityType} {request.entityId.slice(-6)} · ₹{Number(request.valueAtStake).toLocaleString('en-IN')}</p>
                  <p className="text-xs text-muted-foreground">{request.rule?.label} · requires {request.rule?.requiredApproverRole} · requested by {request.requestedBy?.name} · {formatDateTime(request.createdAt)}</p>
                </div>
                {session?.user?.id && (request.requestedBy?.id ?? request.requestedById) === session.user.id ? (
                  <p className="text-sm text-muted-foreground">Waiting for another reviewer</p>
                ) : (
                  <div className="flex gap-2">
                    <Button size="sm" disabled={submitLoading} onClick={() => decideApprovalRequest(request.id, 'APPROVED')}>Approve</Button>
                    <Button size="sm" variant="outline" disabled={submitLoading} onClick={() => decideApprovalRequest(request.id, 'REJECTED')}>Reject</Button>
                  </div>
                )}
              </div>
            )) : <p className="text-sm text-muted-foreground">No value approvals are waiting.</p>}
          </CardContent>
        </Card>
      )}

      {canManageCounts && activeSection === 'approvals' && (
        <Card>
          <CardHeader><CardTitle className="text-base">Approval rules</CardTitle><p className="text-xs text-muted-foreground">Unlike tolerance rules, these gate the action - it is blocked until a qualifying approver decides.</p></CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-6">
              <Input placeholder="Rule label" value={approvalRuleForm.label} onChange={(event) => setApprovalRuleForm({ ...approvalRuleForm, label: event.target.value })} />
              <Select value={approvalRuleForm.triggerType} onValueChange={(value) => setApprovalRuleForm({ ...approvalRuleForm, triggerType: value })}>
                <SelectTrigger><SelectValue placeholder="Trigger" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="TRANSFER_CONFIRM">Transfer confirm</SelectItem>
                  <SelectItem value="STOCK_ADJUSTMENT">Manual stock adjustment</SelectItem>
                </SelectContent>
              </Select>
              <Input placeholder="Category (blank = all)" value={approvalRuleForm.category} onChange={(event) => setApprovalRuleForm({ ...approvalRuleForm, category: event.target.value })} />
              <Input type="number" placeholder="Value threshold (₹)" value={approvalRuleForm.valueThreshold} onChange={(event) => setApprovalRuleForm({ ...approvalRuleForm, valueThreshold: event.target.value })} />
              <Select value={approvalRuleForm.requiredApproverRole} onValueChange={(value) => setApprovalRuleForm({ ...approvalRuleForm, requiredApproverRole: value })}>
                <SelectTrigger><SelectValue placeholder="Required approver" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="BRANCH_MANAGER">Branch Manager</SelectItem>
                  <SelectItem value="ADMIN_USER">Admin User</SelectItem>
                  <SelectItem value="ADMIN">Admin</SelectItem>
                </SelectContent>
              </Select>
              <Button disabled={submitLoading || !approvalRuleForm.label.trim() || !approvalRuleForm.valueThreshold} onClick={createApprovalRule}>Add rule</Button>
            </div>
            <div className="space-y-2">
              {approvalRules.length ? approvalRules.map((rule) => (
                <div key={rule.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
                  <div>
                    <p className="text-sm font-medium">{rule.label}</p>
                    <p className="text-xs text-muted-foreground">{rule.triggerType} · {rule.category ?? 'All categories'} · {rule.branch?.name ?? 'All branches'} · ≥ ₹{rule.valueThreshold} · requires {rule.requiredApproverRole}</p>
                  </div>
                  <Button size="sm" variant={rule.active ? 'outline' : 'secondary'} onClick={() => toggleApprovalRule(rule.id, !rule.active)}>{rule.active ? 'Active' : 'Inactive'}</Button>
                </div>
              )) : <p className="text-sm text-muted-foreground">No approval rules yet - every transfer confirms without a value gate.</p>}
            </div>
          </CardContent>
        </Card>
      )}

      {canManageCounts && activeSection === 'approvals' && (
        <Card>
          <CardHeader><CardTitle className="text-base">Evidence rules</CardTitle><p className="text-xs text-muted-foreground">Gates on a fact that must already exist: a damaged receipt over the threshold cannot be posted until a photo is already attached to the transfer.</p></CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
              <Input placeholder="Rule label" value={evidenceRuleForm.label} onChange={(event) => setEvidenceRuleForm({ ...evidenceRuleForm, label: event.target.value })} />
              <Input placeholder="Category (blank = all)" value={evidenceRuleForm.category} onChange={(event) => setEvidenceRuleForm({ ...evidenceRuleForm, category: event.target.value })} />
              <Input type="number" placeholder="Quantity threshold" value={evidenceRuleForm.quantityThreshold} onChange={(event) => setEvidenceRuleForm({ ...evidenceRuleForm, quantityThreshold: event.target.value })} />
              <Input type="number" placeholder="Value threshold (₹)" value={evidenceRuleForm.valueThreshold} onChange={(event) => setEvidenceRuleForm({ ...evidenceRuleForm, valueThreshold: event.target.value })} />
              <Button disabled={submitLoading || !evidenceRuleForm.label.trim() || (!evidenceRuleForm.quantityThreshold && !evidenceRuleForm.valueThreshold)} onClick={createEvidenceRule}>Add rule</Button>
            </div>
            <div className="space-y-2">
              {evidenceRules.length ? evidenceRules.map((rule) => (
                <div key={rule.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
                  <div>
                    <p className="text-sm font-medium">{rule.label}</p>
                    <p className="text-xs text-muted-foreground">{rule.triggerType} · {rule.category ?? 'All categories'} · {rule.branch?.name ?? 'All branches'}{rule.quantityThreshold ? ` · ≥ ${rule.quantityThreshold} units` : ''}{rule.valueThreshold ? ` · ≥ ₹${rule.valueThreshold}` : ''}</p>
                  </div>
                  <Button size="sm" variant={rule.active ? 'outline' : 'secondary'} onClick={() => toggleEvidenceRule(rule.id, !rule.active)}>{rule.active ? 'Active' : 'Inactive'}</Button>
                </div>
              )) : <p className="text-sm text-muted-foreground">No evidence rules yet - damaged receipts never require a photo.</p>}
            </div>
          </CardContent>
        </Card>
      )}

      {canManageCounts && activeSection === 'counts' && (
        <Card>
          <CardHeader><CardTitle className="text-base">Tolerance rules</CardTitle><p className="text-xs text-muted-foreground">Variance beyond a rule's threshold recommends a recount to the reviewer - it never decides one automatically.</p></CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
              <Input placeholder="Rule label" value={toleranceRuleForm.label} onChange={(event) => setToleranceRuleForm({ ...toleranceRuleForm, label: event.target.value })} />
              <Input placeholder="Category (blank = all)" value={toleranceRuleForm.category} onChange={(event) => setToleranceRuleForm({ ...toleranceRuleForm, category: event.target.value })} />
              <Input type="number" placeholder="Value threshold (₹)" value={toleranceRuleForm.valueThreshold} onChange={(event) => setToleranceRuleForm({ ...toleranceRuleForm, valueThreshold: event.target.value })} />
              <Input type="number" placeholder="Percent threshold (%)" value={toleranceRuleForm.percentThreshold} onChange={(event) => setToleranceRuleForm({ ...toleranceRuleForm, percentThreshold: event.target.value })} />
              <Button disabled={submitLoading || !toleranceRuleForm.label.trim()} onClick={createToleranceRule}>Add rule</Button>
            </div>
            <div className="space-y-2">
              {toleranceRules.length ? toleranceRules.map((rule) => (
                <div key={rule.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
                  <div>
                    <p className="text-sm font-medium">{rule.label}</p>
                    <p className="text-xs text-muted-foreground">
                      {rule.category ?? 'All categories'} · {rule.branch?.name ?? 'All branches'}
                      {rule.valueThreshold ? ` · ≥ ₹${rule.valueThreshold}` : ''}{rule.percentThreshold ? ` · ≥ ${rule.percentThreshold}%` : ''}
                    </p>
                  </div>
                  <Button size="sm" variant={rule.active ? 'outline' : 'secondary'} onClick={() => toggleToleranceRule(rule.id, !rule.active)}>{rule.active ? 'Active' : 'Inactive'}</Button>
                </div>
              )) : <p className="text-sm text-muted-foreground">No tolerance rules yet - every variance is left to reviewer judgment.</p>}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
