import { useMemo } from 'react';
import { useControlSession } from './use-control-session';
import { OverviewSection } from './sections/OverviewSection';
import { StudioSection } from './sections/StudioSection';
import { UsersSection } from './sections/UsersSection';
import { WorkflowSection } from './sections/WorkflowSection';
import { MobileSection } from './sections/MobileSection';
import { IntegrationsSection } from './sections/IntegrationsSection';
import { BillingSection } from './sections/BillingSection';
import { HealthSection } from './sections/HealthSection';
import {
  Activity,
  ArrowLeft,
  Building2,
  CreditCard,
  KeyRound,
  Lock,
  LogOut,
  MoreHorizontal,
  Shield,
  SlidersHorizontal,
  Smartphone,
  Workflow,
} from 'lucide-react';
import { toast } from 'sonner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Toaster } from '@/components/ui/sonner';
import { clearControlSession, controlRequest } from './control-api';
import { isControlPlaneDeployment } from './control-route';
import { ModeSwitch, StudioModeProvider } from './studio-mode';


const NAV = [
  { id: 'overview', label: 'Company', icon: Building2 },
  { id: 'studio', label: 'Studio', icon: SlidersHorizontal },
  { id: 'users', label: 'Users', icon: Shield },
  { id: 'workflow', label: 'Approvals', icon: Workflow },
  { id: 'mobile', label: 'Mobile & sync', icon: Smartphone },
  { id: 'integrations', label: 'Integrations', icon: KeyRound },
  { id: 'billing', label: 'Billing', icon: CreditCard },
  { id: 'health', label: 'Health', icon: Activity },
];

export function ControlPlaneApp() {
  return (
    <StudioModeProvider>
      <ControlPlaneWorkspace />
    </StudioModeProvider>
  );
}

