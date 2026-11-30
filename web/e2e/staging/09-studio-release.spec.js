import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiContext, apiLogin, guardStaging } from './staging-support.js';

guardStaging(test);

test('Control Studio publishes a reviewed draft and restores the previous company runtime', async () => {
  const { E2E_CONTROL_EMAIL, E2E_CONTROL_PASSWORD, E2E_STUDIO_COMPANY_ID,
    E2E_SECOND_COMPANY_EMAIL, E2E_SECOND_COMPANY_PASSWORD } = process.env;
  test.skip(!(E2E_CONTROL_EMAIL && E2E_CONTROL_PASSWORD && E2E_STUDIO_COMPANY_ID &&
    E2E_SECOND_COMPANY_EMAIL && E2E_SECOND_COMPANY_PASSWORD), 'Configure the dedicated Studio company and review accounts.');
  const primary = await apiLogin();
  const reviewer = await apiLogin(E2E_SECOND_COMPANY_EMAIL, E2E_SECOND_COMPANY_PASSWORD);
  expect(reviewer.user.companyId).toBe(E2E_STUDIO_COMPANY_ID);
  expect(primary.user.companyId).toBeTruthy();
  expect(primary.user.companyId).not.toBe(reviewer.user.companyId);
  expect(reviewer.user.role).toBe('ADMIN');

  const clients = [];
  const open = async (token) => {
    const client = await apiContext(token);
    clients.push(client);
    return client;
  };
  const call = async (client, method, path, data) => {
    const response = await client[method](path, { data });
    expect(response.status(), `${method.toUpperCase()} ${path}`).toBe(200);
    return response.json();
  };
  try {
    const anonymous = await open();
    const response = await anonymous.post('/control/v1/auth/login', { data: { email: E2E_CONTROL_EMAIL, password: E2E_CONTROL_PASSWORD } });
    expect(response.status(), 'Control Studio sign-in').toBe(200);
    const platform = await open((await response.json()).token);
    const lock = await call(platform, 'post', '/control/v1/sessions/select-company', { companyId: reviewer.user.companyId });
    const studio = await open(lock.token);
    const workspace = await open(reviewer.token);
    const outside = await open(primary.token);
    const runtime = async (client) => (await call(client, 'get', '/api/v1/runtime/config')).runtime;
    const before = await runtime(workspace);
    const other = await runtime(outside);
    const { active } = await call(studio, 'get', '/studio/v1/versions');
    expect(active?.id).toBeTruthy();
    expect(active.version).toBe(before.version);
    const { draft, diff } = await call(studio, 'get', '/studio/v1/draft');
    expect(diff, 'Use a dedicated Studio company without unrelated draft edits').toEqual([]);
    expect(draft.releaseReview ?? null).toBeNull();
    expect(draft.releaseSchedule ?? null).toBeNull();
    const previewDraft = async () => (await call(studio, 'post', '/studio/v1/preview', { role: 'ADMIN', device: 'desktop' })).preview;
    expect((await previewDraft()).releaseReview.required, 'Enable required release reviews in staging').toBe(true);

    const key = `staging_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const report = { key, name: 'Staging dispatch report', entity: 'transfers', columns: ['status', 'to'], filters: { status: 'DISPATCHED' } };
    let published;
    try {
      await call(studio, 'post', '/studio/v1/reports', report);
      expect((await runtime(workspace)).reports.some((entry) => entry.key === key)).toBe(false);
      const { draftRevision } = await previewDraft();
      const { review } = await call(studio, 'post', '/studio/v1/release-review', { draftRevision, reviewerId: reviewer.user.id });
      const assigned = (await call(workspace, 'get', '/api/v1/studio-release-review')).review;
      expect(assigned.id).toBe(review.id);
      expect(assigned.changes.map((change) => change.area), 'The review must contain only this fixture change').toEqual(['Reports']);
      const [reportChange] = assigned.changes;
      expect(reportChange.after.filter((entry) => entry.key !== key)).toEqual(reportChange.before);
      await call(workspace, 'post', '/api/v1/studio-release-review', { reviewId: review.id, revision: draftRevision });
      ({ published } = await call(studio, 'post', '/studio/v1/publish', { draftRevision, reviewId: review.id }));
      const after = await runtime(workspace);
      expect(after.version).toBe(published.version);
      expect(after.reports.find((entry) => entry.key === key)).toMatchObject(report);
      expect(await runtime(outside)).toEqual(other);
    } finally {
      if (published) {
        await call(studio, 'post', '/studio/v1/rollback', {
          version: active.version, targetVersionId: active.id, expectedActiveVersionId: published.id, reason: 'Restore the staging journey baseline',
        });
      }
      const currentDraft = (await call(studio, 'get', '/studio/v1/draft')).draft;
      if (currentDraft.reports.some((entry) => entry.key === key)) {
        await call(studio, 'delete', `/studio/v1/reports/${encodeURIComponent(key)}`);
      }
    }
    const restored = await runtime(workspace);
    for (const section of ['page', 'reports', 'mobilePolicy']) expect(restored[section]).toEqual(before[section]);
    expect(await runtime(outside)).toEqual(other);
  } finally {
    await Promise.all(clients.map((client) => client.dispose()));
  }
});
