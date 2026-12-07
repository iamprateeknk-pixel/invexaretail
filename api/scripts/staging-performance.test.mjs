import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runStagingPerformance } from './staging-performance.mjs';

const release = '012345abcdef';
const token = (id, companyId = 'fixture-company') => [
  'fixture', Buffer.from(JSON.stringify({ userId: id, companyId, tokenType: 'access', exp: 4102444800 })).toString('base64url'), 'signature',
].join('.');
const roster = Array.from({ length: 100 }, (_, index) => ({
  accessToken: token('operator-' + index),
  locationId: 'store-' + (index % 6),
}));
const locations = Array.from({ length: 6 }, (_, index) => ({ id: 'store-' + index, type: 'store' }));
const reportRequest = (override) => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname;
    const auth = options.headers?.Authorization;
    calls.push({ path, auth, method: options.method ?? 'GET' });
    const overridden = override?.({ path, auth });
    if (overridden) return overridden;
    if (path === '/meta') return Response.json({ ok: true, release, service: 'retail-inventory-api', environment: 'staging' });
    if (path === '/ready') return Response.json({ ok: true, release, persistence: 'database', repository: { ready: true } });
    if (path === '/ready/worker') return Response.json({ ok: true, release, state: 'ready' });
    if (path === '/api/v1/items/version') return Response.json({ version: '20000.1.40000.1' });
    if (path === '/api/v1/workspace/bootstrap') return Response.json({ role: 'STORE_USER', locations });
    if (path === '/api/v1/items/search') return Response.json({ items: [{ id: 'sku' }], nextCursor: 'cursor' });
    if (path.startsWith('/api/v1/count-workspace/')) return Response.json({ items: [], assignments: [], counts: [] });
    throw Error('Unexpected fixture path ' + path);
  };
  return { calls, fetchImpl };
};

const run = (fetchImpl, overrides = {}) => runStagingPerformance({
  apiUrl: 'https://staging.example.test', release, roster, fetchImpl, wait: async () => {}, ...overrides,
});

test('measures the read paths of 100 authenticated fixture actors at six stores', async () => {
  const { calls, fetchImpl } = reportRequest();
  const summary = await run(fetchImpl);
  assert.equal(summary.passed, true);
  assert.equal(summary.actors, 100);
  assert.equal(summary.stores, 6);
  assert.equal(summary.catalogueItems, 20000);
  assert.deepEqual(summary.endpoints.map(({ name, requests, coveredActors }) => [name, requests, coveredActors]), [
    ['workspace-bootstrap', 100, 100], ['item-search', 100, 100], ['blind-count-workspace', 100, 100],
  ]);
  assert.equal(new Set(calls.filter((call) => call.path === '/api/v1/items/search').map((call) => call.auth)).size, 100);
  assert.ok(calls.every(({ method }) => method === 'GET'));
  assert.doesNotMatch(JSON.stringify(summary), /operator-|signature|fixture-company|store-[0-5]/);
});

test('rejects repeated actors, wrong scope and undersized fixtures', async () => {
  const { calls, fetchImpl } = reportRequest();
  const duplicate = roster.map((actor, index) => index === 1 ? { ...actor, accessToken: roster[0].accessToken + '-renewed' } : actor);
  await assert.rejects(run(fetchImpl, { roster: duplicate }), /distinct/);
  assert.equal(calls.length, 0);
  const undersized = reportRequest(({ path }) => path === '/api/v1/items/version' ? Response.json({ version: '20.1.40.1' }) : null);
  await assert.rejects(run(undersized.fetchImpl), /20,000/);
  const wrongStore = reportRequest(({ path }) => path === '/api/v1/workspace/bootstrap' ? Response.json({ role: 'STORE_USER', locations: [] }) : null);
  await assert.rejects(run(wrongStore.fetchImpl), /store access/);
  assert.equal(wrongStore.calls.some(({ path }) => path === '/api/v1/items/search'), false);
});

test('aborts a throttled or non-staging run and never sends fixture credentials to production', async () => {
  const nonStaging = reportRequest(({ path }) => path === '/meta' ? Response.json({ ok: true, release, service: 'retail-inventory-api', environment: 'production' }) : null);
  await assert.rejects(run(nonStaging.fetchImpl), /staging deployment/);
  assert.equal(nonStaging.calls.some(({ auth }) => auth), false);
  const throttled = reportRequest(({ path }) => path === '/api/v1/items/search' ? new Response('', { status: 429 }) : null);
  await assert.rejects(run(throttled.fetchImpl), /rate limit/);
  assert.equal(throttled.calls.some(({ path }) => path.startsWith('/api/v1/count-workspace/')), false);
});


test('reports covered actors but fails a read path over the latency budget', async () => {
  const { fetchImpl } = reportRequest();
  const summary = await run(async (url, options) => {
    if (new URL(url).pathname === '/api/v1/items/search') await delay(520);
    return fetchImpl(url, options);
  });
  const slow = summary.endpoints.find(({ name }) => name === 'item-search');
  assert.equal(slow.coveredActors, 100);
  assert.ok(slow.p95 > 500);
  assert.equal(summary.passed, false);
});


test('rejects evidence when staging changes release during the run', async () => {
  let metadataReads = 0;
  const { fetchImpl } = reportRequest(({ path }) => path === '/meta' && ++metadataReads === 2
    ? Response.json({ ok: true, release: 'fedcba654321', service: 'retail-inventory-api', environment: 'staging' })
    : null);
  await assert.rejects(run(fetchImpl), /release does not match/);
});
