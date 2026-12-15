'use strict';

const crypto = require('crypto');
const config = require('../config');
const { db, audit } = require('../db');
const { HttpError, nowIso, safeEqual, randomToken } = require('../util');
const billing = require('./billing');

const rz = config.razorpay;

/** 'razorpay' | 'demo' | 'off' */
function paymentMode() {
  if (rz.enabled) return 'razorpay';
  if (config.ALLOW_DEMO_PAYMENTS) return 'demo';
  return 'off';
}

async function rzpRequest(method, path, body) {
  const auth = Buffer.from(`${rz.keyId}:${rz.keySecret}`).toString('base64');
  let res;
  try {
    res = await fetch(`${rz.apiBase}${path}`, {
      method,
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new HttpError(502, 'The payment gateway could not be reached. Please try again or pay at the counter.', 'GATEWAY_DOWN');
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {
    /* leave null */
  }
  if (!res.ok) {
    const desc = json && json.error && json.error.description ? json.error.description : 'Payment gateway error';
    throw new HttpError(502, desc, 'GATEWAY_ERROR');
  }
  return json;
}

const METHOD_MAP = { upi: 'UPI', card: 'CARD', netbanking: 'NETBANKING', wallet: 'WALLET' };
const mapMethod = (m) => METHOD_MAP[String(m || '').toLowerCase()] || 'ONLINE';

// ------------------------------------------------------------ state changes (sync, transactional)
/**
 * Mark a pending payment as successful and close the bill if it is now fully paid.
 * Safe to call repeatedly (webhook + browser callback both end up here).
 */
function markSuccess(paymentId, { gatewayPaymentId, method }) {
  return db.transaction(() => {
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
    if (!p) return { changed: false };
    const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(p.bill_id);
    if (p.status === 'SUCCESS') return { changed: false, billId: p.bill_id, sessionId: bill.session_id };
    db.prepare(
      "UPDATE payments SET status = 'SUCCESS', paid_at = ?, gateway_payment_id = COALESCE(?, gateway_payment_id), method = COALESCE(?, method) WHERE id = ?"
    ).run(nowIso(), gatewayPaymentId || null, method || null, p.id);
    const paidNow = billing.finalizeIfPaid(p.bill_id);
    return { changed: true, billId: p.bill_id, sessionId: bill.session_id, paidNow };
  })();
}

// ------------------------------------------------------------ guest online payments
function remainingFor(bill) {
  return billing.getBillDetail(bill.id).remaining;
}

async function createGuestPayment(device, session, amountInput) {
  const mode = paymentMode();
  if (mode === 'off') throw new HttpError(503, 'Online payment is not available. Please pay at the counter.', 'PAYMENTS_OFF');
  const bill = billing.activeBillForSession(session.id);
  if (!bill || bill.status !== 'ISSUED') throw new HttpError(409, 'There is no bill to pay yet.', 'NO_BILL');
  const remaining = remainingFor(bill);
  if (remaining <= 0) throw new HttpError(409, 'This bill is already fully paid.');
  let amount = amountInput == null ? remaining : Math.round(Number(amountInput));
  if (!Number.isFinite(amount) || amount < Math.min(100, remaining)) throw new HttpError(400, 'The minimum payment is ₹1.');
  if (amount > remaining) throw new HttpError(400, 'That is more than the amount due.');

  const pendingCount = db
    .prepare("SELECT COUNT(*) c FROM payments WHERE bill_id = ? AND status = 'PENDING' AND created_at > ?")
    .get(bill.id, new Date(Date.now() - 3600 * 1000).toISOString()).c;
  if (pendingCount >= 10) throw new HttpError(429, 'Too many payment attempts. Please pay at the counter.');

  const table = db.prepare('SELECT number FROM tables WHERE id = ?').get(session.table_id);
  const now = nowIso();

  if (mode === 'razorpay') {
    const info = db
      .prepare(
        "INSERT INTO payments (bill_id, method, amount, status, gateway, device_id, created_at) VALUES (?, 'ONLINE', ?, 'PENDING', 'RAZORPAY', ?, ?)"
      )
      .run(bill.id, amount, device.id, now);
    const paymentId = Number(info.lastInsertRowid);
    let order;
    try {
      order = await rzpRequest('POST', '/orders', {
        amount,
        currency: 'INR',
        receipt: `bill${bill.id}-p${paymentId}`,
        notes: { bill_id: String(bill.id), payment_id: String(paymentId), table: String(table ? table.number : '') },
      });
    } catch (e) {
      db.prepare("UPDATE payments SET status = 'FAILED' WHERE id = ?").run(paymentId);
      throw e;
    }
    if (!order || !order.id) {
      db.prepare("UPDATE payments SET status = 'FAILED' WHERE id = ?").run(paymentId);
      throw new HttpError(502, 'Unexpected response from the payment gateway', 'GATEWAY_ERROR');
    }
    db.prepare('UPDATE payments SET gateway_order_id = ? WHERE id = ?').run(order.id, paymentId);
    return { mode, paymentId, keyId: rz.keyId, orderId: order.id, amount, currency: 'INR', tableNumber: table ? table.number : '' };
  }

  // demo mode
  const info = db
    .prepare(
      "INSERT INTO payments (bill_id, method, amount, status, gateway, device_id, created_at) VALUES (?, 'ONLINE', ?, 'PENDING', 'DEMO', ?, ?)"
    )
    .run(bill.id, amount, device.id, now);
  return { mode, paymentId: Number(info.lastInsertRowid), amount, currency: 'INR', tableNumber: table ? table.number : '' };
}

function ownedPendingPayment(device, paymentId, gateway) {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
  if (!p || p.device_id !== device.id || p.gateway !== gateway) throw new HttpError(404, 'Payment not found');
  return p;
}

async function verifyRazorpay(device, input) {
  const p = ownedPendingPayment(device, Number(input.paymentId), 'RAZORPAY');
  if (!rz.enabled) throw new HttpError(503, 'Online payments are not configured');
  if (!input.razorpay_order_id || !input.razorpay_payment_id || !input.razorpay_signature)
    throw new HttpError(400, 'Missing payment details');
  if (p.gateway_order_id !== input.razorpay_order_id) throw new HttpError(400, 'This payment does not match your bill', 'BAD_PAYMENT');
  const expected = crypto
    .createHmac('sha256', rz.keySecret)
    .update(`${input.razorpay_order_id}|${input.razorpay_payment_id}`)
    .digest('hex');
  if (!safeEqual(expected, String(input.razorpay_signature))) throw new HttpError(400, 'Payment could not be verified', 'BAD_SIGNATURE');

  if (p.status === 'SUCCESS')
    return {
      changed: false,
      billId: p.bill_id,
      sessionId: db.prepare('SELECT session_id FROM bills WHERE id = ?').get(p.bill_id).session_id,
    };

  // best effort: learn whether it was UPI / card / etc.
  let method;
  try {
    const detail = await rzpRequest('GET', `/payments/${encodeURIComponent(input.razorpay_payment_id)}`);
    method = mapMethod(detail && detail.method);
  } catch (_) {
    method = 'ONLINE';
  }
  return markSuccess(p.id, { gatewayPaymentId: input.razorpay_payment_id, method });
}

function demoComplete(device, input) {
  if (!config.ALLOW_DEMO_PAYMENTS || rz.enabled) throw new HttpError(403, 'Demo payments are turned off', 'DEMO_OFF');
  const p = ownedPendingPayment(device, Number(input.paymentId), 'DEMO');
  if (p.status !== 'PENDING') throw new HttpError(409, 'This payment is already complete');
  if (input.outcome === 'fail') {
    db.prepare("UPDATE payments SET status = 'FAILED' WHERE id = ?").run(p.id);
    return { changed: false, failed: true };
  }
  const method = ['UPI', 'CARD', 'NETBANKING', 'WALLET'].includes(input.method) ? input.method : 'UPI';
  return markSuccess(p.id, { gatewayPaymentId: `demo_${randomToken(9)}`, method });
}

// ------------------------------------------------------------ webhook
function handleWebhook(rawBody, signature) {
  if (!rz.webhookSecret) throw new HttpError(503, 'Webhook secret is not configured');
  const expected = crypto.createHmac('sha256', rz.webhookSecret).update(rawBody).digest('hex');
  if (!signature || !safeEqual(expected, String(signature))) throw new HttpError(400, 'Bad signature', 'BAD_SIGNATURE');

  let evt;
  try {
    evt = JSON.parse(rawBody.toString('utf8'));
  } catch (_) {
    throw new HttpError(400, 'Bad JSON');
  }
  const type = evt && evt.event;
  const touched = [];

  if (type === 'payment.captured' || type === 'order.paid') {
    const entity = evt.payload && evt.payload.payment && evt.payload.payment.entity;
    if (entity && entity.order_id) {
      const row = db.prepare('SELECT * FROM payments WHERE gateway_order_id = ?').get(entity.order_id);
      if (row && Number(entity.amount) === row.amount) {
        const r = markSuccess(row.id, { gatewayPaymentId: entity.id, method: mapMethod(entity.method) });
        if (r.changed) touched.push(r);
      }
    }
  } else if (type === 'payment.failed') {
    const entity = evt.payload && evt.payload.payment && evt.payload.payment.entity;
    if (entity && entity.order_id) {
      db.prepare("UPDATE payments SET status = 'FAILED' WHERE gateway_order_id = ? AND status = 'PENDING'").run(entity.order_id);
    }
  } else if (type === 'refund.processed' || type === 'refund.failed') {
    const entity = evt.payload && evt.payload.refund && evt.payload.refund.entity;
    if (entity && entity.id) {
      db.prepare('UPDATE refunds SET status = ? WHERE gateway_refund_id = ?').run(
        type === 'refund.processed' ? 'SUCCESS' : 'FAILED',
        entity.id
      );
    }
  }
  return touched;
}

// ------------------------------------------------------------ staff: record & refund
function recordManualPayment(user, billId, input) {
  return db.transaction(() => {
    const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(billId);
    if (!bill) throw new HttpError(404, 'Bill not found');
    if (bill.status !== 'ISSUED')
      throw new HttpError(409, bill.status === 'PAID' ? 'This bill is already paid' : 'This bill is not open for payment');
    const remaining = remainingFor(bill);
    const tendered = Math.round(Number(input.amount));
    if (!Number.isFinite(tendered) || tendered <= 0) throw new HttpError(400, 'Enter a valid amount');
    if (tendered > remaining && input.method !== 'CASH') throw new HttpError(400, 'That is more than the amount due');
    const applied = Math.min(tendered, remaining);
    const now = nowIso();
    const info = db
      .prepare(
        "INSERT INTO payments (bill_id, method, amount, status, gateway, reference, received_by, created_at, paid_at) VALUES (?,?,?,'SUCCESS','MANUAL',?,?,?,?)"
      )
      .run(bill.id, input.method, applied, input.reference ? String(input.reference).slice(0, 80) : null, user.id, now, now);
    const paidNow = billing.finalizeIfPaid(bill.id);
    audit(user, 'payment.record', 'bill', bill.id, { method: input.method, amount: applied });
    return {
      paymentId: Number(info.lastInsertRowid),
      applied,
      change: input.method === 'CASH' ? Math.max(0, tendered - applied) : 0,
      paidNow,
      sessionId: bill.session_id,
    };
  })();
}

async function refundPayment(user, paymentId, input) {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
  if (!p || p.status !== 'SUCCESS') throw new HttpError(404, 'Payment not found');
  const already = db
    .prepare("SELECT COALESCE(SUM(amount),0) s FROM refunds WHERE payment_id = ? AND status IN ('SUCCESS','PENDING')")
    .get(p.id).s;
  const refundable = p.amount - already;
  const amount = Math.round(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, 'Enter a valid refund amount');
  if (amount > refundable) throw new HttpError(400, `At most ₹${(refundable / 100).toFixed(2)} can still be refunded on this payment`);
  const reason = input.reason ? String(input.reason).slice(0, 200) : null;

  let status = 'SUCCESS';
  let gatewayRefundId = null;
  if (p.gateway === 'RAZORPAY') {
    if (!rz.enabled || !p.gateway_payment_id) throw new HttpError(409, 'This online payment cannot be refunded from here');
    const r = await rzpRequest('POST', `/payments/${encodeURIComponent(p.gateway_payment_id)}/refund`, {
      amount,
      notes: { reason: reason || 'Refund', refunded_by: user.name },
    });
    gatewayRefundId = r && r.id ? r.id : null;
    status = r && r.status === 'processed' ? 'SUCCESS' : 'PENDING';
  }
  const info = db
    .prepare('INSERT INTO refunds (payment_id, amount, reason, status, gateway_refund_id, created_by, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(p.id, amount, reason, status, gatewayRefundId, user.id, nowIso());
  audit(user, 'payment.refund', 'payment', p.id, { amount, reason, gateway: p.gateway });
  const bill = db.prepare('SELECT session_id FROM bills WHERE id = ?').get(p.bill_id);
  return { refundId: Number(info.lastInsertRowid), status, sessionId: bill.session_id };
}

/** Stale pending payments are marked failed so they do not pile up. */
function expirePending() {
  const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  db.prepare("UPDATE payments SET status = 'FAILED' WHERE status = 'PENDING' AND created_at < ?").run(cutoff);
}

module.exports = {
  paymentMode,
  createGuestPayment,
  verifyRazorpay,
  demoComplete,
  handleWebhook,
  recordManualPayment,
  refundPayment,
  expirePending,
  markSuccess,
  mapMethod,
};
