import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyStagingTarget } from '../../e2e/staging-preflight.js';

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
