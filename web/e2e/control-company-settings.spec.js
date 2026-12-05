import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const north = { id: 'north', name: 'North Store', planId: 'pro', status: 'active' };
const south = { id: 'south', name: 'South Store', planId: 'pro', status: 'active' };
const openInvoice = { id: 'invoice-north', amount: 500, status: 'open' };

function billing(invoices = [openInvoice]) {
  return { adapter: 'manual', billing: { subscription: 'active' }, usage: {}, limits: {}, invoices };
}

async function openSettings(page, intercept) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(({ north, south }) => {
    sessionStorage.setItem('invexa_control_session', JSON.stringify({
      company: north,
      companies: [north, south],
      user: { name: 'Operator' },
      platformToken: 'platform-fixture',
      controlToken: 'north-token',
    }));
  }, { north, south });
  await page.route(/\/(?:control|studio)\/v1\//, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (await intercept(path, route)) return;
    const payload = path === '/control/v1/billing' ? billing()
      : path === '/control/v1/integrations' ? { apiKeys: [], connectors: [], webhooks: [] }
      : path === '/control/v1/users' ? { users: [] }
      : path === '/control/v1/health' ? { ok: true, killSwitches: {} }
      : path === '/control/v1/companies' ? { companies: [north, south] }
      : {};
    await route.fulfill({ json: payload });
  });
  await page.goto('/#/control');
}

function mobileSection(page, name) {
  return page.getByRole('navigation', { name: 'Mobile Control Plane sections' })
    .getByRole('button', { name });
}

