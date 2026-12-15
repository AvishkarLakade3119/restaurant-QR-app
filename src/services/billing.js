'use strict';

const crypto = require('crypto');
const config = require('../config');
const { db, settings, nextCounter, audit } = require('../db');
const { HttpError, nowIso, financialYear, localDateKey } = require('../util');
const { can } = require('../auth');

const BILLABLE = ['PLACED', 'PREPARING', 'READY', 'SERVED'];
const BILLABLE_SQL = BILLABLE.map((s) => `'${s}'`).join(',');

// ------------------------------------------------------------ pure maths
function computeDiscount(subtotal, d) {
  if (!d) return 0;
  let amt = d.type === 'PERCENT' ? Math.floor((subtotal * d.value) / 100) : d.value;
  if (d.maxDiscount != null) amt = Math.min(amt, d.maxDiscount);
  return Math.max(0, Math.min(amt, subtotal));
}

/** All amounts are integers in paise. */
function computeBill({ subtotal, discount, servicePct = 0, applyService = false, gstRate = 0, inclusive = false, tip = 0 }) {
  const disc = computeDiscount(subtotal, discount);
  const afterDiscount = subtotal - disc;
  const service = applyService && servicePct > 0 ? Math.round((afterDiscount * servicePct) / 100) : 0;
  const gross = afterDiscount + service;
  let taxable;
  let gst;
  if (inclusive) {
    taxable = Math.round((gross * 100) / (100 + gstRate));
    gst = gross - taxable;
  } else {
    taxable = gross;
    gst = Math.round((gross * gstRate) / 100);
  }
  const cgst = Math.floor(gst / 2);
  const sgst = gst - cgst;
  const pre = (inclusive ? gross : gross + gst) + tip;
  const total = Math.round(pre / 100) * 100;
  return { subtotal, discount: disc, service, taxable, gst, cgst, sgst, tip, roundOff: total - pre, total };
}

// ------------------------------------------------------------ helpers
const receiptToken = (billId) =>
  crypto.createHmac('sha256', config.APP_SECRET).update(`receipt:${billId}`).digest('base64url').slice(0, 22);

function sessionSubtotal(sessionId) {
  return db
    .prepare(
      `SELECT COALESCE(SUM(oi.unit_price * oi.qty), 0) AS s FROM order_items oi
       JOIN orders o ON o.id = oi.order_id WHERE o.session_id = ? AND o.status IN (${BILLABLE_SQL})`
    )
    .get(sessionId).s;
}

function billLines(sessionId) {
  const rows = db
    .prepare(
      `SELECT oi.name, oi.unit_price, oi.options, oi.is_veg, SUM(oi.qty) AS qty
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE o.session_id = ? AND o.status IN (${BILLABLE_SQL})
       GROUP BY oi.name, oi.unit_price, oi.options, oi.is_veg ORDER BY MIN(oi.id)`
    )
    .all(sessionId);
  return rows.map((r) => ({
    name: r.name,
    options: safeJson(r.options, []),
    isVeg: !!r.is_veg,
    unitPrice: r.unit_price,
    qty: r.qty,
    amount: r.unit_price * r.qty,
  }));
}

function safeJson(s, fallback) {
  try {
    return JSON.parse(s);
  } catch (_) {
    return fallback;
  }
}

function paymentTotals(billId) {
  const paid = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM payments WHERE bill_id = ? AND status = 'SUCCESS'").get(billId).s;
  const refunded = db
    .prepare(
      `SELECT COALESCE(SUM(r.amount),0) s FROM refunds r JOIN payments p ON p.id = r.payment_id
       WHERE p.bill_id = ? AND r.status IN ('SUCCESS','PENDING')`
    )
    .get(billId).s;
  return { paid, refunded };
}

