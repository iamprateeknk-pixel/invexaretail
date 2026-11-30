import { useState } from 'react';
import { controlRequest } from '../control-api';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { labelOf, MOBILE_SCREENS, ROLE_OPTIONS } from '../studio-catalog';

export function MobileSection({ draft, controlToken }) {
  const [role, setRole] = useState('ADMIN');
  const [published, setPublished] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function checkPublishedPolicy() {
    setBusy(true);
    setError('');
    setPublished(null);
    try {
      const { runtime } = await controlRequest(`/studio/v1/runtime?role=${encodeURIComponent(role)}`, { token: controlToken });
      setPublished(runtime);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not check the published policy.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted-foreground">What each role gets in the phone app. Change it in Studio → Mobile app, then publish.</p>
      <h2 className="text-sm font-semibold">Draft policies</h2>
      {(draft?.mobilePolicies ?? []).length === 0 && <p className="text-sm text-muted-foreground">No role has draft mobile settings.</p>}
      {(draft?.mobilePolicies ?? []).map((policy) => (
        <Card key={policy.role}>
          <CardHeader><CardTitle className="text-base">{labelOf(ROLE_OPTIONS, policy.role)}</CardTitle></CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            Screens: {policy.navigation.map((screen) => labelOf(MOBILE_SCREENS, screen)).join(', ') || '—'} · works offline up to {policy.offlineMaxHours} hours · phone data is encrypted
          </CardContent>
        </Card>
      ))}
      <Card>
        <CardHeader><CardTitle className="text-base">Published policy</CardTitle></CardHeader>
        <CardContent className="grid gap-3">
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid gap-1 text-sm">
              Mobile role
              <select className="h-9 rounded-md border bg-background px-3" value={role} disabled={busy}
                onChange={(event) => { setRole(event.target.value); setPublished(null); setError(''); }}>
                {ROLE_OPTIONS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <Button type="button" variant="outline" disabled={busy || !controlToken} onClick={checkPublishedPolicy}>
              {busy ? 'Checking…' : 'Check published policy'}
            </Button>
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {published && <div role="status" className="space-y-1 text-sm">
            <p className="font-medium">Published version {published.version}</p>
            {published.mobilePolicy ? <>
              <p>Screens: {published.mobilePolicy.navigation.map((screen) => labelOf(MOBILE_SCREENS, screen)).join(', ') || 'None'}</p>
              <p>Available offline: {published.mobilePolicy.syncScope?.map((screen) => labelOf(MOBILE_SCREENS, screen)).join(', ') || 'None'}</p>
              <p>Offline window: {published.mobilePolicy.offlineMaxHours} hours</p>
            </> : <p>No published mobile policy for this role.</p>}
          </div>}
        </CardContent>
      </Card>
    </div>
  );
}
