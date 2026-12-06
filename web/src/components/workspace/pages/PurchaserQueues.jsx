import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { formatDateTime } from '@/lib/workspace';

export function PurchaserQueues({ workspace, suppliers }) {
  const names = new Map(workspace.locations.map(({ id, name }) => [id, name]));
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Card>
        <CardHeader><CardTitle role="heading" aria-level={2}>Branch requests</CardTitle></CardHeader>
        <CardContent className="grid gap-3">
          {workspace.branchRequests.length === 0 ? <p className="text-sm text-muted-foreground">No open requests for your branches.</p> : (
            <ul className="grid gap-2">
              {workspace.branchRequests.map((request) => (
                <li key={request.id} className="break-words rounded-md border p-3 text-sm">
                  <p className="font-medium">{names.get(request.destinationLocationId)}</p>
                  <p className="text-muted-foreground">Source {request.sourceName} · {request.lines} lines · {formatDateTime(request.createdAt)}</p>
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
    </div>
  );
}
