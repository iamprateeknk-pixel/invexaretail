import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { hashPassword, generateJWT } from '../lib/otp-auth.js';
import { seedEnhancedUsersForMemoryMode, findUserByEmail, createEnhancedUser } from '../lib/enterprise-repository.js';
import { seedUsers } from '../lib/seed.js';
import { extractToken, requireAuth } from './enterprise-auth.js';
import coreRouter from './core.js';
import { controlRouter, studioRouter } from './control-plane.js';
import { enforceOperationalCompanyScope } from '../lib/saas/tenant-scope.js';
import { controlPlane } from '../lib/saas/control-plane.js';

const seedPassword = process.env.SEED_PASSWORD ?? 'ChangeMe123!';

function tokenFor(email: string): string {
  const user = findUserByEmail(email);
  if (!user) throw new Error(`missing workspace user ${email}`);
  return generateJWT(user.id, user.companyId);
}

function seedJaipurAdmin(): void {
  seedEnhancedUsersForMemoryMode(seedUsers, hashPassword(seedPassword));
  if (!findUserByEmail('admin@jaipur.local')) {
    createEnhancedUser({
      id: 'user-jaipur-admin',
      companyId: 'company-jaipur',
      email: 'admin@jaipur.local',
      name: 'Jaipur Admin',
      role: 'ADMIN',
      branchIds: [],
      locationIds: ['loc-jaipur-1'],
      passwordHash: hashPassword(seedPassword),
      status: 'active',
    });
  }
}