function getBillDetail(billId, { forStaff = false } = {}) {
  const b = db.prepare('SELECT * FROM bills WHERE id = ?').get(billId);
  if (!b) return null;
  const session = db
    .prepare('SELECT s.id, s.table_id, t.number AS table_number FROM table_sessions s JOIN tables t ON t.id = s.table_id WHERE s.id = ?')
    .get(b.session_id);
  const { paid, refunded } = paymentTotals(b.id);
  const payments = db
    .prepare(
      `SELECT p.id, p.method, p.amount, p.status, p.gateway, p.reference, p.created_at, p.paid_at, u.name AS received_by,
              (SELECT COALESCE(SUM(r.amount),0) FROM refunds r WHERE r.payment_id = p.id AND r.status IN ('SUCCESS','PENDING')) AS refunded
       FROM payments p LEFT JOIN users u ON u.id = p.received_by
       WHERE p.bill_id = ? AND p.status = 'SUCCESS' ORDER BY p.id`
    )
    .all(b.id)
    .map((p) => ({
      id: p.id,
      method: p.method,
      amount: p.amount,
      gateway: p.gateway,
      reference: p.reference,
      paidAt: p.paid_at,
      receivedBy: forStaff ? p.received_by : undefined,
      refunded: p.refunded,
    }));
  const out = {
    id: b.id,
    sessionId: b.session_id,
    tableNumber: session ? session.table_number : null,
    status: b.status,
    invoiceNo: b.invoice_no,
    issuedAt: b.issued_at,
    paidAt: b.paid_at,
    lines: billLines(b.session_id),
    subtotal: b.subtotal,
    discount: b.discount,
    discountLabel: b.discount_label,
    couponCode: b.coupon_code,
    serviceCharge: b.service_charge,
    taxable: b.taxable,
    cgst: b.cgst,
    sgst: b.sgst,
    gstRate: b.gst_rate,
    pricesIncludeTax: !!b.prices_include_tax,
    tip: b.tip,
    roundOff: b.round_off,
    total: b.total,
    paid,
    refunded,
    remaining: Math.max(0, b.total - paid),
    overpaid: Math.max(0, paid - b.total),
    payments,
    receiptToken: receiptToken(b.id),
  };
  return out;
}

function activeBillForSession(sessionId) {
  return db.prepare("SELECT * FROM bills WHERE session_id = ? AND status IN ('ISSUED','PAID')").get(sessionId) || null;
}

// ------------------------------------------------------------ issue / void
function resolveCoupon(code, subtotal) {
  const c = db.prepare('SELECT * FROM coupons WHERE code = ?').get(String(code).trim());
  if (!c || !c.active) throw new HttpError(400, 'Coupon code is not valid', 'BAD_COUPON');
  const today = localDateKey(Date.now(), settings.get().timezone);
  if (c.valid_until && c.valid_until < today) throw new HttpError(400, 'This coupon has expired', 'BAD_COUPON');
  if (c.usage_limit != null && c.used_count >= c.usage_limit)
    throw new HttpError(400, 'This coupon has reached its usage limit', 'BAD_COUPON');
  if (subtotal < c.min_amount)
    throw new HttpError(400, `Coupon needs a minimum order of ₹${(c.min_amount / 100).toFixed(2)}`, 'BAD_COUPON');
  return c;
}

/**
 * Create (or re-create) the bill for a table session. Only staff with bills.issue may call this.
 * input: { couponCode?, discount?: {type, value}, applyService?, tip? }  (value in percent or paise)
 */
