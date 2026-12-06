import { code39Svg, escapeHtml } from './barcode.js';

export function buildItemLabelDocument({ source, item, lot, locationName }) {
  const code = lot?.lotNo ?? source.code ?? source.id ?? item.itemId;
  const html = `<!doctype html><html><head><title>${escapeHtml(code)}</title><style>@page{size:60mm 35mm;margin:2mm}body{font-family:Arial,sans-serif;margin:0;color:#020617}.label{width:56mm;height:31mm;display:flex;flex-direction:column;justify-content:center}.name{font-size:11px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.meta{display:flex;justify-content:space-between;font-size:8px;color:#475569;margin-top:2px}.barcode{height:15mm;margin-top:2px}.code{text-align:center;font:700 9px monospace;letter-spacing:1px}@media print{button{display:none}}</style></head><body><div class="label"><div class="name">${escapeHtml(source.name ?? item.itemName)}</div><div class="meta"><span>${escapeHtml(source.code ?? source.id)}</span><span>${escapeHtml(lot ? `LOT ${lot.lotNo}` : locationName)}</span></div><div class="barcode">${code39Svg(code)}</div><div class="code">${escapeHtml(code)}</div></div><script>window.onload=()=>window.print()</script></body></html>`;
  return { title: String(code ?? ''), html };
}

export async function buildCartonLabelDocument(transferId, labels) {
  const { toDataURL } = await import('qrcode');
  const pages = await Promise.all(labels.map(async ({ cartonNumber, packageId }) => {
    const qr = await toDataURL(packageId, { scale: 10, margin: 4, errorCorrectionLevel: 'M' });
    return `<section class="label"><h1>Transfer carton ${escapeHtml(cartonNumber)}</h1>
      <p class="reference">Transfer ${escapeHtml(transferId)}</p>
      <img src="${escapeHtml(qr)}" alt="QR code for ${escapeHtml(packageId)}">
      <p class="code">${escapeHtml(packageId)}</p></section>`;
  }));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Replacement carton labels</title>
    <style>
      @page { size: 76mm 50mm; margin: 3mm }
      body { margin: 0; font: 10pt system-ui, sans-serif; color: #000; background: #fff }
      .label { box-sizing: border-box; width: 70mm; height: 44mm; text-align: center; break-after: page }
      .label:last-of-type { break-after: auto }
      h1, p { margin: 0; overflow-wrap: anywhere }
      h1 { font-size: 12pt }
      .reference { white-space: nowrap; overflow: hidden; text-overflow: ellipsis }
      img { display: block; width: 27mm; height: 27mm; margin: 0 auto; image-rendering: pixelated }
      .code { font: 8pt monospace }
      button { margin: 10px; padding: 6px 12px }
      @media print { button { display: none } }
    </style></head><body>
      <button type="button">Print</button>
      ${pages.join('')}
      <script>document.querySelector('button').addEventListener('click', () => window.print())</script>
    </body></html>`;
}

export function buildTransferSlipDocument(transfer, printedAt) {
  const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <title>Transfer ${escapeHtml(transfer.id)}</title>
        <style>
          body { font-family: monospace; margin: 0; padding: 10px; width: 80mm; }
          .header { text-align: center; font-weight: bold; margin-bottom: 10px; }
          .section { margin-bottom: 10px; border-bottom: 1px dashed #000; padding-bottom: 10px; }
          .row { display: flex; justify-content: space-between; font-size: 11px; }
          .label { font-weight: bold; width: 40%; }
          .value { text-align: right; width: 60%; }
          .footer { text-align: center; font-size: 10px; margin-top: 10px; }
          @media print { body { margin: 0; padding: 5px; } }
        </style>
      </head>
      <body>
        <div class="header">STOCK TRANSFER</div>
        <div class="section">
          <div class="row">
            <div class="label">ID:</div>
            <div class="value">${escapeHtml(transfer.id)}</div>
          </div>
          <div class="row">
            <div class="label">Date:</div>
            <div class="value">${escapeHtml(printedAt)}</div>
          </div>
          <div class="row">
            <div class="label">Status:</div>
            <div class="value">${escapeHtml(transfer.status)}</div>
          </div>
        </div>

        <div class="section">
          <div class="row">
            <div class="label">From:</div>
            <div class="value">${escapeHtml(transfer.fromName)}</div>
          </div>
          <div class="row">
            <div class="label">To:</div>
            <div class="value">${escapeHtml(transfer.toName)}</div>
          </div>
          <div class="row">
            <div class="label">Cartons:</div>
            <div class="value">${escapeHtml(transfer.cartonCount || '-')}</div>
          </div>
        </div>

        <div class="section">
          <div class="row">
            <div class="label">Item:</div>
            <div class="value">${escapeHtml(transfer.item)}</div>
          </div>
          <div class="row">
            <div class="label">Qty:</div>
            <div class="value">${escapeHtml(transfer.qty)} units</div>
          </div>
        </div>

        <div class="footer">
          PRINT DATE: ${escapeHtml(printedAt)}<br>
          AUTHORIZED FOR TRANSFER
        </div>
      </body>
      </html>
    `;
  return { title: `Transfer ${transfer.id}`, html };
}
