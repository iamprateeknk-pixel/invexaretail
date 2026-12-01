import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { verifyLoadTarget, percentile, summarize } from './load-test.mjs';

test('load targets require loopback or an exact verified HTTPS staging release', async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ok: true, service: 'retail-inventory-api', environment: 'production', release: '012345abcdef' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const loopback = `http://127.0.0.1:${server.address().port}`;
  await verifyLoadTarget(loopback);
  await assert.rejects(verifyLoadTarget(loopback, '012345abcdef'), /did not identify itself as an Invexa staging deployment/);
  await assert.rejects(verifyLoadTarget('http://api.example.test', '012345abcdef'), /HTTPS/);
  await assert.rejects(verifyLoadTarget('https://api.example.test'), /E2E_EXPECTED_RELEASE/);
  await assert.rejects(verifyLoadTarget(`${loopback}/not-an-origin`), /origin/);
});

test('the CLI writes measured endpoint results without credentials', async (t) => {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(request.method === 'POST' ? '{"token":"test-bearer-token"}' : '{"items":[]}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const folder = await mkdtemp(join(tmpdir(), 'invexa-load-'));
  const output = join(folder, 'summary.json');
  t.after(async () => {
    await unlink(output).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(folder);
  });
  const path = '/api/v1/items/search?limit=25';
  await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./load-test.mjs', import.meta.url)), '--duration', '0.15',
    '--concurrency', '1', '--path', path, '--out', output,
  ], { env: {
    ...process.env, API_URL: `http://127.0.0.1:${server.address().port}`,
    E2E_EXPECTED_RELEASE: '', LOAD_PASSWORD: 'test-fixture-password',
  }, timeout: 10_000 });
  const raw = await readFile(output, 'utf8');
  const { passed, endpoints } = JSON.parse(raw);
  assert.equal(passed, true);
  assert.equal(endpoints[0].path, path);
  assert.ok(endpoints[0].requests > 0);
  assert.doesNotMatch(raw, /test-fixture-password|test-bearer-token/);
});

test('percentile uses the nearest-rank method', () => {
  const sorted = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  assert.equal(percentile(sorted, 50), 50);
  assert.equal(percentile(sorted, 95), 100);
  assert.equal(percentile(sorted, 99), 100);
  assert.equal(percentile([], 95), 0);
});

test('summarize counts errors separately and excludes them from latency', () => {
  const samples = [
    { ok: true, ms: 10 }, { ok: true, ms: 20 }, { ok: true, ms: 30 }, { ok: true, ms: 40 },
    { ok: false, ms: 5000 },
  ];
  const result = summarize(samples, 1000);
  assert.equal(result.requests, 5);
  assert.equal(result.errors, 1);
  assert.equal(result.errorRate, 0.2);
  assert.equal(result.rps, 5);
  assert.equal(result.max, 40, 'a failed request must not distort latency');
});
