import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyStagingOrigins, verifyStagingReadiness, verifyStagingTarget } from '../../e2e/staging-preflight.js';
import { guardStagingBrowser } from '../../e2e/staging-browser.js';

test('staging browser blocks unexpected API origins and redirects before following them', async () => {
  let routeHandler;
  await guardStagingBrowser({ route: async (_matcher, handler) => { routeHandler = handler; } },
    'https://workspace.example.test', 'https://staging.example.test');
  const run = async (url, { status = 200, method = 'POST', navigation = false } = {}) => {
    const actions = [];
    const route = {
      request: () => ({ url: () => url, method: () => method, isNavigationRequest: () => navigation }),
      abort: async () => { actions.push('abort'); },
      fetch: async (options) => { assert.equal(options.maxRedirects, 0); actions.push('fetch'); return { status: () => status }; },
      fulfill: async () => { actions.push('fulfill'); },
      continue: async () => { actions.push('continue'); },
    };
    await routeHandler(route);
    return actions;
  };
  assert.deepEqual(await run('https://production.example.test/api/v1/auth/login'), ['abort']);
  assert.deepEqual(await run('https://workspace.example.test/api/v1/auth/login'), ['abort']);
  assert.deepEqual(await run('https://staging.example.test/api/v1/auth/login', { status: 307 }), ['fetch', 'abort']);
  assert.deepEqual(await run('https://workspace.example.test/', { method: 'GET', navigation: true, status: 302 }), ['fetch', 'abort']);
  assert.deepEqual(await run('https://staging.example.test/api/v1/auth/login'), ['fetch', 'fulfill']);
  assert.deepEqual(await run('https://staging.example.test/api/v1/items', { method: 'GET', status: 302 }), ['fetch', 'abort']);
  assert.deepEqual(await run('https://staging.example.test/api/v1/events', { method: 'GET' }), ['continue']);
  assert.deepEqual(await run('https://workspace.example.test/assets/app.js', { method: 'GET' }), ['continue']);
});

test('staging preflight verifies the exact release without following redirects or sending credentials', async () => {
  const release = 'abcdef123456';
  const verify = (metadata, status = 200) => verifyStagingTarget('https://staging.example.test', release, async (url, options) => {
    assert.equal(String(url), 'https://staging.example.test/meta');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    return Response.json(metadata, { status });
  });
  const expected = { ok: true, service: 'retail-inventory-api', environment: 'staging', release };
  await verify(expected);
  await assert.rejects(verify({ ...expected, environment: 'production' }), /staging/);
  await assert.rejects(verify({ ...expected, release: '012345abcdef' }), /release/);
  await assert.rejects(verify(expected, 503), /metadata/);
  await assert.rejects(verifyStagingTarget('https://staging.example.test', undefined, () => assert.fail()), /E2E_EXPECTED_RELEASE/);
});

test('hosted staging preflight requires matching database and worker readiness', async () => {
  const release = 'abcdef123456';
  const api = { ok: true, release, persistence: 'database', repository: { ready: true } };
  const worker = { ok: true, release, state: 'ready' };
  const verify = (appStatus = api, workerStatus = worker) => verifyStagingReadiness('https://staging.example.test', release, async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    assert.ok(['/ready', '/ready/worker'].includes(url.pathname));
    return Response.json(url.pathname === '/ready' ? appStatus : workerStatus);
  });
  await verify();
  await assert.rejects(verify({ ...api, persistence: 'memory' }), /\/ready did not/);
  await assert.rejects(verify(api, { ...worker, release: '012345abcdef' }), /\/ready\/worker did not/);
  await assert.rejects(verify(api, { ...worker, state: 'degraded' }), /\/ready\/worker did not/);
});

test('staging verifies the web origin independently before sending credentials', async () => {
  const release = 'abcdef123456';
  const origins = [];
  await assert.rejects(verifyStagingOrigins('https://workspace.example.test', 'https://api.example.test', release, async (url) => {
    origins.push(url.origin);
    return Response.json({
      ok: true,
      service: 'retail-inventory-api',
      environment: url.hostname === 'api.example.test' ? 'staging' : 'production',
      release,
    });
  }), /staging deployment/);
  assert.deepEqual(origins, ['https://api.example.test', 'https://workspace.example.test']);
});