async function withServer(run: (url: string) => Promise<void>): Promise<void> {
  seedJaipurAdmin();
  const app = express();
  app.use(express.json());
  app.use('/api/v1', rateLimit({ windowMs: 60_000, limit: 1_000 }));
  app.use('/api/v1', extractToken, requireAuth, enforceOperationalCompanyScope);
  app.use('/api/v1', coreRouter);
  app.use('/control/v1', controlRouter);
  app.use('/studio/v1', studioRouter);
  const server = app.listen(0);
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('failed to bind test server');
  }
  const url = `http://127.0.0.1:${address.port}`;
  try {
    await run(url);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

async function json(url: string, path: string, init: RequestInit = {}) {
  const response = await fetch(`${url}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

test('HTTP: runtime config is authenticated, company-scoped, and follows Studio publish', async () => {
  await withServer(async (url) => {
    const anonymous = await json(url, '/api/v1/runtime/config');
    assert.equal(anonymous.status, 401);

    const grocery = tokenFor('admin@retail.local');
    const storeUser = findUserByEmail('store@retail.local');
    const storeToken = storeUser ? generateJWT(storeUser.id, storeUser.companyId) : grocery;
    const before = await json(url, '/api/v1/runtime/config', { headers: { Authorization: `Bearer ${grocery}` } });
    assert.equal(before.status, 200);
    assert.equal(before.body.runtime.companyId, 'default-company');
    assert.equal(before.body.runtime.page.actions.some((action: { key: string; enabled?: boolean }) => action.key === 'export' && action.enabled !== false), true);

    const login = await json(url, '/control/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'superadmin@invexa.local', password: seedPassword }),
    });
    const groceryLock = await json(url, '/control/v1/sessions/select-company', {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.body.token}` },
      body: JSON.stringify({ companyId: 'default-company' }),
    });
    const studioAuth = { Authorization: `Bearer ${groceryLock.body.token}` };
    const previousVersion = before.body.runtime.version;
    const baseline = structuredClone(controlPlane.published.get('default-company'));
    assert.ok(baseline);
    assert.equal((await json(url, '/studio/v1/reports/runs', { headers: { Authorization: `Bearer ${grocery}` } })).status, 401);
    assert.equal((await json(url, '/studio/v1/reports/locations', { headers: { Authorization: `Bearer ${grocery}` } })).status, 401);
    const reportLocations = await json(url, '/studio/v1/reports/locations', { headers: studioAuth });
    assert.equal(reportLocations.status, 200);
    assert.ok(reportLocations.body.locations.length > 0);
    assert.equal(reportLocations.body.locations.some(({ id }: { id: string }) => id === 'loc-jaipur-1'), false);
    const nonControlRuns = await json(url, '/studio/v1/automations/runs', { headers: { Authorization: `Bearer ${grocery}` } });
    assert.equal(nonControlRuns.status, 401);
    assert.deepEqual((await json(url, '/studio/v1/automations/runs', { headers: studioAuth })).body.runs, []);
    const retryPath = '/studio/v1/automations/runs/example/retry';
    assert.equal((await json(url, retryPath, { method: 'POST', headers: { Authorization: `Bearer ${grocery}` }, body: '{}' })).status, 401);
    assert.equal((await json(url, retryPath, { method: 'POST', headers: studioAuth, body: '{}' })).status, 400);

    const columnKey = `runtime_min_${Date.now().toString(36)}`;
    const field = { entityType: 'item', key: `${columnKey}_field`, name: 'Runtime field', type: 'text' };
    assert.equal((await json(url, '/studio/v1/fields', {
      method: 'POST', headers: studioAuth, body: JSON.stringify(field),
    })).status, 200);
    const rule = {
      key: `${columnKey}_cap`, name: 'Adjustment cap', liveFor: 'STOCK_ADJUSTMENT',
      condition: { adjustmentValueGt: 500 }, outcome: { action: 'BLOCK' },
    };
    assert.equal((await json(url, '/studio/v1/rules', {
      method: 'POST', headers: studioAuth, body: JSON.stringify(rule),
    })).status, 200);
    const column = await json(url, '/studio/v1/draft/stock/columns', {
      method: 'POST',
      headers: studioAuth,
      body: JSON.stringify({ name: 'Minimum Stock', key: columnKey, type: 'number' }),
    });
    assert.equal(column.status, 200);
    const disabled = await json(url, '/studio/v1/draft/actions/export', {
      method: 'POST',
      headers: studioAuth,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disabled.status, 200);
    const mobilePolicy = await json(url, '/studio/v1/mobile-policy', {
      method: 'POST',
      headers: studioAuth,
      body: JSON.stringify({
        role: 'ADMIN',
        offlineMaxHours: 12,
        syncScope: ['stock'],
        navigation: ['dashboard', 'stock'],
        encryptedLocalStore: true,
      }),
    });
    assert.equal(mobilePolicy.status, 200);
    const reportKey = `runtime_report_${Date.now().toString(36)}`;
    const report = { key: reportKey, name: 'Dispatch report', entity: 'transfers', columns: ['status', 'to'],
      filters: { status: 'DISPATCHED' }, groupBy: 'to', view: 'bar' };
    const saveReport = (body: unknown) => json(url, '/studio/v1/reports', { method: 'POST', headers: studioAuth, body: JSON.stringify(body) });
    assert.equal((await saveReport({ ...report, columns: ['customer_email'] })).status, 400);
    assert.equal((await saveReport({ ...report, filters: { items: '2' } })).status, 400);
    assert.equal((await saveReport({ ...report, groupBy: 'items' })).status, 400);
    assert.equal((await saveReport({ ...report, groupBy: undefined })).status, 400);
    const reportDraft = await json(url, '/studio/v1/reports', { method: 'POST', headers: studioAuth, body: JSON.stringify(report) });
    assert.equal(reportDraft.status, 200);
    const valuationReport = { key: `${reportKey}_valuation`, name: 'Valuation by lot', entity: 'inventory',
      columns: ['lot_no', 'value'], filters: { value: 8.25 },
      expressions: [{ label: 'Unit cost', formula: 'ROUND(value / physical, 2)' }] };
    assert.equal((await saveReport({ ...valuationReport, expressions: [{ label: 'Unit cost', formula: 'supplier + 1' }] })).status, 400);
    assert.equal((await saveReport({ ...valuationReport, expressions: [{ label: 'Value', formula: '1' }] })).status, 400);
    assert.equal((await saveReport({ ...valuationReport, schedule: { cadence: 'daily@09:00', locationId: 'loc-jaipur-1' } })).status, 400);
    assert.equal((await saveReport(valuationReport)).status, 200);
    const workflow = {
      key: 'dispatch.live', name: 'Dispatch review', version: 1, enforce: true, graph: { nodes: [
        { id: 'start', type: 'trigger', config: { event: 'transfer.created' } },
        { id: 'limit', type: 'condition', config: { field: 'value', op: 'lte', amount: 150 } },
        { id: 'review', type: 'approval', config: { role: 'ADMIN' } },
      ] },
    };
    const workflowDraft = await json(url, '/studio/v1/workflows', { method: 'POST', headers: studioAuth, body: JSON.stringify(workflow) });
    assert.equal(workflowDraft.status, 200);
    assert.ok(workflowDraft.body.draft.workflows.find((entry: { key: string; enforce: boolean }) => entry.key === workflow.key && entry.enforce));
    const automation = { key: 'daily-reminder', name: 'Daily reminder', enforce: true, trigger: 'schedule', expression: 'daily@09:00', actionKey: 'SEND_NOTIFICATION' };
    const requestAutomation = (body: unknown) => json(url, '/studio/v1/automations', { method: 'POST', headers: studioAuth, body: JSON.stringify(body) });
    assert.equal((await requestAutomation({ ...automation, actionKey: 'SEND_EMAIL' })).status, 400);
    assert.equal((await requestAutomation(automation)).status, 200);
    const eventAutomation = { ...automation, key: 'count-notification', trigger: 'event', expression: 'count.submitted' };
    assert.equal((await requestAutomation({ ...eventAutomation, expression: 'inventory.unknown' })).status, 400);
    assert.equal((await requestAutomation({ ...eventAutomation, key: 'low-stock', expression: 'inventory.low_stock' })).status, 200);
    const taskAutomation = { ...eventAutomation, key: 'count-review-task', actionKey: 'CREATE_TASK' };
    assert.equal((await requestAutomation(taskAutomation)).status, 200);
    assert.equal((await requestAutomation(eventAutomation)).status, 200);
    const beforePublish = await json(url, '/api/v1/runtime/config', { headers: { Authorization: `Bearer ${grocery}` } });
    assert.equal(beforePublish.body.runtime.reports.some((entry: { key: string }) => entry.key === reportKey), false);
    assert.equal(beforePublish.body.runtime.reports.some((entry: { key: string }) => entry.key === valuationReport.key), false);
    const published = await json(url, '/studio/v1/publish', { method: 'POST', headers: studioAuth });
    assert.equal(published.status, 200);
    assert.deepEqual(published.body.published.workflows.find((entry: { key: string }) => entry.key === workflow.key), workflow);
    assert.deepEqual(published.body.published.automations.find((entry: { key: string }) => entry.key === automation.key), automation);
    assert.deepEqual(published.body.published.automations.find((entry: { key: string }) => entry.key === eventAutomation.key), eventAutomation);
    assert.deepEqual(published.body.published.automations.find((entry: { key: string }) => entry.key === taskAutomation.key), taskAutomation);

    try {
      assert.ok(published.body.published.fields.some((entry: { fieldKey: string }) => entry.fieldKey === field.key));
      assert.deepEqual(published.body.published.rules.find((entry: { key: string }) => entry.key === rule.key), rule);
      const after = await json(url, '/api/v1/runtime/config', { headers: { Authorization: `Bearer ${grocery}` } });
      assert.equal(after.status, 200);
      assert.equal(after.body.runtime.page.columns.some((entry: { key: string }) => entry.key === columnKey), true);
      assert.equal(after.body.runtime.page.actions.some((action: { key: string }) => action.key === 'export'), false);
      assert.deepEqual(after.body.runtime.mobilePolicy.navigation, ['dashboard', 'stock']);
      const preview = await json(url, '/studio/v1/runtime?role=ADMIN', { headers: studioAuth });
      assert.equal(preview.status, 200);
      assert.equal(preview.body.runtime.version, after.body.runtime.version);
      assert.deepEqual(preview.body.runtime.mobilePolicy, after.body.runtime.mobilePolicy);
      assert.deepEqual(after.body.runtime.reports.find((entry: { key: string }) => entry.key === reportKey), report);
      assert.deepEqual(after.body.runtime.reports.find((entry: { key: string }) => entry.key === valuationReport.key), valuationReport);

      if (storeUser) {
        const storeRuntime = await json(url, '/api/v1/runtime/config', { headers: { Authorization: `Bearer ${storeToken}` } });
        assert.equal(storeRuntime.status, 200);
        assert.equal(storeRuntime.body.runtime.page.columns.some((entry: { key: string }) => entry.key === columnKey), false);
        assert.deepEqual(storeRuntime.body.runtime.reports, []);
      }

      const jaipur = tokenFor('admin@jaipur.local');
      const jaipurRuntime = await json(url, '/api/v1/runtime/config', { headers: { Authorization: `Bearer ${jaipur}` } });
      assert.equal(jaipurRuntime.status, 200);
      assert.equal(jaipurRuntime.body.runtime.companyId, 'company-jaipur');
      assert.equal(jaipurRuntime.body.runtime.page.columns.some((entry: { key: string }) => entry.key === columnKey), false);
      assert.equal(jaipurRuntime.body.runtime.reports.some((entry: { key: string }) => entry.key === reportKey), false);
    } finally {
      const restored = await json(url, '/studio/v1/rollback', {
        method: 'POST',
        headers: studioAuth,
        body: JSON.stringify({ version: previousVersion }),
      });
      assert.equal(restored.status, 200);
      for (const section of ['fields', 'rules', 'reports', 'workflows', 'automations', 'mobilePolicies'] as const) {
        assert.deepEqual(restored.body.published[section], baseline[section], `Rollback must restore ${section}`);
      }
    }
    const rolledBack = await json(url, '/api/v1/runtime/config', { headers: { Authorization: `Bearer ${grocery}` } });
    assert.equal(rolledBack.status, 200);
    for (const section of ['page', 'reports', 'mobilePolicy'] as const) {
      assert.deepEqual(rolledBack.body.runtime[section], before.body.runtime[section], `Runtime must restore ${section}`);
    }
  });
});
