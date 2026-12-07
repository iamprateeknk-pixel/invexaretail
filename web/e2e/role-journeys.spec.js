import { expect, test } from '@playwright/test';
import { currentSection, mockApi, signIn, submitSignIn, token } from './support.js';
import { measureWorkspaceStartup } from './workspace-startup.js';

// Plan Phase 6 exit ("role journeys pass"): each role signs in, lands on the page that answers "what do I
// do now?", sees a short primary rail (5-8 destinations, the rest under More) and can move around by
// keyboard. Also: the command palette (Ctrl/Cmd+K) opens, and the whole rail is still reachable.

const EXPECTED = {
  STORE_USER: { landing: 'counts', primary: ['Stock counts', 'Transfers'], more: ['Jobs & projects'] },
  WAREHOUSE_PICKER: { landing: 'picking', primary: ['Picking & receiving', 'Bins & putaway'], more: ['Purchase orders'] },
  BRANCH_MANAGER: { landing: 'counts', primary: ['Approvals', 'Reports'], more: ['Quality control'] },
  ADMIN: { landing: 'command-center', primary: ['Command center', 'Channel orders', 'Reports'], more: ['Administration', 'SaaS & tenants'] },
  ADMIN_USER: { landing: 'command-center', primary: ['Command center', 'Reports'], more: ['Administration'] },
  AUDITOR: { landing: 'reports', primary: ['Reports', 'Approvals'], more: ['Intelligence'] },
};

const rail = (page) => page.getByRole('navigation', { name: 'Primary navigation' });
const primaryButtons = (page) => rail(page).locator('button:not(details button)');

test('warehouse dashboard leads to picking and supports keyboard navigation', async ({ page }) => {
  await signIn(page, 'WAREHOUSE_PICKER');
  await page.evaluate(() => { window.location.hash = '/dashboard'; });
  await expect(page.getByRole('heading', { name: 'Operations overview' })).toBeVisible();
  const main = page.getByRole('main');
  await expect(main.getByRole('button', { name: /approvals/i })).toHaveCount(0);
  await expect(main.getByRole('button', { name: 'Start count' })).toHaveCount(0);
  const skip = page.getByRole('button', { name: 'Skip to content' });
  await skip.focus();
  await page.keyboard.press('Enter');
  await expect(main).toBeFocused();
  await expect.poll(() => currentSection(page)).toBe('dashboard');
  await main.getByRole('button', { name: /picking/i }).click();
  await expect.poll(() => currentSection(page)).toBe('picking');
});

test('a warehouse picker can open an assigned task on a phone without scrolling sideways', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const transferId = 'transfer-with-a-long-warehouse-reference-123456';
  await mockApi(page, 'WAREHOUSE_PICKER');
  await page.route('**/api/v1/picker-tasks', (route) => route.fulfill({ json: { tasks: [{
    transferId, locationId: 'loc-1', status: 'WAITING_PICKER', assignedToMe: true,
    lines: [{ itemId: 'item-1', lotId: 'lot-1', quantity: 3 }],
  }] } }));
  const lines = Array.from({ length: 6 }, (_, index) => ({
    lineId: `line-${index}`, itemId: `item-${index}`, lotId: `lot-${index}`,
    itemCode: `SKU-${index}`, itemName: `Rice ${index}`, lotNo: `LOT-${index}`, unit: 'PCS',
    lotAvailable: 3, remainingQty: 3, requestedQty: 3, pickedQty: 0,
  }));
  await page.route(`**/api/v1/picker/transfers/${transferId}`, (route) => route.fulfill({ json: {
    transfer: { id: transferId, lines },
  } }));
  await page.goto('/');
  await submitSignIn(page);
  const tasks = page.getByRole('list', { name: 'Picking tasks' });
  await expect(tasks.getByText('Assigned to you')).toBeVisible();
  const open = tasks.getByRole('button', { name: 'Open picker' });
  await expect(open).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await open.click();
  const dialog = page.getByRole('dialog', { name: /Picker session/ });
  await expect(dialog).toBeVisible();
  const firstLot = dialog.getByRole('group', { name: /SKU-0/ });
  await firstLot.getByLabel('Scan item or lot code').fill('lot-0');
  await expect(firstLot.getByLabel('Scan item or lot code')).toHaveValue('LOT-0');
  await firstLot.getByLabel('Pick quantity').fill('2');
  await dialog.getByRole('group', { name: /SKU-5/ }).getByLabel('Pick quantity').focus();
  await expect(dialog.getByRole('button', { name: 'Save partial slip' })).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('button', { name: 'Finish for admin' })).toBeInViewport({ ratio: 1 });
});

