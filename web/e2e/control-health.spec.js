import { expect, test } from '@playwright/test';

test('Control Plane distinguishes unavailable health and confirms a platform-wide freeze', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    sessionStorage.setItem('invexa_control_session', JSON.stringify({
      company: { id: 'north', name: 'North Store', planId: 'pro' },
      user: { name: 'Operator' },
      platformToken: 'platform-fixture',
      controlToken: 'locked-fixture',
    }));
  });
  let healthAvailable = false;
  let freezeAvailable = false;
  let inventoryEnabled = true;
  const mutations = [];
  await page.route(/\/(?:control|studio)\/v1\//, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/control/v1/health') {
      return healthAvailable
        ? route.fulfill({ json: { ok: true, killSwitches: { INVENTORY: inventoryEnabled } } })
        : route.fulfill({ status: 503, json: { error: 'Health service unavailable' } });
    }
    if (path === '/control/v1/safety/kill-switches') {
      mutations.push(route.request().postDataJSON());
      if (!freezeAvailable) return route.fulfill({ status: 503, json: { error: 'Could not save change' } });
      inventoryEnabled = false;
      return route.fulfill({ json: { safety: { INVENTORY: false } } });
    }
    if (path === '/control/v1/users') return route.fulfill({ json: { users: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto('/#/control');
  await page.getByRole('navigation', { name: 'Mobile Control Plane sections' })
    .getByRole('button', { name: 'Health' }).click();
  await expect(page.getByRole('heading', { name: 'System health unavailable' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Freeze INVENTORY writes' })).toHaveCount(0);
  healthAvailable = true;
  await page.getByRole('button', { name: 'Retry health' }).click();

  const freeze = page.getByRole('button', { name: 'Freeze INVENTORY writes' });
  await freeze.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Freeze INVENTORY writes?' });
  await expect(dialog.getByText(/every company/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(freeze).toBeFocused();
  expect(mutations).toEqual([]);

  await freeze.click();
  await dialog.getByRole('button', { name: 'Freeze writes' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Could not save change');
  await expect(dialog.getByRole('button', { name: 'Freeze writes' })).toBeEnabled();
  freezeAvailable = true;
  await dialog.getByRole('button', { name: 'Freeze writes' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: 'Restore INVENTORY writes' })).toBeFocused();
  expect(mutations).toEqual([
    { featureKey: 'INVENTORY', enabled: false, reason: 'incident' },
    { featureKey: 'INVENTORY', enabled: false, reason: 'incident' },
  ]);
});
