import assert from 'node:assert/strict';
import test from 'node:test';
import { refreshSessionAccessToken } from './api-client.js';
import { clearPersistedSession, readPersistedSession, writePersistedSession } from './session.js';

test('a delayed refresh cannot restore a signed-out account or replace a newer sign-in', async (t) => {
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

  const original = { token: 'original', user: { id: 'operator-a' } };
  const newer = { token: 'newer', user: { id: 'operator-b' } };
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
});