test('stock overview and navigation fit a narrow mobile viewport', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, 'STORE_USER');
  await page.evaluate(() => { window.location.hash = '/dashboard'; });
  await expect(page.getByRole('heading', { name: 'Operations overview' })).toBeVisible();
  await expect(page.getByRole('main').getByRole('button', { name: 'Stock count tasks' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await page.getByRole('button', { name: 'Open navigation' }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
  await drawer.getByRole('button', { name: 'Transfers', exact: true }).click();
  await expect(drawer).toHaveCount(0);
  await expect.poll(() => currentSection(page)).toBe('transfers');
});

test('a mobile transfer exposes receiving without horizontal scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await mockApi(page, 'STORE_USER');
  await page.route('**/api/v1/qc-templates', (route) => route.fulfill({ json: { templates: [{
    id: 'template-1', label: 'Receiving inspection', checks: [{ key: 'SEAL_INTACT', label: 'Seal intact' }],
  }] } }));
  await page.route('**/api/v1/transfers/list', (route) => route.fulfill({ json: { transfers: [{
    id: 'transfer-1',
    sourceLocationId: 'warehouse-1',
    destinationLocationId: 'loc-1',
    status: 'DISPATCHED',
    lines: [{ id: 'line-1', itemId: 'item-1', lotId: 'lot-1', quantity: 12 }],
  }] } }));
  await page.goto('/#/transfers');
  await submitSignIn(page);

  const card = page.getByRole('list', { name: 'Transfers' }).getByRole('listitem');
  await expect(card.getByText('Rice 5kg')).toBeVisible();
  await expect(card.getByText('12 units')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Photos' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await card.getByRole('button', { name: 'Receive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Receive Transfer by Lot' });
  await expect(dialog).toBeVisible();
  const post = dialog.getByRole('button', { name: 'Post Lot Receipt' });
  const good = dialog.getByRole('spinbutton', { name: 'Good stock' });
  await good.fill('13');
  await expect(dialog.getByRole('status')).toContainText('exceed the remaining quantity');
  await expect(post).toBeDisabled();
  await good.fill('10');
  await dialog.getByRole('spinbutton', { name: 'Damaged' }).fill('2');
  await expect(post).toBeEnabled();
  const inspection = dialog.getByRole('group', { name: 'Seal intact' });
  await inspection.getByRole('radio', { name: 'Fail' }).check();
  await expect(inspection.getByRole('radio', { name: 'Fail' })).toBeChecked();
  await expect(inspection.getByRole('radio', { name: 'Pass' })).not.toBeChecked();
  const footer = await post.boundingBox();
  expect(footer.y + footer.height).toBeLessThanOrEqual(800);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  const search = page.getByRole('searchbox', { name: 'Search transfers' });
  await search.fill('nonexistent');
  await expect(page.getByText('No transfers match this search.')).toBeVisible();
  await search.clear();
  await expect(card.getByRole('button', { name: 'Receive', exact: true })).toBeVisible();
});

test('mobile blind counting requires an explicit quantity and retries the same submission', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await mockApi(page, 'STORE_USER');
  const catalogueRequests = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/v1/items') catalogueRequests.push(request.url());
  });
  let workReads = 0;
  await page.route('**/api/v1/count-workspace/loc-1', (route) => {
    workReads += 1;
    return route.fulfill({ json: {
      assignments: [{
        id: 'assignment-1', itemId: 'item-1', itemName: 'Rice 5kg', locationId: 'loc-1', assignedToId: 'u-STORE_USER', status: 'ASSIGNED',
      }],
      items: [{ id: 'item-1', name: 'Rice 5kg', code: 'SKU-1', lots: [{ id: 'lot-1', lotNo: 'LOT-01' }] }],
      counts: [],
    } });
  });
  const submissions = [];
  await page.route('**/api/v1/stock-counts', (route) => {
    submissions.push(route.request().postDataJSON());
    return submissions.length === 1 ? route.abort('connectionrefused') : route.fulfill({ status: 201, json: { count: { id: 'count-1' } } });
  });
  await page.goto('/');
  await submitSignIn(page);

  const submit = page.getByRole('button', { name: 'Submit count' });
  const quantity = page.getByRole('spinbutton', { name: 'Physical quantity' });
  await page.getByRole('button', { name: 'Select assigned item…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Rice 5kg/ }).click();
  await expect(page.getByLabel('Lot number')).toHaveValue('LOT-01');
  await expect(quantity).toHaveValue('');
  await expect(submit).toBeDisabled();

  await page.getByLabel('Lot number').fill('UNASSIGNED-LOT');
  await expect(page.getByLabel('Lot number')).toHaveAccessibleDescription('Enter a stocked lot for this item at this location.');
  await quantity.fill('0');
  await expect(submit).toBeDisabled();
  await page.getByLabel('Lot number').fill('LOT-01');
  await quantity.press('Enter');
  await expect.poll(() => submissions.length).toBe(1);
  await expect(submit).toBeEnabled();
  await expect(quantity).toHaveValue('0');
  await submit.click();
  await expect.poll(() => submissions.length).toBe(2);
  expect(submissions[0].physicalQuantity).toBe(0);
  expect(submissions[0].requestId).toBeTruthy();
  expect(submissions[1]).toEqual(submissions[0]);
  await expect(quantity).toHaveValue('');
  await expect(submit).toBeDisabled();
  await expect.poll(() => workReads).toBeGreaterThan(1);
  expect(catalogueRequests).toEqual([]);
});

test('authenticated startup reaches a loaded command center', async ({ page }, testInfo) => {
  await signIn(page);
  const elapsed = await measureWorkspaceStartup(page);
  expect(elapsed).toBeGreaterThan(0);
  testInfo.annotations.push({ type: 'authenticated-startup-ms', description: String(elapsed) });
});

test('background refresh keeps the workspace open through a lost connection and recovers', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.clock.install();
  await signIn(page);

  const sessionKey = 'invexaretail_session';
  const staleToken = 'header.' + Buffer.from(JSON.stringify({ exp: 1, tokenType: 'access' })).toString('base64url') + '.sig';
  const user = await page.evaluate(({ sessionKey, staleToken }) => {
    const session = JSON.parse(localStorage.getItem(sessionKey));
    localStorage.setItem(sessionKey, JSON.stringify({ ...session, token: staleToken }));
    return session.user;
  }, { sessionKey, staleToken });
  let attempts = 0;
  await page.route('**/api/v1/auth/refresh-token', (route) => {
    attempts += 1;
    return attempts === 1 ? route.abort('connectionrefused') : route.fulfill({ json: { token, user } });
  });

  await page.clock.fastForward(60_000);
  await expect.poll(() => attempts).toBe(1);
  await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
  await expect.poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key))?.token, sessionKey)).toBe(staleToken);

  await page.clock.fastForward(60_000);
  await expect.poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key))?.token, sessionKey)).toBe(token);
  expect(errors).toEqual([]);
});

