'use strict';

const express = require('express');
const QRCode = require('qrcode');
const { db, settings } = require('../db');
const { HttpError, z, parse, nowIso, localDateKey } = require('../util');
const { limiter, guestLimit } = require('../ratelimit');
const hub = require('../hub');
const sessions = require('../services/sessions');
const billing = require('../services/billing');
const payments = require('../services/payments');
const guestOrders = require('../services/guestOrders');
const chatbot = require('../services/chatbot');

const router = express.Router();

const mutateLimit = guestLimit({ windowMs: 60 * 1000, limit: 40 });
const sessionLimit = guestLimit({ windowMs: 60 * 1000, limit: 20 });
const orderLimit = guestLimit({ windowMs: 60 * 1000, limit: 12 });
const chatLimit = guestLimit({ windowMs: 60 * 1000, limit: 60 });
const reserveLimit = limiter({
  windowMs: 60 * 60 * 1000,
  limit: 30,
  message: 'Too many booking requests from this network. Please try again later.',
});

function safeJson(s, fallback) {
  try {
    return JSON.parse(s);
  } catch (_) {
    return fallback;
  }
}

// ======================================================== public (no session needed)
router.get('/public/info', (req, res) => {
  const S = settings.get();
  const mode = payments.paymentMode();
  res.json({
    name: S.restaurantName,
    tagline: S.tagline,
    address: S.address,
    phone: S.phone,
    fssai: S.fssai,
    acceptOrders: S.acceptOrders,
    requirePin: S.requirePin,
    geoMode: S.geoMode,
    reservationEnabled: S.reservationEnabled,
    reservationMaxParty: S.reservationMaxParty,
    tipPresets: S.tipPresets,
    pricesIncludeTax: S.pricesIncludeTax,
    payments: { mode, upi: Boolean(S.upiVpa) },
  });
});

router.get('/public/tables', (req, res) => {
  const rows = db
    .prepare(
      `SELECT t.number, t.seats, t.section, t.sort_order,
              EXISTS (SELECT 1 FROM table_sessions s WHERE s.table_id = t.id AND s.status IN ('OPEN','BILLED')) AS in_use
       FROM tables t WHERE t.active = 1`
    )
    .all();
  rows.sort((a, b) => a.sort_order - b.sort_order || String(a.number).localeCompare(String(b.number), undefined, { numeric: true }));
  res.json({ tables: rows.map((t) => ({ number: t.number, seats: t.seats, section: t.section, inUse: !!t.in_use })) });
});

router.get('/public/menu', (req, res) => {
  const cats = db.prepare('SELECT * FROM categories WHERE active = 1 ORDER BY sort_order, id').all();
  const items = db.prepare('SELECT * FROM menu_items WHERE active = 1 ORDER BY sort_order, id').all();
  const byCat = new Map();
  for (const it of items) {
    if (!byCat.has(it.category_id)) byCat.set(it.category_id, []);
    byCat.get(it.category_id).push({
      id: it.id,
      name: it.name,
      description: it.description,
      price: it.price,
      image: it.image_url,
      isVeg: !!it.is_veg,
      tags: it.tags
        ? it.tags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
        : [],
      options: safeJson(it.options, []),
      prepMinutes: it.prep_minutes,
      available: !!it.available,
    });
  }
  res.set('Cache-Control', 'no-cache');
  res.json({
    categories: cats.map((c) => ({ id: c.id, name: c.name, items: byCat.get(c.id) || [] })).filter((c) => c.items.length > 0),
  });
});

const reservationSchema = z.object({
  name: z.string().trim().min(2).max(60),
  phone: z.string().trim().min(7).max(20),
  partySize: z.coerce.number().int().min(1).max(100),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a valid date'),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Choose a valid time'),
  notes: z.string().trim().max(200).optional().default(''),
});

function validateReservation(r, S) {
  const phone = sessions.cleanPhone(r.phone);
  if (!phone) throw new HttpError(400, 'Please enter a valid phone number');
  if (r.partySize > S.reservationMaxParty) throw new HttpError(400, `For groups larger than ${S.reservationMaxParty}, please call us.`);
  const parsed = new Date(r.date + 'T00:00:00Z');
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== r.date) throw new HttpError(400, 'Choose a valid date');
  const today = localDateKey(Date.now(), S.timezone);
  const max = new Date(Date.parse(today + 'T00:00:00Z') + 60 * 86400000).toISOString().slice(0, 10);
  if (r.date < today) throw new HttpError(400, 'That date has already passed');
  if (r.date > max) throw new HttpError(400, 'We take bookings up to 60 days ahead');
  if (r.date === today) {
    const nowLocal = new Intl.DateTimeFormat('en-GB', {
      timeZone: S.timezone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date());
    if (r.time <= nowLocal) throw new HttpError(400, 'That time has already passed today');
  }
  return phone;
}