test('billing has a read retry and confirms a payment before changing the invoice', async ({ page }) => {
  let available = false;
  let paid = false;
  let attempts = 0;
  await openSettings(page, async (path, route) => {
    if (path === '/control/v1/billing') {
      await (available ? route.fulfill({ json: billing([{ ...openInvoice, status: paid ? 'paid' : 'open' }]) })
        : route.fulfill({ status: 503, json: { error: 'Billing unavailable' } }));
      return true;
    }
    if (path !== '/control/v1/billing/invoices/invoice-north/pay') return false;
    attempts += 1;
    paid = attempts > 1;
    await (paid ? route.fulfill({ json: billing([{ ...openInvoice, status: 'paid' }]) })
      : route.fulfill({ status: 409, json: { error: 'Payment record could not be updated' } }));
    return true;
  });

  await mobileSection(page, 'Billing').click();
  await expect(page.getByRole('heading', { name: 'Billing data unavailable' })).toBeVisible();
  available = true;
  await page.getByRole('button', { name: 'Retry billing' }).click();
  const record = page.getByRole('button', { name: /Record payment for invoice/ });
  await record.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Record payment?' });
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(attempts).toBe(0);

  await record.click();
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Payment record could not be updated');
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('paid', { exact: true })).toBeVisible();
  expect(attempts).toBe(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('webhook configuration keeps the form on failure and exposes event selection to keyboard users', async ({ page }) => {
  let attempts = 0;
  const hook = { id: 'hook', name: 'Ops hook', url: 'https://hooks.example.test/' + 'long-segment-'.repeat(10), events: ['stock.low'], status: 'active' };
  await openSettings(page, async (path, route) => {
    if (path === '/control/v1/integrations' && attempts > 1) {
      await route.fulfill({ json: { apiKeys: [], connectors: [], webhooks: [hook] } });
      return true;
    }
    if (path !== '/control/v1/integrations/webhooks') return false;
    attempts += 1;
    expect(route.request().postDataJSON()).toMatchObject({ url: hook.url, events: ['stock.low'] });
    await (attempts === 1 ? route.fulfill({ status: 409, json: { error: 'Could not register webhook' } })
      : route.fulfill({ json: { webhook: { ...hook, signingSecret: 'test-secret-shown-once' } } }));
    return true;
  });
  await mobileSection(page, 'Integrations').click();
  const url = page.getByLabel('HTTPS endpoint');
  const create = page.getByRole('button', { name: 'Create webhook' });
  const event = page.getByRole('button', { name: 'Low stock' });
  await expect(create).toBeDisabled();
  await url.fill(hook.url);
  await expect(event).toHaveAttribute('aria-pressed', 'true');
  await event.press('Space');
  await expect(event).toHaveAttribute('aria-pressed', 'false');
  await expect(create).toBeDisabled();
  await event.press('Space');
  await create.click();
  await expect(page.getByRole('alert').getByText('Could not register webhook')).toBeVisible();
  await expect(url).toHaveValue(hook.url);
  await create.click();
  await expect(page.getByText('test-secret-shown-once')).toBeVisible();
  expect(attempts).toBe(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.getByRole('button', { name: 'Dismiss signing secret' }).press('Enter');
  await expect(url).toBeFocused();
  await expect(page.getByText('test-secret-shown-once')).toHaveCount(0);
});

test('switching company hides the prior invoice while the new billing record loads', async ({ page }) => {
  let releaseSouth;
  const waitForSouth = new Promise((resolve) => { releaseSouth = resolve; });
  await openSettings(page, async (path, route) => {
    if (path === '/control/v1/sessions/select-company') {
      await route.fulfill({ json: { company: south, token: 'south-token' } });
      return true;
    }
    if (path !== '/control/v1/billing' || route.request().headers().authorization !== 'Bearer south-token') return false;
    await waitForSouth;
    await route.fulfill({ json: billing([]) });
    return true;
  });
  try {
    await mobileSection(page, 'Billing').click();
    await expect(page.getByRole('button', { name: /Record payment for invoice/ })).toBeVisible();
    await page.getByRole('button', { name: 'Company session' }).press('Enter');
    await page.getByRole('menuitem', { name: 'Exit company' }).press('Enter');
    await page.getByRole('button', { name: 'Lock session' }).last().click();
    await mobileSection(page, 'Billing').click();
    await expect(page.getByRole('status').getByText('Loading billing…')).toBeVisible();
    await expect(page.getByRole('button', { name: /Record payment for invoice/ })).toHaveCount(0);
    releaseSouth();
    await expect(page.getByRole('heading', { name: 'No invoices yet' })).toBeVisible();
  } finally {
    releaseSouth();
  }
});

test('rotating an API key shows the replacement once and removes the old key actions', async ({ page }) => {
  const oldKey = { id: 'original-key', name: 'Warehouse', prefix: 'invx_old', scopes: ['inventory.read'], status: 'active' };
  const replacement = { ...oldKey, id: 'new-key', prefix: 'invx_new' };
  let rotations = 0;
  await openSettings(page, async (path, route) => {
    if (path === '/control/v1/integrations') {
      const apiKeys = rotations ? [{ ...oldKey, status: 'revoked' }, replacement] : [oldKey];
      await route.fulfill({ json: { apiKeys, connectors: [], webhooks: [] } });
      return true;
    }
    if (path !== '/control/v1/integrations/api-keys/original-key/rotate') return false;
    rotations += 1;
    await route.fulfill({ json: { ...replacement, token: 'test-replacement-key' } });
    return true;
  });
  await mobileSection(page, 'Integrations').click();
  const rotate = page.getByRole('button', { name: 'Rotate Warehouse key invx_old' });
  await rotate.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Rotate API key?' });
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Rotate key' }).click();
  await expect(page.getByText('test-replacement-key')).toBeVisible();
  await expect(rotate).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Rotate Warehouse key invx_new' })).toBeVisible();
  await mobileSection(page, 'Billing').click();
  await mobileSection(page, 'Integrations').click();
  await expect(page.getByText('test-replacement-key')).toHaveCount(0);
  expect(rotations).toBe(1);
});

test('billing retains a usable checkout link after the refreshed snapshot arrives', async ({ page }) => {
  const checkoutUrl = 'https://checkout.stripe.com/c/pay/test-fixture';
  await openSettings(page, async (path, route) => {
    if (path !== '/control/v1/billing/checkout') return false;
    await route.fulfill({ json: { ...billing(), adapter: 'stripe', mode: 'checkout', url: checkoutUrl } });
    return true;
  });
  await mobileSection(page, 'Billing').click();
  await page.getByRole('button', { name: 'Collect payment' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Collect payment' }).click();
  await expect(page.getByRole('link', { name: 'Continue to checkout' })).toHaveAttribute('href', checkoutUrl);
});

test('company settings have no serious or critical accessibility issues at phone width', async ({ page }) => {
  await openSettings(page, async () => false);
  for (const section of ['Billing', 'Integrations']) {
    await mobileSection(page, section).click();
    await expect(page.getByRole('heading', { name: section, exact: true })).toBeVisible();
    const ready = section === 'Billing' ? 'Usage vs limits' : 'API keys & connectors';
    await expect(page.getByRole('heading', { name: ready })).toBeVisible();
    const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(result.violations.filter((violation) => ['serious', 'critical'].includes(violation.impact))).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  }
});
