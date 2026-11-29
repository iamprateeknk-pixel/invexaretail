import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { resetAlertSweepForTests, runAlertSweepOnce, type AlertTransport } from './alerting.js';
import { readWorkerHealth, recordWorkerHealth, WORKER_HEALTH_WINDOW_MS } from './worker-health.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;

integration('worker readiness requires fresh progress for the requested release', async () => {
  const release = randomUUID();
  const now = new Date();
  const later = new Date(now.getTime() + WORKER_HEALTH_WINDOW_MS + 1);
  assert.equal((await readWorkerHealth('unknown', now)).state, 'unidentified');
  assert.equal((await readWorkerHealth(release, now)).state, 'missing');
  await recordWorkerHealth(release, now, { outbox: now });
  assert.equal((await readWorkerHealth(release, now)).state, 'degraded');
  await recordWorkerHealth(release, now, { imports: now, automations: now, studioReleases: now });
  assert.equal((await readWorkerHealth(release, now)).state, 'degraded');
  await recordWorkerHealth(release, now, { studioReports: now });
  const healthy = await readWorkerHealth(release, now);
  assert.equal(healthy.state, 'ready');
  assert.equal(healthy.lastSuccess.outbox?.toISOString(), now.toISOString());
  assert.equal((await readWorkerHealth(randomUUID(), now)).state, 'missing');
  assert.equal((await readWorkerHealth(release, later)).state, 'stale');

  await recordWorkerHealth(release, later, { imports: later });
  assert.equal((await readWorkerHealth(release, later)).state, 'degraded');
  await recordWorkerHealth(release, later, { outbox: later, automations: later, studioReleases: later });
  assert.equal((await readWorkerHealth(release, later)).state, 'degraded');
  assert.deepEqual((await readWorkerHealth(release, later)).stalledPolls, ['studioReports']);
  await recordWorkerHealth(release, later, { studioReports: later });
  await recordWorkerHealth(release, now, { outbox: now, imports: now });
  const refreshed = await readWorkerHealth(release, later);
  assert.equal(refreshed.state, 'ready');
  assert.deepEqual(refreshed.stalledPolls, []);
  assert.equal(refreshed.lastSuccess.outbox?.toISOString(), later.toISOString());
  assert.equal(refreshed.lastSuccess.studioReports?.toISOString(), later.toISOString());
  assert.equal(refreshed.heartbeatAt?.toISOString(), later.toISOString());
});

integration('the alert sweep warns on a stalled report poll and resolves it after recovery', async (t) => {
  const release = randomUUID();
  const originalVersion = process.env.APP_VERSION;
  const originalEnvironment = process.env.INVEXA_ENV;
  process.env.APP_VERSION = release;
  delete process.env.INVEXA_ENV;
  t.after(() => {
    if (originalVersion === undefined) delete process.env.APP_VERSION;
    else process.env.APP_VERSION = originalVersion;
    if (originalEnvironment !== undefined) process.env.INVEXA_ENV = originalEnvironment;
    resetAlertSweepForTests();
  });
  t.mock.method(process, 'uptime', () => WORKER_HEALTH_WINDOW_MS / 1_000 + 1);
  const now = new Date();
  await recordWorkerHealth(release, now, {
    outbox: now, imports: now, automations: now, studioReleases: now,
    studioReports: new Date(now.getTime() - WORKER_HEALTH_WINDOW_MS - 1),
  });
  const calls: Parameters<AlertTransport>[0][] = [];
  const transport: AlertTransport = async (payload) => { calls.push(payload); };
  await runAlertSweepOnce(transport);
  assert.ok(calls[0]?.alerts.some(({ key }) => key === 'worker-poll:studioReports'));
  await recordWorkerHealth(release, now, { studioReports: now });
  await runAlertSweepOnce(transport);
  assert.deepEqual(calls[1]?.resolved, ['worker-poll:studioReports']);

  const stoppedRelease = randomUUID();
  process.env.APP_VERSION = stoppedRelease;
  await recordWorkerHealth(stoppedRelease, new Date(now.getTime() - WORKER_HEALTH_WINDOW_MS - 1), {});
  await runAlertSweepOnce(transport);
  assert.deepEqual(calls[2]?.alerts.filter(({ key }) => key.startsWith('worker-')).map(({ key }) => key), ['worker-heartbeat']);
  await recordWorkerHealth(stoppedRelease, now, {
    outbox: now, imports: now, automations: now, studioReleases: now, studioReports: now,
  });
  await runAlertSweepOnce(transport);
  assert.deepEqual(calls[3]?.resolved, ['worker-heartbeat']);
});