router.post('/public/reservations', reserveLimit, (req, res) => {
  const S = settings.get();
  if (!S.reservationEnabled) throw new HttpError(403, 'Online table booking is not available right now. Please call us.');
  const r = parse(reservationSchema, req.body);
  const phone = validateReservation(r, S);
  const dup = db
    .prepare("SELECT id FROM reservations WHERE phone = ? AND date = ? AND time = ? AND status IN ('PENDING','CONFIRMED')")
    .get(phone, r.date, r.time);
  if (dup) return res.json({ ok: true, id: dup.id, duplicate: true });
  const open = db.prepare("SELECT COUNT(*) c FROM reservations WHERE phone = ? AND status = 'PENDING'").get(phone).c;
  if (open >= 3) throw new HttpError(429, 'You already have several pending bookings. Please wait for confirmation or call us.');
  const info = db
    .prepare('INSERT INTO reservations (name, phone, party_size, date, time, notes, status, source, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(r.name, phone, r.partySize, r.date, r.time, r.notes || null, 'PENDING', 'WEB', nowIso());
  hub.emitStaff('reservations');
  res.status(201).json({ ok: true, id: Number(info.lastInsertRowid) });
});

// ======================================================== guest session
const joinSchema = z.object({
  table: z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .pipe(z.string().min(1).max(20)),
  pin: z.string().trim().max(10).optional(),
  phone: z.string().trim().max(20).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

router.post('/guest/session', sessionLimit, (req, res) => {
  const device = sessions.getDevice(req, res);
  const input = parse(joinSchema, req.body);
  const { sessionId, wasNew } = sessions.joinTable(device, input);
  hub.emitStaff('tables');
  if (!wasNew) hub.emitSession(sessionId);
  res.json(sessions.guestSummary(device));
});

router.get('/guest/me', (req, res) => {
  const device = sessions.getDevice(req, res);
  res.set('Cache-Control', 'no-store');
  res.json(sessions.guestSummary(device));
});

router.get('/guest/events', (req, res) => {
  const device = sessions.getDevice(req, res, { create: false });
  const s = device ? sessions.currentSession(device.id) : null;
  if (!s) return res.status(404).json({ error: 'No active table session' });
  hub.addGuest(req, res, s.id);
});

function requireOpenSession(device) {
  const s = sessions.currentSession(device.id);
  if (!s || s.status === 'CLOSED') throw new HttpError(409, 'Please choose your table first.', 'NO_SESSION');
  return s;
}

const orderSchema = z.object({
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
  idempotencyKey: z.string().min(8).max(64).optional(),
});

router.post('/guest/orders', orderLimit, (req, res) => {
  const device = sessions.getDevice(req, res);
  const input = parse(orderSchema, req.body);
  const result = guestOrders.placeGuestOrder(device, input);
  res.status(result.duplicate ? 200 : 201).json(result);
});

router.get('/guest/chat', chatLimit, (req, res) => {
  const device = sessions.getDevice(req, res);
  const s = requireOpenSession(device);
  res.json(chatbot.greeting(device, s));
});

router.post('/guest/chat', chatLimit, (req, res) => {
  const { message } = parse(z.object({ message: z.string().trim().min(1, 'Please type a message').max(300) }), req.body);
  const device = sessions.getDevice(req, res);
  const s = requireOpenSession(device);
  res.json(chatbot.handle(device, s, message));
});

router.post('/guest/requests', mutateLimit, (req, res) => {
  const { type } = parse(z.object({ type: z.enum(['WAITER', 'WATER', 'BILL']) }), req.body);
  const device = sessions.getDevice(req, res);
  const s = requireOpenSession(device);
  const r = sessions.createRequest(s.id, type);
  hub.emitStaff('requests', 'tables');
  hub.emitSession(s.id);
  res.json({ ok: true, ...r });
});

router.post('/guest/tip', mutateLimit, (req, res) => {
  const { amount } = parse(z.object({ amount: z.number().int().min(0).max(10000000) }), req.body);
  const device = sessions.getDevice(req, res);
  const s = requireOpenSession(device);
  const bill = billing.activeBillForSession(s.id);
  if (!bill) throw new HttpError(409, 'There is no bill yet');
  billing.setTip(bill.id, amount);
  hub.emitStaff('tables');
  hub.emitSession(s.id);
  res.json(sessions.guestSummary(device));
});

// ======================================================== guest payments
router.post('/guest/pay/create', mutateLimit, async (req, res) => {
  const { amount } = parse(z.object({ amount: z.number().int().positive().optional() }), req.body || {});
  const device = sessions.getDevice(req, res);
  const s = requireOpenSession(device);
  const out = await payments.createGuestPayment(device, s, amount);
  res.json(out);
});

function afterPayment(result) {
  if (!result) return;
  if (result.sessionId) hub.emitSession(result.sessionId);
  hub.emitStaff('tables', 'orders', 'bills');
}

router.post('/guest/pay/verify', mutateLimit, async (req, res) => {
  const body = parse(
    z.object({
      paymentId: z.number().int().positive(),
      razorpay_order_id: z.string().max(100),
      razorpay_payment_id: z.string().max(100),
      razorpay_signature: z.string().max(200),
    }),
    req.body
  );
  const device = sessions.getDevice(req, res);
  const result = await payments.verifyRazorpay(device, body);
  afterPayment(result);
  res.json(sessions.guestSummary(device));
});

router.post('/guest/pay/demo', mutateLimit, (req, res) => {
  const body = parse(
    z.object({
      paymentId: z.number().int().positive(),
      method: z.enum(['UPI', 'CARD', 'NETBANKING', 'WALLET']).optional(),
      outcome: z.enum(['success', 'fail']),
    }),
    req.body
  );
  const device = sessions.getDevice(req, res);
  const result = payments.demoComplete(device, body);
  afterPayment(result);
  res.json(sessions.guestSummary(device));
});

router.get('/guest/upi-qr', mutateLimit, async (req, res) => {
  const S = settings.get();
  if (!S.upiVpa) throw new HttpError(404, 'UPI is not set up');
  const device = sessions.getDevice(req, res);
  const s = requireOpenSession(device);
  const bill = billing.activeBillForSession(s.id);
  if (!bill || bill.status !== 'ISSUED') throw new HttpError(409, 'There is no bill to pay');
  const remaining = billing.getBillDetail(bill.id).remaining;
  let amount = req.query.amount ? Math.round(Number(req.query.amount)) : remaining;
  if (!Number.isFinite(amount) || amount < 100 || amount > remaining) amount = remaining;
  const table = db.prepare('SELECT number FROM tables WHERE id = ?').get(s.table_id);
  const params = new URLSearchParams({
    pa: S.upiVpa,
    pn: S.upiName || S.restaurantName,
    am: (amount / 100).toFixed(2),
    cu: 'INR',
    tn: `Table ${table ? table.number : ''} bill`,
  });
  const link = `upi://pay?${params.toString()}`;
  const qr = await QRCode.toDataURL(link, { errorCorrectionLevel: 'M', margin: 1, width: 280 });
  res.json({ link, qr, amount, vpa: S.upiVpa });
});

router.post('/guest/feedback', mutateLimit, (req, res) => {
  const { rating, comment } = parse(
    z.object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().max(300).optional() }),
    req.body
  );
  const device = sessions.getDevice(req, res);
  const s = sessions.currentSession(device.id);
  const bill = s ? billing.activeBillForSession(s.id) : null;
  if (!bill || bill.status !== 'PAID') throw new HttpError(409, 'You can leave feedback once the bill is paid.');
  const exists = db.prepare('SELECT id FROM feedback WHERE bill_id = ?').get(bill.id);
  if (exists) throw new HttpError(409, 'Thank you, we already have your feedback.');
  db.prepare('INSERT INTO feedback (bill_id, rating, comment, created_at) VALUES (?,?,?,?)').run(
    bill.id,
    rating,
    comment || null,
    nowIso()
  );
  hub.emitStaff('reports');
  res.json(sessions.guestSummary(device));
});

module.exports = router;
