import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { controlRequest, parseAbsoluteUrl } from '../control-api';
import { formatWebhookEvents, WEBHOOK_EVENT_OPTIONS } from '../../lib/webhook-events';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState, ErrorState, LoadingState, OfflineState, PermissionDeniedState } from '@/components/ui/feedback-states';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

const basePath = '/control/v1/integrations';

function validEndpoint(value) {
  const url = parseAbsoluteUrl(value.trim());
  return url?.protocol === 'https:' && !url.username && !url.password && !url.hash;
}

async function copy(value, label) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success(`${label} copied`);
  } catch {
    toast.error(`Copy the ${label.toLowerCase()} from the box above`);
  }
}

function SecretDisclosure({ label, value, onDismiss }) {
  if (!value) return null;
  return (
    <Alert>
      <AlertDescription className="min-w-0 gap-2">
        <span>Copy this {label.toLowerCase()} before leaving this page. Invexa only shows it once.</span>
        <code className="max-w-full break-all font-mono text-xs">{value}</code>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => copy(value, label)}>Copy {label.toLowerCase()}</Button>
          <Button type="button" size="sm" variant="ghost" onClick={onDismiss}>Dismiss {label.toLowerCase()}</Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

export function IntegrationsSection({ integrationsResource, controlToken, company }) {
  const { data: integrations, error, loading, isCurrent, refresh } = integrationsResource;
  const [keyName, setKeyName] = useState('');
  const [apiKey, setApiKey] = useState(null);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookEvents, setWebhookEvents] = useState(['stock.low']);
  const [webhookSecret, setWebhookSecret] = useState('');
  const [pending, setPending] = useState(null);
  const [failure, setFailure] = useState(null);
  const [decision, setDecision] = useState(null);
  const cancelRef = useRef(null);
  const triggerRef = useRef(null);
  const keyNameRef = useRef(null);
  const webhookUrlRef = useRef(null);
  const unavailable = loading || Boolean(error) || Boolean(pending);

  async function submit(action, path, body, onSuccess) {
    setFailure(null);
    setPending(action);
    try {
      const result = await controlRequest(path, { token: controlToken, method: 'POST', body });
      if (!isCurrent()) return;
      onSuccess(result);
      await refresh();
    } catch (caught) {
      if (!caught.status || caught.status >= 500) {
        setFailure({ action, message: 'Invexa could not verify the result. Check the list before trying again.' });
        void refresh();
      } else {
        setFailure({ action, message: caught.message });
      }
    } finally {
      setPending(null);
    }
  }

  function createKey(event) {
    event.preventDefault();
    if (unavailable || !keyName.trim()) return;
    void submit('key', `${basePath}/api-keys`, { name: keyName.trim(), scopes: ['inventory.read'] }, (created) => {
      setApiKey(created);
      setKeyName('');
      toast.success('API key created');
    });
  }

  function createWebhook(event) {
    event.preventDefault();
    if (unavailable || !validEndpoint(webhookUrl) || webhookEvents.length === 0) return;
    void submit('webhook', `${basePath}/webhooks`, { name: 'Ops hook', url: webhookUrl.trim(), events: webhookEvents }, ({ webhook }) => {
      setWebhookSecret(webhook.signingSecret);
      setWebhookUrl('');
      toast.success('Webhook registered');
    });
  }

  function selectKeyAction(event, key, operation) {
    triggerRef.current = event.currentTarget;
    setFailure(null);
    setDecision({ key, operation });
  }

  function changeKey() {
    const { key, operation } = decision;
    void submit('decision', `${basePath}/api-keys/${encodeURIComponent(key.id)}/${operation}`, undefined, (result) => {
      if (operation === 'rotate') setApiKey(result);
      else if (apiKey?.id === key.id) setApiKey(null);
      setDecision(null);
      toast.success(operation === 'rotate' ? 'API key rotated' : 'API key revoked');
    });
  }

  if (error?.status === 403) return <PermissionDeniedState />;
  if (!integrations && !loading && navigator.onLine === false) return <OfflineState onRetry={refresh} />;
  if (!integrations && error) return <ErrorState title="Integrations unavailable" description={error.message} onRetry={refresh} retryLabel="Retry integrations" />;
  if (!integrations) return <LoadingState label="Loading integrations…" />;

  const { apiKeys = [], webhooks = [], connectors = [] } = integrations;
  const rotate = decision?.operation === 'rotate';
  return (
    <div className="grid gap-4" aria-busy={loading}>
      {error && <Alert variant="destructive"><AlertDescription>
        <p>Integration data may be out of date. {error.message}</p>
        <Button variant="outline" onClick={refresh}>Retry integrations</Button>
      </AlertDescription></Alert>}
      <Card>
        <CardHeader><CardTitle role="heading" aria-level={2} className="text-base">API keys & connectors</CardTitle></CardHeader>
        <CardContent className="grid min-w-0 gap-3 text-sm">
          <form onSubmit={createKey} className="grid min-w-0 gap-3">
            <div className="grid gap-2">
              <Label htmlFor="integration-key-name">API key name</Label>
              <Input ref={keyNameRef} id="integration-key-name" value={keyName} onChange={(event) => setKeyName(event.target.value)} required disabled={pending === 'key'} />
            </div>
            <p className="text-muted-foreground">New keys can read inventory.</p>
            {failure?.action === 'key' && <p role="alert" className="text-destructive">{failure.message}</p>}
            <Button className="w-fit" disabled={unavailable || !keyName.trim()}>{pending === 'key' ? 'Creating key…' : 'Create API key'}</Button>
          </form>
          <SecretDisclosure label="API key" value={apiKey?.token} onDismiss={() => {
            setApiKey(null);
            keyNameRef.current?.focus();
          }} />
          {apiKeys.length === 0 && <EmptyState title="No API keys yet" className="[&_[data-slot=card-content]]:min-h-32" />}
          {apiKeys.map((key) => (
            <div key={key.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2">
              <div className="grid min-w-0 gap-1">
                <span className="break-words font-medium">{key.name}</span>
                <span className="break-all font-mono text-xs text-muted-foreground">{key.prefix}… · {(key.scopes ?? []).join(', ')} · {key.status}</span>
              </div>
              {key.status === 'active' && (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={unavailable} aria-label={`Rotate ${key.name} key ${key.prefix}`}
                    onClick={(event) => selectKeyAction(event, key, 'rotate')}>Rotate</Button>
                  <Button size="sm" variant="outline" disabled={unavailable} aria-label={`Revoke ${key.name} key ${key.prefix}`}
                    onClick={(event) => selectKeyAction(event, key, 'revoke')}>Revoke</Button>
                </div>
              )}
            </div>
          ))}
          <p className="text-muted-foreground">Connectors: {connectors.length}</p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle role="heading" aria-level={2} className="text-base">Operational webhooks</CardTitle></CardHeader>
        <CardContent className="grid min-w-0 gap-3 text-sm">
          <form onSubmit={createWebhook} className="grid min-w-0 gap-3">
            <div className="grid gap-2">
              <Label htmlFor="integration-webhook-url">HTTPS endpoint</Label>
              <Input ref={webhookUrlRef} id="integration-webhook-url" type="url" required value={webhookUrl} onChange={(event) => setWebhookUrl(event.target.value)} disabled={pending === 'webhook'} />
              {webhookUrl && !validEndpoint(webhookUrl) && <p className="text-muted-foreground">Enter an HTTPS URL without credentials or a fragment.</p>}
            </div>
            <fieldset className="min-w-0 space-y-2" disabled={pending === 'webhook'}>
              <legend className="font-medium">Events to deliver</legend>
              <div className="flex flex-wrap gap-2">
                {WEBHOOK_EVENT_OPTIONS.map((option) => {
                  const active = webhookEvents.includes(option.value);
                  return (
                    <Button key={option.value} type="button" size="sm" aria-pressed={active}
                      variant={active ? 'default' : 'outline'}
                      onClick={() => setWebhookEvents((current) => current.includes(option.value)
                        ? current.filter((event) => event !== option.value)
                        : [...current, option.value])}>{option.label}</Button>
                  );
                })}
              </div>
            </fieldset>
            {failure?.action === 'webhook' && <Alert variant="destructive"><AlertDescription>{failure.message}</AlertDescription></Alert>}
            <Button className="w-fit" disabled={unavailable || !validEndpoint(webhookUrl) || webhookEvents.length === 0}>
              {pending === 'webhook' ? 'Creating webhook…' : 'Create webhook'}
            </Button>
          </form>
          <SecretDisclosure label="Signing secret" value={webhookSecret} onDismiss={() => {
            setWebhookSecret('');
            webhookUrlRef.current?.focus();
          }} />
          {webhooks.length === 0 && <EmptyState title="No operational webhooks yet" className="[&_[data-slot=card-content]]:min-h-32" />}
          {webhooks.map((hook) => (
            <div key={hook.id} className="rounded-lg border px-3 py-2">
              <p className="break-words font-medium">{hook.name || hook.url}</p>
              <p className="break-all font-mono text-xs text-muted-foreground">{hook.url}</p>
              <p className="text-xs text-muted-foreground">{formatWebhookEvents(hook.events)} · {hook.status}</p>
            </div>
          ))}
        </CardContent>
      </Card>
      <Dialog open={Boolean(decision)} onOpenChange={(open) => { if (!open && !pending) setDecision(null); }}>
        {decision && <DialogContent showCloseButton={false} onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelRef.current?.focus();
        }} onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = triggerRef.current;
          (trigger?.isConnected && !trigger.disabled ? trigger : keyNameRef.current)?.focus();
        }}>
          <DialogHeader>
            <DialogTitle>{rotate ? 'Rotate' : 'Revoke'} API key?</DialogTitle>
            <DialogDescription>
              {decision.key.name} ({decision.key.prefix}…) at {company.name} will stop authenticating.{' '}
              {rotate && 'Copy the replacement key and update the applications that use it.'}
            </DialogDescription>
          </DialogHeader>
          {failure?.action === 'decision' && <p role="alert" className="text-sm text-destructive">{failure.message}</p>}
          <DialogFooter>
            <Button ref={cancelRef} variant="outline" disabled={Boolean(pending)} onClick={() => setDecision(null)}>Cancel</Button>
            <Button variant={rotate ? 'default' : 'destructive'} disabled={unavailable} onClick={changeKey}>
              {pending ? 'Saving…' : rotate ? 'Rotate key' : 'Revoke key'}
            </Button>
          </DialogFooter>
        </DialogContent>}
      </Dialog>
    </div>
  );
}
