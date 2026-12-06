import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const company = { id: 'company-1', name: 'Example Retail', planId: 'pro', status: 'active' };
const locations = [{ id: 'store-1', name: 'Main Store', type: 'store' }, { id: 'wh-1', name: 'Warehouse', type: 'warehouse' }];
const livePage = { columns: [{ key: 'item_code', label: 'Published item', source: 'core', visible: true }] };
const draftPage = { columns: [
  { key: 'item_code', label: 'Item', source: 'core', visible: true },
  { key: 'physical', label: 'Physical stock', source: 'core', visible: true },
  { key: 'calc_book', label: 'Double book stock', source: 'formula', visible: true, formula: 'book * 2' },
], actions: [{ key: 'export', enabled: true }, { key: 'scan', enabled: true }] };

test('published Rules simulation shows progress and clears stale results on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript((activeCompany) => {
    sessionStorage.setItem('invexa_control_session', JSON.stringify({
      company: activeCompany, user: { name: 'Operator' }, platformToken: 'platform', controlToken: 'locked',
    }));
  }, company);
  let finishFirst;
  const firstResponse = new Promise((resolve) => { finishFirst = resolve; });
  const requests = [];
  let draftAvailable = false;
  await page.route(/\/(?:control|studio)\/v1\//, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/studio/v1/rules/evaluate') {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) {
        await firstResponse;
        return route.fulfill({ json: { outcomes: ['CREATE_TASK:EXPIRY_ACTION'] } });
      }
      if (requests.length === 2) return route.fulfill({ status: 503, json: { error: 'Simulation unavailable' } });
      return route.fulfill({ json: { outcomes: [] } });
    }
    if (path === '/studio/v1/draft') {
      return draftAvailable
        ? route.fulfill({ json: { draft: { ...company, rules: [] } } })
        : route.fulfill({ status: 503, json: { error: 'Draft could not be loaded' } });
    }
    if (path === '/control/v1/users') return route.fulfill({ json: { users: [] } });
    if (path === '/control/v1/health') return route.fulfill({ json: { ok: true, killSwitches: {} } });
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto('/#/control');
    await page.getByRole('button', { name: 'Studio', exact: true }).click();
    await page.getByRole('tab', { name: 'Rules' }).click();
    await expect(page.getByRole('heading', { name: 'Draft rules unavailable' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add rule' })).toHaveCount(0);
    draftAvailable = true;
    await page.getByRole('button', { name: 'Retry rules draft' }).click();
    await expect(page.getByText('No rules yet.')).toBeVisible();
    const simulation = page.getByRole('form', { name: 'Try published rules' });
    const days = simulation.getByRole('spinbutton', { name: 'Days left to expiry' });
    await days.press('Enter');
    await expect(simulation.getByRole('status')).toHaveText('Checking published rules…');
    await expect(simulation.getByRole('button', { name: 'Check' })).toBeDisabled();
    finishFirst();
    await expect(simulation.getByRole('status')).toContainText('Create an expiry task');
    await days.fill('50');
    await expect(simulation.getByText('Create an expiry task')).toHaveCount(0);
    await days.press('Enter');
    await expect(simulation.getByRole('alert')).toHaveText('Simulation unavailable');
    await expect(days).toHaveValue('50');
    await days.press('Enter');
    await expect(simulation.getByRole('status')).toHaveText('No published rule matches this situation.');
    expect(requests).toEqual([{ daysToExpiry: 10 }, { daysToExpiry: 50 }, { daysToExpiry: 50 }]);
    const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(result.violations.filter((violation) => ['serious', 'critical'].includes(violation.impact))).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  } finally {
    finishFirst();
  }
});

