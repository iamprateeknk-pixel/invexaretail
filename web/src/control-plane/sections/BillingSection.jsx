import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { controlRequest, parseAbsoluteUrl } from '../control-api';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState, ErrorState, LoadingState, OfflineState, PermissionDeniedState } from '@/components/ui/feedback-states';

const invoicesPath = '/control/v1/billing/invoices';
const amountFormat = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });

function safeCheckoutUrl(result) {
  const url = parseAbsoluteUrl(result.url);
  if (!url || url.username || url.password) return '';
  if (result.adapter === 'local') return url.origin === location.origin ? url.href : '';
  return url.protocol === 'https:' ? url.href : '';
}

export function BillingSection({ billingResource, controlToken, refreshLocked, setError, company }) {
  const { data: billing, error, loading, refresh, update } = billingResource;
  const [action, setAction] = useState(null);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState('');
  const [unverified, setUnverified] = useState(false);
  const [checkoutUrl, setCheckoutUrl] = useState('');
  const cancelRef = useRef(null);
  const actionRef = useRef(null);
  const headingRef = useRef(null);
  const unavailable = loading || Boolean(error) || saving;

  function confirm(event, nextAction) {
    actionRef.current = event.currentTarget;
    setActionError('');
    setUnverified(false);
    setAction(nextAction);
  }

  async function submit() {
    setActionError('');
    setSaving(true);
    try {
      const result = await controlRequest(action.path, { token: controlToken, method: 'POST', body: action.body });
      if (!update(() => result)) return;
      setCheckoutUrl('');
      setAction(null);
      if (result.mode === 'checkout') {
        const url = safeCheckoutUrl(result);
        if (url) setCheckoutUrl(url);
        else toast.error('Checkout returned an invalid payment link');
      } else {
        toast.success(action.success);
      }
      void refreshLocked().catch((caught) => setError(caught.message));
    } catch (caught) {
      if (!caught.status || caught.status >= 500) {
        setUnverified(true);
        setActionError('Invexa could not verify the result. Check the invoice list before trying again.');
        void refresh();
      } else {
        setActionError(caught.message);
      }
    } finally {
      setSaving(false);
    }
  }

  if (error?.status === 403) return <PermissionDeniedState />;
  if (!billing && !loading && globalThis.navigator?.onLine === false) return <OfflineState onRetry={refresh} />;
  if (!billing && error) return <ErrorState title="Billing data unavailable" description={error.message} onRetry={refresh} retryLabel="Retry billing" />;
  if (!billing) return <LoadingState label="Loading billing…" />;

  const invoices = billing.invoices ?? [];
  const adapter = billing.adapter ?? billing.provider;
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle ref={headingRef} role="heading" aria-level={2} tabIndex={-1} className="text-base">Usage vs limits</CardTitle>
          {adapter && <Badge variant="outline">{adapter === 'stripe' ? 'Stripe live' : adapter === 'local' ? 'Stripe local' : adapter}</Badge>}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={unavailable} onClick={(event) => confirm(event, {
            label: 'Issue invoice',
            description: `Create an invoice for ${company.name} under its current plan.`,
            path: invoicesPath,
            success: 'Invoice issued',
          })}>Issue invoice</Button>
          <Button disabled={unavailable} onClick={(event) => confirm(event, {
            label: 'Collect payment',
            description: `Prepare payment for ${company.name}. If there is no unpaid invoice, Invexa creates one.`,
            path: '/control/v1/billing/checkout',
            body: { successUrl: globalThis.location.href, cancelUrl: globalThis.location.href },
            success: 'Manual payment is ready to record after the transfer clears',
          })}>Collect payment</Button>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm" aria-busy={loading}>
        {error && <Alert variant="destructive"><AlertDescription>
          <p>Billing data may be out of date. {error.message}</p>
          <Button variant="outline" onClick={refresh}>Retry billing</Button>
        </AlertDescription></Alert>}
        {checkoutUrl && (
          <Button asChild className="w-fit" variant="outline">
            <a href={checkoutUrl}>Continue to checkout</a>
          </Button>
        )}
        <p>Subscription: {billing.billing?.subscription ?? '—'}</p>
        <p>Users {billing.usage?.users ?? 0} / {billing.limits?.max_users ?? '—'}</p>
        <p>API requests {billing.usage?.api_requests ?? 0} / {billing.limits?.api_requests_per_day ?? '—'}</p>
        {invoices.length === 0 && <EmptyState title="No invoices yet" className="[&_[data-slot=card-content]]:min-h-32" />}
        {invoices.map((invoice) => {
          const amount = amountFormat.format(invoice.amount);
          const invoiceLabel = `invoice ${invoice.id}`;
          return (
            <div key={invoice.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2">
              <div className="grid min-w-0 gap-1">
                <span className="break-all font-mono text-xs">{invoice.id}</span>
                <span>{amount} · <Badge variant={invoice.status === 'past_due' ? 'destructive' : 'secondary'}>{invoice.status}</Badge></span>
              </div>
              <div className="flex flex-wrap gap-2">
                {invoice.status === 'open' && (
                  <Button size="sm" variant="outline" aria-label={`Mark past due for ${invoiceLabel}`} disabled={unavailable}
                    onClick={(event) => confirm(event, {
                      label: 'Mark past due',
                      description: `Mark ${invoiceLabel} (${amount}) past due for ${company.name}. Studio publishing will be put on hold.`,
                      path: `${invoicesPath}/${encodeURIComponent(invoice.id)}/past-due`,
                      success: 'Invoice marked past due',
                    })}>Mark past due</Button>
                )}
                {invoice.status !== 'paid' && (
                  <Button size="sm" variant="outline" aria-label={`Record payment for ${invoiceLabel}`} disabled={unavailable}
                    onClick={(event) => confirm(event, {
                      label: 'Record payment',
                      description: `Record the received payment of ${amount} for ${invoiceLabel} at ${company.name}.`,
                      path: `${invoicesPath}/${encodeURIComponent(invoice.id)}/pay`,
                      success: 'Payment recorded',
                    })}>Record payment</Button>
                )}
              </div>
            </div>
          );
        })}
      </CardContent>
      <Dialog open={Boolean(action)} onOpenChange={(open) => { if (!open && !saving) setAction(null); }}>
        {action && <DialogContent showCloseButton={false} onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelRef.current?.focus();
        }} onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = actionRef.current;
          (trigger?.isConnected && !trigger.disabled ? trigger : headingRef.current)?.focus();
        }}>
          <DialogHeader>
            <DialogTitle>{action.label}?</DialogTitle>
            <DialogDescription>{action.description}</DialogDescription>
          </DialogHeader>
          {actionError && <p role="alert" className="text-sm text-destructive">{actionError}</p>}
          <DialogFooter>
            <Button ref={cancelRef} variant="outline" disabled={saving} onClick={() => setAction(null)}>Cancel</Button>
            <Button disabled={unavailable || unverified} onClick={submit}>{saving ? 'Saving…' : action.label}</Button>
          </DialogFooter>
        </DialogContent>}
      </Dialog>
    </Card>
  );
}