test.describe('workspace asset recovery', () => {
  test.use({ serviceWorkers: 'block' });

  test('a missing reports asset leaves navigation usable and offers a manual reload', async ({ page }) => {
    await page.route(/\/assets\/ReportsPage-[^/]+\.js$/, (route) => route.fulfill({ status: 404 }), { times: 1 });
    await signIn(page);
    await rail(page).getByRole('button', { name: 'Reports', exact: true }).click();

    await expect(page.getByText('Could not open this page')).toBeVisible();
    await expect(rail(page)).toBeVisible();
    await expect.poll(() => currentSection(page)).toBe('reports');

    await page.getByRole('button', { name: 'Reload workspace' }).click();
    await expect(page.getByRole('heading', { name: 'Reports', exact: true })).toBeVisible();
    await expect.poll(() => currentSection(page)).toBe('reports');
  });
});

test('sign-in keeps the form usable when the API is unreachable and recovers on retry', async ({ page }) => {
  await mockApi(page);
  await page.route('**/api/v1/auth/login', (route) => route.abort('connectionrefused'), { times: 1 });
  await page.goto('/');

  const email = page.getByLabel('Email');
  const password = page.getByLabel('Password');
  const submit = page.getByRole('button', { name: 'Sign in', exact: true });
  const account = page.getByRole('button', { name: 'Account menu' });
  await email.fill('user@example.com');
  await password.fill('password');
  await submit.click();

  await expect(page.getByRole('alert')).toContainText('Cannot reach the Invexa API');
  await expect(email).toHaveValue('user@example.com');
  await expect(password).toHaveValue('password');
  await expect(submit).toBeEnabled();
  await expect(account).toHaveCount(0);

  await submit.click();
  await expect(account).toBeVisible();
  await expect.poll(() => currentSection(page)).toBe('command-center');
});

