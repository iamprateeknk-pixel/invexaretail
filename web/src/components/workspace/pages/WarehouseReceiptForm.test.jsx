import assert from 'node:assert/strict';
import test from 'node:test';
import 'global-jsdom/register';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WarehouseReceiptForm } from './WarehouseReceiptForm.jsx';

test('receiving starts blank and failed QC stays explicit through a retry', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 1) return Response.json({ error: 'Attach evidence.' }, { status: 400 });
    return Response.json({ receipt: { receivedQty: 0, damagedQty: 2, shortageQty: 0, excessQty: 0, status: 'PARTIAL_RECEIVED' } });
  });
  const data = { revision: 'revision-1', canReceive: true, lines: [
    { lineId: 'line-1', itemId: 'item-1', lotId: 'lot-1', item: 'Flour', code: 'F1', lot: 'L1', remaining: 2,
      qc: { templateId: 'qc-1', templateVersion: '2026-12-01T00:00:00.000Z', checks: [{ key: 'SEAL', label: 'Seal intact' }] } },
  ] };
  try {
    render(<WarehouseReceiptForm data={data} token="fixture" transferId="transfer-1" onSaved={() => {}} />);
    const input = screen.getByLabelText('Good stock');
    input.focus();
    assert.equal(document.activeElement, input);
    assert.equal(input.value, '');
    const post = screen.getByRole('button', { name: 'Post receipt' });
    assert.equal(post.disabled, true);
    fireEvent.change(input, { target: { value: '2' } });
    assert.equal(post.disabled, true);
    fireEvent.change(screen.getByLabelText('Seal intact'), { target: { value: 'FAIL' } });
    assert.match(screen.getByRole('status').textContent, /quarantine/i);
    fireEvent.click(post);
    await waitFor(() => assert.equal(screen.getByRole('alert').textContent, 'Attach evidence.'));
    fireEvent.click(post);
    await waitFor(() => assert.ok(screen.getByText(/Receipt saved/)));
    assert.equal(calls[0].requestId, calls[1].requestId);
    assert.deepEqual(calls[1].qcInspections[0].results, { SEAL: 'FAIL' });
  } finally {
    cleanup();
  }
});
