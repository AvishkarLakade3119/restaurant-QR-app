'use strict';

const express = require('express');
const config = require('../config');
const { db, settings, audit, randomPin } = require('../db');
const { HttpError, z, parse, nowIso, localDateToUtcMs, addDays, localDateKey } = require('../util');
const { limiter } = require('../ratelimit');
const auth = require('../auth');
const hub = require('../hub');
const sessions = require('../services/sessions');
const orders = require('../services/orders');
const billing = require('../services/billing');
const payments = require('../services/payments');

const router = express.Router();
const { requireStaff, can } = auth;

const loginLimit = limiter({ windowMs: 15 * 60 * 1000, limit: 100, message: 'Too many sign-in attempts. Please wait 15 minutes.' });

const idOf = (req, name = 'id') => {
  const n = Number(req.params[name]);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Invalid id');
  return n;
};

// ------------------------------------------------------------ sign in
const failures = new Map(); // email -> { n, until }
const FAIL_LIMIT = 6;
const LOCK_MS = 15 * 60 * 1000;

router.post('/login', loginLimit, (req, res) => {
  const { email, password } = parse(z.object({ email: z.string().trim().min(3).max(120), password: z.string().min(1).max(200) }), req.body);
  const key = email.toLowerCase();
  const f = failures.get(key);
  if (f && f.until > Date.now())
    throw new HttpError(429, 'This account is temporarily locked after too many failed attempts. Try again in a few minutes.', 'LOCKED');
  try {
    const user = auth.login(email, password, res);
    failures.delete(key);
    audit({ id: user.id, name: user.name }, 'login', 'user', user.id);
    res.json({ user });
  } catch (e) {
    if (e.code === 'BAD_LOGIN') {
      const cur = failures.get(key) || { n: 0, until: 0 };
      cur.n += 1;
      if (cur.n >= FAIL_LIMIT) {
        cur.until = Date.now() + LOCK_MS;
        cur.n = 0;
      }
      failures.set(key, cur);
    }
    throw e;
  }
});

router.post('/logout', (req, res) => {
  auth.logout(req, res);
  res.json({ ok: true });
});

router.get('/me', requireStaff(), (req, res) => {
  const mode = payments.paymentMode();
  res.json({
    user: auth.publicUser(req.user),
    system: {
      appUrl: config.APP_URL,
      paymentMode: mode,
      demoPayments: mode === 'demo',
      webhookConfigured: Boolean(config.razorpay.webhookSecret),
      timezone: settings.get().timezone,
      restaurantName: settings.get().restaurantName,
    },
  });
});

router.post('/password', requireStaff(), (req, res) => {
  const { current, next } = parse(z.object({ current: z.string().min(1).max(200), next: z.string().min(8).max(200) }), req.body);
  const { verifyPassword, hashPassword } = require('../util');
  if (!verifyPassword(current, req.user.password_hash)) throw new HttpError(400, 'Your current password is not correct');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), req.user.id);
  // sign out other sessions of this user
  db.prepare('DELETE FROM staff_sessions WHERE user_id = ? AND token_hash != ?').run(
    req.user.id,
    require('../util').sha256(req.cookies.sid || '')
  );
  audit(req.user, 'password.change', 'user', req.user.id);
  res.json({ ok: true });
});

router.get('/events', requireStaff(), (req, res) => hub.addStaff(req, res));

// ------------------------------------------------------------ orders
router.get('/orders', requireStaff('orders.view'), (req, res) => {
  const money = can(req.user.role, 'bills.view');
  const since = new Date(Date.now() - 60 * 60000).toISOString();
  const list = orders.loadOrders(
    `((o.status IN ('NEEDS_CONFIRMATION','PLACED','PREPARING','READY') AND s.status != 'CLOSED') OR (o.status = 'SERVED' AND o.updated_at > ?))`,
    [since],
    { prices: money }
  );
  res.json({ orders: list, serverTime: nowIso() });
});

router.patch('/orders/:id/status', requireStaff('orders.update'), (req, res) => {
  const { status } = parse(z.object({ status: z.enum(['PLACED', 'PREPARING', 'READY', 'SERVED']) }), req.body);
  const sid = orders.setStatus(req.user, idOf(req), status);
  hub.emitStaff('orders', 'tables');
  hub.emitSession(sid);
  res.json({ ok: true });
});

router.post('/orders/:id/confirm', requireStaff('orders.confirm'), (req, res) => {
  const sid = orders.confirmOrder(req.user, idOf(req));
  hub.emitStaff('orders', 'tables');
  hub.emitSession(sid);
  res.json({ ok: true });
});