function ControlPlaneWorkspace() {
  const cp = useControlSession();
  const {
    session,
    setSession,
    exchanging,
    email,
    setEmail,
    password,
    setPassword,
    error,
    setError,
    loading,
    setLoading,
    companies,
    setCompanies,
    section,
    setSection,
    draft,
    setDraft,
    users,
    setUsers,
    runtime,
    setRuntime,
    health,
    setHealth,
    userEmail,
    setUserEmail,
    userName,
    setUserName,
    userRole,
    setUserRole,
    newCompanyName,
    setNewCompanyName,
    newCompanyPlan,
    setNewCompanyPlan,
    newAdminName,
    setNewAdminName,
    newAdminEmail,
    setNewAdminEmail,
    createdTenant,
    setCreatedTenant,
    auditEvents,
    setAuditEvents,
    nextPlanId,
    setNextPlanId,
    platformToken,
    controlToken,
    company,
    persist,
    handleLogin,
    selectCompany,
    exitCompany,
    refreshLocked,
  } = cp;

  const lockBadge = useMemo(() => (
    company ? (
      <Badge variant="secondary" className="gap-1">
        <Lock className="size-3" />
        {company.name}
      </Badge>
    ) : <Badge variant="outline">No company locked</Badge>
  ), [company]);

  if (exchanging) {
    return <div role="status" className="flex min-h-svh items-center justify-center text-sm text-muted-foreground">Opening the Control Plane…</div>;
  }

  if (!platformToken) {
    return (
      <div className="flex min-h-svh items-center justify-center bg-muted/40 p-4">
        <Toaster richColors position="top-right" />
        <Card className="w-full max-w-md">
          <CardHeader className="gap-2">
            <p className="text-xs font-semibold tracking-[0.18em] text-muted-foreground uppercase">Invexa Platform</p>
            <CardTitle>Control Plane</CardTitle>
            <p className="text-sm text-muted-foreground">Super Admin login. Company configuration requires a hard-locked session.</p>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleLogin} className="grid gap-4">
              <div className="grid gap-2">
                <Label htmlFor="control-email">Email</Label>
                <Input id="control-email" type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} required />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="control-password">Password</Label>
                <Input id="control-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
              </div>
              {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
              <Button type="submit" className="w-full" disabled={loading}>{loading ? 'Signing in…' : 'Sign in'}</Button>
              {!isControlPlaneDeployment() && (
                <Button type="button" variant="ghost" onClick={() => { window.location.hash = '#/dashboard'; }}>Back to workspace</Button>
              )}
            </form>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!controlToken) {
    return (
      <div className="min-h-svh bg-muted/30 p-6">
        <Toaster richColors position="top-right" />
        <div className="mx-auto grid max-w-4xl gap-6">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-xs font-semibold tracking-[0.18em] text-muted-foreground uppercase">Platform Super Admin</p>
              <h1 className="text-2xl font-semibold">Select one company</h1>
              <p className="text-sm text-muted-foreground">Switching later requires exit and a new locked session.</p>
            </div>
            <Button variant="outline" onClick={() => { clearControlSession(); setSession(null); }}>
              <LogOut className="size-4" />Sign out
            </Button>
          </div>
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          {createdTenant && (
            <Alert variant="success">
              <AlertDescription>
                {createdTenant.companyName} is ready. Admin {createdTenant.email} signs in with one-time password {createdTenant.temporaryPassword}.
              </AlertDescription>
            </Alert>
          )}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Create company</CardTitle>
              <p className="text-sm text-muted-foreground">Provisions an operational admin, a default store, and a one-time password. Does not rewrite inventory.</p>
            </CardHeader>
            <CardContent className="grid gap-3 md:grid-cols-2">
              <div className="grid gap-2">
                <Label htmlFor="new-company-name">Company name</Label>
                <Input id="new-company-name" autoComplete="off" value={newCompanyName} onChange={(event) => setNewCompanyName(event.target.value)} placeholder="Kota Fresh Mart" />
              </div>
              <div className="grid gap-2">
                <Label>Plan</Label>
                <Select value={newCompanyPlan} onValueChange={setNewCompanyPlan}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {['starter', 'pro', 'enterprise'].map((planId) => (
                      <SelectItem key={planId} value={planId}>{planId}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-2">
                <Label htmlFor="new-admin-name">Admin name</Label>
                <Input id="new-admin-name" autoComplete="off" value={newAdminName} onChange={(event) => setNewAdminName(event.target.value)} placeholder="Kota Admin" />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="new-admin-email">Admin email</Label>
                <Input id="new-admin-email" type="email" autoComplete="off" value={newAdminEmail} onChange={(event) => setNewAdminEmail(event.target.value)} placeholder="admin@kota.local" />
              </div>
              <div className="md:col-span-2">
                <Button disabled={loading} onClick={async () => {
                  setLoading(true);
                  setError('');
                  try {
                    const created = await controlRequest('/control/v1/companies', {
                      token: platformToken,
                      method: 'POST',
                      body: {
                        name: newCompanyName,
                        planId: newCompanyPlan,
                        adminName: newAdminName || 'Company Admin',
                        adminEmail: newAdminEmail,
                      },
                    });
                    const nextCompanies = [...companies, created.company];
                    setCompanies(nextCompanies);
                    persist({ ...session, companies: nextCompanies });
                    setCreatedTenant({
                      companyName: created.company.name,
                      email: created.admin.email,
                      temporaryPassword: created.admin.temporaryPassword,
                    });
                    setNewCompanyName('');
                    setNewAdminName('');
                    setNewAdminEmail('');
                    toast.success(`${created.company.name} created`);
                  } catch (caught) {
                    setError(caught instanceof Error ? caught.message : 'Create company failed');
                  } finally {
                    setLoading(false);
                  }
                }}>Create company</Button>
              </div>
            </CardContent>
          </Card>
          <div className="grid gap-4 md:grid-cols-2">
            {companies.map((entry) => (
              <Card key={entry.id}>
                <CardHeader>
                  <CardTitle className="text-base">{entry.name}</CardTitle>
                  <p className="text-xs text-muted-foreground">{entry.id} · {entry.planId} · {entry.status}</p>
                </CardHeader>
                <CardContent className="flex flex-wrap gap-2">
                  {entry.status === 'active' ? (
                    <Button onClick={() => selectCompany(entry.id)} disabled={loading}>
                      Lock session
                    </Button>
                  ) : (
                    <Button variant="outline" disabled={loading} onClick={async () => {
                      setLoading(true);
                      setError('');
                      try {
                        const result = await controlRequest(`/control/v1/companies/${entry.id}/activate`, {
                          token: platformToken,
                          method: 'POST',
                          body: { reason: 'operator-activate' },
                        });
                        const nextCompanies = companies.map((row) => (
                          row.id === entry.id ? { ...row, ...result.company, status: 'active' } : row
                        ));
                        setCompanies(nextCompanies);
                        persist({ ...session, companies: nextCompanies });
                        toast.success(`${result.company.name} activated`);
                      } catch (caught) {
                        setError(caught instanceof Error ? caught.message : 'Activate failed');
                      } finally {
                        setLoading(false);
                      }
                    }}>Activate</Button>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      </div>
    );
  }

  function signOut() {
    clearControlSession();
    setSession(null);
  }

  return (
    <div className="flex min-h-svh flex-col bg-muted/30 md:flex-row">
      <Toaster richColors closeButton position="bottom-right" />
      <aside className="hidden w-64 shrink-0 border-r bg-sidebar md:flex md:flex-col">
        <div className="border-b px-4 py-4">
          <p className="text-[10px] font-bold tracking-[0.18em] text-muted-foreground uppercase">Control Plane</p>
          <p className="mt-1 text-sm font-semibold">{session.user?.name}</p>
          <div className="mt-2">{lockBadge}</div>
        </div>
        <nav aria-label="Control Plane sections" className="flex flex-1 flex-col gap-1 p-3">
          {NAV.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => setSection(item.id)}
                className={`flex h-10 items-center gap-3 rounded-lg px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${active ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground'}`}
              >
                <Icon className="size-4" />
                {item.label}
              </button>
            );
          })}
        </nav>
        <div className="grid gap-2 border-t p-3">
          <Button variant="outline" disabled={loading} onClick={exitCompany}><ArrowLeft className="size-4" />Exit company</Button>
          <Button variant="ghost" disabled={loading} onClick={signOut}><LogOut className="size-4" />Sign out</Button>
        </div>
      </aside>
      <nav
        aria-label="Mobile Control Plane sections"
        className="flex gap-1 overflow-x-auto border-b bg-background px-3 py-2 md:hidden"
      >
        {NAV.map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={active ? 'page' : undefined}
              onClick={() => setSection(item.id)}
              className={`flex min-h-11 shrink-0 items-center gap-2 rounded-lg px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${active ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground'}`}
            >
              <Icon className="size-4" />
              {item.label}
            </button>
          );
        })}
      </nav>
      <main className="min-w-0 flex-1 overflow-auto p-4 md:p-6">
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold">{NAV.find((item) => item.id === section)?.label}</h1>
            {section === 'studio' && <p className="text-sm text-muted-foreground">Save changes to the draft, then publish them to make them live.</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {section === 'studio' && <ModeSwitch />}
            {lockBadge}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="icon" className="size-11 md:hidden" aria-label="Company session" disabled={loading}>
                  <MoreHorizontal aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={exitCompany}>Exit company</DropdownMenuItem>
                <DropdownMenuItem onSelect={signOut}>Sign out</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        {error && <Alert variant="destructive" className="mb-4"><AlertDescription>{error}</AlertDescription></Alert>}

        {section === 'overview' && <OverviewSection {...cp} />}

        {section === 'studio' && <StudioSection {...cp} />}

        {section === 'users' && <UsersSection {...cp} />}

        {section === 'workflow' && <WorkflowSection {...cp} />}

        {section === 'mobile' && <MobileSection key={company?.id} {...cp} />}

        {section === 'integrations' && <IntegrationsSection key={controlToken} {...cp} />}

        {section === 'billing' && <BillingSection key={controlToken} {...cp} />}

        {section === 'health' && <HealthSection {...cp} />}
      </main>
    </div>
  );
}
