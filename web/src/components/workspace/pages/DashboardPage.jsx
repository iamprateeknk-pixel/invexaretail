import { formatDateTime, PAGE_META, statusBadgeVariant } from '../../../lib/workspace';
import { transferQueueActions } from '../../../lib/transfer-lifecycle';
import { useState } from 'react';
import { attentionTarget, buildAttentionList, onboardingSteps, onboardingProgress } from '../../../lib/attention';
import { canAccessSection, getRoleHome } from '../../../lib/permissions';
import { useWorkspace } from '../WorkspaceContext';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Circle,
  Clock3,
  PackageOpen,
} from 'lucide-react';

export function DashboardPage() {
  const {
    locations, locationId, role, hiddenModules, dashboardCards,
    pendingCountTasks, countTaskRows, setSelectedCountTask, dashboard, filteredTransfers,
    changeTransferStatus, openTransferReceipt, navigateTo, setCountStatusFilter, items, stockRows,
  } = useWorkspace();
  const access = { role, hiddenModules };
  const canOpen = (section) => canAccessSection(section, access);
  const home = getRoleHome(role, access);
  const metrics = dashboardCards.filter((metric) => canOpen(metric.section));
  const attention = buildAttentionList(metrics).map((card) => {
    const section = attentionTarget(card, role);
    return { ...card, section: canOpen(section) ? section : card.section };
  });
  const [onboardingDismissed, setOnboardingDismissed] = useState(() => {
    try { return localStorage.getItem('invexa.onboardingDismissed') === '1'; } catch { return false; }
  });
  const steps = onboardingSteps({ locationCount: locations?.length ?? 0, itemCount: items?.length ?? 0, hasStock: (stockRows?.length ?? 0) > 0, hasMovement: (filteredTransfers?.length ?? 0) > 0 }).filter((step) => canOpen(step.section));
  const progress = onboardingProgress(steps);
  const showOnboarding = ['ADMIN', 'ADMIN_USER'].includes(role) && !progress.complete && !onboardingDismissed;
  const dismissOnboarding = () => {
    setOnboardingDismissed(true);
    try { localStorage.setItem('invexa.onboardingDismissed', '1'); } catch { /* storage unavailable */ }
  };
  const selectedLocation = locations.find((location) => location.id === locationId);
  const operationsRole = role ? role.replaceAll('_', ' ').toLowerCase().replace(/\\b\\w/g, (letter) => letter.toUpperCase()) : 'Team member';
  return (
    <div className="space-y-6">
      <section className="rounded-xl border bg-card p-4 sm:p-6">
        <div className="flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
          <div className="max-w-2xl">
            <p className="text-base font-semibold">{selectedLocation?.name ?? 'All locations'}</p>
            <p className="mt-1 text-sm text-muted-foreground">{operationsRole}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {home !== 'dashboard' && <Button type="button" onClick={() => navigateTo(home)}>{PAGE_META[home][0]}<ArrowRight className="size-4" /></Button>}
            {canOpen('inventory') && <Button type="button" variant="outline" onClick={() => navigateTo('inventory')}><PackageOpen className="size-4" />View stock</Button>}
            {canOpen('counts') && pendingCountTasks.length > 0 && <Button type="button" variant="outline" onClick={() => setSelectedCountTask(pendingCountTasks[0])}><Clock3 className="size-4" />Open next task</Button>}
          </div>
        </div>
      </section>

      <section aria-labelledby="attention-heading" className="space-y-3">
        <h2 id="attention-heading" className="text-sm font-semibold text-muted-foreground">Needs your attention</h2>
        {attention.length ? (
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {attention.map((card) => (
              <li key={card.label}>
                <button type="button" onClick={() => { if (card.filter) setCountStatusFilter(card.filter); navigateTo(card.section); }} className="flex w-full items-center gap-3 rounded-xl border bg-card p-4 text-left transition hover:border-primary/40 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <AlertTriangle className="size-5 shrink-0 text-amber-500" aria-hidden="true" />
                  <span className="min-w-0"><span className="block text-2xl font-bold leading-none">{card.value}</span><span className="mt-1 block truncate text-xs text-muted-foreground">{card.label}</span></span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="flex items-center gap-2 rounded-xl border bg-card p-4 text-sm text-muted-foreground"><CheckCircle2 className="size-4 text-emerald-500" aria-hidden="true" />All clear. Nothing needs attention right now.</p>
        )}
      </section>

      {showOnboarding && (
        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div><CardTitle className="text-base">Get started</CardTitle><p className="mt-1 text-xs text-muted-foreground">{progress.done} of {progress.total} done</p></div>
            <Button type="button" variant="ghost" size="sm" onClick={dismissOnboarding}>Dismiss</Button>
          </CardHeader>
          <CardContent>
            <ol className="grid gap-2 sm:grid-cols-2">
              {steps.map((step) => (
                <li key={step.id}>
                  <button type="button" disabled={step.done} onClick={() => navigateTo(step.section)} className="flex w-full items-center gap-3 rounded-lg border p-3 text-left text-sm transition hover:bg-accent disabled:opacity-60 disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    {step.done ? <CheckCircle2 className="size-4 text-emerald-500" aria-hidden="true" /> : <Circle className="size-4 text-muted-foreground" aria-hidden="true" />}
                    <span className={step.done ? 'line-through' : 'font-medium'}>{step.label}</span>
                    <span className="sr-only">{step.done ? 'Completed' : 'Not done yet'}</span>
                  </button>
                </li>
              ))}
            </ol>
          </CardContent>
        </Card>
      )}

      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {metrics.map((metric) => {
          const Icon = metric.icon;
          return (
            <button
              key={metric.label}
              type="button"
              onClick={() => {
                if (metric.filter) setCountStatusFilter(metric.filter);
                navigateTo(metric.section);
              }}
              className="group rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              <Card className="h-full overflow-hidden transition-all duration-200 group-hover:-translate-y-0.5 group-hover:border-primary/35 group-hover:shadow-lg">
                <CardContent className="flex items-start justify-between gap-4 p-5">
                  <div>
                    <p className="text-sm font-medium text-muted-foreground">{metric.label}</p>
                    <p className="mt-2 text-3xl font-bold tracking-tight">{metric.value}</p>
                    <p className="mt-2 text-xs text-muted-foreground">{metric.detail}</p>
                  </div>
                  <div className={`metric-icon metric-icon-${metric.tone}`}><Icon className="size-5" /></div>
                </CardContent>
                <div className="flex items-center gap-1 border-t bg-muted/25 px-5 py-2.5 text-xs font-semibold text-primary">
                  View details <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-1" />
                </div>
              </Card>
            </button>
          );
        })}
      </section>

      <section className={`grid gap-6 ${canOpen('counts') ? 'xl:grid-cols-[1.5fr_1fr]' : ''}`}>
        {canOpen('counts') && <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div>
              <CardTitle className="text-base">Priority work</CardTitle>
              <p className="mt-1 text-xs text-muted-foreground">Tasks needing action now</p>
            </div>
            <Button variant="ghost" size="sm" onClick={() => navigateTo('counts')}>View queue<ArrowRight className="size-4" /></Button>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow><TableHead>Task</TableHead><TableHead>Location</TableHead><TableHead>Due</TableHead><TableHead>Status</TableHead></TableRow>
              </TableHeader>
              <TableBody>
                {countTaskRows.slice(0, 5).map((task) => (
                  <TableRow key={task.id}>
                    <TableCell><Button type="button" variant="link" className="h-auto whitespace-normal p-0 text-left" onClick={() => setSelectedCountTask(task)}>{task.item ?? task.itemId}</Button></TableCell>
                    <TableCell>{task.locationName}</TableCell>
                    <TableCell className={task.overdue ? 'font-medium text-destructive' : ''}>{formatDateTime(task.dueAt)}</TableCell>
                    <TableCell><Badge variant={task.overdue ? 'destructive' : statusBadgeVariant(task.status)}>{task.overdue ? `${task.status} · Overdue` : task.status}</Badge></TableCell>
                  </TableRow>
                ))}
                {!countTaskRows.length && <TableRow><TableCell colSpan={4} className="h-20 text-center text-sm text-muted-foreground">No count tasks at this location.</TableCell></TableRow>}
              </TableBody>
            </Table>
          </CardContent>
        </Card>}

        <Card>
          <CardHeader><CardTitle className="text-base">Operational health</CardTitle></CardHeader>
          <CardContent className="space-y-5">
            {[
              ['Count completion', dashboard?.countCompletionPercent, 'bg-emerald-500'],
              ['Transfer SLA', dashboard?.transferSlaPercent, 'bg-blue-500'],
              ['Stock accuracy', dashboard?.stockAccuracyPercent, 'bg-violet-500'],
            ].map(([label, value, color]) => (
              <div key={label} className="space-y-2">
                <div className="flex items-center justify-between gap-3 text-sm"><span className="text-muted-foreground">{label}</span><strong>{value == null ? 'Unavailable' : `${value}%`}</strong></div>
                {value != null && <div aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-muted"><div className={`h-full rounded-full ${color}`} style={{ width: `${Math.max(0, Math.min(100, Number(value)))}%` }} /></div>}
              </div>
            ))}
          </CardContent>
        </Card>
      </section>

      {canOpen('transfers') && <Card>
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle className="text-base">Transfer status</CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">In transit and receive only. Dispatch waits until pick is confirmed.</p>
          </div>
          <Button variant="ghost" size="sm" onClick={() => navigateTo('transfers')}>Open queue<ArrowRight className="size-4" /></Button>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableBody>
              {filteredTransfers.length ? filteredTransfers.map((transfer) => {
                const actions = transferQueueActions(role, transfer.status);
                return (
                  <TableRow key={transfer.id}>
                    <TableCell>
                      <p className="font-medium">{transfer.item}</p>
                      <p className="text-xs text-muted-foreground">{transfer.id}{transfer.cartonCount ? ` · ${transfer.cartonCount} cartons` : ''}</p>
                    </TableCell>
                    <TableCell>{transfer.fromName} → {transfer.toName} ({transfer.qty} units)</TableCell>
                    <TableCell><Badge variant={statusBadgeVariant(transfer.status)}>{transfer.status.replaceAll('_', ' ')}</Badge></TableCell>
                    <TableCell>
                      <div className="flex flex-wrap justify-end gap-1">
                        {actions.inTransit && (
                          <Button type="button" variant="outline" size="sm" onClick={() => changeTransferStatus(transfer.id, 'IN_TRANSIT')}>In Transit</Button>
                        )}
                        {actions.receive && (
                          <Button type="button" variant="outline" size="sm" onClick={() => openTransferReceipt(transfer)}>Receive</Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              }) : (
                <TableRow><TableCell colSpan={4} className="h-24 text-center text-sm text-muted-foreground">No open transfers.</TableCell></TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>}
    </div>
  );
}