router.post('/orders/:id/cancel', requireStaff('orders.cancel'), (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().max(200).optional() }), req.body || {});
  const sid = orders.cancelOrder(req.user, idOf(req), reason, can(req.user.role, 'orders.cancel_served'));
  hub.emitStaff('orders', 'tables');
  hub.emitSession(sid);
  res.json({ ok: true });
});

const staffOrderSchema = z.object({
  items: z
    .array(
      z.object({
        itemId: z.number().int().positive(),
        qty: z.number().int().min(1).max(20),
        notes: z.string().max(140).optional(),
        options: z
          .array(z.object({ group: z.string().max(60), choice: z.string().max(60) }))
          .max(20)
          .optional(),
      })
    )
    .min(1)
    .max(40),
  note: z.string().max(200).optional(),
});

router.post('/sessions/:id/orders', requireStaff('orders.create'), (req, res) => {
  const input = parse(staffOrderSchema, req.body);
  const sid = idOf(req);
  const s = db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(sid);
  if (!s) throw new HttpError(404, 'Table session not found');
  if (s.status === 'CLOSED') throw new HttpError(409, 'This table is already closed');
  if (s.status === 'BILLED') throw new HttpError(409, 'A bill is already issued. Cancel the bill to add more items.', 'BILLED');
  const orderId = orders.insertOrder({
    sessionId: sid,
    source: 'STAFF',
    userId: req.user.id,
    status: 'PLACED',
    items: input.items,
    note: input.note,
  });
  hub.emitStaff('orders', 'tables');
  hub.emitSession(sid);
  res.status(201).json({ orderId });
});

// ------------------------------------------------------------ tables & sessions
router.get('/tables', requireStaff('tables.view'), (req, res) => {
  res.json({ tables: sessions.listTablesForStaff({ money: can(req.user.role, 'bills.view') }) });
});

router.get('/tables/manage', requireStaff('tables.manage'), (req, res) => {
  const rows = db.prepare('SELECT * FROM tables ORDER BY sort_order, CAST(number AS INTEGER), number').all();
  res.json({
    tables: rows.map((t) => ({
      id: t.id,
      number: t.number,
      seats: t.seats,
      section: t.section,
      pin: t.pin,
      active: !!t.active,
      sortOrder: t.sort_order,
    })),
  });
});

const tableSchema = z.object({
  number: z.string().trim().min(1).max(20),
  seats: z.number().int().min(1).max(100).default(4),
  section: z.string().trim().max(40).default(''),
  pin: z
    .string()
    .regex(/^\d{4}$/, 'PIN must be 4 digits')
    .nullable()
    .optional(),
  active: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(100000).optional(),
});

