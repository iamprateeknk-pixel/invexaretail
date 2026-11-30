import assert from 'node:assert/strict';
import test from 'node:test';
import 'global-jsdom/register';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { MobileSection } from './MobileSection.jsx';

test('checks the selected published policy without submitting a stock mutation', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { cleanup(); globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: new URL(url, 'https://studio.example.test'), options });
    return { ok: true, json: async () => ({ runtime: {
      version: 7,
      mobilePolicy: { role: 'STORE_USER', offlineMaxHours: 4, navigation: ['stock', 'counts'], syncScope: ['counts'] },
    } }) };
  };
  render(React.createElement(MobileSection, { draft: { mobilePolicies: [] }, controlToken: 'company-session' }));
  fireEvent.change(screen.getByLabelText('Mobile role'), { target: { value: 'STORE_USER' } });
  const button = screen.getByRole('button', { name: 'Check published policy' });
  button.focus();
  assert.equal(document.activeElement, button);
  fireEvent.click(button);
  const details = await screen.findByText('Published version 7');
  assert.ok(details);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, '/studio/v1/runtime');
  assert.equal(calls[0].url.searchParams.get('role'), 'STORE_USER');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer company-session');
  assert.ok(screen.getByText(/Offline window: 4 hours/));
  assert.ok(screen.getByText('Screens: Stock, Stock counts'));
  assert.ok(screen.getByText('Available offline: Stock counts'));
});
