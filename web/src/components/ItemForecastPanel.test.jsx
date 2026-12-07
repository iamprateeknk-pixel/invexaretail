import assert from 'node:assert/strict';
import test from 'node:test';
import 'global-jsdom/register';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import ItemForecastPanel from './ItemForecastPanel.jsx';

test('the forecast ignores obsolete location responses and explains incomplete history', async (t) => {
  t.mock.property(globalThis, 'CustomEvent', window.CustomEvent);
  const requests = new Map();
  t.mock.method(globalThis, 'fetch', (url, options) => new Promise((resolve) => {
    requests.set(new URL(url, 'https://fixture.example').searchParams.get('locationId'), { resolve, signal: options.signal });
  }));
  const panel = (id) => <ItemForecastPanel item={{ id: 'rice', name: 'Rice' }} token="fixture" locationId={id} role="AUDITOR" onClose={() => {}} />;
  try {
    const view = render(panel('old'));
    await waitFor(() => assert.ok(requests.has('old')));
    view.rerender(panel('new'));
    await waitFor(() => assert.ok(requests.has('new')));
    assert.equal(requests.get('old').signal.aborted, true);
    requests.get('new').resolve(Response.json({
      onHand: 18, suggestion: null, forecastMethod: 'MOVING_AVERAGE', historyThrough: '2026-12-01', stockoutDaysExcluded: 3,
      variabilityClass: 'Z', forecastValidation: { reason: 'HISTORY_INCOMPLETE', holdout: null },
    }));
    await screen.findByText('Sales history reached its read limit. The order suggestion is unavailable.');
    requests.get('old').resolve(Response.json({ onHand: 999, suggestion: { suggestedOrderQty: 500 } }));
    await waitFor(() => assert.ok(screen.getByText('18')));
    assert.equal(screen.queryByText('999'), null);
    assert.equal(screen.queryByText('Suggested order qty'), null);
  } finally {
    await act(async () => {
      cleanup();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
});