router.post('/tables', requireStaff('tables.manage'), (req, res) => {
  const t = parse(tableSchema, req.body);
  if (db.prepare('SELECT id FROM tables WHERE number = ?').get(t.number)) throw new HttpError(409, `Table ${t.number} already exists`);
  const next = db.prepare('SELECT COALESCE(MAX(sort_order),0)+1 n FROM tables').get().n;
  const info = db
    .prepare('INSERT INTO tables (number, seats, section, pin, active, sort_order) VALUES (?,?,?,?,?,?)')
    .run(t.number, t.seats, t.section, t.pin === undefined ? randomPin() : t.pin, t.active === false ? 0 : 1, t.sortOrder ?? next);
  audit(req.user, 'table.create', 'table', info.lastInsertRowid, { number: t.number });
  hub.emitStaff('tables');
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

router.put('/tables/:id', requireStaff('tables.manage'), (req, res) => {
  const id = idOf(req);
  const t = parse(tableSchema.partial(), req.body);
  const cur = db.prepare('SELECT * FROM tables WHERE id = ?').get(id);
  if (!cur) throw new HttpError(404, 'Table not found');
  if (t.number && t.number !== cur.number && db.prepare('SELECT id FROM tables WHERE number = ? AND id != ?').get(t.number, id)) {
    throw new HttpError(409, `Table ${t.number} already exists`);
  }
  const active = t.active === undefined ? cur.active : t.active ? 1 : 0;
  if (!active) {
    const open = db.prepare("SELECT id FROM table_sessions WHERE table_id = ? AND status IN ('OPEN','BILLED')").get(id);
    if (open) throw new HttpError(409, 'This table has an open session. Close it before disabling the table.');
  }
  db.prepare('UPDATE tables SET number = ?, seats = ?, section = ?, pin = ?, active = ?, sort_order = ? WHERE id = ?').run(
    t.number ?? cur.number,
    t.seats ?? cur.seats,
    t.section ?? cur.section,
    t.pin === undefined ? cur.pin : t.pin,
    active,
    t.sortOrder ?? cur.sort_order,
    id
  );
  audit(req.user, 'table.update', 'table', id);
  hub.emitStaff('tables');
  res.json({ ok: true });
});

router.delete('/tables/:id', requireStaff('tables.manage'), (req, res) => {
  const id = idOf(req);
  const t = db.prepare('SELECT * FROM tables WHERE id = ?').get(id);
  if (!t) throw new HttpError(404, 'Table not found');
  if (db.prepare("SELECT id FROM table_sessions WHERE table_id = ? AND status IN ('OPEN','BILLED')").get(id)) {
    throw new HttpError(409, 'This table has an open session. Close it first.');
  }
  const used = db.prepare('SELECT COUNT(*) c FROM table_sessions WHERE table_id = ?').get(id).c;
  if (used > 0) {
    db.prepare('UPDATE tables SET active = 0 WHERE id = ?').run(id);
    audit(req.user, 'table.disable', 'table', id);
    hub.emitStaff('tables');
    return res.json({ ok: true, disabled: true });
  }
  db.prepare('DELETE FROM tables WHERE id = ?').run(id);
  audit(req.user, 'table.delete', 'table', id, { number: t.number });
  hub.emitStaff('tables');
  res.json({ ok: true, deleted: true });
});

router.post('/tables/pins/regenerate', requireStaff('tables.manage'), (req, res) => {
  const up = db.prepare('UPDATE tables SET pin = ? WHERE id = ?');
  db.transaction(() =>
    db
      .prepare('SELECT id FROM tables')
      .all()
      .forEach((r) => up.run(randomPin(), r.id))
  )();
  audit(req.user, 'table.pins_regenerated', 'table', null);
  res.json({ ok: true });
});

router.post('/tables/:id/open', requireStaff('sessions.manage'), (req, res) => {
  const sid = sessions.openTableForStaff(req.user, idOf(req));
  hub.emitStaff('tables');
  res.json({ sessionId: sid });
});

router.get('/sessions/:id', requireStaff('tables.view'), (req, res) => {
  res.json(sessions.getSessionDetail(idOf(req), { money: can(req.user.role, 'bills.view') }));
});

router.post('/sessions/:id/move', requireStaff('sessions.manage'), (req, res) => {
  const { tableId } = parse(z.object({ tableId: z.number().int().positive() }), req.body);
  const r = sessions.moveSession(req.user, idOf(req), tableId);
  hub.emitStaff('tables', 'orders', 'requests');
  hub.emitSession(r.sessionId);
  if (r.fromSessionId) hub.emitSession(r.fromSessionId);
  res.json({ ok: true, ...r });
});

router.post('/sessions/:id/close', requireStaff('sessions.manage'), (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().max(200).optional() }), req.body || {});
  const sid = sessions.closeSession(req.user, idOf(req), reason, can(req.user.role, 'sessions.void'));
  hub.emitStaff('tables', 'orders', 'requests', 'bills');
  hub.emitSession(sid);
  res.json({ ok: true });
});

// ------------------------------------------------------------ billing
const billSchema = z.object({
  couponCode: z.string().trim().max(40).optional(),
  discount: z
    .object({ type: z.enum(['FLAT', 'PERCENT']), value: z.number().min(0) })
    .optional()
    .superRefine((d, ctx) => {
      if (d && d.type === 'PERCENT' && d.value > 100) ctx.addIssue({ code: 'custom', message: 'Percent discount cannot exceed 100' });
      if (d && d.type === 'FLAT' && !Number.isInteger(d.value))
        ctx.addIssue({ code: 'custom', message: 'Flat discount must be in whole paise' });
    }),
  applyService: z.boolean().optional(),
  tip: z.number().int().min(0).max(10000000).optional(),
});

router.post('/sessions/:id/bill', requireStaff('bills.issue'), (req, res) => {
  const input = parse(billSchema, req.body || {});
  if (input.couponCode === '') delete input.couponCode;
  const sid = idOf(req);
  const billId = billing.issueBill(req.user, sid, input);
  hub.emitStaff('tables', 'orders', 'bills');
  hub.emitSession(sid);
  res.status(201).json({ bill: billing.getBillDetail(billId, { forStaff: true }) });
});

router.post('/bills/:id/void', requireStaff('bills.void'), (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().max(200).optional() }), req.body || {});
  const sid = billing.voidBill(req.user, idOf(req), reason);
  hub.emitStaff('tables', 'bills');
  hub.emitSession(sid);
  res.json({ ok: true });
});

