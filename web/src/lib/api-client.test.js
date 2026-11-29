import assert from 'node:assert/strict';
import test from 'node:test';
import { apiRequest, refreshSessionAccessToken } from './api-client.js';
import { clearPersistedSession, readPersistedSession, writePersistedSession } from './session.js';

test('session refresh and request retry stay with the account that started them', async (t) => {
  const previousFetch = globalThis.fetch;
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const entries = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key) => entries.get(key), setItem: (key, value) => entries.set(key, value), removeItem: (key) => entries.delete(key) },
  });
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else delete globalThis.localStorage;
  });

  const original = { token: 'original', user: { id: 'operator-a', companyId: 'company-a' } };
  const newer = { token: 'newer', user: { id: 'operator-b', companyId: 'company-b' } };
  for (const replacement of [null, newer]) {
    writePersistedSession(original);
    let finish;
    globalThis.fetch = () => new Promise((resolve) => { finish = resolve; });
    const pending = refreshSessionAccessToken();
    if (replacement) writePersistedSession(replacement);
    else clearPersistedSession();
    finish(Response.json({ token: 'late-refresh', user: original.user }));
    assert.equal(await pending, null);
    assert.deepEqual(readPersistedSession(), replacement);
  }

  globalThis.fetch = async () => Response.json({ token: 'refreshed', user: newer.user });
  assert.equal(await refreshSessionAccessToken(), 'refreshed');
  assert.deepEqual(readPersistedSession(), { ...newer, token: 'refreshed' });

  for (const user of [original.user, { ...newer.user, companyId: original.user.companyId }]) {
    globalThis.fetch = async () => Response.json({ token: 'different-session', user });
    assert.equal(await refreshSessionAccessToken(), null);
    assert.deepEqual(readPersistedSession(), { ...newer, token: 'refreshed' });
  }

  globalThis.fetch = async () => new Response(null, { status: 503 });
  await assert.rejects(refreshSessionAccessToken(), { status: 503 });
  assert.deepEqual(readPersistedSession(), { ...newer, token: 'refreshed' });

  writePersistedSession(original);
  const calls = [];
  let rejectOriginal;
  globalThis.fetch = (url) => {
    calls.push(url);
    if (calls.length === 1) return new Promise((resolve) => { rejectOriginal = resolve; });
    return Promise.resolve(Response.json({ token: 'newer-refresh', user: newer.user }));
  };
  const mutation = apiRequest('/api/v1/counts', { method: 'POST', headers: { Authorization: `Bearer ${original.token}` } });
  writePersistedSession(newer);
  rejectOriginal(Response.json({ error: 'Session expired' }, { status: 401 }));
  await assert.rejects(mutation, { status: 401 });
  assert.deepEqual(calls, ['/api/v1/counts']);

  let submits = 0;
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/refresh-token')) return Response.json({ token: 'rotated', user: newer.user });
    assert.equal(options.headers['X-Mutation-Id'], 'count-command');
    submits += 1;
    if (submits === 1) return Response.json({ error: 'Session expired' }, { status: 401 });
    assert.equal(options.headers.Authorization, 'Bearer rotated');
    return Response.json({ saved: true });
  };
  assert.deepEqual(await apiRequest('/api/v1/counts', {
    method: 'POST', headers: { Authorization: `Bearer ${newer.token}`, 'X-Mutation-Id': 'count-command' },
  }), { saved: true });
  assert.equal(submits, 2);
});