test('Studio can edit calculated columns and report schedules at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const report = { key: 'units', name: 'Units in stock', entity: 'inventory', columns: ['lot_no'], filters: {} };
  let saved;
  await page.addInitScript((activeCompany) => {
    sessionStorage.setItem('invexa_control_session', JSON.stringify({
      company: activeCompany, user: { name: 'Operator' }, platformToken: 'platform', controlToken: 'locked',
    }));
  }, company);
  await page.route(/\/(?:control|studio)\/v1\//, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/studio/v1/reports' && route.request().method() === 'POST') {
      saved = route.request().postDataJSON();
      return route.fulfill({ json: { success: true } });
    }
    if (path === '/studio/v1/reports/locations') return route.fulfill({ json: { locations } });
    if (path === '/studio/v1/reports/runs') return route.fulfill({ json: { runs: [
      { id: 'run-1', reportKey: report.key, configVersion: 3, status: 'DONE', occurrence: '2030-01-07' },
    ] } });
    if (path === '/studio/v1/draft') return route.fulfill({ json: { draft: { ...company, page: draftPage, reports: [saved ?? report], version: 4 } } });
    if (path === '/control/v1/users') return route.fulfill({ json: { users: [] } });
    if (path === '/studio/v1/runtime') return route.fulfill({ json: { runtime: { page: livePage, version: 3 } } });
    return route.fulfill({ json: {} });
  });

  await page.goto('/#/control');
  await page.getByRole('button', { name: 'Studio', exact: true }).click();
  await page.getByRole('tab', { name: 'Reports' }).click();
  const add = page.getByRole('button', { name: 'Add calculated column' });
  await add.focus();
  await expect(add).toBeFocused();
  await add.press('Enter');
  await page.getByRole('textbox', { name: 'Calculated column name 1' }).fill('Cases');
  await page.getByRole('textbox', { name: 'Formula 1' }).fill('FLOOR(available / 12)');
  await page.getByRole('combobox', { name: 'Run report' }).selectOption('daily@09:00');
  await page.getByRole('combobox', { name: 'Report location' }).selectOption('wh-1');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.getByRole('button', { name: 'Save changes' }).press('Enter');
  await expect.poll(() => saved).toEqual({
    ...report, expressions: [{ label: 'Cases', formula: 'FLOOR(available / 12)' }],
    schedule: { cadence: 'daily@09:00', locationId: 'wh-1' },
  });
  await page.getByText('Scheduled report history', { exact: true }).click();
  await expect(page.getByText('2030-01-07 · Version 3 · Ready')).toBeVisible();
});

test('Studio previews a draft and confirms a selected historical restore at phone width', async ({ page }) => {
  const requests = [];
  const restores = [];
  const current = { id: 'v3', version: 3, author: 'Operator', canRestore: false };
  const previous = { id: 'v2', version: 2, author: 'Operator', canRestore: true };
  await page.addInitScript((activeCompany) => {
    sessionStorage.setItem('invexa_control_session', JSON.stringify({
      company: activeCompany, user: { name: 'Operator' }, platformToken: 'platform', controlToken: 'locked',
    }));
  }, company);
  await page.route(/\/(?:control|studio)\/v1\//, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/studio/v1/preview') {
      const selection = route.request().postDataJSON();
      requests.push(selection);
      const location = locations.find((entry) => entry.id === selection.locationId) ?? locations[0];
      return route.fulfill({ json: { preview: { ...selection, page: draftPage, locations, location, stockEnabled: true, version: 4 } } });
    }
    if (path === '/studio/v1/publish') throw new Error('Preview unexpectedly published the draft');
    if (path === '/studio/v1/versions') return route.fulfill({ json: { active: current, versions: [current, previous] } });
    if (path === '/studio/v1/versions/v2/compare') return route.fulfill({ json: { active: current, target: previous, changes: ['Stock layout'] } });
    if (path === '/studio/v1/rollback') {
      restores.push(route.request().postDataJSON());
      return route.fulfill({ json: { published: { version: 4 } } });
    }
    if (path === '/studio/v1/draft') return route.fulfill({ json: { draft: { ...company, page: draftPage, version: 4 } } });
    if (path === '/studio/v1/runtime') return route.fulfill({ json: { runtime: { page: livePage, version: 3 } } });
    if (path === '/control/v1/users') return route.fulfill({ json: { users: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto('/#/control');
  await page.getByRole('button', { name: 'Studio', exact: true }).click();
  await page.getByRole('tab', { name: 'Publish' }).click();
  await expect(page.getByRole('columnheader', { name: 'Double book stock' })).toBeVisible();
  await expect(page.getByText(/Published version 3/)).toBeVisible();
  await page.getByLabel('Role', { exact: true }).selectOption('STORE_USER');
  await page.getByLabel('Device', { exact: true }).selectOption('mobile');
  await page.getByLabel('Location', { exact: true }).selectOption('wh-1');
  await expect(page.getByText('Warehouse · Phone')).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Double book stock' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Scan item' })).toBeDisabled();
  expect(requests.at(-1)).toEqual({ role: 'STORE_USER', device: 'mobile', locationId: 'wh-1' });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('table', { name: 'Draft stock table' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.getByRole('button', { name: 'Compare version 2' }).click();
  const dialog = page.getByRole('dialog', { name: 'Restore version 2' });
  await expect(dialog.getByText('Stock layout')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Restore version 2' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('button', { name: 'Compare version 2' })).toBeFocused();
  expect(restores).toEqual([]);
  await page.getByRole('button', { name: 'Compare version 2' }).click();
  await dialog.getByLabel('Reason for restoring').fill('Return to the documented stock layout');
  await dialog.getByRole('button', { name: 'Restore version 2' }).click();
  await expect(page.getByText('Version 2 restored as version 4.')).toBeVisible();
  expect(restores).toEqual([{ version: 2, targetVersionId: 'v2', expectedActiveVersionId: 'v3', reason: 'Return to the documented stock layout' }]);
});