for (const [role, expected] of Object.entries(EXPECTED)) {
  test(`${role}: lands on the right page, short primary rail, everything else under More`, async ({ page }) => {
    await signIn(page, role);
    await expect.poll(() => currentSection(page)).toBe(expected.landing);

    const primaryCount = await primaryButtons(page).count();
    expect(primaryCount, `${role} primary rail has ${primaryCount} destinations`).toBeGreaterThanOrEqual(5);
    expect(primaryCount).toBeLessThanOrEqual(8);

    for (const label of expected.primary) await expect(rail(page).getByRole('button', { name: label })).toBeVisible();

    const more = rail(page).locator('summary');
    await expect(more).toHaveCount(1);
    for (const label of expected.more) await expect(rail(page).getByRole('button', { name: label })).toBeHidden();
    await more.click();
    for (const label of expected.more) await expect(rail(page).getByRole('button', { name: label })).toBeVisible();
  });
}

test('the initial route waits for company navigation, independently of slow operational data', async ({ page }) => {
  await mockApi(page, 'WAREHOUSE_PICKER');
  let openProfile;
  const profileReady = new Promise((resolve) => { openProfile = resolve; });
  await page.route('**/api/v1/workspace/profile', async (route) => {
    await profileReady;
    await route.fulfill({ json: { pack: { hide: ['picking'] } } });
  });
  await page.route('**/api/v1/workspace/bootstrap', (route) =>
    route.fulfill({ status: 404, json: { error: 'Not found' } }));
  await page.route('**/api/v1/items', (route) => route.abort());
  await page.goto('/');
  await submitSignIn(page);
  await expect(page.getByText('Loading your workspace…')).toBeVisible();
  expect(await currentSection(page)).toBe('');
  openProfile();
  await expect.poll(() => currentSection(page)).toBe('putaway');
  await expect(rail(page).getByRole('button', { name: 'Picking & receiving' })).toHaveCount(0);
});

test('catalogue version waits do not delay branch work or the scoped startup profile', async ({ page }) => {
  await mockApi(page, 'WAREHOUSE_PICKER');
  let releaseVersion;
  const versionReply = new Promise((resolve) => { releaseVersion = resolve; });
  let catalogueRequested = false;
  let locationsRequested = false;
  let legacyProfileRequested = false;
  await page.route('**/api/v1/items/version', async (route) => {
    await versionReply;
    await route.fulfill({ json: { version: 'fixture' } });
  });
  await page.route('**/api/v1/items', (route) => {
    catalogueRequested = true;
    return route.fallback();
  });
  await page.route('**/api/v1/locations', (route) => {
    locationsRequested = true;
    return route.fallback();
  });
  await page.route('**/api/v1/workspace/profile', (route) => {
    legacyProfileRequested = true;
    return route.fallback();
  });
  await page.route('**/api/v1/workspace/bootstrap', (route) =>
    route.fulfill({ json: { profile: { pack: { hide: ['picking'] } } } }));
  try {
    await page.goto('/');
    await submitSignIn(page);
    await expect.poll(() => currentSection(page)).toBe('putaway');
    await expect.poll(() => locationsRequested).toBe(true);
    expect(catalogueRequested).toBe(false);
    expect(legacyProfileRequested).toBe(false);
    releaseVersion();
    await expect.poll(() => catalogueRequested).toBe(true);
  } finally {
    releaseVersion();
  }
});

test('command center and item search leave the full catalogue cold until a dependent screen opens', async ({ page }) => {
  await mockApi(page, 'ADMIN');
  await page.route('**/api/v1/workspace/bootstrap', (route) =>
    route.fulfill({ json: { profile: { pack: { hide: [] } } } }));
  const catalogueRequests = [];
  const sharedReads = new Set();
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (['/api/v1/items/version', '/api/v1/counts', '/api/v1/transfers/list', '/api/v1/dashboard'].includes(pathname)) {
      sharedReads.add(pathname);
    }
  });
  let firstCatalogueResponse = true;
  await page.route('**/api/v1/items', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    catalogueRequests.push(new URL(route.request().url()).pathname);
    if (firstCatalogueResponse) {
      firstCatalogueResponse = false;
      return route.fulfill({ status: 503, json: { error: 'Catalogue temporarily unavailable' } });
    }
    return route.fallback();
  });
  await page.goto('/');
  await submitSignIn(page);
  await expect(page.getByText('Needs attention now', { exact: true })).toBeVisible();
  await page.evaluate(() => { window.location.hash = '/item-search'; });
  await expect(page.getByRole('heading', { name: 'Select an item' })).toBeVisible();
  expect(catalogueRequests).toEqual([]);
  expect([...sharedReads]).toEqual([]);

  await page.evaluate(() => { window.location.hash = '/counts'; });
  await expect(page.getByRole('heading', { name: 'Could not load workspace data' })).toBeVisible();
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Stock Taking Command Center' })).toBeVisible();
  expect(catalogueRequests).toHaveLength(2);
});

