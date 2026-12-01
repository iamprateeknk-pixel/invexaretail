import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { prisma } from '../lib/db.js';
import { createEnhancedUser } from '../lib/enterprise-repository.js';
import { generateJWT } from '../lib/otp-auth.js';
import eventsRouter from './events.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;

integration('SSE catch-up passes a page of hidden events and only advertises a visible cursor', async () => {
  const companyId = randomUUID();
  const locationId = randomUUID();
  const hiddenLocationId = randomUUID();
  const userId = randomUUID();
  createEnhancedUser({ id: userId, companyId, email: `${userId}@example.test`, name: 'Event reader', role: 'STORE_USER',
    locationIds: [locationId], branchIds: [], passwordHash: 'x', status: 'active' });
  const baseline = await prisma.domainEventOutbox.create({ data: { companyId, topic: 'stock.changed', locationIds: [locationId] } });
  await prisma.domainEventOutbox.createMany({ data: Array.from({ length: 501 }, () => ({
    companyId, topic: 'stock.changed', locationIds: [hiddenLocationId], requestId: 'hidden-location',
  })) });
  await prisma.domainEventOutbox.create({ data: { companyId, topic: 'permission.changed', requestId: 'company-wide' } });
  const visible = await prisma.domainEventOutbox.create({ data: { companyId, topic: 'stock.changed', locationIds: [locationId], requestId: 'visible-location' } });
  await prisma.domainEventOutbox.create({ data: { companyId, topic: 'stock.changed', locationIds: [hiddenLocationId], requestId: 'hidden-location-tail' } });
  await prisma.domainEventOutbox.create({ data: { companyId: randomUUID(), topic: 'stock.changed', locationIds: [locationId], requestId: 'foreign-company' } });

  const app = express();
  app.use('/api/v1', eventsRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/events`, {
      headers: { Authorization: `Bearer ${generateJWT(userId, companyId)}`, 'Last-Event-ID': String(baseline.id) },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let stream = '';
    while (!stream.includes('visible-location')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      stream += decoder.decode(value, { stream: true });
    }
    assert.match(stream, new RegExp(`"latestEventId":${visible.id}[,}]`));
    assert.match(stream, /company-wide/);
    assert.doesNotMatch(stream, /hidden-location|foreign-company/);

    // Hold initialization on the outbox read. Headers are already sent,
    // so the client can disconnect while the stream is still starting.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE "DomainEventOutbox" IN ACCESS EXCLUSIVE MODE`;
      const pending = Array.from({ length: 4 }, () => new AbortController());
      const connect = (signal: AbortSignal) => fetch(`http://127.0.0.1:${address.port}/api/v1/events`, {
        headers: { Authorization: `Bearer ${generateJWT(userId, companyId)}` }, signal,
      });
      try {
        const open = await Promise.all(pending.map((connection) => connect(connection.signal)));
        assert.ok(open.every((connection) => connection.status === 200));
        assert.equal((await connect(controller.signal)).status, 429);
        pending.forEach((connection) => connection.abort());

        let reconnected = false;
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const next = new AbortController();
          try {
            const result = await connect(AbortSignal.any([next.signal, controller.signal]));
            if (result.status === 200) { reconnected = true; break; }
            assert.equal(result.status, 429);
            await delay(25);
          } finally {
            next.abort();
          }
        }
        assert.equal(reconnected, true, 'a disconnect releases the stream slot before the blocked read finishes');
      } finally {
        pending.forEach((connection) => connection.abort());
      }
    });
  } finally {
    clearTimeout(timer);
    controller.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