function issueBill(user, sessionId, input = {}) {
  const S = settings.get();
  return db.transaction(() => {
    const session = db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(sessionId);
    if (!session) throw new HttpError(404, 'Table session not found');
    if (session.status === 'CLOSED') throw new HttpError(409, 'This table session is already closed', 'SESSION_CLOSED');

    const existing = activeBillForSession(sessionId);
    if (existing && existing.status === 'PAID') throw new HttpError(409, 'This bill is already paid', 'ALREADY_PAID');
    if (existing) {
      const { paid } = paymentTotals(existing.id);
      if (paid > 0)
        throw new HttpError(409, 'Payments were already received on this bill. Refund them before changing the bill.', 'HAS_PAYMENTS');
      db.prepare("UPDATE bills SET status = 'VOID', void_reason = 'Re-issued' WHERE id = ?").run(existing.id);
      db.prepare("UPDATE payments SET status = 'FAILED' WHERE bill_id = ? AND status = 'PENDING'").run(existing.id);
    }

    const pending = db.prepare("SELECT COUNT(*) c FROM orders WHERE session_id = ? AND status = 'NEEDS_CONFIRMATION'").get(sessionId).c;
    if (pending > 0)
      throw new HttpError(409, `${pending} order(s) are waiting for confirmation. Confirm or cancel them first.`, 'PENDING_ORDERS');

    const subtotal = sessionSubtotal(sessionId);
    if (subtotal <= 0) throw new HttpError(400, 'There are no billable items on this table', 'EMPTY_BILL');

    let discountSpec = null;
    let label = null;
    let couponCode = null;
    if (input.couponCode && input.discount) throw new HttpError(400, 'Use either a coupon or a manual discount, not both');
    if (input.couponCode || input.discount) {
      if (!can(user.role, 'bills.discount')) throw new HttpError(403, 'You do not have permission to apply discounts', 'FORBIDDEN');
    }
    if (input.couponCode) {
      const c = resolveCoupon(input.couponCode, subtotal);
      discountSpec = { type: c.type, value: c.value, maxDiscount: c.max_discount };
      label = `Coupon ${c.code}`;
      couponCode = c.code;
    } else if (input.discount && input.discount.value > 0) {
      discountSpec = { type: input.discount.type, value: input.discount.value };
      label = input.discount.type === 'PERCENT' ? `Discount ${input.discount.value}%` : 'Discount';
    }

    const applyService = input.applyService === undefined ? S.serviceChargePct > 0 : !!input.applyService;
    const tip = Math.max(0, Math.floor(input.tip || 0));

    const calc = computeBill({
      subtotal,
      discount: discountSpec,
      servicePct: S.serviceChargePct,
      applyService,
      gstRate: S.gstRate,
      inclusive: S.pricesIncludeTax,
      tip,
    });

    if (calc.discount > 0 && user.role === 'CASHIER') {
      const pct = (calc.discount / subtotal) * 100;
      if (pct > S.cashierMaxDiscountPct + 1e-9) {
        throw new HttpError(403, `Cashiers can give at most ${S.cashierMaxDiscountPct}% discount. Ask a manager.`, 'DISCOUNT_LIMIT');
      }
    }
    if (calc.total <= 0) throw new HttpError(400, 'Bill total is zero. Reduce the discount, or close the table instead.', 'ZERO_TOTAL');

    const info = db
      .prepare(
        `INSERT INTO bills (session_id, status, subtotal, discount, discount_label, coupon_code, service_charge, taxable, cgst, sgst,
                            gst_rate, prices_include_tax, tip, round_off, total, issued_by, issued_at)
         VALUES (?, 'ISSUED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sessionId,
        calc.subtotal,
        calc.discount,
        label,
        couponCode,
        calc.service,
        calc.taxable,
        calc.cgst,
        calc.sgst,
        S.gstRate,
        S.pricesIncludeTax ? 1 : 0,
        calc.tip,
        calc.roundOff,
        calc.total,
        user.id,
        nowIso()
      );
    db.prepare("UPDATE table_sessions SET status = 'BILLED', last_activity_at = ? WHERE id = ?").run(nowIso(), sessionId);
    audit(user, 'bill.issue', 'bill', info.lastInsertRowid, { sessionId, total: calc.total, discount: calc.discount, label });
    return Number(info.lastInsertRowid);
  })();
}

function voidBill(user, billId, reason) {
  return db.transaction(() => {
    const b = db.prepare('SELECT * FROM bills WHERE id = ?').get(billId);
    if (!b) throw new HttpError(404, 'Bill not found');
    if (b.status !== 'ISSUED') throw new HttpError(409, 'Only an unpaid issued bill can be cancelled');
    const { paid } = paymentTotals(b.id);
    if (paid > 0) throw new HttpError(409, 'Payments exist on this bill. Refund them first.', 'HAS_PAYMENTS');
    db.prepare("UPDATE bills SET status = 'VOID', void_reason = ? WHERE id = ?").run(reason || 'Cancelled by staff', b.id);
    db.prepare("UPDATE payments SET status = 'FAILED' WHERE bill_id = ? AND status = 'PENDING'").run(b.id);
    db.prepare("UPDATE table_sessions SET status = 'OPEN', last_activity_at = ? WHERE id = ? AND status = 'BILLED'").run(
      nowIso(),
      b.session_id
    );
    audit(user, 'bill.void', 'bill', b.id, { reason });
    return b.session_id;
  })();
}

/** Guest-chosen tip, allowed only while the bill is unpaid and has no payments. */
function setTip(billId, tipPaise) {
  return db.transaction(() => {
    const b = db.prepare('SELECT * FROM bills WHERE id = ?').get(billId);
    if (!b || b.status !== 'ISSUED') throw new HttpError(409, 'The bill can no longer be changed');
    const { paid } = paymentTotals(b.id);
    if (paid > 0) throw new HttpError(409, 'A payment was already made, so the tip cannot be changed');
    const tip = Math.max(0, Math.floor(tipPaise));
    if (tip > b.subtotal) throw new HttpError(400, 'That tip is larger than the bill');
    const pre = (b.prices_include_tax ? b.taxable + b.cgst + b.sgst : b.taxable + b.cgst + b.sgst) + tip;
    const total = Math.round(pre / 100) * 100;
    db.prepare('UPDATE bills SET tip = ?, round_off = ?, total = ? WHERE id = ?').run(tip, total - pre, total, b.id);
    db.prepare("UPDATE payments SET status = 'FAILED' WHERE bill_id = ? AND status = 'PENDING'").run(b.id);
    return b.session_id;
  })();
}

/**
 * Call after any payment turns SUCCESS. Closes the bill/session when fully paid.
 * Returns true if the bill just became PAID.
 */
function finalizeIfPaid(billId) {
  const b = db.prepare('SELECT * FROM bills WHERE id = ?').get(billId);
  if (!b || b.status !== 'ISSUED') return false;
  const { paid } = paymentTotals(b.id);
  if (paid < b.total) return false;
  const now = nowIso();
  const fy = financialYear(Date.now(), settings.get().timezone);
  const invoiceNo = `INV/${fy}/${String(nextCounter('invoice:' + fy)).padStart(6, '0')}`;
  db.prepare("UPDATE bills SET status = 'PAID', paid_at = ?, invoice_no = ? WHERE id = ?").run(now, invoiceNo, b.id);
  db.prepare("UPDATE payments SET status = 'FAILED' WHERE bill_id = ? AND status = 'PENDING'").run(b.id);
  db.prepare("UPDATE table_sessions SET status = 'CLOSED', closed_at = ?, close_reason = 'paid', last_activity_at = ? WHERE id = ?").run(
    now,
    now,
    b.session_id
  );
  db.prepare("UPDATE orders SET status = 'SERVED', updated_at = ? WHERE session_id = ? AND status IN ('PLACED','PREPARING','READY')").run(
    now,
    b.session_id
  );
  if (b.coupon_code) db.prepare('UPDATE coupons SET used_count = used_count + 1 WHERE code = ?').run(b.coupon_code);
  return true;
}

module.exports = {
  BILLABLE,
  computeBill,
  computeDiscount,
  receiptToken,
  sessionSubtotal,
  billLines,
  paymentTotals,
  getBillDetail,
  activeBillForSession,
  issueBill,
  voidBill,
  setTip,
  finalizeIfPaid,
};