test('the transfer shortcut loads its catalogue before opening the form', async ({ page }) => {
  await mockApi(page, 'ADMIN');
  await page.route('**/api/v1/workspace/bootstrap', (route) =>
    route.fulfill({ json: { profile: { pack: { hide: [] } } } }));
  let releaseCatalogue;
  const catalogueReply = new Promise((resolve) => { releaseCatalogue = resolve; });
  let catalogueRequested = false;
  await page.route('**/api/v1/items', async (route) => {
    catalogueRequested = true;
    await catalogueReply;
    await route.fallback();
  });
  try {
    await page.goto('/');
    await submitSignIn(page);
    await expect(page.getByText('Needs attention now', { exact: true })).toBeVisible();
    expect(catalogueRequested).toBe(false);
    await page.keyboard.press('Control+k');
    const commandSearch = page.getByRole('combobox', { name: 'Quick command search' });
    await commandSearch.fill('Create stock transfer');
    await expect(commandSearch).toHaveAttribute('aria-activedescendant', 'command-transfer');
    await commandSearch.press('Enter');
    await expect.poll(() => catalogueRequested).toBe(true);
    await expect(page.getByRole('region', { name: 'Preparing your action' })).toBeVisible();
    releaseCatalogue();
    const form = page.getByRole('dialog', { name: 'Create Transfer Request' });
    await expect(form).toBeVisible();
    await expect(form.getByText('Rice 5kg (SKU-1)')).toBeVisible();
  } finally {
    releaseCatalogue();
  }
});

test('an explicit deep link survives sign-in and still enforces route permission', async ({ page }) => {
  await signIn(page, 'STORE_USER', '/#/approvals');
  await expect(page.getByText('Access restricted')).toBeVisible();
  expect(await currentSection(page)).toBe('approvals');
  await page.getByRole('button', { name: 'Return to my workspace' }).click();
  await expect.poll(() => currentSection(page)).toBe('counts');
});

test('on the same browser tab a new account starts from its own queue', async ({ page }) => {
  await signIn(page, 'STORE_USER');
  await expect.poll(() => currentSection(page)).toBe('counts');
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await mockApi(page, 'WAREHOUSE_PICKER');
  await submitSignIn(page);
  await expect.poll(() => currentSection(page)).toBe('picking');
});

test('the admin queue stays usable when metrics are slow and offers an in-place retry', async ({ page }) => {
  await mockApi(page, 'ADMIN');
  let calls = 0;
  await page.route('**/api/v1/command-center', (route) => {
    if (++calls === 1) return route.fulfill({ status: 503, json: { error: 'Command center temporarily unavailable.' } });
    return route.fallback();
  });
  await page.route('**/api/v1/ops/metrics', () => {});
  await page.goto('/');
  await submitSignIn(page);
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeVisible();
  await retry.focus();
  await retry.press('Enter');
  await expect(page.getByText('Nothing is blocked or overdue.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Review approvals' })).toBeVisible();
});

test('keyboard only: Tab reaches the rail, Enter opens a page, Ctrl+K opens the command palette', async ({ page }) => {
  await signIn(page, 'STORE_USER');
  const transfers = rail(page).getByRole('button', { name: 'Transfers' });
  await transfers.focus();
  await expect(transfers).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => currentSection(page)).toBe('transfers');
  await expect(rail(page).getByRole('button', { name: 'Transfers' })).toHaveAttribute('aria-current', 'page');

  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
});

test('a page that lives under More keeps More open so the active item is never hidden', async ({ page }) => {
  await signIn(page, 'ADMIN');
  await rail(page).locator('summary').click();
  await rail(page).getByRole('button', { name: 'Administration' }).click();
  await expect.poll(() => currentSection(page)).toBe('admin');
  await expect(rail(page).getByRole('button', { name: 'Administration' })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: 'Administration' })).toHaveAttribute('aria-current', 'page');
});

