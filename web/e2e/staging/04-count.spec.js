import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { currentSection } from '../support.js';
import { apiContext, apiLogin, guardStaging, signInViaUi } from './staging-support.js';

// Golden journey 4 — stock count flow (audit R10).
// An ADMIN can record an ad-hoc count (POST /api/v1/stock-counts);
// operational roles need an assignment first, which is why the staging
// user must be an admin (see README). The count is recorded for exactly
// the book quantity of a stocked lot, so the staging data stays
// variance-free. Re-submitting with the same requestId must NOT create a
// second count: the API answers 200 { duplicate: true } for a replayed
// requestId and returns the original count ID.

guardStaging(test);

test('replay a committed stock count and reject a different quantity for the same request', async ({ page }) => {
  const { token, user } = await apiLogin();
  expect(user.role, 'staging user must be ADMIN for ad-hoc counts (operational roles need assignments)').toBe('ADMIN');
  const api = await apiContext(token);
  try {
    const locationId = process.env.E2E_COUNT_LOCATION;
    test.skip(!locationId, 'Set E2E_COUNT_LOCATION to a dedicated staging count fixture.');
    const listCounts = async () => {
      const response = await api.get('/api/v1/counts');
      expect(response.status()).toBe(200);
      return (await response.json()).counts;
    };
    const pending = new Set((await listCounts()).filter((count) =>
      count.locationId === locationId && count.submittedBy === user.id && count.status === 'PENDING_REVIEW',
    ).map(({ lotId }) => lotId));
    const stock = await api.get(`/api/v1/stock/${encodeURIComponent(locationId)}`);
    expect(stock.status()).toBe(200);
    const catalog = await api.get('/api/v1/items');
    expect(catalog.status()).toBe(200);
    const { items } = await catalog.json();
    const lots = new Map(items.flatMap((item) => (item.lots ?? []).map((lot) => [lot.id, lot.lotNo])));
    const row = (await stock.json()).items.find((entry) => Number(entry.bookQuantity) > 0 &&
      lots.get(entry.lotId) && !pending.has(entry.lotId));
    expect(row, 'The dedicated location needs a stocked lot without a pending count by this admin').toBeTruthy();
    const requestId = randomUUID();

    const payload = {
      itemId: row.itemId,
      locationId,
      lotNo: lots.get(row.lotId),
      physicalQuantity: Number(row.bookQuantity),
      requestId,
    };
    const submit = (data) => api.post('/api/v1/stock-counts', { data, headers: { 'X-Mutation-Id': requestId } });
    const first = await submit(payload);
    const firstBody = await first.json().catch(() => ({}));
    expect(first.status(), 'Create a fresh count').toBe(201);
    expect(firstBody.count?.id).toBeTruthy();
    expect(firstBody.count.lotId).toBe(row.lotId);
    test.info().annotations.push({ type: 'count-id', description: firstBody.count.id });

    const replay = await submit(payload);
    const replayBody = await replay.json().catch(() => ({}));
    expect(replay.status(), 'Replay returns the committed business receipt').toBe(200);
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.count.id).toBe(firstBody.count.id);

    const changed = await submit({ ...payload, physicalQuantity: payload.physicalQuantity + 1 });
    expect(changed.status(), 'The same request ID cannot submit a different quantity').toBe(409);
    const saved = (await listCounts()).filter((count) => count.requestId === requestId);
    expect(saved.map(({ id }) => id)).toEqual([firstBody.count.id]);
  } finally {
    await api.dispose();
  }

  await signInViaUi(page);
  const rail = page.getByRole('navigation', { name: 'Primary navigation' });
  await rail.getByRole('button', { name: 'Stock counts' }).click();
  await expect.poll(() => currentSection(page)).toBe('counts');
  await expect(rail.getByRole('button', { name: 'Stock counts' })).toHaveAttribute('aria-current', 'page');
});
