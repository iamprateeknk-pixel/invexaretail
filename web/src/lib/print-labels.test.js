import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCartonLabelDocument, buildItemLabelDocument, buildTransferSlipDocument } from './print-labels.js';

test('replacement cartons print one label per page with embedded QR codes and escaped text', async () => {
  const html = await buildCartonLabelDocument('transfer-<demo>', [
    { cartonNumber: '2', packageId: 'PKG-A' },
    { cartonNumber: '3', packageId: 'PKG-B' },
  ]);
  assert.match(html, /size: 76mm 50mm/);
  assert.match(html, /break-after: page/);
  assert.match(html, /transfer-&lt;demo&gt;/);
  assert.doesNotMatch(html, /transfer-<demo>/);
  const images = [...html.matchAll(/src="(data:image\/png;base64,[^"]+)"/g)].map((match) => match[1]);
  assert.equal(images.length, 2);
  assert.notEqual(images[0], images[1]);
  assert.match(html, /alt="QR code for PKG-A"/);
});

test('item labels print the lot barcode when a lot is selected', () => {
  const label = buildItemLabelDocument({
    source: { id: 'item-1', code: 'SKU-1001', name: 'Rice 5kg' },
    item: { itemId: 'item-1', itemName: 'Rice 5kg' },
    lot: { lotNo: 'LOT-01' },
    locationName: 'Main Store',
  });
  assert.equal(label.title, 'LOT-01');
  assert.match(label.html, /Rice 5kg/);
  assert.match(label.html, /LOT LOT-01/);
  assert.match(label.html, /Barcode LOT-01/);
});

test('transfer slips keep thermal copy without leaking markup', () => {
  const slip = buildTransferSlipDocument({
    id: 'tr-1',
    status: 'PICKED',
    fromName: 'Warehouse',
    toName: 'Main Store',
    cartonCount: 2,
    item: 'Rice <5kg>',
    qty: 8,
  }, '14/09/2026, 18:00:00');
  assert.equal(slip.title, 'Transfer tr-1');
  assert.match(slip.html, /STOCK TRANSFER/);
  assert.match(slip.html, /Rice &lt;5kg&gt;/);
  assert.match(slip.html, /14\/09\/2026, 18:00:00/);
});