test('Jobs recovers from a failed request and a search with no matches on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await mockApi(page, 'ADMIN');
  let jobsAvailable = false;
  await page.route('**/api/v1/jobs?locationId=*', (route) => jobsAvailable
    ? route.fulfill({ json: { jobs: [{ id: 'job-1', name: 'Stock audit', number: 'J1', status: 'DRAFT' }] } })
    : route.fulfill({ status: 503, json: { error: 'Jobs temporarily unavailable' } }));

  await page.goto('/#/jobs');
  await submitSignIn(page);
  await expect(page.getByRole('heading', { name: 'Could not load jobs' })).toBeVisible();
  await expect(page.getByText('No jobs created for this location')).toHaveCount(0);

  jobsAvailable = true;
  await page.getByRole('button', { name: 'Retry loading jobs' }).press('Enter');
  await expect(page.getByText('Stock audit', { exact: true })).toBeVisible();
  await page.getByLabel('Search jobs').fill('missing');
  await expect(page.getByRole('heading', { name: 'No jobs match your search' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await page.getByRole('button', { name: 'Clear job search' }).press('Enter');
  await expect(page.getByText('Stock audit', { exact: true })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('#/jobs');
});

test('Assets lets staff retry the register and cancel a return without posting it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await mockApi(page, 'ADMIN');
  await page.route('**/api/v1/workspace/profile', (route) => route.fulfill({
    json: { name: 'Invexa test', pack: { hide: [], modules: { assets: true } } },
  }));
  let registerAvailable = false;
  await page.route('**/api/v1/asset-checkouts?*', (route) => registerAvailable
    ? route.fulfill({ json: { checkouts: [{ id: 'asset-1', itemId: 'item-1', assigneeName: 'Team A', status: 'CHECKED_OUT', quantity: 1 }] } })
    : route.fulfill({ status: 503, json: { error: 'Register unavailable' } }));
  const returns = [];
  await page.route('**/api/v1/asset-checkouts/asset-1/return', (route) => {
    returns.push(route.request().postDataJSON());
    return returns.length === 1
      ? route.fulfill({ status: 503, json: { error: 'Return unavailable' } })
      : route.fulfill({ json: { checkout: { id: 'asset-1', itemId: 'item-1', assigneeName: 'Team A', status: 'RETURNED', quantity: 1 } } });
  });

  await page.goto('/#/assets');
  await submitSignIn(page);
  await expect(page.getByRole('heading', { name: 'Could not load asset assignments' })).toBeVisible({ timeout: 5000 });
  registerAvailable = true;
  await page.getByRole('button', { name: 'Retry loading assignments' }).press('Enter');
  const openReturn = page.getByRole('button', { name: 'Record return' });
  await openReturn.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Record asset return' });
  await dialog.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(openReturn).toBeFocused();
  expect(returns).toHaveLength(0);

  await openReturn.press('Enter');
  await dialog.getByLabel('Return condition').fill('Case scratched');
  await dialog.getByRole('button', { name: 'Confirm return' }).press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('Return unavailable');
  await expect(dialog.getByLabel('Return condition')).toHaveValue('Case scratched');
  expect(returns).toEqual([{ conditionIn: 'Case scratched' }]);
  await dialog.getByRole('button', { name: 'Confirm return' }).press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('cell', { name: 'Returned', exact: true })).toBeVisible();
  expect(returns).toEqual([{ conditionIn: 'Case scratched' }, { conditionIn: 'Case scratched' }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('phone shortcuts use permitted picker queues and leave tablet navigation in the drawer', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await signIn(page, 'WAREHOUSE_PICKER');
  const shortcuts = page.getByRole('navigation', { name: 'Phone shortcuts' });
  const picking = shortcuts.getByRole('button', { name: 'Picking & receiving' });
  await expect(picking).toBeVisible();
  await expect(shortcuts.getByRole('button', { name: 'Administration' })).toHaveCount(0);
  await shortcuts.getByRole('button', { name: 'Bins & putaway' }).press('Enter');
  await expect.poll(() => currentSection(page)).toBe('putaway');
  await expect(shortcuts.getByRole('button', { name: 'Bins & putaway' })).toHaveAttribute('aria-current', 'page');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

  const browse = shortcuts.getByRole('button', { name: 'Browse all pages' });
  await browse.press('Enter');
  await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(browse).toBeFocused();

  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(shortcuts).toBeHidden();
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('button', { name: 'Bins & putaway' })).toBeVisible();
});
