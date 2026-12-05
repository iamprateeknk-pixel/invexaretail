import { LayoutDashboard } from 'lucide-react';
import { useRef, useState } from 'react';
import { controlRequest } from '../control-api';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { ErrorState, LoadingState } from '@/components/ui/feedback-states';

export function HealthSection(props) {
  const { setError, health, healthError, refreshHealth, setHealth, auditEvents, controlToken, refreshLocked } = props;
  const [selectedFeature, setSelectedFeature] = useState(null);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState('');
  const cancelRef = useRef(null);

  async function changeSwitch(feature, enabled) {
    setActionError('');
    setSaving(true);
    try {
      const result = await controlRequest('/control/v1/safety/kill-switches', {
        token: controlToken,
        method: 'POST',
        body: { featureKey: feature, enabled: !enabled, reason: enabled ? 'incident' : 'restore' },
      });
      setHealth((current) => ({ ...current, killSwitches: result.safety }));
      setSelectedFeature(null);
      toast.success(enabled ? `${feature} writes frozen` : `${feature} writes restored`);
      void refreshLocked().catch((caught) => setError(caught.message));
    } catch (caught) {
      setActionError(caught.message);
    } finally {
      setSaving(false);
    }
  }

  if (healthError) return <ErrorState title="System health unavailable" description={healthError} onRetry={refreshHealth} retryLabel="Retry health" />;
  if (!health) return <LoadingState label="Checking system health…" />;

  return (
    <Card>
      <CardHeader><CardTitle className="text-base">System health</CardTitle></CardHeader>
      <CardContent className="grid gap-4 text-sm">
        <div className="flex flex-wrap items-center gap-3">
          <LayoutDashboard className="size-4" />
          <span>Control Plane healthy</span>
          <Badge variant="secondary">{health.companies ?? 0} companies</Badge>
          {health.persistence && <Badge variant="outline">{health.persistence}</Badge>}
          {(health.pastDueCompanies ?? []).length > 0 && (
            <Badge variant="destructive">{health.pastDueCompanies.length} past due</Badge>
          )}
          {(health.suspendedCompanies ?? []).length > 0 && (
            <Badge variant="destructive">{health.suspendedCompanies.length} suspended</Badge>
          )}
        </div>
        <div className="grid gap-2">
          <p className="text-muted-foreground">These switches control writes across every company. Reads stay available.</p>
          {['INVENTORY', 'WMS', 'OMS'].map((feature) => {
            const enabled = health.killSwitches[feature] !== false;
            const action = enabled ? 'Freeze' : 'Restore';
            return (
              <div key={feature} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2">
                <div>
                  <p className="font-medium">{feature}</p>
                  <p className="text-xs text-muted-foreground">{enabled ? 'Mutations allowed' : 'Mutations blocked'}</p>
                </div>
                <Dialog open={selectedFeature === feature} onOpenChange={(open) => {
                  if (saving) return;
                  setActionError('');
                  setSelectedFeature(open ? feature : null);
                }}>
                  <DialogTrigger asChild>
                    <Button variant="outline">{action} {feature} writes</Button>
                  </DialogTrigger>
                  <DialogContent showCloseButton={false} onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    cancelRef.current?.focus();
                  }}>
                    <DialogHeader>
                      <DialogTitle>{action} {feature} writes?</DialogTitle>
                      <DialogDescription>
                        This will {enabled ? 'block' : 'allow'} {feature} writes for every company.
                      </DialogDescription>
                    </DialogHeader>
                    {actionError && <p className="text-sm text-destructive" role="alert">{actionError}</p>}
                    <DialogFooter>
                      <Button ref={cancelRef} variant="outline" onClick={() => setSelectedFeature(null)} disabled={saving}>Cancel</Button>
                      <Button variant={enabled ? 'destructive' : 'default'} onClick={() => changeSwitch(feature, enabled)} disabled={saving}>
                        {saving ? 'Saving…' : `${action} writes`}
                      </Button>
                    </DialogFooter>
                  </DialogContent>
                </Dialog>
              </div>
            );
          })}
        </div>
        <div className="grid gap-2">
          <p className="text-muted-foreground">Recent control-plane audit events for this company.</p>
          {(Array.isArray(auditEvents) ? auditEvents.slice(-8).reverse() : []).map((event) => (
            <div key={event.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2">
              <span className="font-mono text-xs">{event.action}</span>
              <span className="text-xs text-muted-foreground">{event.companyId ?? 'platform'}</span>
            </div>
          ))}
          {(!Array.isArray(auditEvents) || auditEvents.length === 0) && (
            <p className="text-xs text-muted-foreground">No audit events yet.</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