router.get('/bills/:id', requireStaff('bills.view'), (req, res) => {
  const b = billing.getBillDetail(idOf(req), { forStaff: true });
  if (!b) throw new HttpError(404, 'Bill not found');
  res.json({ bill: b });
});

router.post('/bills/:id/payments', requireStaff('payments.record'), (req, res) => {
  const input = parse(
    z.object({
      method: z.enum(['CASH', 'UPI', 'CARD', 'NETBANKING', 'WALLET', 'OTHER']),
      amount: z.number().int().positive().max(100000000),
      reference: z.string().trim().max(80).optional(),
    }),
    req.body
  );
  const r = payments.recordManualPayment(req.user, idOf(req), input);
  hub.emitStaff('tables', 'orders', 'bills');
  hub.emitSession(r.sessionId);
  res.status(201).json({ ok: true, ...r, bill: billing.getBillDetail(idOf(req), { forStaff: true }) });
});

router.post('/payments/:id/refund', requireStaff('payments.refund'), async (req, res) => {
  const input = parse(z.object({ amount: z.number().int().positive(), reason: z.string().trim().max(200).optional() }), req.body);
  const r = await payments.refundPayment(req.user, idOf(req), input);
  hub.emitStaff('bills', 'reports');
  hub.emitSession(r.sessionId);
  res.json({ ok: true, ...r });
});

router.get('/bills', requireStaff('bills.view'), (req, res) => {
  const S = settings.get();
  const q = parse(
    z.object({
      from: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      to: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      status: z.enum(['ISSUED', 'PAID', 'VOID']).optional(),
      q: z.string().trim().max(40).optional(),
    }),
    req.query
  );
  const today = localDateKey(Date.now(), S.timezone);
  const from = q.from || addDays(today, -6);
  const to = q.to || today;
  const startIso = new Date(localDateToUtcMs(from, S.timezone)).toISOString();
  const endIso = new Date(localDateToUtcMs(addDays(to, 1), S.timezone)).toISOString();
  const params = [startIso, endIso];
  let where = 'b.issued_at >= ? AND b.issued_at < ?';
  if (q.status) {
    where += ' AND b.status = ?';
    params.push(q.status);
  }
  if (q.q) {
    where += ' AND (b.invoice_no LIKE ? OR t.number LIKE ?)';
    params.push(`%${q.q}%`, `%${q.q}%`);
  }
  const rows = db
    .prepare(
      `SELECT b.id, b.status, b.invoice_no, b.total, b.issued_at, b.paid_at, b.discount, t.number AS table_number,
              (SELECT COALESCE(SUM(p.amount),0) FROM payments p WHERE p.bill_id = b.id AND p.status = 'SUCCESS') AS paid,
              (SELECT COALESCE(SUM(r.amount),0) FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE p.bill_id = b.id AND r.status IN ('SUCCESS','PENDING')) AS refunded
       FROM bills b JOIN table_sessions s ON s.id = b.session_id JOIN tables t ON t.id = s.table_id
       WHERE ${where} ORDER BY b.id DESC LIMIT 300`
    )
    .all(...params);
  res.json({
    from,
    to,
    bills: rows.map((b) => ({
      id: b.id,
      status: b.status,
      invoiceNo: b.invoice_no,
      total: b.total,
      paid: b.paid,
      refunded: b.refunded,
      discount: b.discount,
      tableNumber: b.table_number,
      issuedAt: b.issued_at,
      paidAt: b.paid_at,
      receiptToken: billing.receiptToken(b.id),
    })),
  });
});

// ------------------------------------------------------------ service requests
router.get('/requests', requireStaff('requests.manage'), (req, res) => {
  const rows = db
    .prepare(
      `SELECT r.id, r.type, r.created_at, t.number AS table_number FROM service_requests r
       JOIN tables t ON t.id = r.table_id WHERE r.status = 'OPEN' ORDER BY r.id`
    )
    .all();
  res.json({ requests: rows.map((r) => ({ id: r.id, type: r.type, createdAt: r.created_at, tableNumber: r.table_number })) });
});

router.post('/requests/:id/resolve', requireStaff('requests.manage'), (req, res) => {
  const id = idOf(req);
  const r = db.prepare('SELECT * FROM service_requests WHERE id = ?').get(id);
  if (!r) throw new HttpError(404, 'Request not found');
  db.prepare("UPDATE service_requests SET status = 'DONE', resolved_at = ?, resolved_by = ? WHERE id = ?").run(nowIso(), req.user.id, id);
  hub.emitStaff('requests', 'tables');
  if (r.session_id) hub.emitSession(r.session_id);
  res.json({ ok: true });
});

module.exports = router;
