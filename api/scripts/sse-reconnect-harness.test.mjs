import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkRecovery, distributeStreams, itemEventRequestId, parseSseText, parseUsers, summarizeSamples } from './sse-reconnect-harness.mjs';

test('the CLI leaves a non-staging API after metadata without submitting credentials', async (t) => {
  const requests = [];
  const release = '012345abcdef';
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'retail-inventory-api', environment: 'production', release }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const script = fileURLToPath(new URL('./sse-reconnect-harness.mjs', import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [script], {
    env: { ...process.env, API_URL: `http://127.0.0.1:${server.address().port}`, E2E_EXPECTED_RELEASE: release, LOAD_USERS: 'demo@example.test:demo' },
    timeout: 10_000,
  }), /did not identify itself as an Invexa staging deployment/);
  assert.deepEqual(requests, ['GET /meta']);
});

// Unit coverage for the harness's pure helpers only — the live behaviour
// (streams, replay, pollers) is staging evidence and runs via
// `npm run load:sse`, never in CI.

test('parseSseText splits complete frames and keeps the partial rest', () => {
  const { frames, rest } = parseSseText('id: 7\nevent: item.changed\ndata: {"id":7}\n\n: ping\n\nevent: hel');
  assert.equal(frames.length, 2);
  assert.equal(frames[0].id, '7');
  assert.equal(frames[0].event, 'item.changed');
  assert.equal(frames[0].data, '{"id":7}');
  assert.equal(frames[1].comment, true);
  assert.equal(rest, 'event: hel');
});

test('parseSseText reads the hello frame the server sends first', () => {
  const { frames } = parseSseText('retry: 3000\n\nevent: hello\ndata: {"epoch":"e1","latestEventId":3}\n\n');
  assert.equal(frames[1].event, 'hello');
  assert.equal(JSON.parse(frames[1].data).latestEventId, 3);
});

test('an item event must carry the probe request ID to count as evidence', () => {
  assert.equal(itemEventRequestId({ event: 'item.changed', data: '{"requestId":"probe"}' }), 'probe');
  assert.equal(itemEventRequestId({ event: 'stock.changed', data: '{"requestId":"probe"}' }), undefined);
  assert.equal(itemEventRequestId({ event: 'item.changed', data: '{"id":7}' }), undefined);
  assert.equal(itemEventRequestId({ event: 'item.changed', data: 'invalid' }), undefined);
});

test('recovery requires a live event and replay or reset on every stream', () => {
  const complete = { delivered: 2, reconnected: 2, recovered: 2, subscribers: 2 };
  assert.deepEqual(checkRecovery(complete), []);
  assert.equal(checkRecovery({ ...complete, delivered: 1 }).length, 1);
  assert.equal(checkRecovery({ ...complete, reconnected: 1, recovered: 1 }).length, 2);
  assert.deepEqual(checkRecovery({ ...complete, heartbeatStreams: 2 }), []);
  assert.match(checkRecovery({ ...complete, heartbeatStreams: 1 })[0], /Heartbeat reached 1\/2/);
});

test('distributeStreams respects the 5-per-user server cap', () => {
  assert.deepEqual(distributeStreams(5, 1), { counts: [5], dropped: 0 });
  assert.deepEqual(distributeStreams(8, 1), { counts: [5], dropped: 3 });
  assert.deepEqual(distributeStreams(7, 2), { counts: [4, 3], dropped: 0 });
  assert.deepEqual(distributeStreams(12, 2), { counts: [5, 5], dropped: 2 });
});

test('parseUsers reads LOAD_USERS pairs and the single-user fallback', () => {
  assert.deepEqual(parseUsers({ LOAD_USERS: 'a@x:p1, b@x:p:2' }), [
    { email: 'a@x', password: 'p1' },
    { email: 'b@x', password: 'p:2' },
  ]);
  assert.deepEqual(parseUsers({ LOAD_EMAIL: 'a@x', LOAD_PASSWORD: 'pw' }), [{ email: 'a@x', password: 'pw' }]);
  assert.deepEqual(parseUsers({
    LOAD_EMAIL: 'admin@example.test', LOAD_PASSWORD: 'first,password:1',
    LOAD_SECOND_EMAIL: 'picker@example.test', LOAD_SECOND_PASSWORD: 'second,password:2',
  }), [
    { email: 'admin@example.test', password: 'first,password:1' },
    { email: 'picker@example.test', password: 'second,password:2' },
  ]);
  assert.throws(() => parseUsers({ LOAD_EMAIL: 'a@x', LOAD_PASSWORD: 'pw', LOAD_SECOND_EMAIL: 'b@x' }), /second staging account/i);
  assert.deepEqual(parseUsers({}), []);
});

test('summarizeSamples reports error rate and percentiles over ok samples', () => {
  const summary = summarizeSamples([
    { ok: true, ms: 10 }, { ok: true, ms: 20 }, { ok: true, ms: 30 }, { ok: false, ms: 5 },
  ]);
  assert.equal(summary.samples, 4);
  assert.equal(summary.errors, 1);
  assert.equal(summary.errorRate, 0.25);
  assert.equal(summary.p50, 20);
  assert.equal(summary.max, 30);
});
