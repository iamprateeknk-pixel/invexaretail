import { useRef, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { COUNT_MANAGER_ROLES } from '../../lib/count-review';
import { formatDateTime } from '../../lib/workspace';
import { useWorkspace } from '../workspace/WorkspaceContext';

function requestLabel(request) {
  return `${request.entityType} ${request.entityId}`;
}

function requestValue(request) {
  return `₹${Number(request.valueAtStake).toLocaleString('en-IN')}`;
}

function reviewBlock(request, userId, role) {
  if (!userId) return 'Sign in to review';
  if ((request.requestedBy?.id ?? request.requestedById) === userId) return 'Waiting for another reviewer';
  const required = request.rule?.requiredApproverRole;
  // The API enforces role, company, branch and independent review on every decision.
  const requiredRank = COUNT_MANAGER_ROLES.indexOf(required);
  if (required && requiredRank !== -1 && COUNT_MANAGER_ROLES.indexOf(role) > requiredRank) {
    return `Waiting for ${required.replaceAll('_', ' ').toLowerCase()} approval`;
  }
  return '';
}

export function ValueApprovalRequests() {
  const { approvalRequests, session, role, submitLoading, decideApprovalRequest, approveSelectedRequests } = useWorkspace();
  const [selectedIds, setSelectedIds] = useState([]);
  const [targets, setTargets] = useState([]);
  const [result, setResult] = useState(null);
  const [approving, setApproving] = useState(false);
  const trigger = useRef(null);
  const summary = useRef(null);
  const rows = approvalRequests.map((request) => ({ request, block: reviewBlock(request, session?.user?.id, role) }));
  const eligible = rows.filter(({ block }) => !block).map(({ request }) => request);
  const selected = eligible.filter((request) => selectedIds.includes(request.id));
  const busy = Boolean(submitLoading || approving);

  async function confirm() {
    if (busy || !targets.length) return;
    const labels = new Map(targets.map((request) => [request.id, requestLabel(request)]));
    setApproving(true);
    try {
      const outcome = await approveSelectedRequests([...labels.keys()]);
      const approved = new Set(outcome.approved);
      setSelectedIds((current) => current.filter((id) => !approved.has(id)));
      setResult({
        approved: approved.size,
        failures: outcome.failed.map(({ id, message }) => ({ id, label: labels.get(id), message })),
      });
      setTargets([]);
    } finally {
      setApproving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Value approval requests</CardTitle>
        <p className="text-xs text-muted-foreground">These actions are waiting for a reviewer under a configured approval rule.</p>
      </CardHeader>
      <CardContent className="space-y-2">
        {eligible.length > 0 && <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex min-h-9 items-center gap-2 px-1 text-sm">
            <Checkbox
              aria-label="Select all eligible value approval requests"
              checked={selected.length === eligible.length || (selected.length > 0 ? 'indeterminate' : false)}
              onCheckedChange={(checked) => setSelectedIds(checked ? eligible.map(({ id }) => id) : [])}
              disabled={busy}
            />
            Select all eligible
          </label>
          {selected.length > 0 && <Button size="sm" disabled={busy} onClick={(event) => {
            trigger.current = event.currentTarget;
            setResult(null);
            setTargets(selected);
          }}><CheckCircle2 />Approve selected requests ({selected.length})</Button>}
        </div>}
        {result && <div className="space-y-2 rounded-lg border p-3 text-sm">
          <p ref={summary} tabIndex={-1} role="status">
            {result.approved} {result.approved === 1 ? 'request' : 'requests'} approved. {result.failures.length} could not be approved.
          </p>
          {result.failures.length > 0 && <ul className="list-disc space-y-1 break-words pl-5">
            {result.failures.map(({ id, label, message }) => <li key={id}>{label} · {message}</li>)}
          </ul>}
        </div>}
        {rows.length ? rows.map(({ request, block }) => (
          <div key={request.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
            <div className="flex min-w-0 items-start gap-2">
              {!block && <Checkbox className="mt-0.5" aria-label={`Select ${requestLabel(request)}`}
                checked={selectedIds.includes(request.id)} disabled={busy}
                onCheckedChange={(checked) => setSelectedIds((current) => checked
                  ? [...current, request.id]
                  : current.filter((id) => id !== request.id))} />}
              <div className="min-w-0 break-words">
                <p className="text-sm font-medium">{request.entityType} {request.entityId.slice(-6)} · {requestValue(request)}</p>
                <p className="text-xs text-muted-foreground">{request.rule?.label} · requires {request.rule?.requiredApproverRole} · requested by {request.requestedBy?.name} · {formatDateTime(request.createdAt)}</p>
              </div>
            </div>
            {block ? <p className="text-sm text-muted-foreground">{block}</p> : (
              <div className="flex gap-2">
                <Button size="sm" disabled={busy} onClick={() => decideApprovalRequest(request.id, 'APPROVED')}>Approve</Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => decideApprovalRequest(request.id, 'REJECTED')}>Reject</Button>
              </div>
            )}
          </div>
        )) : <p className="text-sm text-muted-foreground">No value approvals are waiting.</p>}
      </CardContent>
      <Dialog open={targets.length > 0} onOpenChange={(open) => { if (!open && !approving) setTargets([]); }}>
        <DialogContent onCloseAutoFocus={(event) => {
          event.preventDefault();
          (summary.current ?? trigger.current)?.focus();
        }}>
          <DialogHeader>
            <DialogTitle>Approve {targets.length} value {targets.length === 1 ? 'request' : 'requests'}?</DialogTitle>
            <DialogDescription>Review the selected requests before confirming. Each decision is recorded separately.</DialogDescription>
          </DialogHeader>
          <ul className="max-h-52 divide-y overflow-y-auto rounded-md border text-sm" aria-label="Requests to approve">
            {targets.map((request) => <li key={request.id} className="break-words p-2">{requestLabel(request)} · {requestValue(request)}</li>)}
          </ul>
          <DialogFooter>
            <Button variant="outline" disabled={approving} onClick={() => setTargets([])}>Cancel</Button>
            <Button disabled={busy} onClick={confirm}>{approving ? 'Approving…' : 'Confirm approvals'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
