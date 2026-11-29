import assert from 'node:assert/strict';
import test from 'node:test';
import 'global-jsdom/register';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { localDate, shiftDate } from '../../lib/import-center.js';
import { ImportControlCenter } from './ImportControlCenter.jsx';

test('starts on the company reporting day and navigates without overriding its timezone', async (t) => {
  const fetch = globalThis.fetch;
  t.after(() => { cleanup(); globalThis.fetch = fetch; });
  const timezone = 'Pacific/Auckland';
  const today = localDate(new Date(), timezone);
  const previous = shiftDate(today, -1);
  const calls = [];
  globalThis.fetch = async (url) => {
    const target = new URL(url, 'https://workspace.example.test');
    calls.push(target.search);
    const source = { status: 'MISSING', branches: [], unattributedRejectedRows: 0 };
    return { ok: true, json: async () => ({
      date: target.searchParams.get('date') ?? today, timezone, sales: source, purchases: source, checkpoints: [],
    }) };
  };

  render(React.createElement(ImportControlCenter, { token: 'fixture' }));
  const input = screen.getByLabelText('Day');
  await waitFor(() => assert.equal(input.value, today));
  assert.equal(input.max, today);
  assert.ok(screen.getByText(timezone));
  assert.equal(screen.getByRole('button', { name: 'Next day' }).disabled, true);
  const previousDay = screen.getByRole('button', { name: 'Previous day' });
  previousDay.focus();
  assert.equal(document.activeElement, previousDay);
  fireEvent.click(previousDay);
  await waitFor(() => assert.equal(input.value, previous));
  await waitFor(() => assert.deepEqual(calls, ['', `?date=${previous}`]));
});
