'use strict';

const express = require('express');
const QRCode = require('qrcode');
const config = require('../config');
const { db, settings } = require('../db');
const { HttpError, safeEqual, escapeHtml, rupees } = require('../util');
const billing = require('../services/billing');
const payments = require('../services/payments');
const hub = require('../hub');

const router = express.Router();

// ------------------------------------------------------------ the one master QR for every table
const orderUrl = () => `${config.APP_URL}/order`;

router.get('/qr.svg', async (req, res) => {
  const svg = await QRCode.toString(orderUrl(), { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
  res.set({ 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=300' }).send(svg);
});

router.get('/qr.png', async (req, res) => {
  const png = await QRCode.toBuffer(orderUrl(), { errorCorrectionLevel: 'M', margin: 2, width: 1024 });
  res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300' }).send(png);
});

// ------------------------------------------------------------ Razorpay webhook (raw body, signature checked)
router.post('/api/webhooks/razorpay', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  const touched = payments.handleWebhook(body, req.get('x-razorpay-signature'));
  for (const t of touched) {
    hub.emitSession(t.sessionId);
    hub.emitStaff('tables', 'orders', 'bills');
  }
  res.json({ ok: true });
});

// ------------------------------------------------------------ printable receipt / tax invoice
router.get('/r/:id/:token', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, 'Receipt not found');
  const expected = billing.receiptToken(id);
  if (!safeEqual(expected, String(req.params.token))) throw new HttpError(404, 'Receipt not found');
  const b = billing.getBillDetail(id);
  if (!b || b.status === 'VOID') throw new HttpError(404, 'Receipt not found');

  const S = settings.get();
  const when = (iso) =>
    iso ? new Intl.DateTimeFormat('en-IN', { timeZone: S.timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)) : '';
  const e = escapeHtml;
  const row = (l, r, cls = '') => `<tr class="${cls}"><td>${l}</td><td class="r">${r}</td></tr>`;

  const lines = b.lines
    .map((l) => {
      const opts = l.options.length ? `<div class="sub">${e(l.options.map((o) => o.choice).join(', '))}</div>` : '';
      return `<tr><td>${e(l.name)}${opts}<div class="sub">${l.qty} × ${rupees(l.unitPrice)}</div></td><td class="r">${rupees(l.amount)}</td></tr>`;
    })
    .join('');

  const tax = [
    row('Subtotal', rupees(b.subtotal)),
    b.discount > 0 ? row(e(b.discountLabel || 'Discount'), '−' + rupees(b.discount)) : '',
    b.serviceCharge > 0 ? row('Service charge', rupees(b.serviceCharge)) : '',
    b.pricesIncludeTax ? row('Taxable value', rupees(b.taxable)) : '',
    b.cgst + b.sgst > 0 ? row(`CGST @ ${b.gstRate / 2}%`, rupees(b.cgst)) : '',
    b.cgst + b.sgst > 0 ? row(`SGST @ ${b.gstRate / 2}%`, rupees(b.sgst)) : '',
    b.tip > 0 ? row('Tip', rupees(b.tip)) : '',
    b.roundOff !== 0 ? row('Round off', (b.roundOff < 0 ? '−' : '') + rupees(Math.abs(b.roundOff))) : '',
    row('TOTAL', rupees(b.total), 'total'),
  ].join('');

  const pays = b.payments.length
    ? b.payments.map((p) => row(`${e(p.method)}${p.reference ? ' (' + e(p.reference) + ')' : ''}`, rupees(p.amount))).join('')
    : '';

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${b.status === 'PAID' ? 'Tax invoice' : 'Bill'} ${e(b.invoiceNo || '')} - ${e(S.restaurantName)}</title>
<meta name="robots" content="noindex">
<style>
body{font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f4f1ec;margin:0;padding:16px;color:#1f2937}
.sheet{max-width:380px;margin:0 auto;background:#fff;padding:20px;border-radius:10px;box-shadow:0 2px 12px rgba(0,0,0,.08)}
h1{font-size:19px;margin:0 0 2px;text-align:center}.c{text-align:center;color:#6b7280;font-size:12px}
table{width:100%;border-collapse:collapse;margin:8px 0}td{padding:4px 0;vertical-align:top}.r{text-align:right;white-space:nowrap}
.sub{color:#6b7280;font-size:12px}hr{border:0;border-top:1px dashed #cbd5e1;margin:10px 0}
.total td{font-weight:700;font-size:16px;border-top:1px solid #1f2937;padding-top:8px}
.badge{display:inline-block;padding:2px 10px;border-radius:99px;font-size:12px;font-weight:600}
.paid{background:#dcfce7;color:#166534}.due{background:#fef3c7;color:#92400e}
button{display:block;margin:14px auto 0;padding:10px 20px;border:0;border-radius:8px;background:#c2410c;color:#fff;font-size:15px;cursor:pointer}
@media print{body{background:#fff;padding:0}.sheet{box-shadow:none}button{display:none}}
</style></head><body><div class="sheet">
<h1>${e(S.restaurantName)}</h1>
<div class="c">${e(S.address)}${S.phone ? '<br>Tel: ' + e(S.phone) : ''}${S.gstin ? '<br>GSTIN: ' + e(S.gstin) : ''}${S.fssai ? '<br>FSSAI: ' + e(S.fssai) : ''}</div>
<hr>
<div class="c"><b>${b.status === 'PAID' ? 'TAX INVOICE' : 'BILL (payment pending)'}</b></div>
<table>${row('Invoice', e(b.invoiceNo || 'Not yet issued'))}${row('Table', e(b.tableNumber))}${row('Date', e(when(b.paidAt || b.issuedAt)))}</table>
<hr><table>${lines}</table><hr><table>${tax}</table>
${pays ? '<hr><table>' + pays + '</table>' : ''}
<div class="c"><span class="badge ${b.status === 'PAID' ? 'paid' : 'due'}">${b.status === 'PAID' ? 'PAID' : 'DUE ' + rupees(b.remaining)}</span></div>
<hr><div class="c">${e(S.footerNote)}</div>
<button onclick="window.print()">Print / Save as PDF</button>
</div></body></html>`;
  res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' }).type('html').send(html);
});

// ------------------------------------------------------------ health check for hosting platforms
router.get('/healthz', (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.json({ ok: true, time: new Date().toISOString() });
  } catch (_) {
    res.status(503).json({ ok: false });
  }
});

module.exports = router;
