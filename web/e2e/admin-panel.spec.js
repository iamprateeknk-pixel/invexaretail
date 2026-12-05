import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { controlPlaneHtml } from '../../admin-panel/src/login-html.js';

const panel = 'https://admin.example.test';
const workspace = 'https://workspace.example.test';

async function openPanel(page, companies, handoff) {
  await page.route(panel + '/', (route) => route.fulfill({
    contentType: 'text/html',
    body: controlPlaneHtml(panel, workspace),
  }));
  await page.route(panel + '/control/v1/auth/login', (route) => route.fulfill({
    json: { token: 'platform-fixture', companies },
  }));
  await page.route(panel + '/control/v1/sessions/select-company', (route) => route.fulfill({
    json: { token: 'company-fixture' },
  }));
  await page.route(panel + '/control/v1/sessions/handoff', handoff);
  await page.route(workspace + '/', (route) => route.fulfill({ body: 'Workspace fixture' }));
  await page.goto(panel);
}

async function signIn(page) {
  await page.getByLabel('Email').fill('admin@example.test');
  await page.getByLabel('Password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
}

for (const colorScheme of ['light', 'dark']) {
  test(`admin sign-in and empty company state are usable on a phone in ${colorScheme} mode`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.emulateMedia({ colorScheme });
    await openPanel(page, [], () => { throw new Error('Unexpected handoff'); });
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Email')).toBeFocused();
    await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCSS(
      'background-color',
      colorScheme === 'dark' ? 'rgb(138, 189, 242)' : 'rgb(32, 87, 138)',
    );
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

    await signIn(page);
    await expect(page.getByRole('heading', { name: 'Select one company' })).toBeFocused();
    await expect(page.getByText('No companies are available for this account.')).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  });
}

test('admin can retry a failed workspace handoff without signing in again', async ({ page }) => {
  let attempts = 0;
  await openPanel(page, [{ id: 'north', name: 'North Store', status: 'active' }], (route) => {
    attempts += 1;
    return attempts === 1
      ? route.fulfill({ status: 503, json: { error: 'Workspace unavailable' } })
      : route.fulfill({ json: { code: 'handoff-fixture' } });
  });
  await signIn(page);
  await page.getByRole('button', { name: 'Lock session for North Store' }).click();
  await expect(page.getByRole('alert')).toHaveText('Workspace unavailable');
  await page.getByRole('button', { name: 'Retry opening workspace' }).click();
  await expect(page).toHaveURL(workspace + '/#/control?code=handoff-fixture');
  expect(attempts).toBe(2);
});
